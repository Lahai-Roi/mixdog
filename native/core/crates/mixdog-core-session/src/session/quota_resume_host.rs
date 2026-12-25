//! The production [`ResumeHost`] of the quota-resume clock: what Node's scheduler
//! (`standalone/session-service/quota-resume.mjs` `resumeDueEntry`) asks of the session service
//! (`materializeSession`), of the session runtime (`getState()`'s route, `fireQuotaResume`) and of
//! the daemon (`readQuotaUsable`, `daemon.mjs:1163`).

use std::sync::Arc;

use async_trait::async_trait;
use mixdog_ai::service::oauth_usage::Unread;
use mixdog_core_api::ThreadHandle;
use mixdog_core_api::call::CallContext;
use mixdog_core_api::call::CoreRequest;
use mixdog_core_api::ids::Method;
use mixdog_core_api::ids::OpId;
use mixdog_core_api::ids::ThreadId;
use mixdog_core_base::quota_resume::is_agent_only_session;
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

use super::SessionDirectory;
use super::actor::Inbox;
use super::quota_lane::SIGN_IN_CODE;
use super::quota_lane::UNRESUMABLE;
use super::quota_lane::failure_text;
use super::quota_resume_scheduler::FireOutcome;
use super::quota_resume_scheduler::ResumeHost;
use super::quota_resume_scheduler::SessionRoute;

/// `readQuotaUsable(provider, model)` (`providerQuotaUsable`, `quota-reading.mjs`): a forced usage
/// reading per account decides whether `route` can be served now, by its pinned account alone when it has one. An
/// error is a reading that could not be taken, and why.
#[async_trait]
pub trait QuotaUsage: Send + Sync {
    async fn usable(&self, route: &SessionRoute) -> Result<bool, Unread>;
}

pub struct SessionResumeHost {
    directory: Arc<SessionDirectory>,
    usage: Arc<dyn QuotaUsage>,
}

impl SessionResumeHost {
    pub fn new(directory: Arc<SessionDirectory>, usage: Arc<dyn QuotaUsage>) -> Self {
        Self { directory, usage }
    }
}

/// `isAgentOnlySession` of a session's header, which may not carry the session's own id.
pub(super) fn agent_only(header: &Map<String, Value>, session_id: &str) -> bool {
    let mut header = header.clone();
    header.entry("id").or_insert_with(|| json!(session_id));
    is_agent_only_session(&Value::Object(header))
}

fn caller() -> CallContext {
    CallContext::internal("quota-resume")
}

fn closed() -> String {
    "the session closed".to_owned()
}

#[async_trait]
impl ResumeHost for SessionResumeHost {
    /// `materializeSession(sessionId)`: the session is loaded under daemon ownership.
    async fn materialize(&self, session_id: &str) -> Result<(), String> {
        self.directory.open_admitted(&ThreadId::from(session_id), &caller()).await.map(drop).map_err(|error| failure_text(&error))
    }

    /// The route the session's next turn runs on: its header's `provider` / `model` / `account` (a route
    /// change rewrites them at once); an empty provider or model falls back to the entry's in the scheduler.
    async fn route(&self, session_id: &str) -> SessionRoute {
        let header = self.directory.handle(&ThreadId::from(session_id)).map(|handle| handle.cell.header.load_full());
        let field = |key: &str| header.as_ref().and_then(|header| header.get(key)).and_then(Value::as_str).unwrap_or_default().to_owned();
        SessionRoute { provider: field("provider"), model: field("model"), account: field("account") }
    }

    fn agent_only(&self, session_id: &str) -> bool {
        self.directory.handle(&ThreadId::from(session_id)).is_some_and(|handle| agent_only(&handle.cell.header.load_full(), session_id))
    }

    fn archived(&self, session_id: &str) -> bool {
        self.directory
            .handle(&ThreadId::from(session_id))
            .is_some_and(|handle| self.directory.archive_state(session_id, &handle.cell.header.load_full()).archived())
    }

    async fn usable(&self, route: &SessionRoute) -> Result<bool, Unread> {
        self.usage.usable(route).await
    }

    async fn sign_in_needed(&self, session_id: &str, provider: &str) -> Result<(), String> {
        let name = mixdog_ai::service::error_text::provider_display_name(provider);
        let text = format!("Your {name} sign-in has expired or was refused. Sign in again under Settings → Providers. {UNRESUMABLE}");
        let op = OpId::from(format!("quota-sign-in:{}", uuid::Uuid::new_v4()));
        let params = json!({ "threadId": session_id, "opId": op, "text": text, "level": "warn", "code": SIGN_IN_CODE, "params": { "provider": provider } });
        let request = CoreRequest { method: Method("thread/pushNotice"), params, op: Some(op), ctx: caller() };
        let handle = self.directory.open_handle(&ThreadId::from(session_id), &caller()).await.map_err(|error| failure_text(&error))?;
        handle.request(request).await.map(drop).map_err(|error| failure_text(&error))
    }

    /// `runtime.fireQuotaResume({ generation })` on the session's own lane. A generation the
    /// session already answered is `Stale` on every repeat.
    async fn fire(&self, session_id: &str, generation: u64) -> Result<FireOutcome, String> {
        let handle = self.directory.open_handle(&ThreadId::from(session_id), &caller()).await.map_err(|error| failure_text(&error))?;
        let (tx, rx) = oneshot::channel();
        handle.inbox.send(Inbox::QuotaResumeFire { generation, tx }).await.map_err(|_| closed())?;
        rx.await.map_err(|_| closed())?
    }
}
