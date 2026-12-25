//! The HTTP caller of a webhook is answered 202 at once; the run, which has no deadline,
//! settles the delivery row when it ends. A delivery that arrives during a run of its endpoint
//! waits for the end of it, and only the last one does.

use std::sync::Arc;

use async_trait::async_trait;
use indexmap::IndexMap;
use serde_json::{Value, json};

use super::owned::{OwnedOutcome, RunOpts, Skip};
use super::routine::RoutineKind;
use super::runtime::{Reservation, RoutineRuntime, Waiting};
use super::sessions::{ScheduleRunOpts, WebhookRun};
use crate::channels::running::{RunningWork, WorkGuard};
use crate::scheduler::{RunOutcome, Schedule, ScheduleRunner, SkipReason};
use crate::webhooks::handler::WebhookRoute;
use crate::webhooks::prompt::{prompt_headers, webhook_event_summary, webhook_run_prompt};
use crate::webhooks::signature::Headers;
use crate::webhooks::{EndpointRecord, EndpointRecords, HttpReply, RunStamp, WaitingEvent, WebhookDispatch};

/// A schedule fire as a visible turn in its owner's home thread.
pub struct HomeScheduleRunner {
    routines: Arc<RoutineRuntime>,
}

impl HomeScheduleRunner {
    pub fn new(routines: Arc<RoutineRuntime>) -> Self {
        Self { routines }
    }
}

#[async_trait]
impl ScheduleRunner for HomeScheduleRunner {
    async fn run(&self, schedule: &Schedule, prompt: &str) -> Result<RunOutcome, String> {
        // The fire has no deadline and nothing cancels it (Node passes no signal).
        let opts = ScheduleRunOpts { prompt: Some(prompt.to_string()), ..ScheduleRunOpts::default() };
        Ok(match self.routines.run_schedule(schedule, opts).await? {
            OwnedOutcome::Ran(_) => RunOutcome::Done,
            OwnedOutcome::Skipped(Skip::Owner(problem)) => RunOutcome::Skipped(SkipReason::Owner(problem.message().into())),
            OwnedOutcome::Skipped(Skip::Overlap) => RunOutcome::Skipped(SkipReason::Running),
            OwnedOutcome::Skipped(Skip::Backoff) => RunOutcome::Skipped(SkipReason::Backoff),
            OwnedOutcome::Skipped(Skip::Paused) => RunOutcome::Skipped(SkipReason::Paused),
        })
    }
}

/// Where a webhook that has no endpoint row goes: the parser-only event pipeline.
#[async_trait]
pub trait WebhookEvents: Send + Sync {
    fn matches(&self, name: &str) -> bool;
    /// `Ok(true)` means the rule filtered the event or durably enqueued it. `Ok(false)` means
    /// no rule matched, and `Err` means the handoff failed and can be retried.
    async fn handle_webhook(&self, name: &str, body: &Value, headers: &Headers, delivery_id: &str) -> Result<bool, String>;
}

pub struct HomeWebhookDispatch {
    routines: Arc<RoutineRuntime>,
    store: Arc<dyn EndpointRecords>,
    events: Option<Arc<dyn WebhookEvents>>,
    work: RunningWork,
}

impl HomeWebhookDispatch {
    pub fn new(routines: Arc<RoutineRuntime>, store: Arc<dyn EndpointRecords>, events: Option<Arc<dyn WebhookEvents>>, work: RunningWork) -> Self {
        Self { routines, store, events, work }
    }

    fn delivery(&self, name: &str, id: &str) -> Delivery {
        Delivery { routines: Arc::clone(&self.routines), store: Arc::clone(&self.store), name: name.to_string(), id: id.to_string(), _busy: self.work.begin() }
    }

    /// A table endpoint runs as a visible turn in its owner's chat: no Lead injection, no
    /// channel delivery. Err = the dispatch failed before the run was handed over.
    async fn dispatch_endpoint(&self, name: &str, payload: &Value, headers: &Headers, id: &str) -> Result<HttpReply, String> {
        let endpoint = self.store.load(name).await?.ok_or_else(|| format!("webhook \"{name}\" does not exist"))?;
        let shown = prompt_headers(headers);
        let label = webhook_event_summary(|n| headers.get(n), payload);
        // Kept for the app's "Run now", which re-runs the latest event. Losing the record never
        // blocks the delivery itself.
        let event = json!({"body": payload, "headers": shown});
        if let Err(error) = self.store.record_event(name, event.clone(), self.routines.clock.now()).await {
            mixdog_rt::node_stderr!("mixdog webhook: {name}: event record failed: {error}");
        }
        // The delivery stays `processing` until its run ends, then `done` / `skipped` / `failed`.
        self.store.update_delivery_status(name, id, "processing", None).await?;
        let delivery = self.delivery(name, id);
        match self.routines.runs().begin_or_wait(RoutineKind::Webhook, name) {
            Ok(hold) if endpoint.waiting.is_none() => {
                tokio::spawn(delivery.run(hold, webhook_run(&endpoint, payload, &shown, label), false));
            }
            // Behind the present run, or in the place of a delivery whose claim could not be stored.
            turn => {
                if let Some(earlier) = self.store.set_waiting(name, WaitingEvent { id: id.to_string(), label, event }).await? {
                    delivery.superseded(&earlier).await;
                }
                tokio::spawn(delivery.run_after(turn));
            }
        }
        Ok(HttpReply { status: 202, body: json!({"status": "accepted", "handler": "session", "id": id}) })
    }
}

/// One run of `endpoint` on the event `body` with the headers a prompt shows.
pub(crate) fn webhook_run(endpoint: &EndpointRecord, body: &Value, shown: &IndexMap<String, String>, label: String) -> WebhookRun {
    let run = webhook_run_prompt(&endpoint.instructions, body, shown);
    WebhookRun {
        name: endpoint.name.clone(),
        owner_agent_id: Some(endpoint.owner_agent_id.clone()).filter(|o| !o.is_empty()),
        executor_agent_id: endpoint.executor_agent_id.clone().filter(|e| !e.is_empty()),
        cwd: endpoint.cwd.clone().filter(|c| !c.is_empty()),
        attachments: endpoint.attachments.clone(),
        event: label,
        prompt: run.prompt,
        skill_selection: run.skill_selection,
    }
}

/// The body and the shown headers of a stored event `{body, headers}`.
pub(crate) fn stored_event(event: &Value) -> (Value, IndexMap<String, String>) {
    let headers = event["headers"].as_object().map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect());
    (if event["body"].is_null() { json!({}) } else { event["body"].clone() }, headers.unwrap_or_default())
}

/// An accepted delivery of a table endpoint, until its row is settled.
struct Delivery {
    routines: Arc<RoutineRuntime>,
    store: Arc<dyn EndpointRecords>,
    name: String,
    id: String,
    _busy: WorkGuard,
}

impl Delivery {
    async fn run(self, hold: Reservation, run: WebhookRun, waited: bool) {
        let (name, id) = (&self.name, &self.id);
        // The dispatch has no deadline and nothing cancels it (Node passes no signal).
        let opts = RunOpts { reserved: true, waited, ..RunOpts::default() };
        let (status, error) = match self.routines.run_webhook_with(run, opts).await {
            Ok(OwnedOutcome::Skipped(skip)) => {
                mixdog_rt::node_stderr!("mixdog webhook: {name}: skipped, {} (id={id})", skip.reason());
                ("skipped", None)
            }
            Ok(OwnedOutcome::Ran(_)) => {
                mixdog_rt::node_stderr!("mixdog webhook: {name}: webhook session run dispatched (id={id})");
                ("done", None)
            }
            Err(error) => {
                mixdog_rt::node_stderr!("mixdog webhook: {name}: webhook session run failed: {error}");
                ("failed", Some(error))
            }
        };
        drop(hold);
        self.settle(id, status, error.as_deref()).await;
    }

    /// Runs the waiting event once the endpoint's present run has ended, with the instructions the endpoint has then, unless a
    /// later delivery took the place. A claim that cannot be stored runs nothing: the event would run again after a restart.
    async fn run_after(self, turn: Result<Reservation, Waiting>) {
        let hold = match turn {
            Ok(hold) => hold,
            Err(turn) => turn.turn().await,
        };
        let waiting = match self.store.take_waiting(&self.name, &self.id).await {
            Ok(Some(waiting)) => waiting,
            Ok(None) => return,
            Err(error) => return mixdog_rt::node_stderr!("mixdog webhook: {}: {} still waits, its claim was not stored: {error}", self.name, self.id),
        };
        let endpoint = match self.store.load(&self.name).await {
            Ok(Some(endpoint)) => endpoint,
            // Deleted meanwhile, its delivery log with it.
            Ok(None) => return,
            Err(error) => return self.settle(&self.id, "failed", Some(&error)).await,
        };
        let (body, shown) = stored_event(&waiting.event);
        let run = webhook_run(&endpoint, &body, &shown, waiting.label);
        self.run(hold, run, true).await;
    }

    /// Delivery `earlier` waited, and this later one took its place.
    async fn superseded(&self, earlier: &str) {
        mixdog_rt::node_stderr!("mixdog webhook: {}: a later delivery took the place of {earlier}", self.name);
        self.settle(earlier, "skipped", None).await;
        if let Err(error) = self.store.mark_run(&self.name, RunStamp::Skipped, self.routines.clock.now()).await {
            mixdog_rt::node_stderr!("mixdog webhook: {}: skip record failed: {error}", self.name);
        }
    }

    async fn settle(&self, id: &str, status: &str, error: Option<&str>) {
        if let Err(e) = self.store.update_delivery_status(&self.name, id, status, error).await {
            mixdog_rt::node_stderr!("mixdog webhook: {}: delivery status update failed: {e}", self.name);
        }
    }
}

#[async_trait]
impl WebhookDispatch for HomeWebhookDispatch {
    async fn route(&self, name: &str, payload: Value, headers: &Headers, delivery_id: &str, endpoint_in_table: bool) -> Result<WebhookRoute, String> {
        let resumed = self.store.resuming_rule_handoff(name, delivery_id).await?;
        if endpoint_in_table && !resumed {
            match self.dispatch_endpoint(name, &payload, headers, delivery_id).await {
                Ok(reply) => return Ok(WebhookRoute::Reply(reply)),
                Err(error) => {
                    // `failed` is what lets the sender's retry claim the delivery again, so it is written only once the
                    // attempt has ended: the event fallback below can still run it and settles the status itself.
                    mixdog_rt::node_stderr!("mixdog webhook: {name}: folder handler error: {error}");
                }
            }
        }
        if let Some(events) = self.events.as_ref().filter(|events| resumed || events.matches(name)).cloned() {
            let (store, name, id, headers) = (self.store.clone(), name.to_owned(), delivery_id.to_owned(), headers.clone());
            return Ok(WebhookRoute::Rule(Box::pin(async move {
                if events.handle_webhook(&name, &payload, &headers, &id).await? {
                    // The real queue records its file receipt before it is runnable.
                    // A filtered delivery has no file and is settled here.
                    store.update_delivery_status(&name, &id, "done", None).await?;
                    return Ok(HttpReply { status: 200, body: json!({"status": "accepted", "id": id}) });
                }
                unknown_endpoint(&*store, &name, &id).await
            })));
        }
        unknown_endpoint(&*self.store, name, delivery_id).await.map(WebhookRoute::Reply)
    }

    async fn handle(&self, name: &str, payload: Value, headers: &Headers, delivery_id: &str, endpoint_in_table: bool) -> Result<HttpReply, String> {
        match self.route(name, payload, headers, delivery_id, endpoint_in_table).await? {
            WebhookRoute::Reply(reply) => Ok(reply),
            WebhookRoute::Rule(handoff) => handoff.await,
        }
    }

    async fn resume(&self) {
        let endpoints = match self.store.list().await {
            Ok(endpoints) => endpoints,
            Err(error) => return mixdog_rt::node_stderr!("mixdog webhook: the waiting deliveries could not be read: {error}"),
        };
        for endpoint in endpoints {
            let Some(waiting) = endpoint.waiting else { continue };
            let turn = self.routines.runs().begin_or_wait(RoutineKind::Webhook, &endpoint.name);
            let delivery = self.delivery(&endpoint.name, &waiting.id);
            delivery.settle(&waiting.id, "processing", None).await;
            tokio::spawn(delivery.run_after(turn));
        }
    }
}

async fn unknown_endpoint(store: &dyn EndpointRecords, name: &str, id: &str) -> Result<HttpReply, String> {
    store.update_delivery_status(name, id, "failed", Some("unknown endpoint")).await?;
    mixdog_rt::node_stderr!("mixdog webhook: unknown endpoint: {name}");
    Ok(HttpReply { status: 404, body: json!({"error": "unknown endpoint"}) })
}
