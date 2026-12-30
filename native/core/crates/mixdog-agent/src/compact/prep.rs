//! Background compaction: a summary written ahead of the trigger from a fork of the session's warm cached request, held
//! unapplied, and swapped in at the trigger with the messages that came after it kept verbatim. The transcript is never
//! rewritten early: the cache breaks once, at the swap. A summary still being written at the trigger is swapped in at the
//! first request after it is done; only a session that has run as far past the trigger as it may waits for it.

use std::collections::VecDeque;
use std::hash::Hasher;
use std::io::Write;
use std::sync::{Arc, Mutex, PoisonError};

use futures::future::BoxFuture;
use mixdog_core_api::domain::provider::{Content, ContentPart, Role, ToolCall, Usage};
use mixdog_protocol::SharedText;

use crate::compact::compactor::Handoff;
use crate::env::{CompactError, SummaryRouteUsed, SummarySpend, SummarySpendLog};
use crate::message::AgentMessage;

/// The share of the verbatim messages' allowance a summary starts ahead of the trigger: the rest is for the step that
/// passes it. At a 500,000 limit that is 6,750 tokens, and three requests' growth where that is more.
pub const PREP_LEAD_SHARE: f64 = 0.75;
/// What a session may grow by while its summary is written, in the provider's tokens: it runs past the trigger by what of
/// this its limits allow, and starts the summary ahead by the rest. Writing one took 39 s at the median and 55 s at the 95th
/// percentile (163 live ones, to 12-28); in 50 s of work a session grew by 7,700 at the median, 21,000 at the 90th
/// percentile and 27,900 at the 95th (27,230 stretches, 12-07 to 12-28).
pub const PREP_WRITING_TOKENS: u64 = 25_000;
/// How many requests of the session's own growth ahead of the trigger a summary starts, where that is further.
pub const PREP_LEAD_REQUESTS: u64 = 3;
/// The most tokens before the trigger a summary starts at.
pub const PREP_MAX_LEAD_TOKENS: u64 = 60_000;
/// Per-request prompt growth until the session has measured its own: the 30-day ledger means (Lead 2,843, agents 3,686).
pub const DEFAULT_LEAD_GROWTH_TOKENS: u64 = 3_000;
pub const DEFAULT_AGENT_GROWTH_TOKENS: u64 = 4_000;
/// Growth samples the moving average holds.
const GROWTH_SAMPLES: usize = 8;
/// The share of the compaction target the verbatim messages after a held summary may take, and the share of the trigger
/// that bounds it where the target is large beside the trigger (a limit set far below the window, many tools).
pub const PREP_TAIL_SHARE: f64 = 0.8;
pub const PREP_TAIL_TRIGGER_SHARE: f64 = 0.15;
/// The share of the compaction target they may take whatever the trigger.
pub const PREP_TAIL_LEAST_SHARE: f64 = 0.4;
/// How many times what a compaction keeps word for word they may take, within their share of the trigger: a summary written
/// costs more than their room does.
pub const PREP_TAIL_VERBATIM_TIMES: f64 = 3.0;
/// Failed summaries after which the session prepares none.
pub const PREP_MAX_FAILURES: u32 = 2;

/// The session's sizes a summary ahead is timed by and its verbatim messages are held to.
#[derive(Clone, Copy, Debug)]
pub struct PrepLimits {
    /// The compaction trigger, in the provider's tokens.
    pub trigger_tokens: u64,
    /// The compaction target, in estimated tokens as the transcript is metered.
    pub budget_tokens: u64,
    /// What a compaction keeps word for word, in estimated tokens: the messages after a held summary are planned to take
    /// their room there, and are held to [`PREP_TAIL_VERBATIM_TIMES`] of it.
    pub verbatim_tokens: u64,
    /// How far past the trigger requests may leave while the summary is written, in the provider's tokens.
    pub overrun_tokens: u64,
    /// The provider's tokens to one estimated token.
    pub token_calibration: f64,
}

impl PrepLimits {
    /// What the verbatim messages after a held summary are planned to take and the most they may, in the provider's tokens.
    fn tail(&self) -> (f64, f64) {
        let budget = self.budget_tokens as f64 * self.token_calibration;
        let verbatim = self.verbatim_tokens as f64 * self.token_calibration;
        let of_trigger = self.trigger_tokens as f64 * PREP_TAIL_TRIGGER_SHARE;
        let planned = (budget * PREP_TAIL_SHARE).min(of_trigger).min(verbatim);
        let most = (verbatim * PREP_TAIL_VERBATIM_TIMES).min(of_trigger).max(verbatim);
        (planned, planned.max(budget * PREP_TAIL_LEAST_SHARE).min(most))
    }

    /// The most the verbatim messages after a held summary may take, in estimated tokens.
    fn tail_tokens(&self) -> u64 {
        (self.tail().1 / self.token_calibration) as u64
    }

    /// How far before the trigger a summary of a session that grows by `growth` a request starts, in the provider's tokens.
    /// Only as many whole requests ahead as the verbatim messages may take, and at least one: the newest step stands outside
    /// their room, so a summary followed by a single request fits whatever that request's size.
    fn lead_tokens(&self, growth: u64) -> u64 {
        let (planned, most) = self.tail();
        let growth = growth.max(1);
        let fitting = ((most / growth as f64) as u64).max(1) * growth;
        let written_ahead = PREP_WRITING_TOKENS.saturating_sub(self.overrun_tokens);
        ((planned * PREP_LEAD_SHARE) as u64).max(growth * PREP_LEAD_REQUESTS).max(written_ahead).min(fitting).min(PREP_MAX_LEAD_TOKENS)
    }
}

/// A held summary taken for the swap.
#[derive(Clone, Debug)]
pub struct PreparedSummary {
    pub text: String,
    pub summary_ms: f64,
    pub route: Option<SummaryRouteUsed>,
    /// Where the verbatim messages start: the request the summarized response answered ended just before it.
    pub anchor: usize,
}

/// What a finished background summary spent, for the run to record as a compaction's own usage.
#[derive(Debug)]
pub struct PrepBill {
    pub usage: Option<Usage>,
    pub input_excludes_cache: bool,
    pub summary_ms: Option<f64>,
    pub spends: Vec<SummarySpend>,
}

/// A settled response, as the decision to start a summary reads it.
pub struct PrepPoint<'a> {
    pub session: &'a str,
    /// The transcript the response answered: everything a summary forked now covers.
    pub messages: &'a [AgentMessage],
    pub provider: &'a str,
    pub model: &'a str,
    /// The prompt the provider just measured.
    pub prompt_tokens: u64,
    pub limits: PrepLimits,
    pub agent_owner: bool,
    /// `Ok` when the fork reads a warm cache of the session's own route in a mode that forks; else the skip reason.
    pub can_prepare: &'a (dyn Fn() -> Result<(), &'static str> + Sync),
    pub tail_tokens: &'a (dyn Fn(&[AgentMessage]) -> u64 + Sync),
}

/// The request at the trigger, as the swap reads it; for [`SummaryPrep::idle`], the conversation at rest.
pub struct SwapPoint<'a> {
    pub session: &'a str,
    pub messages: &'a [AgentMessage],
    pub provider: &'a str,
    pub model: &'a str,
    pub limits: PrepLimits,
    pub tail_tokens: &'a (dyn Fn(&[AgentMessage]) -> u64 + Sync),
}

/// What the summary covers: the conversation before the anchor (the leading system messages are rebuilt each turn and
/// take no part), on the route that wrote the cache it read. Any rewrite of those messages, in the run or by an undo, a
/// rewind or an edit outside it, changes the digest.
#[derive(Clone, PartialEq, Eq, Debug)]
struct PrepKey {
    /// Conversation messages before the anchor.
    covered: usize,
    digest: u64,
    provider: String,
    model: String,
}

fn leading_system(messages: &[AgentMessage]) -> usize {
    messages.iter().take_while(|m| m.role() == Role::System).count()
}

const PREFIX_SEED: u64 = 0xcbf29ce484222325;

fn role_label(role: Role) -> &'static str {
    match role {
        Role::System => "System",
        Role::User => "User",
        Role::Assistant => "Assistant",
        Role::Tool => "Tool",
        Role::Developer => "Developer",
    }
}

struct HashWriter<'a, H: Hasher>(&'a mut H);

impl<H: Hasher> Write for HashWriter<'_, H> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.write(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn mix64(mut x: u64) -> u64 {
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}

fn chain_digest(acc: u64, msg_hash: u64) -> u64 {
    mix64(acc.rotate_left(13) ^ mix64(msg_hash))
}

/// Zero-allocation streaming hash of one message's canonical content fields (role, text, tool calls, tool call id).
/// Wire and bookkeeping fields (routing, ids, cache marks) are left out, so the messages a run holds and the same
/// messages rebuilt from their rows at the next send digest alike.
fn message_digest(message: &AgentMessage) -> u64 {
    let mut hasher = std::hash::DefaultHasher::new();
    let mut field = |text: &str| {
        hasher.write(text.as_bytes());
        hasher.write_u8(0);
    };
    field(role_label(message.role()));
    match &message.message.content {
        Content::Text(text) => hasher.write(text.as_str().as_bytes()),
        Content::Parts(parts) => {
            let mut first = true;
            for part in parts {
                let piece = match part {
                    ContentPart::Text(text, _) if !text.is_empty() => text.as_str(),
                    ContentPart::Image(_) => "[Image]",
                    _ => continue,
                };
                if !first {
                    hasher.write(b"\n");
                }
                first = false;
                hasher.write(piece.as_bytes());
            }
        }
    }
    hasher.write_u8(0);
    for call in message.tool_calls() {
        hasher.write(call.id.as_bytes());
        hasher.write_u8(0);
        hasher.write(call.name.as_bytes());
        hasher.write_u8(0);
        let _ = serde_json::to_writer(HashWriter(&mut hasher), &call.arguments);
        hasher.write_u8(0);
    }
    hasher.write(message.tool_call_id().unwrap_or("").as_bytes());
    hasher.write_u8(0);
    hasher.write("\u{1}".as_bytes());
    hasher.write_u8(0);
    hasher.finish()
}

/// Fresh rolling prefix digest over `messages` without using any cache.
#[cfg(test)]
fn digest(messages: &[AgentMessage]) -> u64 {
    messages.iter().fold(PREFIX_SEED, |acc, message| chain_digest(acc, message_digest(message)))
}

fn json_exact_eq(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    match (a, b) {
        (serde_json::Value::Object(ma), serde_json::Value::Object(mb)) => {
            ma.len() == mb.len() && ma.iter().zip(mb.iter()).all(|((ka, va), (kb, vb))| ka == kb && json_exact_eq(va, vb))
        }
        (serde_json::Value::Array(aa), serde_json::Value::Array(ab)) => {
            aa.len() == ab.len() && aa.iter().zip(ab.iter()).all(|(va, vb)| json_exact_eq(va, vb))
        }
        (serde_json::Value::Number(na), serde_json::Value::Number(nb)) => {
            na == nb && na.as_f64().map(f64::to_bits) == nb.as_f64().map(f64::to_bits)
        }
        _ => a == b,
    }
}

fn calls_exact_eq(a: &[ToolCall], b: &[ToolCall]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.id == y.id && x.name == y.name && json_exact_eq(&x.arguments, &y.arguments))
}

struct CachedMessage {
    role: Role,
    text: Option<SharedText>,
    has_parts: bool,
    tool_call_id: Option<String>,
    tool_calls: Vec<ToolCall>,
    msg_hash: u64,
    prefix_digest: u64,
}

impl CachedMessage {
    fn from_message(message: &AgentMessage, msg_hash: u64, prefix_digest: u64) -> Self {
        let (text, has_parts) = match &message.message.content {
            Content::Text(shared) => (Some(shared.clone()), false),
            Content::Parts(_) => (None, true),
        };
        Self {
            role: message.role(),
            text,
            has_parts,
            tool_call_id: message.tool_call_id().map(str::to_owned),
            tool_calls: message.tool_calls().to_vec(),
            msg_hash,
            prefix_digest,
        }
    }

    /// Exact identity check that guarantees `message_digest(message) == self.msg_hash` without re-hashing
    /// large `SharedText` bodies (single pointer comparison when shared via `Arc`, exact byte check otherwise).
    fn matches(&self, message: &AgentMessage) -> bool {
        if self.has_parts || self.role != message.role() || self.tool_call_id.as_deref() != message.tool_call_id() {
            return false;
        }
        let Content::Text(shared) = &message.message.content else {
            return false;
        };
        let Some(cached_text) = &self.text else {
            return false;
        };
        if !shared.shares(cached_text) && shared.as_str() != cached_text.as_str() {
            return false;
        }
        calls_exact_eq(&self.tool_calls, message.tool_calls())
    }
}

/// Incremental per-message and rolling prefix hash cache, maintained outside [`State`]'s lock.
/// Always returns the exact same digest as [`digest`], even on in-place mutation, truncation, rewind,
/// or rebuild from stored rows.
#[derive(Default)]
struct PrefixCache {
    entries: Vec<CachedMessage>,
}

impl PrefixCache {
    fn clear(&mut self) {
        self.entries.clear();
    }

    fn digest_prefix(&mut self, messages: &[AgentMessage]) -> u64 {
        if messages.is_empty() {
            return PREFIX_SEED;
        }
        let mut acc = PREFIX_SEED;
        let mut diverged = false;
        let existing = self.entries.len().min(messages.len());
        for (i, message) in messages.iter().take(existing).enumerate() {
            if !diverged && self.entries[i].matches(message) {
                acc = self.entries[i].prefix_digest;
                continue;
            }
            let msg_hash = message_digest(message);
            if !diverged && msg_hash == self.entries[i].msg_hash {
                acc = self.entries[i].prefix_digest;
                continue;
            }
            diverged = true;
            acc = chain_digest(acc, msg_hash);
            self.entries[i] = CachedMessage::from_message(message, msg_hash, acc);
        }
        if diverged {
            // Suffix entries beyond `messages.len()` were chained from an older prefix and are no longer valid.
            self.entries.truncate(messages.len());
        }
        if messages.len() > existing {
            self.entries.reserve(messages.len() - existing);
            for message in &messages[existing..] {
                let msg_hash = message_digest(message);
                acc = chain_digest(acc, msg_hash);
                self.entries.push(CachedMessage::from_message(message, msg_hash, acc));
            }
        }
        acc
    }
}

/// Whether the messages from `anchor` on answer a tool call made before it: the swap would split the pair.
fn splits_tool_pair(messages: &[AgentMessage], anchor: usize) -> bool {
    let (head, tail) = messages.split_at(anchor.min(messages.len()));
    let mut tail_ids: Vec<&str> = tail.iter().filter_map(AgentMessage::tool_call_id).collect();
    if tail_ids.is_empty() {
        return false;
    }
    if tail_ids.len() <= 8 {
        head.iter().rev().any(|m| m.tool_calls().iter().any(|call| tail_ids.contains(&call.id.as_str())))
    } else {
        let wanted: std::collections::HashSet<&str> = tail_ids.drain(..).collect();
        head.iter().rev().any(|m| m.tool_calls().iter().any(|call| wanted.contains(call.id.as_str())))
    }
}

type Outcome = Arc<Mutex<Option<Result<Handoff, CompactError>>>>;

/// A stopped job's `done`: its sender is the job's [`SummaryLease`], so the wait for it ends once the job's task and every
/// task its summary request spawned have.
type Stopped = tokio::sync::watch::Receiver<bool>;

/// Returns once the tasks of the jobs that were stopped while being written have ended, with every request task they
/// spawned: their summary requests were dropped with them.
async fn all_ended(stopped: Vec<Stopped>) {
    for mut done in stopped {
        let _ = done.wait_for(|done| *done).await;
    }
}

/// Shared state backing [`SummaryLease`]: releases the session's exclusive summary permit and signals
/// `done = true` only when the VERY LAST clone (including any spawned [`crate::one_shot::on_own_task`]
/// provider request) has been dropped.
struct LeaseInner {
    done: tokio::sync::watch::Sender<bool>,
    permit: Option<tokio::sync::OwnedMutexGuard<()>>,
    request_gate: Arc<tokio::sync::Mutex<()>>,
}

impl Drop for LeaseInner {
    fn drop(&mut self) {
        self.permit.take();
        let _ = self.done.send(true);
    }
}

/// A summary job's lease, held by the job's task and by every task its summary request spawns
/// ([`crate::one_shot::on_own_task`]): the per-session summary permit stays held and `done` stays false
/// until the last spawned provider task has dropped its work, and `request_gate` serializes sequential
/// provider calls within the same pass (such as warm-fork timeout fallback to isolated).
#[derive(Clone)]
pub(crate) struct SummaryLease(Arc<LeaseInner>);

tokio::task_local! {
    static LEASE: SummaryLease;
}

impl SummaryLease {
    /// The lease of the summary this task writes for, if any.
    pub(crate) fn current() -> Option<Self> {
        LEASE.try_with(Clone::clone).ok()
    }

    /// Runs `work` under `lease`, acquiring its per-pass `request_gate` so a timed-out/aborted provider
    /// task must finish dropping before the next route in the same pass begins its provider call.
    pub(crate) async fn held<F: std::future::Future>(lease: Option<Self>, work: F) -> F::Output {
        match lease {
            Some(lease) => {
                let _call_guard = lease.0.request_gate.clone().lock_owned().await;
                LEASE.scope(lease, work).await
            }
            None => work.await,
        }
    }
}

/// The background summary of `messages` by `writer`, the compactor pinned to the request settled when it was decided on
/// ([`crate::env::Compactor::pin_summary`]). No writer, or no warm fork left to it, writes nothing and is no failure.
pub async fn written_by(
    writer: Option<Arc<dyn crate::env::Compactor>>,
    messages: Vec<AgentMessage>,
    budget_tokens: u64,
    spent: Arc<SummarySpendLog>,
) -> Result<Handoff, CompactError> {
    let Some(writer) = writer else { return Err(CompactError::Aborted) };
    writer.prepare_summary(&messages, budget_tokens, Some(&spent)).await.unwrap_or(Err(CompactError::Aborted))
}

struct Job {
    generation: u64,
    key: PrepKey,
    /// Started again from a newer anchor because the messages after the first outgrew their share.
    reprepared: bool,
    /// Written while the session sat idle, for its auto-clear.
    idle: bool,
    /// It stands for the idle session's summary: written as one, or held for the trigger when that one was due.
    resting: bool,
    /// Its session unloaded while at rest: the summary waits for the session's next load ([`SummaryPrep::unload`]).
    kept: bool,
    outcome: Outcome,
    done: tokio::sync::watch::Receiver<bool>,
    task: tokio::task::AbortHandle,
    ready: Option<Handoff>,
}

#[derive(Default)]
struct State {
    next_generation: u64,
    /// Bumped when the session's summaries end (cancel, close, stop_all, unload): a [`SummaryPrep::settled`] or
    /// [`SummaryPrep::idle`] pass begun before does nothing more.
    cancel_epoch: u64,
    /// Bumped where no summary may start for the trigger: a settled pass begun before starts none, but still lets go of a
    /// held one that no longer fits.
    trigger_epoch: u64,
    /// Bumped when the rest is over: an idle pass begun before does nothing more.
    idle_epoch: u64,
    job: Option<Job>,
    /// Jobs stopped while being written whose tasks may not have ended yet.
    stopping: Vec<Stopped>,
    failures: u32,
    growth: VecDeque<u64>,
    last_prompt: Option<u64>,
}
/// Where a closed session's summary spend goes: the usage ledger, as its runs' summary spend does.
pub type SpendRecorder = Box<dyn Fn(Vec<SummarySpend>) + Send + Sync>;

/// What ended jobs spent: held for the session's next run to bill, or, once the session closed, handed to its recorder
/// as each job ends.
#[derive(Default)]
struct BillSink {
    pending: Mutex<(Vec<PrepBill>, Option<SpendRecorder>)>,
}

impl BillSink {
    fn push(&self, bill: PrepBill) {
        let mut pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        match &pending.1 {
            Some(record) => record(bill.spends),
            None => pending.0.push(bill),
        }
    }

    fn take(&self) -> Vec<PrepBill> {
        std::mem::take(&mut self.pending.lock().unwrap_or_else(PoisonError::into_inner).0)
    }

    fn is_empty(&self) -> bool {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner).0.is_empty()
    }

    fn closed(&self) -> bool {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner).1.is_some()
    }

    /// The session closed: what waits is recorded now, and what a job still ending spends is recorded when it ends.
    fn close(&self, record: SpendRecorder) {
        let mut pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        for bill in std::mem::take(&mut pending.0) {
            record(bill.spends);
        }
        pending.1 = Some(record);
    }

    /// The session is loaded and writes summaries again: its runs bill them.
    fn reopen(&self) {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner).1 = None;
    }
}

type Bills = Arc<BillSink>;

/// One session's background summary: at most one in flight or held, the session's prompt growth, and its failures.
#[derive(Default)]
pub struct SummaryPrep {
    state: Mutex<State>,
    prefix_cache: Mutex<PrefixCache>,
    bills: Bills,
    summary_permit: Arc<tokio::sync::Mutex<()>>,
}

fn trace(session: &str, event: &str, reason: &str) {
    mixdog_rt::turn_trace!("[compact] prep session={} event={} reason={}", if session.is_empty() { "none" } else { session }, event, reason);
}

fn bill_of(handoff: Option<&Handoff>, spent: &SummarySpendLog) -> PrepBill {
    let mut spends = spent.take();
    if spends.is_empty()
        && let Some(handoff) = handoff
        && let Some(usage) = &handoff.usage
    {
        spends.push(SummarySpend {
            usage: usage.clone(),
            input_excludes_cache: handoff.input_excludes_cache,
            route: handoff.route.clone(),
            fast: false,
            effort: None,
            response_model: None,
            cache_strategy: None,
            duration_ms: Some(handoff.summary_ms),
        });
    }
    // A summary that never came back still spent what its requests reported: those requests are the usage.
    let reported = || spends.iter().fold(None, |total, spend| Some(crate::run::add_usage(total, &spend.usage)));
    PrepBill {
        usage: handoff.and_then(|h| h.usage.clone()).or_else(reported),
        input_excludes_cache: handoff.map_or_else(|| spends.first().is_some_and(|spend| spend.input_excludes_cache), |h| h.input_excludes_cache),
        summary_ms: handoff.map(|h| h.summary_ms),
        spends,
    }
}

/// Bills a job once its task has ended, however it ended (returned, or aborted and dropped): what the summary reported
/// when it came back, else what its answered requests reported. A job that reported nothing bills nothing.
struct BillOnEnd {
    spent: Arc<SummarySpendLog>,
    bills: Bills,
    written: Option<PrepBill>,
}

impl Drop for BillOnEnd {
    fn drop(&mut self) {
        let bill = self.written.take().unwrap_or_else(|| bill_of(None, &self.spent));
        if bill.usage.is_some() || !bill.spends.is_empty() {
            self.bills.push(bill);
        }
    }
}

impl State {
    fn trigger_epochs(&self) -> (u64, u64) {
        (self.cancel_epoch, self.trigger_epoch)
    }

    fn idle_epochs(&self) -> (u64, u64) {
        (self.cancel_epoch, self.idle_epoch)
    }

    /// Takes in a finished job's outcome: a summary is held, a failure counted. A summary written clears the count: only
    /// failures in a row stop the session's summaries.
    fn poll(&mut self, session: &str) {
        let Some(job) = self.job.as_mut() else { return };
        if job.ready.is_some() || !*job.done.borrow() {
            return;
        }
        let outcome = job.outcome.lock().unwrap_or_else(PoisonError::into_inner).take();
        match outcome {
            Some(Ok(handoff)) => {
                self.failures = 0;
                job.ready = Some(handoff);
            }
            Some(Err(CompactError::Aborted)) | None => self.job = None,
            Some(Err(error)) => {
                self.failures += 1;
                trace(session, "failed", &format!("{error:?}"));
                self.job = None;
            }
        }
    }

    /// Lets go of the job; one in flight is stopped, bills what it spent once its task has ended, and is kept among the
    /// stopped jobs nothing may run beside until it has ended ([`Self::ending`]).
    fn discard(&mut self, session: &str, reason: &str) {
        self.poll(session);
        let Some(job) = self.job.take() else { return };
        job.task.abort();
        trace(session, "discarded", reason);
        // After the poll a job not ready is still being written.
        if job.ready.is_none() {
            self.stopping.push(job.done);
        }
    }

    /// The ends of the stopped jobs still ending, to wait for before any other summary request ([`all_ended`]).
    fn ending(&mut self) -> Vec<Stopped> {
        self.stopping.retain(|done| !*done.borrow() && done.has_changed().is_ok());
        self.stopping.clone()
    }

    #[allow(clippy::too_many_arguments, reason = "the job's own facts and where it bills")]
    fn start(
        &mut self,
        session: &str,
        key: PrepKey,
        reprepared: bool,
        idle: bool,
        bills: Bills,
        summary_permit: Arc<tokio::sync::Mutex<()>>,
        start: impl FnOnce(Arc<SummarySpendLog>) -> BoxFuture<'static, Result<Handoff, CompactError>>,
    ) {
        let previous = self.ending();
        bills.reopen();
        let spent = Arc::new(SummarySpendLog::default());
        let outcome: Outcome = Arc::default();
        let (done_tx, done) = tokio::sync::watch::channel(false);
        let written = start(spent.clone());
        let held = outcome.clone();
        // Made before the task, so a task aborted before its first poll still bills when its future is dropped.
        let ended = BillOnEnd { spent, bills, written: None };
        let task = tokio::spawn(async move {
            let mut ended = ended;
            // A job stopped before this one writes nothing beside it: wait for prior stopped tasks and then hold the
            // session's exclusive summary permit until the last spawned provider task drops its cloned lease.
            all_ended(previous).await;
            let permit = summary_permit.lock_owned().await;
            let lease = SummaryLease(Arc::new(LeaseInner { done: done_tx, permit: Some(permit), request_gate: Arc::new(tokio::sync::Mutex::new(())) }));
            let result = LEASE.scope(lease.clone(), written).await;
            ended.written = Some(bill_of(result.as_ref().ok(), &ended.spent));
            *held.lock().unwrap_or_else(PoisonError::into_inner) = Some(result);
            drop(ended);
            drop(lease);
        })
        .abort_handle();
        self.next_generation = self.next_generation.wrapping_add(1);
        let generation = self.next_generation;
        self.job = Some(Job { generation, key, reprepared, idle, resting: idle, kept: false, outcome, done, task, ready: None });
        trace(
            session,
            "started",
            if idle {
                "idle_before_expiry"
            } else if reprepared {
                "tail_outgrown"
            } else {
                "lead"
            },
        );
    }

    fn growth_tokens(&self, agent_owner: bool) -> u64 {
        if self.growth.is_empty() {
            return if agent_owner { DEFAULT_AGENT_GROWTH_TOKENS } else { DEFAULT_LEAD_GROWTH_TOKENS };
        }
        self.growth.iter().sum::<u64>() / self.growth.len() as u64
    }

    fn observe(&mut self, prompt: u64) {
        if let Some(previous) = self.last_prompt
            && prompt > previous
        {
            if self.growth.len() == GROWTH_SAMPLES {
                self.growth.pop_front();
            }
            self.growth.push_back(prompt - previous);
        }
        self.last_prompt = Some(prompt);
    }
}

impl SummaryPrep {
    pub fn new() -> Self {
        Self::default()
    }

    /// Runs `work` while holding this session's exclusive summary permit and keeps the permit held until every
    /// spawned [`crate::one_shot::on_own_task`] provider request drops its cloned [`SummaryLease`].
    pub async fn run_exclusive<F: std::future::Future>(&self, work: F) -> F::Output {
        let permit = self.summary_permit.clone().lock_owned().await;
        let (done_tx, _done_rx) = tokio::sync::watch::channel(false);
        let lease = SummaryLease(Arc::new(LeaseInner { done: done_tx, permit: Some(permit), request_gate: Arc::new(tokio::sync::Mutex::new(())) }));
        LEASE.scope(lease, work).await
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn clear_cache(&self) {
        self.prefix_cache.lock().unwrap_or_else(PoisonError::into_inner).clear();
    }

    /// Ends a pass that starts and takes nothing: no digest is left cached where no summary is held to need it.
    fn abandon(&self, state: std::sync::MutexGuard<'_, State>) -> bool {
        let held = state.job.is_some();
        drop(state);
        if !held {
            self.clear_cache();
        }
        false
    }

    /// Computes or verifies the rolling prefix digest of `messages` outside [`Self::state`]'s lock.
    fn digest_prefix(&self, messages: &[AgentMessage]) -> u64 {
        self.prefix_cache.lock().unwrap_or_else(PoisonError::into_inner).digest_prefix(messages)
    }

    fn key_of(&self, messages: &[AgentMessage], provider: &str, model: &str) -> PrepKey {
        let leading = leading_system(messages);
        PrepKey {
            covered: messages.len() - leading,
            digest: self.digest_prefix(&messages[leading..]),
            provider: provider.to_owned(),
            model: model.to_owned(),
        }
    }

    fn anchor_in(&self, key: &PrepKey, messages: &[AgentMessage], provider: &str, model: &str) -> Result<usize, &'static str> {
        if key.provider != provider || key.model != model {
            return Err("swap_unsupported");
        }
        let leading = leading_system(messages);
        let anchor = leading + key.covered;
        if anchor > messages.len() || self.digest_prefix(&messages[leading..anchor]) != key.digest {
            return Err("prefix_changed");
        }
        Ok(anchor)
    }

    fn check_fitting(&self, key: &PrepKey, point: &SwapPoint<'_>) -> Result<usize, &'static str> {
        let anchor = self.anchor_in(key, point.messages, point.provider, point.model)?;
        if (point.tail_tokens)(&point.messages[anchor..]) > point.limits.tail_tokens() {
            return Err("tail_outgrown");
        }
        if splits_tool_pair(point.messages, anchor) {
            return Err("splits_tool_pair");
        }
        Ok(anchor)
    }

    /// Right after a settled response: records the growth, takes in a finished summary, discards a held one the
    /// conversation no longer matches, and starts one when the room left to the trigger is within the lead. A summary held for
    /// the trigger whose verbatim messages outgrew their share is written once more from this newer anchor; one written for a
    /// rest is only let go. `start` writes the summary of `point.messages` into the log it is given. `true` when a summary
    /// started.
    pub fn settled(&self, point: &PrepPoint<'_>, start: impl FnOnce(Arc<SummarySpendLog>) -> BoxFuture<'static, Result<Handoff, CompactError>>) -> bool {
        let mut observed = false;
        let mut reprepared = false;
        let entered = self.state().trigger_epochs();
        loop {
            let snapshot = {
                let mut state = self.state();
                if state.cancel_epoch != entered.0 {
                    return self.abandon(state);
                }
                state.poll(point.session);
                if !observed {
                    state.observe(point.prompt_tokens);
                    observed = true;
                }
                match &state.job {
                    Some(job) => Ok((job.generation, job.key.clone(), job.ready.is_some())),
                    None => {
                        if state.failures >= PREP_MAX_FAILURES || state.trigger_epochs() != entered {
                            return self.abandon(state);
                        }
                        let room = point.limits.trigger_tokens.saturating_sub(point.prompt_tokens);
                        let lead = point.limits.lead_tokens(state.growth_tokens(point.agent_owner));
                        if !reprepared && (room == 0 || room > lead) {
                            return self.abandon(state);
                        }
                        Err(state.next_generation)
                    }
                }
            };
            match snapshot {
                Ok((generation, key, was_ready)) => {
                    let anchor = self.anchor_in(&key, point.messages, point.provider, point.model);
                    let tail_outgrown = if was_ready {
                        anchor.ok().map(|a| (point.tail_tokens)(&point.messages[a..]) > point.limits.tail_tokens())
                    } else {
                        None
                    };
                    let mut state = self.state();
                    state.poll(point.session);
                    if state.cancel_epoch != entered.0 {
                        return self.abandon(state);
                    }
                    let Some(job) = state.job.as_ref() else {
                        continue;
                    };
                    if job.generation != generation {
                        continue;
                    }
                    match anchor {
                        Err(reason) => {
                            state.discard(point.session, reason);
                        }
                        Ok(_) => {
                            if job.ready.is_some() && !was_ready {
                                // Job finished while unlocked; loop once to measure `tail_tokens` outside the lock.
                                continue;
                            }
                            let outgrown = job.ready.is_some() && tail_outgrown.unwrap_or(false);
                            if !outgrown || job.reprepared {
                                return false;
                            }
                            reprepared = !job.idle;
                            state.discard(point.session, "tail_outgrown");
                        }
                    }
                }
                Err(gen_marker) => {
                    if let Err(reason) = (point.can_prepare)() {
                        trace(point.session, "skipped", reason);
                        return self.abandon(self.state());
                    }
                    // Bail before hashing if an external invalidation arrived during `can_prepare()`.
                    if self.state().trigger_epochs() != entered {
                        return self.abandon(self.state());
                    }
                    let key = self.key_of(point.messages, point.provider, point.model);
                    let mut state = self.state();
                    state.poll(point.session);
                    if state.trigger_epochs() != entered {
                        return self.abandon(state);
                    }
                    if state.job.is_some() || state.next_generation != gen_marker {
                        continue;
                    }
                    if state.failures >= PREP_MAX_FAILURES {
                        return self.abandon(state);
                    }
                    state.start(point.session, key, reprepared, false, self.bills.clone(), self.summary_permit.clone(), start);
                    return true;
                }
            }
        }
    }

    /// The session sits idle and its cache is about to expire: the summary of its whole conversation is written on the
    /// still-warm cache and held for the idle auto-clear to swap in at the next send. One already written or held that still
    /// fits there stands for it, and nothing starts; nor does it after the failure cap, or when `can_prepare` gives a skip
    /// reason. `still_idle` is asked under the lock a turn start's [`Self::drop_idle`] takes: a turn that began first gets
    /// no fork. `true` when a summary started.
    pub fn idle(
        &self,
        point: &SwapPoint<'_>,
        can_prepare: Result<(), &'static str>,
        still_idle: &dyn Fn() -> bool,
        start: impl FnOnce(Arc<SummarySpendLog>) -> BoxFuture<'static, Result<Handoff, CompactError>>,
    ) -> bool {
        let entered = self.state().idle_epochs();
        loop {
            let snapshot = {
                let mut state = self.state();
                if state.idle_epochs() != entered {
                    return self.abandon(state);
                }
                state.poll(point.session);
                if !still_idle() {
                    return self.abandon(state);
                }
                match &state.job {
                    Some(job) => Ok((job.generation, job.key.clone())),
                    None => {
                        if state.failures >= PREP_MAX_FAILURES {
                            return self.abandon(state);
                        }
                        if let Err(reason) = can_prepare {
                            trace(point.session, "skipped", reason);
                            return self.abandon(state);
                        }
                        Err(state.next_generation)
                    }
                }
            };
            match snapshot {
                Ok((generation, key)) => {
                    let checked = self.check_fitting(&key, point);
                    let mut state = self.state();
                    state.poll(point.session);
                    if state.idle_epochs() != entered {
                        return self.abandon(state);
                    }
                    if !still_idle() {
                        return self.abandon(state);
                    }
                    if state.job.as_ref().is_none_or(|job| job.generation != generation) {
                        continue;
                    }
                    match checked {
                        Ok(_) => {
                            if let Some(job) = state.job.as_mut() {
                                job.resting = true;
                            }
                            return false;
                        }
                        Err(reason) => {
                            state.discard(point.session, reason);
                        }
                    }
                }
                Err(gen_marker) => {
                    let key = self.key_of(point.messages, point.provider, point.model);
                    let mut state = self.state();
                    state.poll(point.session);
                    if state.idle_epochs() != entered {
                        return self.abandon(state);
                    }
                    if !still_idle() {
                        return self.abandon(state);
                    }
                    if state.job.is_some() || state.next_generation != gen_marker {
                        continue;
                    }
                    if state.failures >= PREP_MAX_FAILURES {
                        return self.abandon(state);
                    }
                    state.start(point.session, key, false, true, self.bills.clone(), self.summary_permit.clone(), start);
                    return true;
                }
            }
        }
    }

    /// The rest is over, or no summary is to be held for it any more: one written for the idle auto-clear is let go, as is
    /// one an unload kept for it. Any other started for the trigger stays, and stands for no rest.
    pub fn drop_idle(&self, session: &str) {
        let cleared = {
            let mut state = self.state();
            state.idle_epoch = state.idle_epoch.wrapping_add(1);
            if state.job.as_ref().is_some_and(|job| job.idle || job.kept) {
                state.discard(session, "returned");
                true
            } else {
                if let Some(job) = state.job.as_mut() {
                    job.resting = false;
                }
                false
            }
        };
        if cleared {
            self.clear_cache();
        }
    }
    /// Whether a request of `pressure` tokens may leave past the trigger: its summary is still being written, would be swapped
    /// in as the conversation stands, and the session has room left to run on in.
    pub fn runs_on(&self, point: &SwapPoint<'_>, pressure: u64) -> bool {
        if pressure >= point.limits.trigger_tokens.saturating_add(point.limits.overrun_tokens) {
            return false;
        }
        loop {
            let snapshot = {
                let mut state = self.state();
                state.poll(point.session);
                state.job.as_ref().map(|job| (job.generation, job.key.clone()))
            };
            let Some((generation, key)) = snapshot else {
                return self.abandon(self.state());
            };
            let checked = self.check_fitting(&key, point);
            let mut state = self.state();
            state.poll(point.session);
            if state.job.as_ref().is_none_or(|job| job.generation != generation) {
                continue;
            }
            return match checked {
                Ok(_) => state.job.as_ref().is_some_and(|job| job.ready.is_none()),
                Err(reason) => {
                    state.discard(point.session, reason);
                    self.abandon(state)
                }
            };
        }
    }

    /// The held summary for the request at the trigger, waiting for one still being written (it started before any the
    /// blocking pass could start now) only when it would fit. `None`, with the summary discarded, when the conversation it
    /// covers changed, the route is another, the verbatim messages outgrew their share or would split a tool call from its
    /// result. No summary is being written when this returns, so the blocking pass that follows never runs beside one: one
    /// started during the wait is let go too. A summary held while the cache expired is still taken: it needs no cache.
    pub async fn take(&self, point: &SwapPoint<'_>) -> Option<PreparedSummary> {
        let (waiting, ending) = loop {
            let snapshot = {
                let mut state = self.state();
                state.poll(point.session);
                match &state.job {
                    Some(job) => Some((job.generation, job.key.clone())),
                    None => break (None, state.ending()),
                }
            };
            let Some((generation, key)) = snapshot else { unreachable!() };
            let checked = self.check_fitting(&key, point);
            let mut state = self.state();
            state.poll(point.session);
            if state.job.as_ref().is_none_or(|job| job.generation != generation) {
                continue;
            }
            let waiting = match checked {
                Ok(_) => state.job.as_ref().and_then(|job| job.ready.is_none().then(|| job.done.clone())),
                Err(reason) => {
                    state.discard(point.session, reason);
                    None
                }
            };
            break (waiting, state.ending());
        };
        all_ended(ending).await;
        if let Some(mut done) = waiting {
            let _ = done.wait_for(|done| *done).await;
        }
        let (taken, ending) = loop {
            let snapshot = {
                let mut state = self.state();
                state.poll(point.session);
                match &state.job {
                    Some(job) => Some((job.generation, job.key.clone())),
                    None => break (None, state.ending()),
                }
            };
            let Some((generation, key)) = snapshot else { unreachable!() };
            let checked = self.check_fitting(&key, point);
            let ending = {
                let mut state = self.state();
                state.poll(point.session);
                if state.job.as_ref().is_none_or(|job| job.generation != generation) {
                    continue;
                }
                match checked {
                    Ok(anchor) => {
                        let held = state.job.take_if(|job| job.ready.is_some()).and_then(|job| job.ready);
                        if let Some(handoff) = held {
                            break (Some((anchor, handoff)), state.ending());
                        }
                        state.discard(point.session, "started_during_swap");
                    }
                    Err(reason) => state.discard(point.session, reason),
                }
                state.ending()
            };
            all_ended(ending).await;
        };
        all_ended(ending).await;
        let Some((anchor, handoff)) = taken else {
            self.abandon(self.state());
            return None;
        };
        self.clear_cache();
        trace(point.session, "swapped", "trigger");
        Some(PreparedSummary { text: handoff.text, summary_ms: handoff.summary_ms, route: handoff.route, anchor })
    }

    /// A blocking pass that writes its own summary is about to: a background summary still being written is stopped, and
    /// this returns once it and every job stopped before it have ended, so the session never has two summary requests in
    /// flight. A held one stays.
    pub async fn stop_writing(&self, session: &str, reason: &str) {
        let ending = {
            let mut state = self.state();
            state.trigger_epoch = state.trigger_epoch.wrapping_add(1);
            state.idle_epoch = state.idle_epoch.wrapping_add(1);
            state.poll(session);
            if state.job.as_ref().is_some_and(|job| job.ready.is_none()) {
                state.discard(session, reason);
            }
            let ending = state.ending();
            self.abandon(state);
            ending
        };
        all_ended(ending).await;
    }

    /// A blocking pass that may not use any summary written here is about to write its own: the job, held or being
    /// written, is let go, and this returns once every job stopped while being written has ended.
    pub async fn stop_all(&self, session: &str, reason: &str) {
        let ending = {
            let mut state = self.state();
            state.cancel_epoch = state.cancel_epoch.wrapping_add(1);
            state.discard(session, reason);
            state.ending()
        };
        self.clear_cache();
        all_ended(ending).await;
    }

    /// What finished summaries spent since the last call.
    pub fn bills(&self, session: &str) -> Vec<PrepBill> {
        self.state().poll(session);
        self.bills.take()
    }

    /// The session unloads while it rests: the summary that stands for its idle auto-clear, or is still being written,
    /// outlives the unload for the next message to swap in; any other is stopped.
    pub fn unload(&self, session: &str) {
        let cleared = {
            let mut state = self.state();
            state.poll(session);
            match state.job.as_mut().filter(|job| job.resting) {
                Some(job) => {
                    job.kept = true;
                    false
                }
                None => {
                    state.cancel_epoch = state.cancel_epoch.wrapping_add(1);
                    state.discard(session, "closed");
                    true
                }
            }
        };
        if cleared {
            self.clear_cache();
        }
    }

    /// The session closed or was deleted: its summary is stopped, and what its jobs spent, now or as a stopped one ends,
    /// goes to `record` instead of waiting for a run that may never come. `true` when a summary [`Self::unload`] kept is
    /// still held.
    pub fn close(&self, session: &str, record: SpendRecorder) -> bool {
        let kept = {
            let mut state = self.state();
            state.cancel_epoch = state.cancel_epoch.wrapping_add(1);
            state.poll(session);
            let kept = state.job.as_ref().is_some_and(|job| job.kept);
            if !kept {
                state.discard(session, "closed");
            }
            kept
        };
        if !kept {
            self.clear_cache();
        }
        self.bills.close(record);
        kept
    }

    /// The session closed, its transcript was rewritten (undo, rewind, compaction) or its route moved: any summary in
    /// flight is stopped and any held one let go.
    pub fn cancel(&self, session: &str, reason: &str) {
        {
            let mut state = self.state();
            state.cancel_epoch = state.cancel_epoch.wrapping_add(1);
            state.discard(session, reason);
        }
        self.clear_cache();
    }

    /// Summaries ahead of the trigger are switched off: any held or being written is let go, except one that stands for the
    /// session's rest, which has a switch of its own.
    pub fn cancel_for_trigger(&self, session: &str, reason: &str) {
        let cleared = {
            let mut state = self.state();
            state.trigger_epoch = state.trigger_epoch.wrapping_add(1);
            if state.job.as_ref().is_some_and(|job| !job.resting) {
                state.discard(session, reason);
                true
            } else {
                false
            }
        };
        if cleared {
            self.clear_cache();
        }
    }
    /// A summary is being written or held.
    pub fn holds(&self) -> bool {
        self.state().job.is_some()
    }

    /// The session closed and no summary started since: its spend goes to the recorder it closed with.
    pub fn closed(&self) -> bool {
        self.bills.closed()
    }

    /// Spend no run has billed yet: the session keeps it for its next run.
    pub fn unbilled(&self) -> bool {
        !self.bills.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conversation(turns: usize) -> Vec<AgentMessage> {
        use mixdog_core_api::domain::provider::{Content, Message};
        let mut messages = vec![AgentMessage::new(Message::new(Role::System, Content::Text("rules".to_owned().into())))];
        for i in 0..turns {
            messages.push(AgentMessage::user(format!("q{i}")));
            messages.push(AgentMessage::assistant(format!("a{i}"), Vec::new()));
        }
        messages
    }

    fn handoff(text: &str) -> Handoff {
        Handoff {
            text: text.into(),
            usage: Some(Usage { input_tokens: 10, output_tokens: 5, ..Usage::default() }),
            input_excludes_cache: false,
            summary_ms: 7.0,
            route: None,
        }
    }

    const LIMITS: PrepLimits =
        PrepLimits { trigger_tokens: 170_000, budget_tokens: 25_000, verbatim_tokens: 25_000, overrun_tokens: 10_000, token_calibration: 1.0 };

    fn point<'a>(
        messages: &'a [AgentMessage],
        prompt: u64,
        can: &'a (dyn Fn() -> Result<(), &'static str> + Sync),
        tail: &'a (dyn Fn(&[AgentMessage]) -> u64 + Sync),
    ) -> PrepPoint<'a> {
        PrepPoint {
            session: "s",
            messages,
            provider: "p",
            model: "m",
            prompt_tokens: prompt,
            limits: LIMITS,
            agent_owner: false,
            can_prepare: can,
            tail_tokens: tail,
        }
    }

    fn swap<'a>(messages: &'a [AgentMessage], provider: &'a str, tail: &'a (dyn Fn(&[AgentMessage]) -> u64 + Sync)) -> SwapPoint<'a> {
        SwapPoint { session: "s", messages, provider, model: "m", limits: LIMITS, tail_tokens: tail }
    }

    fn written(text: &'static str) -> impl FnOnce(Arc<SummarySpendLog>) -> BoxFuture<'static, Result<Handoff, CompactError>> {
        move |_| Box::pin(async move { Ok(handoff(text)) })
    }

    const WARM: &(dyn Fn() -> Result<(), &'static str> + Sync) = &|| Ok(());
    const SMALL: &(dyn Fn(&[AgentMessage]) -> u64 + Sync) = &|m: &[AgentMessage]| m.len() as u64 * 100;

    /// Only a summary request that failed counts toward the cap, and a summary written clears the count: no fork left to
    /// write one is no failure, and failures apart from each other never stop the session's summaries.
    #[tokio::test]
    async fn only_failures_in_a_row_stop_the_summaries() {
        let messages = conversation(3);
        let failing = || -> BoxFuture<'static, Result<Handoff, CompactError>> { Box::pin(async { Err(CompactError::Failed("no".into())) }) };
        let prep = SummaryPrep::new();
        for _ in 0..3 {
            assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), |spent| Box::pin(written_by(None, Vec::new(), 1, spent))));
            prep.take(&swap(&messages, "p", SMALL)).await;
        }
        for outcome in [false, true, false] {
            let start = move |_: Arc<SummarySpendLog>| -> BoxFuture<'static, Result<Handoff, CompactError>> {
                if outcome { Box::pin(async { Ok(handoff("ok")) }) } else { failing() }
            };
            assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), start));
            prep.take(&swap(&messages, "p", SMALL)).await;
        }
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("s")), "one failure since the last summary");
    }

    /// Whatever ends a summary, its spend reaches the bills with its usage: one finished but let go before anyone took it
    /// in, and one stopped in flight for the requests it got answers to.
    #[tokio::test]
    async fn every_summary_spend_is_billed_however_it_ends() {
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        while !prep.state().job.as_ref().is_some_and(|job| *job.done.borrow()) {
            tokio::task::yield_now().await;
        }
        prep.cancel("s", "closed");
        let finished = prep.bills("s");
        assert_eq!(finished.len(), 1);
        assert_eq!(finished[0].usage.as_ref().map(|usage| usage.output_tokens), Some(5), "the finished summary's usage");

        let answered = Usage { input_tokens: 40, output_tokens: 3, ..Usage::default() };
        let spend = SummarySpend {
            usage: answered.clone(),
            input_excludes_cache: false,
            route: None,
            fast: false,
            effort: None,
            response_model: None,
            cache_strategy: None,
            duration_ms: None,
        };
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), move |spent| {
            spent.push(spend);
            Box::pin(futures::future::pending())
        }));
        prep.cancel("s", "closed");
        // Billed once the stopped task has ended, not read while it may still be writing.
        while !prep.unbilled() {
            tokio::task::yield_now().await;
        }
        let stopped = prep.bills("s");
        assert_eq!(stopped.len(), 1);
        assert_eq!(stopped[0].usage, Some(answered), "what the answered request reported");
        assert!(!prep.unbilled());
    }

    /// A closed session's spend is recorded at the close, and a summary stopped there is recorded once its task ends: none
    /// waits for a next run.
    #[tokio::test]
    async fn a_closed_sessions_summary_spend_is_recorded_at_the_close() {
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        while !prep.unbilled() {
            tokio::task::yield_now().await;
        }
        let answered = Usage { input_tokens: 40, output_tokens: 3, ..Usage::default() };
        let spend = SummarySpend {
            usage: answered.clone(),
            input_excludes_cache: false,
            route: None,
            fast: false,
            effort: None,
            response_model: None,
            cache_strategy: None,
            duration_ms: None,
        };
        prep.take(&swap(&messages, "p", SMALL)).await.expect("held");
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), move |spent| {
            spent.push(spend);
            Box::pin(futures::future::pending())
        }));
        let recorded: Arc<Mutex<Vec<Usage>>> = Arc::default();
        let into = recorded.clone();
        prep.close("s", Box::new(move |spends| into.lock().unwrap().extend(spends.into_iter().map(|spend| spend.usage))));
        assert_eq!(recorded.lock().unwrap().len(), 1, "the written summary's spend, at the close");
        while recorded.lock().unwrap().len() < 2 {
            tokio::task::yield_now().await;
        }
        assert_eq!(recorded.lock().unwrap()[1], answered, "the stopped summary's, once its task ended");
        assert!(!prep.unbilled() && prep.bills("s").is_empty(), "nothing left for a next run");
    }

    /// A summary written over the messages a run holds is swapped in over the same messages rebuilt from their stored rows,
    /// as the auto-clear at the next send reads them.
    #[tokio::test]
    async fn a_summary_written_in_a_run_swaps_in_over_the_rows_rebuilt_at_the_next_send() {
        use crate::message::ToolKind;
        use crate::message_row::{message_of, row_of};
        use mixdog_core_api::domain::provider::ToolCall;
        let call = ToolCall { id: "c1".into(), name: "read".into(), arguments: serde_json::json!({ "path": "a.rs", "lines": 20 }), native_type: None };
        let mut held = conversation(2);
        held.push(AgentMessage::user("read it"));
        held.push(AgentMessage::assistant("reading", vec![call]));
        held.push(AgentMessage::tool_text("c1", "fn main() {}", ToolKind::Normal));
        held.push(AgentMessage::assistant("done", Vec::new()));
        let rebuilt: Vec<AgentMessage> = held.iter().map(|message| message_of(&row_of(message)).expect("a stored row")).collect();
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&held, 165_000, WARM, SMALL), written("in the run")));
        let taken = prep.take(&swap(&rebuilt, "p", SMALL)).await.expect("the rebuilt conversation is the one summarized");
        assert_eq!(taken.anchor, rebuilt.len());
    }

    /// A rest's summary held over later turns that outgrow it is let go, and nothing is written in its place until the trigger
    /// is near: only a summary started for the trigger is written once more from a newer anchor.
    #[tokio::test]
    async fn an_outgrown_rest_summary_is_not_written_again_far_from_the_trigger() {
        let messages = conversation(3);
        let later = conversation(8);
        let big: &(dyn Fn(&[AgentMessage]) -> u64 + Sync) = &|m: &[AgentMessage]| m.len() as u64 * 6_000;
        for (prompt, starts) in [(50_000, false), (165_000, true)] {
            let prep = SummaryPrep::new();
            assert!(prep.idle(&swap(&messages, "p", big), Ok(()), &|| true, written("idle")));
            while !prep.unbilled() {
                tokio::task::yield_now().await;
            }
            assert!(!prep.settled(&point(&messages, prompt, WARM, big), written("none")), "it still fits");
            assert_eq!(prep.settled(&point(&later, prompt, WARM, big), written("trigger")), starts, "at {prompt}");
            assert_eq!(prep.holds(), starts, "at {prompt}");
        }
    }

    /// The limits of a session on a `window` of a model of `model` tokens, compacted at `limit` when it set one.
    fn limits(window: u64, model: u64, limit: Option<u64>, request_reserve_tokens: u64, token_calibration: f64) -> PrepLimits {
        crate::boundary::CompactPolicy::resolve(&crate::boundary::CompactSettings {
            auto: true,
            context_window: Some(window),
            model_window: Some(model),
            auto_limit: limit,
            request_reserve_tokens,
            token_calibration,
            ..Default::default()
        })
        .expect("a window")
        .prep_limits()
    }

    /// Whatever the limit, the calibration and the growth: a summary that starts still fits when the session goes on growing
    /// as it did, one starts at least a request ahead, and none starts later than three requests ahead where one started there still fitted 40% of the target and the
    /// allowance.
    #[test]
    fn a_steadily_growing_session_keeps_its_summary_at_every_limit() {
        let sizes = [
            (32_000, 32_000, None),
            (64_000, 64_000, None),
            (128_000, 128_000, None),
            (200_000, 200_000, None),
            (500_000, 1_000_000, None),
            (1_000_000, 1_000_000, None),
            (1_000_000, 1_000_000, Some(100_000)),
            (1_000_000, 1_000_000, Some(200_000)),
        ];
        for (window, model, limit) in sizes {
            for calibration in [1.0, 1.15, 1.4] {
                for reserve in [0, 8_000] {
                    let limits = limits(window, model, limit, reserve, calibration);
                    for growth in (500..=60_000).step_by(500) {
                        let at = format!("{window} {limit:?} x{calibration} reserve {reserve} growth {growth}");
                        let kept = |lead: u64| (lead.div_ceil(growth) * growth) as f64 / calibration;
                        let lead = limits.lead_tokens(growth);
                        assert!(lead <= growth || kept(lead) <= limits.tail_tokens() as f64 + 1.0, "{at}: {lead} is thrown away");
                        assert!(lead >= growth, "{at}: {lead} starts none");
                        let three = (growth * 3).min(60_000);
                        if kept(three) <= (limits.budget_tokens as f64 * 0.4).min(limits.verbatim_tokens as f64) {
                            assert!(lead >= three, "{at}: {lead} is later than {three}");
                        }
                    }
                }
            }
        }
    }

    /// What a session grows by while its summary is written is made room for past the trigger, by a tenth of it at most and
    /// never in the last 30,000 tokens of the model; the summary starts earlier by what is missing there.
    #[test]
    fn the_room_to_write_in_lies_past_the_trigger_where_the_model_has_it() {
        for (window, model, limit, overrun, lead) in [
            (500_000, 1_000_000, None, 25_000, 9_000),
            (1_000_000, 1_000_000, None, 20_000, 9_000),
            (1_000_000, 1_000_000, Some(100_000), 10_000, 15_000),
            (200_000, 200_000, None, 0, 12_000),
            (32_000, 32_000, None, 0, 3_000),
        ] {
            let limits = limits(window, model, limit, 0, 1.0);
            assert_eq!((limits.overrun_tokens, limits.lead_tokens(3_000)), (overrun, lead), "{window} of {model}, limit {limit:?}");
        }
    }

    /// Past what a compaction keeps word for word, the messages after a summary take no more than their share of the trigger:
    /// a compacted session with a low limit stays well below its next compaction.
    #[test]
    fn the_messages_after_a_summary_stay_a_small_part_of_a_low_limit() {
        for (window, model, limit, reserve) in
            [(1_000_000, 1_000_000, Some(60_000), 10_000), (400_000, 400_000, Some(50_000), 0), (64_000, 64_000, None, 12_000), (500_000, 1_000_000, None, 0)]
        {
            let limits = limits(window, model, limit, reserve, 1.0);
            let share = (limits.trigger_tokens as f64 * PREP_TAIL_TRIGGER_SHARE) as u64;
            assert!(limits.tail_tokens() <= share.max(limits.verbatim_tokens), "{window} limit {limit:?}: {}", limits.tail_tokens());
        }
    }

    /// A request leaves past the trigger only while a summary that fits the conversation is being written and the session
    /// has room to run on in; what came meanwhile is kept behind the summary.
    #[tokio::test]
    async fn a_session_runs_on_only_while_its_summary_is_being_written() {
        let messages = conversation(3);
        let mut later = messages.clone();
        later.push(AgentMessage::assistant("reply", Vec::new()));
        let at = LIMITS.trigger_tokens;
        let most = at + LIMITS.overrun_tokens;
        let prep = SummaryPrep::new();
        assert!(!prep.runs_on(&swap(&later, "p", SMALL), at), "none is being written");
        let (finish, finished) = tokio::sync::oneshot::channel::<Result<Handoff, CompactError>>();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), |_| Box::pin(async move { finished.await.expect("sent") })));
        assert!(prep.runs_on(&swap(&later, "p", SMALL), most - 1));
        assert!(!prep.runs_on(&swap(&later, "p", SMALL), most), "no room left");
        let none = PrepLimits { overrun_tokens: 0, ..LIMITS };
        assert!(!prep.runs_on(&SwapPoint { limits: none, ..swap(&later, "p", SMALL) }, at), "no room at all");
        assert!(prep.holds(), "it is waited for instead");
        assert!(finish.send(Ok(handoff("held"))).is_ok(), "still written");
        while !prep.unbilled() {
            tokio::task::yield_now().await;
        }
        let taken = prep.take(&swap(&later, "p", SMALL)).await.expect("held");
        assert_eq!((taken.text.as_str(), taken.anchor), ("held", messages.len()));

        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), |_| Box::pin(async { Err(CompactError::Failed("no".into())) })));
        assert!(prep.take(&swap(&later, "p", SMALL)).await.is_none());
        assert!(!prep.runs_on(&swap(&later, "p", SMALL), at), "a failed one lets no request go on");
    }

    /// A cold cache (or a mode that does not fork) starts nothing; two failures stop the session's summaries.
    #[tokio::test]
    async fn a_cold_cache_skips_and_failures_cap() {
        let messages = conversation(3);
        assert!(!SummaryPrep::new().settled(&point(&messages, 165_000, &|| Err("cold_cache"), SMALL), written("s")));
        let prep = SummaryPrep::new();
        for _ in 0..PREP_MAX_FAILURES {
            assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), |_| Box::pin(async { Err(CompactError::Failed("no".into())) })));
            prep.take(&swap(&messages, "p", SMALL)).await;
        }
        assert!(!prep.settled(&point(&messages, 165_000, WARM, SMALL), written("s")), "stopped after two failures");
        assert!(prep.bills("s").is_empty(), "failures that reported no usage bill nothing");
        assert!(!prep.unbilled(), "so a closed session's entry is let go");
    }

    /// The held summary is taken with the messages since its anchor; a rewrite of what it covers or another route
    /// discards it.
    #[tokio::test]
    async fn the_swap_takes_the_held_summary_and_a_changed_prefix_or_route_discards_it() {
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        let mut later = messages.clone();
        later.push(AgentMessage::assistant("reply", Vec::new()));
        later.push(AgentMessage::user("next"));
        let taken = prep.take(&swap(&later, "p", SMALL)).await.expect("held");
        assert_eq!((taken.text.as_str(), taken.anchor), ("held", messages.len()));
        assert!(!prep.holds(), "taken once");
        assert_eq!(prep.bills("s").len(), 1, "billed when written");

        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        let mut edited = later.clone();
        edited[1] = AgentMessage::user("edited");
        assert!(prep.take(&swap(&edited, "p", SMALL)).await.is_none(), "prefix_changed");
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        assert!(prep.take(&swap(&later, "other", SMALL)).await.is_none(), "swap_unsupported");
        assert!(!prep.holds());
    }

    /// A tool result after the anchor whose call came before it cannot be split from it.
    #[test]
    fn a_split_tool_pair_is_found() {
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::ToolCall;
        let call = ToolCall { id: "c1".into(), name: "read".into(), arguments: serde_json::json!({}), native_type: None };
        let messages = vec![AgentMessage::user("go"), AgentMessage::assistant("", vec![call]), AgentMessage::tool_text("c1", "ok", ToolKind::Normal)];
        assert!(splits_tool_pair(&messages, 2));
        assert!(!splits_tool_pair(&messages, 1));
        assert!(!splits_tool_pair(&messages, 3));
    }

    /// A close stops the summary being written.
    #[tokio::test]
    async fn a_close_cancels_the_summary_in_flight() {
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), |_| Box::pin(futures::future::pending())));
        prep.cancel("s", "closed");
        assert!(!prep.holds());
        assert!(prep.take(&swap(&messages, "p", SMALL)).await.is_none());
    }

    /// Counts the summaries being written: one is in flight from its start until its future is dropped or returns.
    struct Writing(Arc<std::sync::atomic::AtomicUsize>);
    impl Writing {
        fn start(live: &Arc<std::sync::atomic::AtomicUsize>) -> Self {
            live.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Self(live.clone())
        }
    }
    impl Drop for Writing {
        fn drop(&mut self) {
            self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn writing_forever(live: &Arc<std::sync::atomic::AtomicUsize>) -> impl FnOnce(Arc<SummarySpendLog>) -> BoxFuture<'static, Result<Handoff, CompactError>> {
        let writing = Writing::start(live);
        move |_| {
            Box::pin(async move {
                let _writing = writing;
                futures::future::pending().await
            })
        }
    }

    /// A blocking pass that writes its own summary stops the background one being written, and only once that one's
    /// request is gone does it go on: the session never has two summary requests in flight. A held summary stays.
    #[tokio::test]
    async fn a_foreground_summary_starts_only_after_the_background_one_being_written_has_ended() {
        let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.idle(&swap(&messages, "p", SMALL), Ok(()), &|| true, writing_forever(&live)));
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 1);
        prep.stop_writing("s", "foreground_compaction").await;
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 0, "the background request ended before the foreground one");
        assert!(!prep.holds());

        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        while !prep.state().job.as_ref().is_some_and(|job| *job.done.borrow()) {
            tokio::task::yield_now().await;
        }
        prep.stop_writing("s", "foreground_compaction").await;
        assert!(prep.holds(), "a summary already written costs nothing more and stays");
    }

    /// A summary in flight that the request at the trigger cannot take is stopped, and the swap answers only once its task
    /// has ended: the blocking pass that follows never runs beside it.
    #[tokio::test]
    async fn a_misfit_summary_in_flight_has_ended_when_the_swap_answers() {
        let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), writing_forever(&live)));
        let mut edited = messages.clone();
        edited[1] = AgentMessage::user("rewritten");
        assert!(prep.take(&swap(&edited, "p", SMALL)).await.is_none(), "prefix_changed");
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 0, "the stopped summary's request is gone");
        assert!(!prep.holds());
    }

    /// A summary whose request runs on a task of its own ([`crate::one_shot::on_own_task`]), the way the summary routes
    /// send theirs, counting the requests in flight from the request task's first poll until it drops its work.
    fn writing_on_own_task(
        live: &Arc<std::sync::atomic::AtomicUsize>,
    ) -> impl FnOnce(Arc<SummarySpendLog>) -> BoxFuture<'static, Result<Handoff, CompactError>> {
        let live = live.clone();
        move |_| {
            Box::pin(async move {
                crate::one_shot::on_own_task("test.summary", async move {
                    let _writing = Writing::start(&live);
                    futures::future::pending::<()>().await
                })
                .await;
                Err(CompactError::Aborted)
            })
        }
    }

    async fn until_live(live: &std::sync::atomic::AtomicUsize, count: usize) {
        while live.load(std::sync::atomic::Ordering::SeqCst) != count {
            tokio::task::yield_now().await;
        }
    }

    /// The stop of a background summary returns only once the task its request runs on has dropped that request, not when
    /// the job's own task ended and asked it to stop; a job stopped earlier by a cancel is waited for as well.
    #[tokio::test]
    async fn a_stopped_summary_has_ended_only_once_its_request_task_has() {
        mixdog_rt::testing::tokens();
        let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), writing_on_own_task(&live)));
        until_live(&live, 1).await;
        prep.stop_writing("s", "foreground_compaction").await;
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 0, "the request task ended before the stop returned");

        assert!(prep.idle(&swap(&messages, "p", SMALL), Ok(()), &|| true, writing_on_own_task(&live)));
        until_live(&live, 1).await;
        prep.cancel("s", "rewritten");
        prep.stop_writing("s", "foreground_compaction").await;
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 0, "a summary cancelled before the stop was waited for");
    }

    /// A summary started over a stopped one asks for nothing until the stopped one's request task has ended.
    #[tokio::test]
    async fn a_new_summary_starts_writing_only_after_the_one_it_replaced_has_ended() {
        mixdog_rt::testing::tokens();
        let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), writing_on_own_task(&live)));
        until_live(&live, 1).await;
        let mut edited = messages.clone();
        edited[1] = AgentMessage::user("rewritten");
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(usize::MAX));
        let (observed, beside) = (seen.clone(), live.clone());
        assert!(prep.settled(&point(&edited, 165_000, WARM, SMALL), move |_| {
            Box::pin(async move {
                observed.store(beside.load(std::sync::atomic::Ordering::SeqCst), std::sync::atomic::Ordering::SeqCst);
                Ok(handoff("second"))
            })
        }));
        while !prep.state().job.as_ref().is_some_and(|job| *job.done.borrow()) {
            tokio::task::yield_now().await;
        }
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 0, "the replaced summary's request was gone when the new one started");
    }

    /// A blocking pass that may use no summary written here lets go of a held one as well as one being written.
    #[tokio::test]
    async fn stop_all_lets_go_of_a_held_summary_too() {
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
        while !prep.state().job.as_ref().is_some_and(|job| *job.done.borrow()) {
            tokio::task::yield_now().await;
        }
        prep.stop_all("s", "custom_mode").await;
        assert!(!prep.holds());
        assert!(prep.take(&swap(&messages, "p", SMALL)).await.is_none());
    }

    #[test]
    fn incremental_prefix_cache_matches_fresh_digest_across_append_mutate_truncate_and_rebuild() {
        use crate::message::ToolKind;
        use crate::message_row::{message_of, row_of};
        use mixdog_core_api::domain::provider::{Content, ContentPart, ImageSource};

        let mut cache = PrefixCache::default();
        assert_eq!(cache.digest_prefix(&[]), digest(&[]));

        let long_body = "x".repeat(512);
        let mut msgs = vec![
            AgentMessage::user(format!("start {long_body}")),
            AgentMessage::assistant(
                "calling",
                vec![ToolCall { id: "c1".into(), name: "read".into(), arguments: serde_json::json!({"a": 1, "b": "two"}), native_type: None }],
            ),
            AgentMessage::tool_text("c1", format!("result {long_body}"), ToolKind::Normal),
            AgentMessage::user_content(Content::Parts(vec![
                ContentPart::Text("part one".into(), None),
                ContentPart::Image(ImageSource::Url("https://example.invalid/img.png".into())),
                ContentPart::Text(String::new(), None),
                ContentPart::Text("part two".into(), None),
            ])),
            AgentMessage::assistant("reply", Vec::new()),
        ];

        // Incremental appends match fresh digest at every prefix length.
        for len in 1..=msgs.len() {
            assert_eq!(cache.digest_prefix(&msgs[..len]), digest(&msgs[..len]), "append len={len}");
        }
        // Shorter prefix query does not corrupt longer cached prefix.
        assert_eq!(cache.digest_prefix(&msgs[..3]), digest(&msgs[..3]));
        assert_eq!(cache.digest_prefix(&msgs), digest(&msgs));

        // Rebuilt from stored rows matches original digest.
        let rebuilt: Vec<AgentMessage> = msgs.iter().map(|m| message_of(&row_of(m)).expect("row")).collect();
        assert_eq!(cache.digest_prefix(&rebuilt), digest(&rebuilt));
        assert_eq!(digest(&rebuilt), digest(&msgs));

        // In-place text mutation in the middle invalidates and recomputes exact digest.
        let before_edit = digest(&msgs);
        msgs[2] = AgentMessage::tool_text("c1", format!("edited {long_body}"), ToolKind::Normal);
        assert_ne!(digest(&msgs), before_edit);
        assert_eq!(cache.digest_prefix(&msgs), digest(&msgs));

        // Tool call argument key-order mutation changes serialized JSON and is detected.
        let mut flipped = serde_json::Map::new();
        flipped.insert("b".into(), serde_json::json!("two"));
        flipped.insert("a".into(), serde_json::json!(1));
        let before_flip = digest(&msgs);
        msgs[1].message.tool_calls[0].arguments = serde_json::Value::Object(flipped);
        assert_ne!(digest(&msgs), before_flip);
        assert_eq!(cache.digest_prefix(&msgs), digest(&msgs));

        // Parts mutation in place is detected.
        let before_parts = digest(&msgs);
        msgs[3] = AgentMessage::user_content(Content::Parts(vec![ContentPart::Text("changed".into(), None)]));
        assert_ne!(digest(&msgs), before_parts);
        assert_eq!(cache.digest_prefix(&msgs), digest(&msgs));

        // Truncate + append divergent suffix invalidates stale suffix entries.
        msgs.truncate(2);
        msgs.push(AgentMessage::user("rewound branch"));
        assert_eq!(cache.digest_prefix(&msgs), digest(&msgs));
    }

    #[test]
    fn splits_tool_pair_handles_empty_small_and_large_tails() {
        use crate::message::ToolKind;

        let mut msgs = Vec::new();
        for i in 0..12 {
            let id = format!("c{i}");
            msgs.push(AgentMessage::assistant(
                "",
                vec![ToolCall { id: id.clone(), name: "read".into(), arguments: serde_json::json!({}), native_type: None }],
            ));
            msgs.push(AgentMessage::tool_text(id, "ok", ToolKind::Normal));
        }
        // No tool results in tail.
        assert!(!splits_tool_pair(&msgs, msgs.len()));
        // Clean boundary between pairs (anchor = 2 -> 11 pairs in tail, > 8 branch).
        assert!(!splits_tool_pair(&msgs, 2));
        // Split boundary inside pair 0 (anchor = 1 -> 12 tool results in tail, > 8 branch, c0 called at 0).
        assert!(splits_tool_pair(&msgs, 1));
        // Split boundary near end (<= 8 branch).
        assert!(splits_tool_pair(&msgs, msgs.len() - 1));
        assert!(!splits_tool_pair(&msgs, msgs.len() - 2));
    }

    #[test]
    fn prefix_cache_distinguishes_signed_zero_in_tool_arguments() {
        let mut cache = PrefixCache::default();
        let make = |val: f64| {
            vec![AgentMessage::assistant(
                "num",
                vec![ToolCall { id: "c1".into(), name: "calc".into(), arguments: serde_json::json!({ "x": val }), native_type: None }],
            )]
        };
        let neg = make(-0.0);
        let pos = make(0.0);
        assert_ne!(digest(&neg), digest(&pos), "fresh digest must distinguish -0.0 from 0.0");
        assert_eq!(cache.digest_prefix(&neg), digest(&neg));
        assert_eq!(cache.digest_prefix(&pos), digest(&pos), "cache must not alias -0.0 to 0.0");
    }

    #[tokio::test]
    async fn cancel_or_close_during_unlocked_settled_aborts_start_and_keeps_bills_closed() {
        let messages = conversation(3);
        let prep = Arc::new(SummaryPrep::new());
        let prep_for_cancel = prep.clone();
        let mut p = point(&messages, 165_000, WARM, SMALL);
        let cancel_on_check = move || {
            prep_for_cancel.cancel("s", "rewound");
            Ok(())
        };
        p.can_prepare = &cancel_on_check;
        assert!(!prep.settled(&p, written("stale")), "cancel during unlocked settled must prevent stale start");
        assert!(!prep.holds());
        assert!(prep.prefix_cache.lock().unwrap().entries.is_empty(), "cancel must not leave prefix cache repopulated");

        let prep2 = Arc::new(SummaryPrep::new());
        let prep_for_close = prep2.clone();
        let mut p2 = point(&messages, 165_000, WARM, SMALL);
        let close_on_check = move || {
            prep_for_close.close("s", Box::new(|_| {}));
            Ok(())
        };
        p2.can_prepare = &close_on_check;
        assert!(!prep2.settled(&p2, written("stale-after-close")), "close during unlocked settled must prevent start");
        assert!(!prep2.holds());
        assert!(prep2.closed(), "close must not be undone by bills.reopen()");
    }

    /// A summary started while the swap waited for the one before it is let go: none is being written once the swap answers.
    #[tokio::test]
    async fn a_summary_started_while_the_swap_waits_has_ended_when_it_answers() {
        use futures::FutureExt;
        let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), writing_forever(&live)));
        let at = swap(&messages, "p", SMALL);
        let mut taking = std::pin::pin!(prep.take(&at));
        assert!(taking.as_mut().now_or_never().is_none(), "it waits for the summary being written");
        prep.cancel("s", "rewound");
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), writing_forever(&live)));
        assert!(taking.await.is_none());
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 0, "the replacement's request is gone");
        assert!(!prep.holds());
        assert!(prep.prefix_cache.lock().unwrap().entries.is_empty(), "the replacement's digests went with it");
    }

    async fn until_written(prep: &SummaryPrep) {
        while !prep.state().job.as_ref().is_some_and(|job| *job.done.borrow()) {
            tokio::task::yield_now().await;
        }
    }

    /// Summaries for the trigger switched off during an idle pass leave the rest's own: a held one stays with its digests,
    /// and one the pass finds itself without is still written.
    #[tokio::test]
    async fn switching_trigger_summaries_off_does_not_end_an_idle_pass() {
        let messages = conversation(3);
        for rests in [true, false] {
            let prep = SummaryPrep::new();
            if rests {
                assert!(prep.idle(&swap(&messages, "p", SMALL), Ok(()), &|| true, written("idle")));
            } else {
                assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("trigger")));
            }
            until_written(&prep).await;
            let switched_off = |_: &[AgentMessage]| {
                prep.cancel_for_trigger("s", "precompute_off");
                100
            };
            let started = prep.idle(&swap(&messages, "p", &switched_off), Ok(()), &|| true, written("rest"));
            assert_eq!(started, !rests);
            assert!(prep.state().job.as_ref().is_some_and(|job| job.resting));
            assert!(!prep.prefix_cache.lock().unwrap().entries.is_empty(), "the held summary's digests stay");
        }
    }

    /// The end of a rest ends an idle pass under way, not a settled one; the trigger's switch and a foreground summary keep
    /// a settled pass from starting one.
    #[tokio::test]
    async fn only_what_concerns_the_trigger_keeps_a_settled_pass_from_starting() {
        use futures::FutureExt;
        let messages = conversation(3);
        let prep = SummaryPrep::new();
        let switched_off = || {
            prep.cancel_for_trigger("s", "precompute_off");
            Ok(())
        };
        assert!(!prep.settled(&point(&messages, 165_000, &switched_off, SMALL), written("none")));
        let foreground = || {
            prep.stop_writing("s", "foreground_compaction").now_or_never().expect("none is being written");
            Ok(())
        };
        assert!(!prep.settled(&point(&messages, 165_000, &foreground, SMALL), written("none")));
        assert!(!prep.holds());
        let returned = || {
            prep.drop_idle("s");
            Ok(())
        };
        assert!(prep.settled(&point(&messages, 165_000, &returned, SMALL), written("trigger")));
        until_written(&prep).await;
        let returned = |_: &[AgentMessage]| {
            prep.drop_idle("s");
            100
        };
        assert!(!prep.idle(&swap(&messages, "p", &returned), Ok(()), &|| true, written("rest")));
        assert!(prep.state().job.as_ref().is_some_and(|job| !job.resting), "the trigger's summary stands for no rest");
    }

    /// A foreground summary beginning during a settled pass keeps it from starting one, not from letting go of a held one
    /// that no longer fits: outgrown, or over a prefix that changed.
    #[tokio::test]
    async fn a_foreground_summary_does_not_keep_a_misfit_held_one() {
        use futures::FutureExt;
        let messages = conversation(3);
        let later = conversation(8);
        for changed in [false, true] {
            let prep = SummaryPrep::new();
            assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
            until_written(&prep).await;
            let foreground = |_: &[AgentMessage]| {
                prep.stop_writing("s", "foreground_compaction").now_or_never().expect("none is being written");
                if changed {
                    // Another held summary, over a conversation that is no longer this one.
                    let mut state = prep.state();
                    let job = state.job.as_mut().expect("held");
                    job.generation += 1;
                    job.key.digest ^= 1;
                }
                1_000_000
            };
            assert!(!prep.settled(&point(&later, 165_000, WARM, &foreground), written("none")), "changed: {changed}");
            assert!(!prep.holds(), "changed: {changed}");
            assert!(prep.prefix_cache.lock().unwrap().entries.is_empty(), "changed: {changed}");
        }
    }

    /// Whichever way a pass lets go of a summary without starting another, the digests it checked go with it.
    #[tokio::test]
    async fn no_digest_stays_cached_where_no_summary_is_held() {
        let messages = conversation(3);
        let mut edited = messages.clone();
        edited[1] = AgentMessage::user("rewritten");
        let hold = || async {
            let prep = SummaryPrep::new();
            assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), written("held")));
            until_written(&prep).await;
            prep
        };
        let let_go = |prep: &SummaryPrep, by: &str| {
            assert!(!prep.holds(), "{by}");
            assert!(prep.prefix_cache.lock().unwrap().entries.is_empty(), "{by}");
        };

        let prep = hold().await;
        assert!(!prep.settled(&point(&edited, 50_000, WARM, SMALL), written("none")));
        let_go(&prep, "settled far from the trigger");

        let prep = hold().await;
        assert!(!prep.settled(&point(&edited, 165_000, &|| Err("cold_cache"), SMALL), written("none")));
        let_go(&prep, "settled on a cold cache");

        let prep = hold().await;
        assert!(!prep.idle(&swap(&edited, "p", SMALL), Err("cold_cache"), &|| true, written("none")));
        let_go(&prep, "idle on a cold cache");

        for asked in [2, 3] {
            let prep = hold().await;
            let left = std::cell::Cell::new(asked);
            let still_idle = || left.replace(left.get() - 1) > 0;
            assert!(!prep.idle(&swap(&edited, "p", SMALL), Ok(()), &still_idle, written("none")));
            let_go(&prep, "a turn began during the idle pass");
        }

        for idle in [false, true] {
            let prep = hold().await;
            prep.state().poll("s");
            prep.state().failures = PREP_MAX_FAILURES;
            let started = if idle {
                prep.idle(&swap(&edited, "p", SMALL), Ok(()), &|| true, written("none"))
            } else {
                prep.settled(&point(&edited, 165_000, WARM, SMALL), written("none"))
            };
            assert!(!started);
            let_go(&prep, "the failure cap");
        }

        let prep = hold().await;
        assert!(!prep.runs_on(&swap(&edited, "p", SMALL), LIMITS.trigger_tokens));
        let_go(&prep, "a request past the trigger");

        let prep = SummaryPrep::new();
        assert!(prep.settled(&point(&messages, 165_000, WARM, SMALL), |_| Box::pin(futures::future::pending())));
        prep.stop_writing("s", "foreground_compaction").await;
        let_go(&prep, "a foreground summary");
    }
}
