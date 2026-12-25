//! The loop's [`Compactor`]: the rule-only rebuild, with a model-written
//! handoff replacing the conversation when a pass drops enough of it to need
//! one.

use std::borrow::Cow;
use std::sync::Arc;

use super::blob_reads::BlobReads;
use async_trait::async_trait;
use mixdog_core_api::domain::provider::Usage;
use mixdog_protocol::ProviderId;

use super::conversation::BeforeReadability;
use super::conversation::BeforeReplaceable;
use super::conversation::DropsDecision;
use super::conversation::Replaceable;
use super::conversation::conversation_summary_input;
use super::conversation::replaceable;
use super::conversation::replaceable_live;
use super::dropped::Redactor;
use super::dropped::dropped_summary_async;
use super::estimate::LazyCostMemo;
use super::estimate::MediaMeter;
use super::estimate::MessageMeter;
use super::estimate::tokens_exceed;
use super::execution_tail::Bound;
use super::execution_tail::MessageRows;
use super::execution_tail::TailContext;
use super::file_restore::FileRestorer;
use super::fresh::AnalyticalEval;
use super::fresh::AnalyticalSuccess;
use super::fresh::AttachmentSeam;
use super::fresh::CompactParams;
use super::fresh::FreshContext;
use super::fresh::FreshError;
use super::fresh::FreshOptions;
use super::fresh::PlannedFresh;
use super::fresh::PreviewFileRestore;
use super::fresh::antigravity_fresh_replay_limit;
use super::fresh::evaluate_fresh_analytical;
use super::fresh::fresh_context_compact_with_index;
use super::fresh::preview_file_restore_totals;
use super::fresh::projected_fresh_replay_bytes;
use super::live::{LiveView, SourceIndex, sanitized_cow};
use super::skills::CurrentSkills;
use super::summary_run::ForkSource;
use super::summary_run::Generated;
use super::summary_run::Plan;
use super::summary_run::RouteResolver;
use super::summary_run::RouteStep;
use super::summary_run::SummarizeContext;
use super::summary_run::SummaryMode;
use super::summary_run::elapsed_ms;
use super::summary_run::plan;
use super::summary_run::summarize_on_plan_with_trim_plan;
use super::summary_schema::minimum_valid_schema_summary;
use super::triggers::ToolMediaMeter;
use super::triggers::should_compact_for_request_media;
use crate::boundary::CompactPolicy;
use crate::boundary::CompactSettings;
use crate::env::CompactError;
use crate::env::CompactOutput;
use crate::env::CompactRequest;
use crate::env::CompactTrigger;
use crate::env::Compactor;
use crate::env::SeatedRoute;
use crate::env::SummaryRouteUsed;
use crate::env::SummarySpendLog;
use crate::message::AgentMessage;
use crate::offload::ArtifactStore;

pub use super::summary_run::SUMMARY_OUTPUT_TOKENS;

/// Floor of the post-compact target (`COMPACT_TARGET_MIN_TOKENS`).
const COMPACT_TARGET_MIN_TOKENS: u64 = 4_000;
/// Conversation summarization triggers independently of the post-compact
/// target: once a pass drops 5% of the window, tool results and reasoning
/// included, capped so a large window neither loses tens of thousands of
/// tokens of work unsummarized nor carries as much verbatim dialogue through
/// every compaction.
const CONVERSATION_COMPACT_TRIGGER_RATIO: f64 = 0.05;
const CONVERSATION_COMPACT_TRIGGER_MAX_TOKENS: u64 = 20_000;

pub struct Handoff {
    pub text: String,
    /// Summary-model usage, billed to the turn.
    pub usage: Option<Usage>,
    /// The usage convention of the adapter that sent the summary.
    pub input_excludes_cache: bool,
    /// Whole milliseconds the summary request took (`generated.diagnostics.durationMs`).
    pub summary_ms: f64,
    /// The route that wrote it; `None` for a source that does not say.
    pub route: Option<SummaryRouteUsed>,
}

/// The conversation summary: whether the pass drops enough to need one, and
/// the summary itself.
#[async_trait]
pub trait HandoffSource: Send + Sync {
    /// Whether a pass that drops this much of the conversation needs a summary. Asked only of a conversation that holds
    /// something to summarize.
    fn triggered(&self, dropped_tokens: u64) -> bool;

    /// Whether [`Self::triggered`] is monotonically non-decreasing in `dropped_tokens`.
    fn is_monotone(&self) -> bool {
        false
    }

    /// Cancel-safe. Called only when [`triggered`](Self::triggered). Each billed summary request is entered in `spent`
    /// as it is answered.
    async fn handoff(&self, messages: &[AgentMessage], budget_tokens: u64, spent: Option<&SummarySpendLog>) -> Result<Handoff, CompactError>;

    /// Shortest handoff body every valid summary from this source must include, used to guard ACP
    /// replay-byte previews against futile summary calls. Custom sources with no required scaffold
    /// return `None`.
    fn minimum_handoff_text(&self) -> Option<String> {
        None
    }

    /// Minimum available ACP replay room (bytes for `\n\n{handoff}`) required before an automatic
    /// compaction (`active_turn = true` or `CompactTrigger::AutoClear`) runs another paid summary
    /// after a prior completed handoff overflowed on this route. `None` when no overflow marker applies.
    fn acp_handoff_room_floor(&self) -> Option<usize> {
        None
    }

    /// Records that a completed ACP handoff overflowed the replay byte limit when only
    /// `available_room_bytes` remained for `\n\n{handoff}`.
    fn record_acp_handoff_overflow(&self, _available_room_bytes: usize) {}

    /// Clears any recorded completed-handoff-overflow marker after an actual successful compaction.
    fn clear_acp_handoff_overflow(&self) {}

    /// This source for the route the run moved to: its window-derived budgets from the route's compaction settings, and
    /// whatever it resolves from the session's route following the seated provider; `None` when it follows nothing.
    fn resized(&self, seated: &SeatedRoute) -> Option<Arc<dyn HandoffSource>> {
        let _ = seated;
        None
    }

    /// The session's background summary; `None` for a source that holds none.
    fn summary_prep(&self) -> Option<Arc<super::prep::SummaryPrep>> {
        None
    }

    /// `Ok` when a summary written now would fork the session's warm cached request (a mode that forks, a warm cache);
    /// else the skip reason.
    fn can_prepare(&self) -> Result<(), &'static str> {
        Err(crate::env::SWAP_UNSUPPORTED)
    }

    /// This summary with the request it forks taken now: a background summary written later forks the request settled
    /// when it was decided on, not whichever the session sent since. `None`: no background summary is written.
    fn pinned(&self) -> Option<Arc<dyn HandoffSource>> {
        None
    }

    /// The summary written by a fork of the session's warm cached request only, never a route's own request; `None` when
    /// no fork can write it. Cancel-safe.
    async fn prepared_handoff(&self, messages: &[AgentMessage], budget_tokens: u64, spent: Option<&SummarySpendLog>) -> Option<Result<Handoff, CompactError>> {
        let _ = (messages, budget_tokens, spent);
        None
    }
}

/// Session facts the rebuild is sized by.
#[derive(Clone, Debug, Default)]
pub struct CompactorConfig {
    pub reserve_tokens: u64,
    /// The hard budget the soft target may widen toward.
    pub max_budget_tokens: u64,
    pub context_window: u64,
    pub handoff_token_cap: Option<u64>,
    /// The session is pinned to a harness preset: an active-turn continuation takes the relaxed tool rule.
    pub relaxed_continuation: bool,
}

impl CompactorConfig {
    /// The policy `settings` resolve to with `auto` forced on, and the sizing a compactor takes from it: a manual or
    /// auto-clear compaction needs the same numbers while automatic compaction is off. `None` when no boundary is known.
    fn sized_by(settings: &CompactSettings) -> Option<(CompactPolicy, Self)> {
        let policy = CompactPolicy::resolve(&CompactSettings { auto: true, ..settings.clone() })?;
        let context_window = policy.context_window.unwrap_or(policy.boundary_tokens);
        let max_budget_tokens = 1.max((context_window as f64 / policy.token_calibration).floor() as u64);
        let config = Self { reserve_tokens: policy.reserve_tokens, max_budget_tokens, context_window, handoff_token_cap: None, relaxed_continuation: false };
        Some((policy, config))
    }
}

/// Everything a pass reads the transcript through.
#[derive(Clone)]
pub struct FreshParts {
    pub media: Arc<dyn MediaMeter>,
    pub replay_owner: ProviderId,
    pub rows: Arc<dyn MessageRows>,
    /// Where the dropped execution is stored; a preview only computes the reference.
    pub archive: Arc<dyn ArtifactStore>,
    pub attachments: Arc<dyn AttachmentSeam>,
    /// The session's sensitive-value redaction, applied before a dropped row's visibility is judged.
    pub redactor: Arc<dyn Redactor>,
    /// The attachment store the transcript reads user text from.
    pub blobs: Arc<dyn BlobReads>,
    pub skills: Option<Arc<dyn CurrentSkills>>,
    pub file_restore: Option<Arc<dyn FileRestorer>>,
}

impl FreshParts {
    fn for_seated(self: &Arc<Self>, seated: &SeatedRoute) -> Arc<Self> {
        match seated.header.get("provider").and_then(serde_json::Value::as_str).map(mixdog_js::js_trim).filter(|p| !p.is_empty()) {
            Some(provider) if provider != self.replay_owner.as_str() => {
                let mut next = (**self).clone();
                next.replay_owner = ProviderId::from(provider);
                Arc::new(next)
            }
            _ => Arc::clone(self),
        }
    }

    fn meter(&self) -> MessageMeter<'_> {
        MessageMeter { media: &*self.media, replay_owner: &self.replay_owner }
    }

    fn replay_meter<'a>(&'a self, trigger: &'a CompactTrigger) -> MessageMeter<'a> {
        match trigger {
            CompactTrigger::Heir(provider) => MessageMeter { media: &*self.media, replay_owner: provider },
            _ => self.meter(),
        }
    }

    fn context<'a>(&'a self, meter: &'a MessageMeter<'a>, preview: bool) -> FreshContext<'a> {
        FreshContext {
            tail: TailContext { meter, rows: &*self.rows, archive: &*self.archive, redactor: &*self.redactor, preview },
            attachments: &*self.attachments,
        }
    }
}

/// The values the always-arming media trigger is judged from.
pub struct TriggerSeams {
    pub tool_media: Arc<dyn ToolMediaMeter>,
    /// The provider takes PDFs natively (false: they lower to text).
    pub native_pdf: bool,
}

pub struct FreshCompactor {
    pub parts: Arc<FreshParts>,
    pub triggers: Option<TriggerSeams>,
    pub summary: Option<Arc<dyn HandoffSource>>,
    pub config: CompactorConfig,
}

/// What a session's compactor is wired from: the route's compaction settings, the transcript
/// seams, and the summary's fork source and route resolver.
pub struct SessionCompactor {
    /// The settings the loop's policy is resolved from; `auto` is not read (see
    /// [`FreshCompactor::for_session`]).
    pub settings: CompactSettings,
    pub parts: Arc<FreshParts>,
    pub triggers: TriggerSeams,
    pub fork: Arc<dyn ForkSource>,
    pub resolver: Arc<dyn RouteResolver>,
    /// `normalizeCompactionSummaryMode(config.compaction)`.
    pub summary_mode: SummaryMode,
    /// `session.compaction.conversationThresholdTokens`.
    pub conversation_threshold_tokens: Option<u64>,
}

fn failure(error: FreshError) -> CompactError {
    CompactError::Failed(error.message().to_owned())
}

fn enforces_acp_handoff_room_floor(request: &CompactRequest<'_>) -> bool {
    request.active_turn || matches!(request.trigger, CompactTrigger::AutoClear | CompactTrigger::CacheExpired)
}

struct PassView<'a> {
    base: &'a [AgentMessage],
    index: &'a SourceIndex,
    history: &'a LazyCostMemo<'a>,
}

enum AnalyticalPlan {
    Proven(bool, Result<AnalyticalSuccess, (FreshError, bool)>),
    NeedsExact,
}

impl FreshCompactor {
    /// A session's compactor, sized by the policy the settings resolve to with `auto` forced
    /// on, because a manual or auto-clear compaction needs the same numbers while automatic
    /// compaction is off. The reserve is the policy's, the window is the session's (else the
    /// boundary), and the hard budget is the window in the provider's calibrated tokens.
    /// `None` when the session knows no boundary: a forced compaction then fails with
    /// "no context window is available".
    pub fn for_session(session: SessionCompactor) -> Option<Arc<Self>> {
        let (summary, config) = PlannedHandoff::for_session(&session)?;
        Some(Arc::new(Self { parts: session.parts, triggers: Some(session.triggers), summary: Some(Arc::new(summary)), config }))
    }

    async fn dropped_by(&self, before: &[AgentMessage], after: &[AgentMessage]) -> Result<(u64, Option<crate::env::Dropped>), CompactError> {
        if after == before {
            return Ok((0, None));
        }
        dropped_summary_async(before, after, &self.parts.rows, &self.parts.redactor, &*self.parts.blobs).await
    }

    fn options(&self, request: &CompactRequest<'_>, handoff_text: String, preview: bool, preview_summary: bool) -> FreshOptions {
        FreshOptions {
            reserve_tokens: self.config.reserve_tokens,
            max_budget_tokens: self.config.max_budget_tokens,
            context_window: self.config.context_window,
            handoff_token_cap: self.config.handoff_token_cap,
            handoff_text,
            active_turn: request.active_turn,
            reference_latest_attachments: request.reference_latest_attachments,
            force: true,
            preview,
            preview_summary,
            require_reduction: request.require_reduction,
            latest_user_prefix: request.latest_user_prefix.to_owned(),
            tail_reminder: request.tail_reminder.map(str::to_owned),
            relaxed_continuation: self.config.relaxed_continuation,
            open_end: false,
        }
    }

    /// A zero-write rebuild; `summarize` lays it out beside a summary with this handoff text, leaving at least
    /// `handoff_room` bytes for it in a byte-limited replay.
    async fn preview(
        &self,
        ctx: &FreshContext<'_>,
        request: &CompactRequest<'_>,
        base: &[AgentMessage],
        index: &SourceIndex,
        summarize: bool,
        handoff_text: String,
        handoff_room: Option<usize>,
    ) -> Result<PlannedFresh, FreshError> {
        let mut history = LazyCostMemo::new(ctx.tail.meter, base);
        let opts = self.options(request, handoff_text, true, summarize);
        let params = CompactParams {
            messages: request.messages,
            budget_tokens: request.budget_tokens,
            opts: &opts,
            resolver: self.parts.skills.as_deref(),
            file_restorer: self.parts.file_restore.as_deref(),
            min_handoff_room_bytes: handoff_room,
        };
        fresh_context_compact_with_index(ctx, base, index, &mut history, &params).await
    }

    /// Whether `planned` no longer holds so much of `before` that a summary has to stand in for it; with `before` unread the
    /// summary decides, its own read of the store failing the pass.
    async fn drops_enough(
        ctx: &FreshContext<'_>,
        source: &dyn HandoffSource,
        before: Option<&Replaceable>,
        planned: &Result<PlannedFresh, FreshError>,
        keeps_summary: bool,
    ) -> bool {
        let Some(before) = before else { return true };
        let Ok(planned) = planned else { return false };
        let Ok(after) = replaceable(ctx, &planned.result.messages).await else { return true };
        let kept = after.conversation + if keeps_summary { after.summary } else { 0 };
        source.triggered((before.summary + before.conversation).saturating_sub(kept))
    }

    /// Decides whether the pass needs a summary, and previews the pass. The measure is what the finished rebuild no longer
    /// holds of the conversation, so whatever a step takes counts (the tail, unbound reasoning, a byte limit): beside a
    /// summary, which the dialogue moves into, or by rules alone, which can cut more tool rounds. Below the threshold an ACP
    /// conversation is still promoted when only a summarized rebuild fits the byte limit.
    async fn plan_preview(
        &self,
        request: &CompactRequest<'_>,
        meter: &MessageMeter<'_>,
        base: &[AgentMessage],
        index: &SourceIndex,
    ) -> (bool, Result<PlannedFresh, FreshError>) {
        let ctx = self.parts.context(meter, true);
        let by_rules = || self.preview(&ctx, request, base, index, false, String::new(), None);
        let Some(source) = self.summary.as_deref() else { return (false, by_rules().await) };
        let live = LiveView::new(base, index);
        let before = replaceable_live(&ctx, &live).await.ok();
        if before.as_ref().is_some_and(|before| !before.readable) {
            return (false, by_rules().await);
        }
        let byte_limited = antigravity_fresh_replay_limit(meter.replay_owner.as_str()).is_some();
        let summarized = self.preview(&ctx, request, base, index, true, String::new(), None).await;
        if !Self::drops_enough(&ctx, source, before.as_ref(), &summarized, false).await {
            let ruled = by_rules().await;
            // A live or restored session can send just the suffix. Only the wire can tell us it needs a full replay.
            let speculative = request.active_turn && request.require_reduction && request.trigger != CompactTrigger::Reactive;
            let promoted = byte_limited && !speculative && matches!(ruled, Err(FreshError::LatestTurnExceeds(_)));
            if !promoted && !Self::drops_enough(&ctx, source, before.as_ref(), &ruled, true).await {
                // Where neither fits, the error names the smaller rebuild.
                return (false, if ruled.is_err() && summarized.is_err() { summarized } else { ruled });
            }
        }
        if !byte_limited {
            return (true, summarized);
        }
        let handoff_room = if enforces_acp_handoff_room_floor(request) { source.acp_handoff_room_floor() } else { None };
        (true, self.preview(&ctx, request, base, index, true, source.minimum_handoff_text().unwrap_or_default(), handoff_room).await)
    }

    async fn eval_analytical(
        &self,
        ctx: &FreshContext<'_>,
        request: &CompactRequest<'_>,
        pass: &PassView<'_>,
        spec: (bool, String, Option<usize>),
    ) -> AnalyticalEval {
        let (summarize, handoff_text, handoff_room) = spec;
        let opts = self.options(request, handoff_text, true, summarize);
        let params = CompactParams {
            messages: request.messages,
            budget_tokens: request.budget_tokens,
            opts: &opts,
            resolver: self.parts.skills.as_deref(),
            file_restorer: self.parts.file_restore.as_deref(),
            min_handoff_room_bytes: handoff_room,
        };
        evaluate_fresh_analytical(ctx, pass.base, pass.index, pass.history, &params).await
    }

    async fn drops_enough_analytical(
        ctx: &FreshContext<'_>,
        source: &dyn HandoffSource,
        live: &LiveView<'_>,
        before: &mut BeforeReplaceable,
        outcome: &Result<AnalyticalSuccess, (FreshError, bool)>,
        keeps_summary: bool,
    ) -> DropsDecision {
        match outcome {
            Err(_) => {
                if before.check_store_err_for_failed_preview(ctx, live).await {
                    DropsDecision::Yes
                } else {
                    DropsDecision::No
                }
            }
            Ok(res) => {
                let Ok(after_max) = replaceable(ctx, &res.finalized).await else {
                    return DropsDecision::Yes;
                };
                let kept_max = after_max.conversation + if keeps_summary { after_max.summary } else { 0 };
                let kept_min = if let Some(fin_min) = res.finalized_min.as_deref() {
                    let Ok(after_min) = replaceable(ctx, fin_min).await else {
                        return DropsDecision::Yes;
                    };
                    after_min.conversation + if keeps_summary { after_min.summary } else { 0 }
                } else if keeps_summary {
                    kept_max.saturating_sub(res.summary_cost.max.saturating_sub(res.summary_cost.min))
                } else {
                    kept_max
                };
                before.drops_enough(ctx, live, source, Bound { min: kept_min, max: kept_max }).await
            }
        }
    }

    /// Zero-throwaway backward analytical equivalent of [`Self::plan_preview`]: returns
    /// `AnalyticalPlan::Proven` whenever every budget, replay, and trigger boundary is proven
    /// outside derived archive/header bounds without materialising a throwaway layout or archive.
    async fn plan_analytical(&self, ctx: &FreshContext<'_>, request: &CompactRequest<'_>, pass: &PassView<'_>) -> AnalyticalPlan {
        let Some(source) = self.summary.as_deref() else {
            return match self.eval_analytical(ctx, request, pass, (false, String::new(), None)).await {
                AnalyticalEval::Ready(res) => AnalyticalPlan::Proven(false, res),
                AnalyticalEval::NeedsExact => AnalyticalPlan::NeedsExact,
            };
        };
        let live = LiveView::new(pass.base, pass.index);
        let mut before = BeforeReplaceable::new(ctx.tail.meter, &live);
        if before.check_readable(ctx, &live).await == BeforeReadability::Unreadable {
            return match self.eval_analytical(ctx, request, pass, (false, String::new(), None)).await {
                AnalyticalEval::Ready(res) => AnalyticalPlan::Proven(false, res),
                AnalyticalEval::NeedsExact => AnalyticalPlan::NeedsExact,
            };
        }
        let byte_limited = antigravity_fresh_replay_limit(ctx.tail.meter.replay_owner.as_str()).is_some();
        let summarized = match self.eval_analytical(ctx, request, pass, (true, String::new(), None)).await {
            AnalyticalEval::Ready(res) => res,
            AnalyticalEval::NeedsExact => return AnalyticalPlan::NeedsExact,
        };
        match Self::drops_enough_analytical(ctx, source, &live, &mut before, &summarized, false).await {
            DropsDecision::TightMargin => return AnalyticalPlan::NeedsExact,
            DropsDecision::Yes => {}
            DropsDecision::No => {
                let ruled = match self.eval_analytical(ctx, request, pass, (false, String::new(), None)).await {
                    AnalyticalEval::Ready(res) => res,
                    AnalyticalEval::NeedsExact => return AnalyticalPlan::NeedsExact,
                };
                let speculative = request.active_turn && request.require_reduction && request.trigger != CompactTrigger::Reactive;
                let promoted = byte_limited && !speculative && matches!(ruled, Err((FreshError::LatestTurnExceeds(_), _)));
                if !promoted {
                    match Self::drops_enough_analytical(ctx, source, &live, &mut before, &ruled, true).await {
                        DropsDecision::TightMargin => return AnalyticalPlan::NeedsExact,
                        DropsDecision::Yes => {}
                        DropsDecision::No => {
                            let chosen = if ruled.is_err() && summarized.is_err() { summarized } else { ruled };
                            return AnalyticalPlan::Proven(false, chosen);
                        }
                    }
                }
            }
        }
        if !byte_limited {
            return AnalyticalPlan::Proven(true, summarized);
        }
        let handoff_room = if enforces_acp_handoff_room_floor(request) { source.acp_handoff_room_floor() } else { None };
        let spec = (true, source.minimum_handoff_text().unwrap_or_default(), handoff_room);
        match self.eval_analytical(ctx, request, pass, spec).await {
            AnalyticalEval::Ready(res) => AnalyticalPlan::Proven(true, res),
            AnalyticalEval::NeedsExact => AnalyticalPlan::NeedsExact,
        }
    }

    async fn prepare_checked(&self, messages: &[AgentMessage]) -> bool {
        if messages.iter().any(|m| matches!(m.message.content, mixdog_core_api::domain::provider::Content::Parts(_))) {
            self.parts.media.prepare(messages).await.is_ok()
        } else {
            true
        }
    }
}

#[async_trait]
impl Compactor for FreshCompactor {
    fn resized(&self, seated: &SeatedRoute) -> Option<Arc<dyn Compactor>> {
        let (_, config) = CompactorConfig::sized_by(&seated.settings)?;
        Some(Arc::new(Self {
            parts: self.parts.for_seated(seated),
            triggers: self.triggers.as_ref().map(|t| TriggerSeams { tool_media: t.tool_media.clone(), native_pdf: t.native_pdf }),
            summary: self.summary.as_ref().map(|summary| summary.resized(seated).unwrap_or_else(|| summary.clone())),
            config: CompactorConfig { handoff_token_cap: self.config.handoff_token_cap, relaxed_continuation: self.config.relaxed_continuation, ..config },
        }))
    }

    fn estimate_tokens(&self, messages: &[AgentMessage]) -> u64 {
        let meter = self.parts.meter();
        let tokens = meter.compact_messages(messages);
        // The transcript estimate prices every PDF as a native document; a provider that takes PDFs as text sends at most the extraction budget.
        match &self.triggers {
            Some(triggers) if !triggers.native_pdf => tokens.saturating_sub(meter.text_pdf_discount(messages)),
            _ => tokens,
        }
    }

    async fn prepare(&self, messages: &[AgentMessage]) {
        let _ = self.prepare_checked(messages).await;
    }

    fn can_memoize_irreducible(&self) -> bool {
        true
    }

    /// Compares like-for-like local estimates using the actual rules; no
    /// model call and no archive write. A summary reserves its output ceiling
    /// instead of assuming a compression ratio.
    async fn reduces(&self, request: &CompactRequest<'_>) -> bool {
        self.reduces_checked(request).await.unwrap_or(false)
    }

    async fn reduces_checked(&self, request: &CompactRequest<'_>) -> Result<bool, ()> {
        let prepared = self.prepare_checked(request.messages).await;
        if request.budget_tokens == 0 {
            return Err(());
        }
        let meter = self.parts.replay_meter(&request.trigger);
        let max_replay_bytes = antigravity_fresh_replay_limit(meter.replay_owner.as_str());
        let ctx = self.parts.context(&meter, true);
        let base = sanitized_cow(request.messages);
        let index = SourceIndex::build(&base);
        let mut history = LazyCostMemo::new(&meter, &base);
        let base_is_raw = matches!(base, Cow::Borrowed(_));
        let analytical = {
            let pass = PassView { base: &base, index: &index, history: &history };
            self.plan_analytical(&ctx, request, &pass).await
        };
        if let AnalyticalPlan::Proven(summary_triggered, outcome) = analytical {
            match outcome {
                Ok(res) => {
                    let reserve = if summary_triggered {
                        Bound {
                            min: SUMMARY_OUTPUT_TOKENS.saturating_sub(res.summary_body_tokens.max),
                            max: SUMMARY_OUTPUT_TOKENS.saturating_sub(res.summary_body_tokens.min),
                        }
                    } else {
                        Bound::exact(0)
                    };
                    let after_no_file = if summary_triggered { res.mandatory_cost.add(res.summary_with_reserve) } else { res.final_tokens };
                    let before_exceeds = |history: &mut LazyCostMemo<'_>, threshold: u64| -> bool {
                        if base_is_raw { history.base_tokens_exceed(threshold) } else { tokens_exceed(&meter, request.messages, threshold) }
                    };
                    let upper_budget = res.budget.max.saturating_add(reserve.max);
                    let token_reduces_opt = if before_exceeds(&mut history, upper_budget) {
                        Some(true)
                    } else if !before_exceeds(&mut history, after_no_file.min) {
                        Some(false)
                    } else {
                        let preview_handoff = if summary_triggered && max_replay_bytes.is_some() {
                            self.summary.as_deref().and_then(HandoffSource::minimum_handoff_text).unwrap_or_default()
                        } else {
                            String::new()
                        };
                        let opts = self.options(request, preview_handoff, true, summary_triggered);
                        let params = CompactParams {
                            messages: request.messages,
                            budget_tokens: request.budget_tokens,
                            opts: &opts,
                            resolver: self.parts.skills.as_deref(),
                            file_restorer: self.parts.file_restore.as_deref(),
                            min_handoff_room_bytes: None,
                        };
                        let after_bound = match preview_file_restore_totals(&ctx, &base, &index, &mut history, &res, &params).await {
                            PreviewFileRestore::Unchanged => Some(after_no_file),
                            PreviewFileRestore::Added(tokens) => Some(Bound::exact(tokens).add(reserve)),
                            PreviewFileRestore::NeedsExact => None,
                        };
                        after_bound.and_then(|bound| {
                            if before_exceeds(&mut history, bound.max) {
                                Some(true)
                            } else if !before_exceeds(&mut history, bound.min) {
                                Some(false)
                            } else {
                                None
                            }
                        })
                    };
                    if let Some(token_reduces) = token_reduces_opt {
                        let reduces = token_reduces
                            || max_replay_bytes.is_some_and(|limit| {
                                res.final_bytes.is_some_and(|b| b.max <= limit) && projected_fresh_replay_bytes(request.messages, request.tail_reminder) > limit
                            });
                        if !reduces && !prepared {
                            return Err(());
                        }
                        return Ok(reduces);
                    }
                }
                Err((FreshError::LatestTurnExceeds(_), _)) if prepared => return Ok(false),
                Err(_) => return Err(()),
            }
        }
        let (summary_triggered, outcome) = self.plan_preview(request, &meter, &base, &index).await;
        match outcome {
            Ok(planned) => {
                let reserve = if summary_triggered { SUMMARY_OUTPUT_TOKENS.saturating_sub(planned.summary_body_tokens) } else { 0 };
                let after = meter.compact_messages(&planned.result.messages) + reserve;
                let token_reduces = if base_is_raw { history.base_tokens_exceed(after) } else { tokens_exceed(&meter, request.messages, after) };
                let byte_reduces = !token_reduces
                    && max_replay_bytes.is_some_and(|limit| {
                        projected_fresh_replay_bytes(&planned.result.messages, request.tail_reminder) <= limit
                            && projected_fresh_replay_bytes(request.messages, request.tail_reminder) > limit
                    });
                let reduces = token_reduces || byte_reduces;
                if !reduces && !prepared {
                    return Err(());
                }
                Ok(reduces)
            }
            Err(FreshError::LatestTurnExceeds(_)) if prepared => Ok(false),
            Err(_) => Err(()),
        }
    }

    async fn preflight_attachments(&self, messages: &[AgentMessage]) -> Option<crate::compact::fresh::Preflight> {
        self.prepare(messages).await;
        let native_pdf = self.triggers.as_ref().is_none_or(|t| t.native_pdf);
        self.parts.attachments.preflight(messages, self.config.context_window, native_pdf).await
    }

    fn request_media(&self, messages: &[AgentMessage]) -> bool {
        self.triggers.as_ref().is_some_and(|t| should_compact_for_request_media(messages, t.native_pdf, &*t.tool_media))
    }

    async fn compact(&self, request: CompactRequest<'_>) -> Result<CompactOutput, CompactError> {
        self.prepare(request.messages).await;
        if request.budget_tokens == 0 {
            return Err(CompactError::Failed("compact: budgetTokens must be > 0".to_owned()));
        }
        let started = tokio::time::Instant::now();
        let meter = self.parts.replay_meter(&request.trigger);
        let max_replay_bytes = antigravity_fresh_replay_limit(meter.replay_owner.as_str());
        let copy = matches!(request.trigger, CompactTrigger::Heir(_));
        let base = sanitized_cow(request.messages);
        let index = SourceIndex::build(&base);
        let base_is_raw = matches!(base, Cow::Borrowed(_));
        let should_summarize = if self.summary.is_some() {
            let preview_ctx = self.parts.context(&meter, true);
            let preview_history = LazyCostMemo::new(&meter, &base);
            let analytical = {
                let pass = PassView { base: &base, index: &index, history: &preview_history };
                self.plan_analytical(&preview_ctx, &request, &pass).await
            };
            match analytical {
                AnalyticalPlan::Proven(summarize, Ok(_)) => summarize,
                AnalyticalPlan::Proven(_, Err((err, false))) => return Err(failure(err)),
                AnalyticalPlan::Proven(_, Err((_, true))) | AnalyticalPlan::NeedsExact => {
                    let (summarize, preview) = self.plan_preview(&request, &meter, &base, &index).await;
                    preview.map_err(failure)?;
                    summarize
                }
            }
        } else {
            false
        };
        let mut usage = None;
        let mut input_excludes_cache = false;
        let mut summary_ms = None;
        let mut summary_route = None;
        let mut handoff_text = String::new();
        if should_summarize && let Some(summary) = self.summary.as_ref() {
            let handoff = summary.handoff(request.messages, request.budget_tokens, request.spent).await?;
            handoff_text = handoff.text;
            usage = handoff.usage;
            input_excludes_cache = handoff.input_excludes_cache;
            summary_ms = Some(handoff.summary_ms);
            summary_route = handoff.route;
        }
        let ctx = self.parts.context(&meter, false);
        let mut history = LazyCostMemo::new(&meter, &base);
        let options = self.options(&request, handoff_text, false, false);
        let params = CompactParams {
            messages: request.messages,
            budget_tokens: request.budget_tokens,
            opts: &options,
            resolver: self.parts.skills.as_deref(),
            file_restorer: self.parts.file_restore.as_deref(),
            min_handoff_room_bytes: None,
        };
        let result = match fresh_context_compact_with_index(&ctx, &base, &index, &mut history, &params).await {
            Ok(planned) => planned.result,
            Err(FreshError::HandoffReplayOverflow { message, available_room_bytes }) => {
                if !copy && let Some(summary) = self.summary.as_ref() {
                    summary.record_acp_handoff_overflow(available_room_bytes);
                }
                return Err(CompactError::Failed(message));
            }
            Err(error) => return Err(failure(error)),
        };
        // A generated summary can differ from its prediction: an automatic
        // result is never equal-sized or larger than the original.
        let reduces = !request.require_reduction || {
            let after_tokens = history.cost(&result.messages);
            let token_reduces = if base_is_raw { history.base_tokens_exceed(after_tokens) } else { tokens_exceed(&meter, request.messages, after_tokens) };
            token_reduces
                || max_replay_bytes.is_some_and(|limit| {
                    projected_fresh_replay_bytes(&result.messages, request.tail_reminder) <= limit
                        && projected_fresh_replay_bytes(request.messages, request.tail_reminder) > limit
                })
        };
        let pipeline_ms = elapsed_ms(started);
        let (messages, dropped_count, dropped, skipped) = if reduces {
            let (dropped_count, dropped) = self.dropped_by(request.messages, &result.messages).await?;
            (result.messages, dropped_count, dropped, false)
        } else {
            (request.messages.to_vec(), 0, None, true)
        };
        if !copy
            && !skipped
            && messages != request.messages
            && let Some(summary) = self.summary.as_ref()
        {
            summary.clear_acp_handoff_overflow();
        }
        Ok(CompactOutput { messages, usage, input_excludes_cache, dropped_count, dropped, skipped, pipeline_ms, summary_ms, summary_route })
    }

    async fn adopted(&self, messages: &[AgentMessage]) {
        let Some(skills) = &self.parts.skills else { return };
        for body in crate::skill_update::latest_skill_bodies(messages) {
            if let Err(error) = skills.activate(&body.name, &body.body).await {
                tracing::warn!(skill = %body.name, %error, "could not activate compacted skill dependencies");
            }
        }
    }

    fn summary_prep(&self) -> Option<Arc<super::prep::SummaryPrep>> {
        self.summary.as_ref()?.summary_prep()
    }

    fn can_prepare_summary(&self) -> Result<(), &'static str> {
        let summary = self.summary.as_ref().map_or(Err(crate::env::SWAP_UNSUPPORTED), |summary| summary.can_prepare());
        // A custom mode is told first: it refuses a held summary however the replay is planned.
        if summary == Err(crate::env::CUSTOM_MODE) {
            return summary;
        }
        // A byte-limited replay is planned whole: a held summary could not be swapped in.
        if antigravity_fresh_replay_limit(self.parts.replay_meter(&CompactTrigger::Auto).replay_owner.as_str()).is_some() {
            return Err(crate::env::SWAP_UNSUPPORTED);
        }
        summary
    }

    fn pin_summary(&self) -> Option<Arc<dyn Compactor>> {
        let summary = self.summary.as_ref()?.pinned()?;
        Some(Arc::new(FreshCompactor { parts: self.parts.clone(), triggers: None, summary: Some(summary), config: self.config.clone() }))
    }

    async fn prepare_summary(&self, messages: &[AgentMessage], budget_tokens: u64, spent: Option<&SummarySpendLog>) -> Option<Result<Handoff, CompactError>> {
        self.prepare(messages).await;
        self.summary.as_ref()?.prepared_handoff(messages, budget_tokens, spent).await
    }

    /// The held summary over the conversation before its anchor, laid out as a compaction then would have been, with the
    /// messages since kept verbatim after it. A byte-limited replay is planned whole, so compacts as usual.
    async fn compact_prepared(&self, request: CompactRequest<'_>, prepared: &super::prep::PreparedSummary) -> Result<CompactOutput, CompactError> {
        // A custom mode's summary is its route's own: one held was written by another model.
        if !crate::env::adopts_prepared(self) {
            return Err(CompactError::Failed(crate::env::CUSTOM_MODE.to_owned()));
        }
        let meter = self.parts.replay_meter(&request.trigger);
        if antigravity_fresh_replay_limit(meter.replay_owner.as_str()).is_some() || prepared.anchor > request.messages.len() {
            return Err(CompactError::Failed(crate::env::SWAP_UNSUPPORTED.to_owned()));
        }
        self.prepare(request.messages).await;
        let started = tokio::time::Instant::now();
        let ctx = self.parts.context(&meter, false);
        let options = self.options(&request, prepared.text.clone(), false, false);
        let result = super::fresh::fresh_context_compact_anchored(
            &ctx,
            request.messages,
            prepared.anchor,
            request.budget_tokens,
            &options,
            self.parts.skills.as_deref(),
            self.parts.file_restore.as_deref(),
        )
        .await
        .map_err(failure)?;
        let reduces = !request.require_reduction || tokens_exceed(&meter, request.messages, meter.compact_messages(&result.messages));
        let pipeline_ms = elapsed_ms(started);
        if !reduces {
            return Ok(CompactOutput {
                messages: request.messages.to_vec(),
                usage: None,
                input_excludes_cache: false,
                dropped_count: 0,
                dropped: None,
                skipped: true,
                pipeline_ms,
                summary_ms: None,
                summary_route: None,
            });
        }
        let (dropped_count, dropped) = self.dropped_by(request.messages, &result.messages).await?;
        // The summary's usage was billed when it was written.
        Ok(CompactOutput {
            messages: result.messages,
            usage: None,
            input_excludes_cache: false,
            dropped_count,
            dropped,
            skipped: false,
            pipeline_ms,
            summary_ms: Some(prepared.summary_ms),
            summary_route: prepared.route.clone(),
        })
    }
}

#[derive(Clone, Debug, Default)]
pub struct SummaryConfig {
    pub mode: SummaryMode,
    pub reserve_tokens: u64,
    pub context_window: u64,
    /// Provider token-count calibration (1.0 when the estimate is exact).
    pub token_calibration: f64,
    /// `compaction.conversationThresholdTokens`, when the operator set one.
    pub conversation_threshold_tokens: Option<u64>,
    /// `handoffTimeoutMs`: the deadline of the summary on each route.
    pub timeout_ms: Option<u64>,
}

/// The conversation summary through the route plan: a fork of the cached
/// request while it is warm, else the Maintainer, a lighter model, and the
/// conversation's own model last.
pub struct PlannedHandoff {
    pub parts: Arc<FreshParts>,
    pub fork: Arc<dyn ForkSource>,
    pub resolver: Arc<dyn RouteResolver>,
    pub config: SummaryConfig,
}

impl PlannedHandoff {
    /// The session's summary and the compactor's sizing, as [`FreshCompactor::for_session`] wires them.
    pub fn for_session(session: &SessionCompactor) -> Option<(Self, CompactorConfig)> {
        let (policy, config) = CompactorConfig::sized_by(&session.settings)?;
        let summary = PlannedHandoff {
            parts: session.parts.clone(),
            fork: session.fork.clone(),
            resolver: session.resolver.clone(),
            config: SummaryConfig {
                mode: session.summary_mode,
                reserve_tokens: policy.reserve_tokens,
                context_window: config.context_window,
                token_calibration: policy.token_calibration,
                conversation_threshold_tokens: session.conversation_threshold_tokens,
                timeout_ms: session.settings.handoff_timeout_ms,
            },
        };
        Some((summary, config))
    }

    /// This plan with the summary budgets and replay meter of the route the run moved to.
    /// The fork source and the route resolver are the caller's to replace.
    pub fn sized(&self, seated: &SeatedRoute) -> Option<Self> {
        let (policy, config) = CompactorConfig::sized_by(&seated.settings)?;
        Some(Self {
            parts: self.parts.for_seated(seated),
            fork: self.fork.clone(),
            resolver: self.resolver.clone(),
            config: SummaryConfig {
                reserve_tokens: policy.reserve_tokens,
                context_window: config.context_window,
                token_calibration: policy.token_calibration,
                timeout_ms: seated.settings.handoff_timeout_ms,
                ..self.config.clone()
            },
        })
    }

    fn calibration(&self) -> f64 {
        if self.config.token_calibration > 0.0 { self.config.token_calibration } else { 1.0 }
    }

    fn threshold(&self) -> u64 {
        let window = self.config.context_window;
        self.config.conversation_threshold_tokens.filter(|t| *t > 0).unwrap_or_else(|| {
            window
                .min(COMPACT_TARGET_MIN_TOKENS)
                .max(((window as f64 * CONVERSATION_COMPACT_TRIGGER_RATIO).ceil() as u64).min(CONVERSATION_COMPACT_TRIGGER_MAX_TOKENS))
        })
    }
}

#[async_trait]
impl HandoffSource for PlannedHandoff {
    fn minimum_handoff_text(&self) -> Option<String> {
        Some(minimum_valid_schema_summary())
    }

    fn resized(&self, seated: &SeatedRoute) -> Option<Arc<dyn HandoffSource>> {
        Some(Arc::new(self.sized(seated)?))
    }

    fn triggered(&self, dropped_tokens: u64) -> bool {
        // A threshold of 1 asks for a summary whatever the size, so also where the rebuild keeps every message.
        ((dropped_tokens as f64 * self.calibration()).ceil() as u64).max(1) >= self.threshold()
    }

    fn is_monotone(&self) -> bool {
        true
    }

    async fn handoff(&self, messages: &[AgentMessage], budget_tokens: u64, spent: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
        let (step, generated) = self.summarize_logged(messages, budget_tokens, spent).await?;
        Ok(handoff_of(step, generated))
    }

    fn can_prepare(&self) -> Result<(), &'static str> {
        if self.config.mode == SummaryMode::Maintainer {
            return Err("maintainer_mode");
        }
        // A background summary forks the conversation's own cached request, so its own model would write it, not the route
        // a custom mode names.
        if self.config.mode == SummaryMode::Custom {
            return Err(crate::env::CUSTOM_MODE);
        }
        // A route whose requests leave no forkable cached request.
        if self.fork.request().is_none() {
            return Err(crate::env::SWAP_UNSUPPORTED);
        }
        if !self.fork.warm() {
            return Err("cold_cache");
        }
        Ok(())
    }

    async fn prepared_handoff(&self, messages: &[AgentMessage], budget_tokens: u64, spent: Option<&SummarySpendLog>) -> Option<Result<Handoff, CompactError>> {
        if self.can_prepare().is_err() {
            return None;
        }
        let forked_only = Plan { fork_first: true, steps: Vec::new() };
        Some(self.summarize_on(messages, budget_tokens, spent, forked_only).await.map(|(step, generated)| handoff_of(step, generated)))
    }

    fn pinned(&self) -> Option<Arc<dyn HandoffSource>> {
        Some(Arc::new(PlannedHandoff { parts: self.parts.clone(), fork: self.fork.clone(), resolver: self.resolver.clone(), config: self.config.clone() }))
    }
}

fn handoff_of(step: RouteStep, generated: Generated) -> Handoff {
    let route = SummaryRouteUsed {
        step: step.name(),
        forked: generated.mode == "shared-prefix",
        provider: generated.provider_name,
        model: generated.model,
        stop: generated.stop.as_ref().map(crate::response::stop_text),
    };
    Handoff {
        text: generated.summary,
        usage: generated.usage,
        input_excludes_cache: generated.input_excludes_cache,
        summary_ms: generated.duration_ms,
        route: Some(route),
    }
}

impl PlannedHandoff {
    /// The summary on the route plan of the session's mode and cache warmth: the step whose route
    /// wrote it, and the run (fork or isolated request, and why a fork fell back).
    pub async fn summarize(&self, messages: &[AgentMessage], budget_tokens: u64) -> Result<(RouteStep, Generated), CompactError> {
        self.summarize_logged(messages, budget_tokens, None).await
    }

    /// [`Self::summarize`] entering each billed request in `spent` as it is answered.
    pub async fn summarize_logged(
        &self,
        messages: &[AgentMessage],
        budget_tokens: u64,
        spent: Option<&SummarySpendLog>,
    ) -> Result<(RouteStep, Generated), CompactError> {
        self.summarize_on(messages, budget_tokens, spent, plan(self.config.mode, self.fork.warm())).await
    }

    async fn summarize_on(
        &self,
        messages: &[AgentMessage],
        budget_tokens: u64,
        spent: Option<&SummarySpendLog>,
        route_plan: Plan,
    ) -> Result<(RouteStep, Generated), CompactError> {
        let meter = self.parts.meter();
        let ctx = self.parts.context(&meter, false);
        let input = conversation_summary_input(&ctx, messages).await?;
        let hard = 1.max((self.config.context_window as f64 / self.calibration()).floor() as u64);
        let cx = SummarizeContext {
            fresh: &ctx,
            fork: &*self.fork,
            resolver: &*self.resolver,
            reserve_tokens: self.config.reserve_tokens,
            compact_budget_tokens: budget_tokens,
            hard_budget_tokens: hard,
            context_window: self.config.context_window,
            conversation_input: &input.messages,
            active_request: input.active_request.as_deref(),
            timeout_ms: self.config.timeout_ms,
            spent,
        };
        summarize_on_plan_with_trim_plan(&cx, &route_plan, input.trim_plan.as_ref()).await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    use mixdog_core_api::domain::provider::{ContentPart, ToolCall};
    use mixdog_protocol::message_class::user_text::{Blobs, ReadError};
    use serde_json::{Value, json};

    use super::*;
    use crate::compact::blob_reads::{StoreUnavailable, StoreWork};
    use crate::compact::estimate::PartMeter;
    use crate::message::ToolKind;
    use crate::offload::Artifact;

    struct NoMedia;
    impl MediaMeter for NoMedia {
        fn part(&self, _: &ContentPart) -> PartMeter {
            PartMeter { text: String::new(), tokens: 0 }
        }
    }

    struct Rows;
    impl MessageRows for Rows {
        fn row(&self, message: &AgentMessage) -> Value {
            crate::message_row::row_of(message)
        }
    }

    struct SwitchableRedactor {
        redact_beta: AtomicBool,
    }

    impl Redactor for SwitchableRedactor {
        fn redact(&self, mut rows: Vec<Value>) -> Vec<Value> {
            let token = if self.redact_beta.load(Ordering::Relaxed) { "SECRET_BETA" } else { "SECRET_ALPHA" };
            for row in &mut rows {
                if let Some(Value::String(s)) = row.get_mut("content")
                    && s.contains(token)
                {
                    *s = s.replace(token, "[redacted]");
                }
            }
            rows
        }
    }

    struct SwitchableArchive {
        fail: AtomicBool,
        persisted: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl ArtifactStore for SwitchableArchive {
        async fn persist(&self, content: &str) -> Option<Artifact> {
            if self.fail.load(Ordering::Relaxed) {
                return None;
            }
            self.persisted.lock().unwrap().push(content.to_owned());
            Some(Artifact {
                display_path: "mem/archive.jsonl".into(),
                path: "mem/archive.jsonl".into(),
                lines: content.lines().count().max(1),
                sha256: "0".repeat(64),
            })
        }

        async fn preview(&self, content: &str) -> Option<Artifact> {
            if self.fail.load(Ordering::Relaxed) {
                return None;
            }
            Some(Artifact {
                display_path: "mem/archive.jsonl".into(),
                path: "mem/archive.jsonl".into(),
                lines: content.lines().count().max(1),
                sha256: "0".repeat(64),
            })
        }
    }

    struct NoAttachments;
    #[async_trait]
    impl AttachmentSeam for NoAttachments {
        async fn reference_media(&self, message: &AgentMessage) -> AgentMessage {
            message.clone()
        }
        fn has_referencable_media(&self, _: &AgentMessage) -> bool {
            false
        }
        fn attachment_tokens(&self, _: &AgentMessage) -> u64 {
            0
        }
    }

    struct EmptyBlobs;
    impl Blobs for EmptyBlobs {
        fn text_within(&self, _: &str, _: u64) -> Result<Option<String>, ReadError> {
            Ok(None)
        }
    }
    #[async_trait]
    impl BlobReads for EmptyBlobs {
        async fn read_with(&self, work: StoreWork) -> Result<(), StoreUnavailable> {
            work(self);
            Ok(())
        }
    }

    struct MutableHandoff {
        room_floor: Mutex<Option<usize>>,
    }

    #[async_trait]
    impl HandoffSource for MutableHandoff {
        fn triggered(&self, dropped_tokens: u64) -> bool {
            dropped_tokens >= 100
        }
        async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
            Ok(Handoff { text: minimum_valid_schema_summary(), usage: None, input_excludes_cache: false, summary_ms: 0.0, route: None })
        }
        fn minimum_handoff_text(&self) -> Option<String> {
            Some(minimum_valid_schema_summary())
        }
        fn acp_handoff_room_floor(&self) -> Option<usize> {
            *self.room_floor.lock().unwrap()
        }
    }

    #[tokio::test]
    async fn decision_never_carries_stale_state_across_mutated_redactor_store_or_inputs() {
        let redactor = Arc::new(SwitchableRedactor { redact_beta: AtomicBool::new(false) });
        let archive = Arc::new(SwitchableArchive { fail: AtomicBool::new(false), persisted: Mutex::new(Vec::new()) });
        let handoff = Arc::new(MutableHandoff { room_floor: Mutex::new(None) });
        let compactor = FreshCompactor {
            parts: Arc::new(FreshParts {
                media: Arc::new(NoMedia),
                replay_owner: ProviderId::from("openai"),
                rows: Arc::new(Rows),
                archive: archive.clone(),
                attachments: Arc::new(NoAttachments),
                redactor: redactor.clone(),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(handoff.clone()),
            config: CompactorConfig {
                reserve_tokens: 1_000,
                max_budget_tokens: 100_000,
                context_window: 100_000,
                handoff_token_cap: None,
                relaxed_continuation: false,
            },
        };

        let mut messages = vec![AgentMessage::user("sys")];
        messages[0].message.role = mixdog_core_api::domain::provider::Role::System;
        for i in 0..45 {
            let mut u = AgentMessage::user(format!("turn {i} SECRET_ALPHA SECRET_BETA {}", "detail ".repeat(140)));
            u.typed = true;
            u.message_id = Some(format!("u-{i}"));
            messages.push(u);
            let cid = format!("c-{i}");
            let mut a = AgentMessage::assistant("checking", vec![ToolCall { id: cid.clone(), name: "read".into(), arguments: json!({}), native_type: None }]);
            a.message_id = Some(format!("a-{i}"));
            messages.push(a);
            let mut t = AgentMessage::tool_text(cid, "body ".repeat(260), ToolKind::Normal);
            t.message_id = Some(format!("t-{i}"));
            messages.push(t);
        }
        let mut latest = AgentMessage::user("final prompt");
        latest.typed = true;
        latest.message_id = Some("u-last".into());
        messages.push(latest);

        fn req(msgs: &[AgentMessage], budget: u64, trigger: CompactTrigger) -> CompactRequest<'_> {
            CompactRequest {
                messages: msgs,
                budget_tokens: budget,
                trigger,
                require_reduction: true,
                reference_latest_attachments: false,
                active_turn: true,
                latest_user_prefix: "",
                tail_reminder: None,
                spent: None,
            }
        }

        // 1. Decision succeeds under initial redactor rules (SECRET_ALPHA).
        assert_eq!(compactor.reduces_checked(&req(&messages, 10_000, CompactTrigger::Auto)).await, Ok(true));

        // 2. Redactor rules switch mid-session before compact() runs; persisted archive MUST use the new rule (SECRET_BETA).
        redactor.redact_beta.store(true, Ordering::Relaxed);
        let out = compactor.compact(req(&messages, 10_000, CompactTrigger::Auto)).await.expect("compact succeeds");
        assert!(!out.skipped);
        let archived = archive.persisted.lock().unwrap().join("\n");
        assert!(!archived.contains("SECRET_BETA"), "new redactor rule must be applied to archive");
        assert!(archived.contains("SECRET_ALPHA"), "old redactor rule must not linger");

        // 3. Budget mutates to 0 after a positive decision: pass must reject immediately.
        assert!(compactor.compact(req(&messages, 0, CompactTrigger::Auto)).await.is_err());

        // 4. Archive store begins failing after a positive decision: pass must fail cleanly.
        archive.fail.store(true, Ordering::Relaxed);
        assert!(compactor.compact(req(&messages, 10_000, CompactTrigger::Auto)).await.is_err());

        // 5. Room floor mutates on ACP heir trigger after decision: pass must reject when room is below floor.
        archive.fail.store(false, Ordering::Relaxed);
        *handoff.room_floor.lock().unwrap() = Some(200_000);
        assert_eq!(compactor.reduces_checked(&req(&messages, 10_000, CompactTrigger::Heir(ProviderId::from("acp-antigravity")))).await, Ok(false));
        assert!(compactor.compact(req(&messages, 10_000, CompactTrigger::Heir(ProviderId::from("acp-antigravity")))).await.is_err());

        // 6. Messages shrink after a positive decision: pass skips rather than acting on the prior decision.
        *handoff.room_floor.lock().unwrap() = None;
        let tiny = vec![messages[0].clone(), messages.last().unwrap().clone()];
        let skipped = compactor.compact(req(&tiny, 10_000, CompactTrigger::Auto)).await.expect("tiny compact succeeds");
        assert!(skipped.skipped);
    }

    struct DynamicSeams {
        redactor_armed: AtomicBool,
        redact_calls: std::sync::atomic::AtomicUsize,
        rows_flipped: AtomicBool,
        attachments_v2: AtomicBool,
        media_tokens: std::sync::atomic::AtomicU64,
        archive_fail: AtomicBool,
        fixed_path: AtomicBool,
        persisted: Mutex<Vec<String>>,
        previewed: Mutex<Vec<String>>,
    }

    impl DynamicSeams {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                redactor_armed: AtomicBool::new(false),
                redact_calls: std::sync::atomic::AtomicUsize::new(0),
                rows_flipped: AtomicBool::new(false),
                attachments_v2: AtomicBool::new(false),
                media_tokens: std::sync::atomic::AtomicU64::new(400),
                archive_fail: AtomicBool::new(false),
                fixed_path: AtomicBool::new(false),
                persisted: Mutex::new(Vec::new()),
                previewed: Mutex::new(Vec::new()),
            })
        }

        fn artifact(&self, content: &str) -> Artifact {
            use sha2::{Digest, Sha256};
            if self.fixed_path.load(Ordering::Relaxed) {
                return Artifact {
                    display_path: "mem/fixed.jsonl".into(),
                    path: "mem/fixed.jsonl".into(),
                    lines: content.lines().count().max(1),
                    sha256: "0".repeat(64),
                };
            }
            let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
            let path = format!("mem/{}.jsonl", &hash[..16]);
            Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash }
        }
    }

    impl MediaMeter for DynamicSeams {
        fn part(&self, _: &ContentPart) -> PartMeter {
            PartMeter { text: String::new(), tokens: self.media_tokens.load(Ordering::Relaxed) }
        }
    }

    impl MessageRows for DynamicSeams {
        fn row(&self, message: &AgentMessage) -> Value {
            let mut map = serde_json::Map::new();
            if self.rows_flipped.load(Ordering::Relaxed) {
                map.insert("content".into(), Value::String(message.text()));
                map.insert("role".into(), Value::String(format!("{:?}", message.role()).to_lowercase()));
            } else {
                map.insert("role".into(), Value::String(format!("{:?}", message.role()).to_lowercase()));
                map.insert("content".into(), Value::String(message.text()));
            }
            Value::Object(map)
        }
    }

    impl Redactor for DynamicSeams {
        fn redact(&self, mut rows: Vec<Value>) -> Vec<Value> {
            self.redact_calls.fetch_add(1, Ordering::Relaxed);
            if self.redactor_armed.load(Ordering::Relaxed) {
                for row in &mut rows {
                    if let Some(content) = row.get("content").and_then(Value::as_str)
                        && content.contains("MID_HANDOFF_SECRET")
                    {
                        row["content"] = Value::String(content.replace("MID_HANDOFF_SECRET", "[redacted]"));
                    }
                }
            }
            rows
        }
    }

    #[async_trait]
    impl ArtifactStore for DynamicSeams {
        async fn persist(&self, content: &str) -> Option<Artifact> {
            if self.archive_fail.load(Ordering::Relaxed) {
                return None;
            }
            self.persisted.lock().unwrap().push(content.to_owned());
            Some(self.artifact(content))
        }
        async fn preview(&self, content: &str) -> Option<Artifact> {
            if self.archive_fail.load(Ordering::Relaxed) {
                return None;
            }
            self.previewed.lock().unwrap().push(content.to_owned());
            Some(self.artifact(content))
        }
        fn is_uniform_content_addressed(&self) -> bool {
            !self.fixed_path.load(Ordering::Relaxed)
        }
    }

    #[async_trait]
    impl AttachmentSeam for DynamicSeams {
        async fn reference_media(&self, message: &AgentMessage) -> AgentMessage {
            let mut out = message.clone();
            let label = if self.attachments_v2.load(Ordering::Relaxed) { "[ref-v2]" } else { "[ref-v1]" };
            out.message.content = mixdog_core_api::domain::provider::Content::Text(label.into());
            out
        }
        fn has_referencable_media(&self, message: &AgentMessage) -> bool {
            matches!(&message.message.content, mixdog_core_api::domain::provider::Content::Parts(p) if p.iter().any(|part| matches!(part, ContentPart::Image(_))))
        }
        fn attachment_tokens(&self, message: &AgentMessage) -> u64 {
            if self.has_referencable_media(message) { 1_000 } else { 0 }
        }
    }

    struct MutatingHandoff {
        seams: Arc<DynamicSeams>,
        fail_archive_on_min: bool,
    }

    #[async_trait]
    impl HandoffSource for MutatingHandoff {
        fn triggered(&self, dropped_tokens: u64) -> bool {
            dropped_tokens >= 10
        }
        fn is_monotone(&self) -> bool {
            true
        }
        fn minimum_handoff_text(&self) -> Option<String> {
            self.seams.redactor_armed.store(true, Ordering::Relaxed);
            if self.fail_archive_on_min {
                self.seams.archive_fail.store(true, Ordering::Relaxed);
            }
            Some("## Goal\n- stay fresh".into())
        }
        async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
            self.seams.redactor_armed.store(true, Ordering::Relaxed);
            self.seams.rows_flipped.store(true, Ordering::Relaxed);
            self.seams.attachments_v2.store(true, Ordering::Relaxed);
            self.seams.media_tokens.store(1_500, Ordering::Relaxed);
            Ok(Handoff { text: "## Goal\n- fresh summary".into(), usage: None, input_excludes_cache: false, summary_ms: 1.0, route: None })
        }
    }

    #[tokio::test]
    async fn compact_refuses_stale_redactor_rows_attachments_and_media_across_handoff() {
        use crate::message::Source;
        use mixdog_core_api::domain::provider::{Content, ImageSource};

        let seams = DynamicSeams::new();
        let compactor = FreshCompactor {
            parts: Arc::new(FreshParts {
                media: seams.clone(),
                replay_owner: ProviderId::from("openai"),
                rows: seams.clone(),
                archive: seams.clone(),
                attachments: seams.clone(),
                redactor: seams.clone(),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(Arc::new(MutatingHandoff { seams: seams.clone(), fail_archive_on_min: false })),
            config: CompactorConfig {
                reserve_tokens: 1_000,
                max_budget_tokens: 20_000,
                context_window: 20_000,
                handoff_token_cap: None,
                relaxed_continuation: false,
            },
        };

        let mut img_turn = AgentMessage::user_content(Content::Parts(vec![
            ContentPart::Text("old image".into(), None),
            ContentPart::Image(ImageSource::Url("https://example.com/1.png".into())),
        ]));
        img_turn.message_id = Some("m1".into());
        let mut secret_turn = AgentMessage::user(format!("old turn holding MID_HANDOFF_SECRET {}", "detail ".repeat(400)));
        secret_turn.message_id = Some("m2".into());
        let mut latest = AgentMessage::user("latest question");
        latest.message_id = Some("m3".into());
        let messages = vec![img_turn, secret_turn, latest];

        let req = CompactRequest {
            messages: &messages,
            budget_tokens: 8_000,
            trigger: CompactTrigger::Auto,
            active_turn: false,
            reference_latest_attachments: false,
            require_reduction: true,
            latest_user_prefix: "",
            tail_reminder: None,
            spent: None,
        };

        let out = compactor.compact(req).await.expect("compaction succeeds");
        assert!(!out.skipped);
        let persisted = seams.persisted.lock().unwrap();
        assert_eq!(persisted.len(), 1);
        assert!(!persisted[0].contains("MID_HANDOFF_SECRET"), "real archive must redact under post-handoff rules");
        assert!(persisted[0].contains("[redacted]"));
        assert!(persisted[0].contains("[ref-v2]"), "real archive must use post-handoff attachment reference");
        assert!(!persisted[0].contains("[ref-v1]"));

        // Summary header hash must match post-handoff rows (flipped key order + [ref-v2]), not preview rows.
        let mut expected_live = messages.clone();
        expected_live[0].message.content = Content::Text("[ref-v2]".into());
        let expected_header = super::super::fresh::compact_header(&*seams, &expected_live);
        let summary_msg = out.messages.iter().find(|m| m.source == Some(Source::CompactSummary)).expect("summary present");
        assert!(summary_msg.text().starts_with(&expected_header), "summary header must reflect post-handoff rows");

        // Post-handoff media token increase (400 -> 1500) must be observed by compact()'s reduction check.
        let seams_media = DynamicSeams::new();
        seams_media.media_tokens.store(50, Ordering::Relaxed);
        let compactor_media = FreshCompactor {
            parts: Arc::new(FreshParts {
                media: seams_media.clone(),
                replay_owner: ProviderId::from("openai"),
                rows: seams_media.clone(),
                archive: seams_media.clone(),
                attachments: seams_media.clone(),
                redactor: seams_media.clone(),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(Arc::new(MutatingHandoff { seams: seams_media.clone(), fail_archive_on_min: false })),
            config: CompactorConfig {
                reserve_tokens: 1_000,
                max_budget_tokens: 20_000,
                context_window: 20_000,
                handoff_token_cap: None,
                relaxed_continuation: false,
            },
        };
        let short_media_msgs = vec![messages[0].clone(), AgentMessage::user("short"), messages[2].clone()];
        let out_media = compactor_media
            .compact(CompactRequest {
                messages: &short_media_msgs,
                budget_tokens: 8_000,
                trigger: CompactTrigger::Auto,
                active_turn: false,
                reference_latest_attachments: false,
                require_reduction: true,
                latest_user_prefix: "",
                tail_reminder: None,
                spent: None,
            })
            .await
            .expect("media-mutating compact succeeds");
        // With post-handoff media=1500, before_tokens > after_tokens so compact MUST NOT skip (stale 50 would skip).
        assert!(!out_media.skipped, "compact() must observe post-handoff MediaMeter increase instead of stale pre-handoff tokens");
    }

    #[tokio::test]
    async fn antigravity_plan_preview_refuses_stale_redactor_between_rebuilds() {
        let make_compactor = |seams: Arc<DynamicSeams>, fail_on_min: bool| FreshCompactor {
            parts: Arc::new(FreshParts {
                media: seams.clone(),
                replay_owner: ProviderId::from("acp-antigravity"),
                rows: seams.clone(),
                archive: seams.clone(),
                attachments: seams.clone(),
                redactor: seams.clone(),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(Arc::new(MutatingHandoff { seams, fail_archive_on_min: fail_on_min })),
            config: CompactorConfig {
                reserve_tokens: 1_000,
                max_budget_tokens: 20_000,
                context_window: 20_000,
                handoff_token_cap: None,
                relaxed_continuation: false,
            },
        };

        let mut old1 = AgentMessage::user(format!("contains MID_HANDOFF_SECRET {}", "context ".repeat(1_200)));
        old1.message_id = Some("m1".into());
        let mut old2 = AgentMessage::user(format!("more conversation {}", "history ".repeat(1_200)));
        old2.message_id = Some("m2".into());
        let mut latest = AgentMessage::user("latest question");
        latest.message_id = Some("m3".into());
        let messages = vec![old1, old2, latest];

        let req = CompactRequest {
            messages: &messages,
            budget_tokens: 8_000,
            trigger: CompactTrigger::Auto,
            active_turn: false,
            reference_latest_attachments: false,
            require_reduction: true,
            latest_user_prefix: "",
            tail_reminder: None,
            spent: None,
        };

        // 1. Exact plan_preview fallback (triggered when store is unbounded): both preview rebuilds run freshly.
        let seams_exact = DynamicSeams::new();
        seams_exact.fixed_path.store(true, Ordering::Relaxed);
        let compactor_exact = make_compactor(seams_exact.clone(), false);
        let reduces = compactor_exact.reduces_checked(&req).await.expect("decision succeeds");
        assert!(reduces);
        let full_previews: Vec<String> = seams_exact.previewed.lock().unwrap().iter().filter(|s| s.len() > 16).cloned().collect();
        assert_eq!(full_previews.len(), 2, "both Antigravity preview rebuilds must preview freshly");
        assert!(full_previews[0].contains("MID_HANDOFF_SECRET"), "first preview ran before rule change");
        assert!(!full_previews[1].contains("MID_HANDOFF_SECRET"), "second preview must redact with updated rules");
        assert!(full_previews[1].contains("[redacted]"));

        // 2. Analytical path with content-addressed store: never leaks unredacted transcript into previews,
        //    and still re-probes archive store freshly on rebuild 2 (does not carry ProbeArchive across rebuilds).
        let seams_analytical = DynamicSeams::new();
        let compactor_analytical = make_compactor(seams_analytical.clone(), false);
        assert_eq!(compactor_analytical.reduces_checked(&req).await, Ok(true));
        let analytical_previews = seams_analytical.previewed.lock().unwrap();
        assert!(analytical_previews.iter().all(|s| !s.contains("MID_HANDOFF_SECRET")), "analytical probes must never serialize transcript");
        assert_eq!(analytical_previews.len(), 4, "each of the two Antigravity analytical rebuilds probes freshly");

        // 3. If archive store starts failing between rebuild 1 and rebuild 2, rebuild 2 must refuse stale template and fall back cleanly.
        let seams_fail = DynamicSeams::new();
        let compactor_fail = make_compactor(seams_fail.clone(), true);
        let meter = compactor_fail.parts.replay_meter(&req.trigger);
        let base = sanitized_cow(req.messages);
        let index = SourceIndex::build(&base);
        {
            let ctx = compactor_fail.parts.context(&meter, true);
            let history = LazyCostMemo::new(&meter, &base);
            let pass = PassView { base: &base, index: &index, history: &history };
            assert!(
                matches!(compactor_fail.plan_analytical(&ctx, &req, &pass).await, AnalyticalPlan::NeedsExact),
                "rebuild 2 seeing preview None must fall back to exact instead of reusing rebuild 1 or failing"
            );
        }
        let (sum_exact, res_exact) = compactor_fail.plan_preview(&req, &meter, &base, &index).await;
        assert!(sum_exact);
        let summary_text = res_exact
            .expect("exact fallback succeeds")
            .result
            .messages
            .iter()
            .find(|m| m.source == Some(crate::message::Source::CompactSummary))
            .unwrap()
            .text();
        assert!(!summary_text.contains(super::super::fresh::TRANSCRIPT_POINTER_LEAD));
    }

    #[tokio::test]
    async fn before_replaceable_does_not_early_exit_for_non_monotone_handoff_source() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct NonMonotoneHandoff {
            handoff_calls: AtomicUsize,
        }
        #[async_trait]
        impl HandoffSource for NonMonotoneHandoff {
            fn triggered(&self, dropped_tokens: u64) -> bool {
                // Non-monotonic: true for small drops (1..=350), false for larger drops (> 350).
                dropped_tokens > 0 && dropped_tokens <= 350
            }
            async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
                self.handoff_calls.fetch_add(1, Ordering::Relaxed);
                Ok(Handoff { text: "## Goal\n- unexpected".into(), usage: None, input_excludes_cache: false, summary_ms: 1.0, route: None })
            }
        }

        let seams = DynamicSeams::new();
        let source = Arc::new(NonMonotoneHandoff { handoff_calls: AtomicUsize::new(0) });
        assert!(!source.is_monotone(), "custom HandoffSource defaults to non-monotone");
        let messages = vec![
            AgentMessage::user("alpha ".repeat(160)),
            AgentMessage::user("beta ".repeat(160)),
            AgentMessage::user("gamma ".repeat(160)),
            AgentMessage::user("delta ".repeat(160)),
            AgentMessage::user("latest question"),
        ];
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &*seams, replay_owner: &owner };
        let ctx = FreshContext { tail: TailContext { meter: &meter, rows: &*seams, archive: &*seams, redactor: &*seams, preview: true }, attachments: &*seams };
        let base = sanitized_cow(&messages);
        let index = SourceIndex::build(&base);
        let live = LiveView::new(&base, &index);
        let full = replaceable_live(&ctx, &live).await.expect("replaceable");
        assert!(full.conversation > 600, "full conversation ({}) must exceed 350 so full drop does not trigger", full.conversation);

        // 1. Direct BeforeReplaceable check: must NOT early-exit on the last 1-2 messages (which drop <= 350).
        let mut before = BeforeReplaceable::new(&meter, &live);
        assert_eq!(before.check_readable(&ctx, &live).await, BeforeReadability::Readable);
        let dec = before.drops_enough(&ctx, &live, &*source, Bound::exact(0)).await;
        assert_eq!(dec, DropsDecision::No, "non-monotone source must evaluate exact full drop, not partial suffix");

        // 2. Non-exact kept bound on a non-monotone source must return TightMargin.
        let dec_ambig = before.drops_enough(&ctx, &live, &*source, Bound { min: 10, max: 20 }).await;
        assert_eq!(dec_ambig, DropsDecision::TightMargin);

        // 3. End-to-end FreshCompactor::compact must NOT trigger handoff.
        let compactor = FreshCompactor {
            parts: Arc::new(FreshParts {
                media: seams.clone(),
                replay_owner: ProviderId::from("openai"),
                rows: seams.clone(),
                archive: seams.clone(),
                attachments: seams.clone(),
                redactor: seams.clone(),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(source.clone()),
            config: CompactorConfig {
                reserve_tokens: 1_000,
                max_budget_tokens: 20_000,
                context_window: 20_000,
                handoff_token_cap: None,
                relaxed_continuation: false,
            },
        };
        let out = compactor
            .compact(CompactRequest {
                messages: &messages,
                budget_tokens: 8_000,
                trigger: CompactTrigger::Auto,
                active_turn: false,
                reference_latest_attachments: false,
                require_reduction: false,
                latest_user_prefix: "",
                tail_reminder: None,
                spent: None,
            })
            .await
            .expect("compact succeeds without invoking non-monotone handoff");
        assert_eq!(source.handoff_calls.load(Ordering::Relaxed), 0, "handoff must not run when full drop > 350");
        assert!(!out.messages.iter().any(|m| m.source == Some(crate::message::Source::CompactSummary)));
    }
}
