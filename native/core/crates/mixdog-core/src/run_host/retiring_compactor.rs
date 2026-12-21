//! The compactor of a session, told to the side-question store when it rewrites the transcript (Node
//! `buildFreshContextResult`: `if (result.freshContext) retireCompactionFork(sessionId)`). A pass
//! that was skipped for finding no token reduction adopts nothing and retires nothing; a failed or
//! cancelled one leaves the transcript as it was.

use std::sync::Arc;

use async_trait::async_trait;
use mixdog_agent::env::{CompactError, CompactOutput, CompactRequest, Compactor};
use mixdog_agent::message::AgentMessage;
use mixdog_core_api::ids::ThreadId;

use super::compactors::CompactionWorld;

pub struct RetiringCompactor {
    inner: Arc<dyn Compactor>,
    world: Arc<dyn CompactionWorld>,
    thread: ThreadId,
}

impl RetiringCompactor {
    pub fn new(inner: Arc<dyn Compactor>, world: Arc<dyn CompactionWorld>, thread: ThreadId) -> Self {
        Self { inner, world, thread }
    }
}

#[async_trait]
impl Compactor for RetiringCompactor {
    fn estimate_tokens(&self, messages: &[AgentMessage]) -> u64 {
        self.inner.estimate_tokens(messages)
    }

    async fn prepare(&self, messages: &[AgentMessage]) {
        self.inner.prepare(messages).await;
    }

    async fn reduces(&self, request: &CompactRequest<'_>) -> bool {
        self.inner.reduces(request).await
    }

    fn can_memoize_irreducible(&self) -> bool {
        self.inner.can_memoize_irreducible()
    }

    async fn reduces_checked(&self, request: &CompactRequest<'_>) -> Result<bool, ()> {
        self.inner.reduces_checked(request).await
    }

    async fn compact(&self, request: CompactRequest<'_>) -> Result<CompactOutput, CompactError> {
        self.inner.compact(request).await
    }

    async fn compact_prepared(
        &self,
        request: CompactRequest<'_>,
        prepared: &mixdog_agent::compact::prep::PreparedSummary,
    ) -> Result<CompactOutput, CompactError> {
        self.inner.compact_prepared(request, prepared).await
    }

    fn summary_prep(&self) -> Option<Arc<mixdog_agent::compact::prep::SummaryPrep>> {
        self.inner.summary_prep()
    }

    fn can_prepare_summary(&self) -> Result<(), &'static str> {
        self.inner.can_prepare_summary()
    }

    fn pin_summary(&self) -> Option<Arc<dyn Compactor>> {
        self.inner.pin_summary()
    }

    async fn prepare_summary(
        &self,
        messages: &[AgentMessage],
        budget_tokens: u64,
        spent: Option<&mixdog_agent::env::SummarySpendLog>,
    ) -> Option<Result<mixdog_agent::compact::compactor::Handoff, CompactError>> {
        self.inner.prepare_summary(messages, budget_tokens, spent).await
    }

    async fn adopted(&self, messages: &[AgentMessage]) {
        self.world.retire_fork(&self.thread);
        self.inner.adopted(messages).await;
    }

    async fn preflight_attachments(&self, messages: &[AgentMessage]) -> Option<mixdog_agent::compact::fresh::Preflight> {
        self.inner.preflight_attachments(messages).await
    }

    fn request_media(&self, messages: &[AgentMessage]) -> bool {
        self.inner.request_media(messages)
    }

    fn resized(&self, seated: &mixdog_agent::env::SeatedRoute) -> Option<Arc<dyn Compactor>> {
        let inner = self.inner.resized(seated)?;
        Some(Arc::new(Self::new(inner, self.world.clone(), self.thread.clone())))
    }
}
