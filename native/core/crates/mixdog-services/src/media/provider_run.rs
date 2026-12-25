//! A generation the provider goes on with by itself once it is started, answered with an id to ask about it by. The id
//! is kept with the job before the run is followed, so a run already paid for is collected, never started again: after a
//! failed status check, and after a restart.

use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::adapter_http::PostReply;
use super::catalog_fetch::HttpFailure;
use super::download::AdapterError;
use super::lanes::LaneError;
use super::upstream::upstream_error;

/// What it takes to ask about a started run again and to bill it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRun {
    pub id: String,
    /// The length asked for, billed when the provider does not report its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    /// NanoGPT may bill in its own token: only a cost paid in USD is one.
    #[serde(default)]
    pub paid_in_usd: bool,
}

pub type Keep = Box<dyn Fn(ProviderRun) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

#[derive(Default)]
struct RunState {
    run: Option<ProviderRun>,
    ended: bool,
}

/// A job's one run at its provider.
#[derive(Default)]
pub struct RunSlot {
    state: Mutex<RunState>,
    keep: Option<Keep>,
}

impl RunSlot {
    /// `known` is the run a process before this one started; `keep` writes a run started now to the job's record.
    pub fn new(known: Option<ProviderRun>, keep: Keep) -> Self {
        Self { state: Mutex::new(RunState { run: known, ended: false }), keep: Some(keep) }
    }

    pub fn known(&self) -> Option<ProviderRun> {
        self.state.lock().unwrap().run.clone()
    }

    pub async fn started(&self, run: &ProviderRun) {
        self.state.lock().unwrap().run = Some(run.clone());
        if let Some(keep) = &self.keep {
            keep(run.clone()).await;
        }
    }

    /// Nothing more can come of the run.
    pub fn end(&self) {
        self.state.lock().unwrap().ended = true;
    }

    /// Whether asking about the run again may still bring its result.
    pub fn open(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.run.is_some() && !state.ended
    }
}

/// The status checks of one run. A check that fails says nothing of the run, so the next one is awaited while the run's
/// budget lasts.
#[derive(Default)]
pub(super) struct StatusChecks {
    missed: Option<AdapterError>,
}

impl StatusChecks {
    /// The reply to read; none when this check failed. An error is the provider refusing to be asked: 404 and 410 mean it
    /// no longer has the run.
    #[allow(clippy::result_large_err, reason = "preserve the canonical media AdapterError payload and existing caller/error contract without API boxing")]
    pub(super) fn reply(&mut self, label: &str, answer: Result<PostReply, HttpFailure>) -> Result<Option<PostReply>, AdapterError> {
        let reply = match answer {
            Ok(reply) => reply,
            Err(failure) => {
                self.missed = Some(AdapterError::from_http(failure));
                return Ok(None);
            }
        };
        if (200..300).contains(&reply.status) {
            self.missed = None;
            return Ok(Some(reply));
        }
        let error: AdapterError = upstream_error(label, reply.status, &reply.body).into();
        if matches!(reply.status, 408 | 425 | 429 | 500..=599) {
            self.missed = Some(error);
            return Ok(None);
        }
        Err(AdapterError { run_ended: matches!(reply.status, 404 | 410), ..error })
    }

    /// A reply that was no status at all (a proxy's page in its place).
    pub(super) fn unread(&mut self, error: AdapterError) {
        self.missed = Some(error);
    }

    /// Why the budget ran out: the last check's failure, else the run taking too long.
    pub(super) fn over(&self, label: &str) -> AdapterError {
        self.missed.clone().unwrap_or_else(|| LaneError { message: format!("{label} poll budget exceeded"), code: "MEDIA_TIMEOUT", status: 504 }.into())
    }
}
