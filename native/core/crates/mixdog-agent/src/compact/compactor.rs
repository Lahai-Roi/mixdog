//! The loop's [`Compactor`]: the rule-only rebuild, with a model-written
//! handoff replacing the conversation when a pass drops enough of it to need
//! one.

use std::sync::Arc;

use super::blob_reads::BlobReads;
use async_trait::async_trait;
use mixdog_core_api::domain::provider::Usage;
use mixdog_protocol::ProviderId;

use super::conversation::ReplaceableWalk;
use super::conversation::conversation_summary_input;
use super::conversation::replaceable;
use super::dropped::Redactor;
use super::dropped::dropped_summary_async;
use super::estimate::MediaMeter;
use super::estimate::MessageMeter;
use super::estimate::tokens_exceed;
use super::execution_tail::MessageRows;
use super::execution_tail::TailContext;
use super::execution_tail::least_verbatim_tokens;
use super::file_restore::FileRestorer;
use super::file_restore::RestoreTime;
use super::fresh::AttachmentSeam;
use super::fresh::FreshContext;
use super::fresh::FreshError;
use super::fresh::FreshInput;
use super::fresh::FreshOptions;
use super::fresh::FreshParams;
use super::fresh::PlannedFresh;
use super::fresh::analytical_preview;
use super::fresh::antigravity_fresh_replay_limit;
use super::fresh::fresh_context_compact_input;
use super::fresh::fresh_context_compact_messages_with_skills;
use super::fresh::projected_fresh_replay_bytes;
use super::sizes::CompactSizes;
use super::skills::CurrentSkills;
use super::summary::hold_to_size;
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
    /// Provider token-count calibration (1.0 when the estimate is exact).
    pub token_calibration: f64,
    pub handoff_token_cap: Option<u64>,
    /// The session is pinned to a harness preset: an active-turn continuation takes the relaxed tool rule.
    pub relaxed_continuation: bool,
    pub sizes: CompactSizes,
    /// The size restored files and skills may fill the rebuilt conversation up to; `None` leaves them the soft target.
    pub restore_ceiling: Option<u64>,
}

impl CompactorConfig {
    /// The policy `settings` resolve to with `auto` forced on, and the sizing a compactor takes from it: a manual or
    /// auto-clear compaction needs the same numbers while automatic compaction is off. `None` when no boundary is known.
    fn sized_by(settings: &CompactSettings) -> Option<(CompactPolicy, Self)> {
        let policy = CompactPolicy::resolve(&CompactSettings { auto: true, ..settings.clone() })?;
        let context_window = policy.context_window.unwrap_or(policy.boundary_tokens);
        let max_budget_tokens = 1.max((context_window as f64 / policy.token_calibration).floor() as u64);
        let config = Self {
            reserve_tokens: policy.reserve_tokens,
            max_budget_tokens,
            context_window,
            token_calibration: policy.token_calibration,
            handoff_token_cap: None,
            relaxed_continuation: false,
            sizes: CompactSizes::of(settings.agent_owner),
            restore_ceiling: Some(policy.restore_ceiling()),
        };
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

    fn options(&self, request: &CompactRequest<'_>, handoff_text: String, preview: bool, preview_summary: bool, time: &RestoreTime) -> FreshOptions {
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
            token_calibration: self.config.token_calibration,
            sizes: self.config.sizes,
            restore_ceiling: self.config.restore_ceiling,
            restore_time: time.clone(),
            summary_ends: None,
        }
    }

    fn params<'a>(&'a self, budget_tokens: u64, opts: &'a FreshOptions, min_handoff_room_bytes: Option<usize>, exact: bool) -> FreshParams<'a> {
        let (resolver, file_restorer) = (self.parts.skills.as_deref(), self.parts.file_restore.as_deref());
        FreshParams { budget_tokens, opts, resolver, file_restorer, min_handoff_room_bytes, exact }
    }

    /// A zero-write rebuild; `summarize` lays it out beside a summary with this handoff text, leaving at least
    /// `handoff_room` bytes for it in a byte-limited replay. A refusal is always an `exact` one: placeholders overstate the
    /// rebuild.
    #[allow(clippy::too_many_arguments, reason = "the pass and what it is laid out for")]
    async fn preview(
        &self,
        ctx: &FreshContext<'_>,
        request: &CompactRequest<'_>,
        input: &FreshInput<'_>,
        summarize: bool,
        handoff_text: String,
        handoff_room: Option<usize>,
        time: &RestoreTime,
        exact: bool,
    ) -> Result<PlannedFresh, FreshError> {
        let opts = self.options(request, handoff_text, true, summarize, time);
        let planned = fresh_context_compact_input(ctx, input, &self.params(request.budget_tokens, &opts, handoff_room, exact)).await;
        if planned.is_ok() || exact || !analytical_preview(ctx, &opts) {
            return planned;
        }
        fresh_context_compact_input(ctx, input, &self.params(request.budget_tokens, &opts, handoff_room, true)).await
    }
    /// Whether `planned` no longer holds so much of `before` that a summary has to stand in for it; where the store cannot be
    /// read the summary decides, its own read failing the pass.
    async fn drops_enough(
        ctx: &FreshContext<'_>,
        source: &dyn HandoffSource,
        before: &mut ReplaceableWalk<'_>,
        planned: &Result<PlannedFresh, FreshError>,
        keeps_summary: bool,
    ) -> bool {
        let Ok(planned) = planned else { return before.check_stored_text(ctx).await.is_err() };
        let Ok(after) = replaceable(ctx, &planned.result.messages).await else { return true };
        let kept = after.conversation + if keeps_summary { after.summary } else { 0 };
        before.drops_enough(ctx, source, kept).await.unwrap_or(true)
    }

    /// Decides whether the pass needs a summary, and previews the pass. The measure is what the finished rebuild no longer
    /// holds of the conversation, so whatever a step takes counts (the tail, unbound reasoning, a byte limit): beside a
    /// summary, which the dialogue moves into, or by rules alone, which can cut more tool rounds. Below the threshold an ACP
    /// conversation is still promoted when only a summarized rebuild fits the byte limit. A pass found to need no summary, or
    /// refused, is measured on `exact` names whatever was asked.
    async fn plan_preview(
        &self,
        request: &CompactRequest<'_>,
        meter: &MessageMeter<'_>,
        time: &RestoreTime,
        mut exact: bool,
    ) -> (bool, Result<PlannedFresh, FreshError>) {
        let ctx = self.parts.context(meter, true);
        let input = FreshInput::read(&ctx, request.messages).await;
        let by_rules = |exact: bool| self.preview(&ctx, request, &input, false, String::new(), None, time, exact);
        let Some(source) = self.summary.as_deref() else { return (false, by_rules(exact).await) };
        let mut before = ReplaceableWalk::new(meter, &input.source);
        if matches!(before.readable(&ctx).await, Ok(false)) {
            return (false, by_rules(exact).await);
        }
        let byte_limited = antigravity_fresh_replay_limit(meter.replay_owner.as_str()).is_some();
        let summarized = loop {
            let summarized = self.preview(&ctx, request, &input, true, String::new(), None, time, exact).await;
            if Self::drops_enough(&ctx, source, &mut before, &summarized, false).await {
                break summarized;
            }
            let ruled = by_rules(exact).await;
            // A live or restored session can send just the suffix. Only the wire can tell us it needs a full replay.
            let speculative = request.active_turn && request.require_reduction && request.trigger != CompactTrigger::Reactive;
            let promoted = byte_limited && !speculative && matches!(ruled, Err(FreshError::LatestTurnExceeds(_)));
            if promoted || Self::drops_enough(&ctx, source, &mut before, &ruled, true).await {
                break summarized;
            }
            // Placeholder names overstate what is kept, so understate what is dropped.
            if [&summarized, &ruled].into_iter().flatten().any(|planned| !planned.exact) {
                exact = true;
                continue;
            }
            // Where neither fits, the error names the smaller rebuild.
            return (false, if ruled.is_err() && summarized.is_err() { summarized } else { ruled });
        };
        if !byte_limited {
            return (true, summarized);
        }
        let handoff_room = if enforces_acp_handoff_room_floor(request) { source.acp_handoff_room_floor() } else { None };
        (true, self.preview(&ctx, request, &input, true, source.minimum_handoff_text().unwrap_or_default(), handoff_room, time, exact).await)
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

    fn held_tokens(&self, messages: &[AgentMessage]) -> u64 {
        let meter = self.parts.meter();
        least_verbatim_tokens(&self.parts.context(&meter, true).tail, messages)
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
        let mut exact = false;
        loop {
            let (summary_triggered, outcome) = self.plan_preview(request, &meter, &RestoreTime::default(), exact).await;
            let planned = match outcome {
                Ok(planned) => planned,
                Err(FreshError::LatestTurnExceeds(_)) if prepared => return Ok(false),
                Err(_) => return Err(()),
            };
            let reserve = if summary_triggered { SUMMARY_OUTPUT_TOKENS.saturating_sub(planned.summary_body_tokens) } else { 0 };
            let after = meter.compact_messages(&planned.result.messages) + reserve;
            let token_reduces = tokens_exceed(&meter, request.messages, after);
            let byte_reduces = !token_reduces
                && max_replay_bytes.is_some_and(|limit| {
                    projected_fresh_replay_bytes(&planned.result.messages, request.tail_reminder) <= limit
                        && projected_fresh_replay_bytes(request.messages, request.tail_reminder) > limit
                });
            if token_reduces || byte_reduces {
                return Ok(true);
            }
            if planned.exact {
                return if prepared { Ok(false) } else { Err(()) };
            }
            exact = true;
        }
    }

    async fn summary_reduces(&self, request: &CompactRequest<'_>) -> bool {
        let meter = self.parts.replay_meter(&request.trigger);
        let ctx = self.parts.context(&meter, true);
        let input = FreshInput::read(&ctx, request.messages).await;
        let mut exact = false;
        loop {
            let Ok(planned) = self.preview(&ctx, request, &input, true, String::new(), None, &RestoreTime::default(), exact).await else {
                return false;
            };
            let after = meter.compact_messages(&planned.result.messages) + SUMMARY_OUTPUT_TOKENS.saturating_sub(planned.summary_body_tokens);
            let reduces = tokens_exceed(&meter, request.messages, after);
            if reduces || planned.exact {
                return reduces;
            }
            exact = true;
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
        let restore_time = RestoreTime::default();
        let should_summarize = if self.summary.is_some() {
            let (summarize, preview) = self.plan_preview(&request, &meter, &restore_time, false).await;
            preview.map_err(failure)?;
            summarize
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
        let options = self.options(&request, handoff_text, false, false, &restore_time);
        let result = match fresh_context_compact_messages_with_skills(
            &ctx,
            request.messages,
            request.budget_tokens,
            &options,
            self.parts.skills.as_deref(),
            self.parts.file_restore.as_deref(),
        )
        .await
        {
            Ok(result) => result,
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
            tokens_exceed(&meter, request.messages, meter.compact_messages(&result.messages))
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

    /// The held summary over the conversation before its anchor, laid out as a compaction now would be: the messages since
    /// are all kept, in the allowance every compaction has. A byte-limited replay is planned whole, so compacts as usual.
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
        let options =
            FreshOptions { summary_ends: Some(prepared.anchor), ..self.options(&request, prepared.text.clone(), false, false, &RestoreTime::default()) };
        let result = fresh_context_compact_messages_with_skills(
            &ctx,
            request.messages,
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
    pub sizes: CompactSizes,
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
                sizes: config.sizes,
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
                sizes: config.sizes,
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
            summary_tokens: self.config.sizes.summary,
            conversation_input: &input.messages,
            active_request: input.active_request.as_deref(),
            timeout_ms: self.config.timeout_ms,
            spent,
        };
        let (step, generated) = summarize_on_plan_with_trim_plan(&cx, &route_plan, input.trim_plan.as_ref()).await?;
        let most = (self.config.sizes.summary as f64 / self.calibration()) as u64;
        Ok((step, Generated { summary: hold_to_size(&generated.summary, most), ..generated }))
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
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 100_000, context_window: 100_000, ..CompactorConfig::default() },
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
                persisted: Mutex::new(Vec::new()),
                previewed: Mutex::new(Vec::new()),
            })
        }

        fn artifact(&self, content: &str) -> Artifact {
            use sha2::{Digest, Sha256};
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
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 20_000, context_window: 20_000, ..CompactorConfig::default() },
        };

        let reply = |text: &str| AgentMessage::assistant(text, Vec::new());
        let mut img_turn = AgentMessage::user_content(Content::Parts(vec![
            ContentPart::Text("old image".into(), None),
            ContentPart::Image(ImageSource::Url("https://example.com/1.png".into())),
        ]));
        img_turn.message_id = Some("m1".into());
        let mut secret_turn = reply(&format!("old turn holding MID_HANDOFF_SECRET {}", "detail ".repeat(400)));
        secret_turn.message_id = Some("m2".into());
        let mut latest = AgentMessage::user("latest question");
        latest.message_id = Some("m3".into());
        let messages = vec![img_turn, secret_turn, AgentMessage::user("go on with that"), reply("done"), latest];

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
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 20_000, context_window: 20_000, ..CompactorConfig::default() },
        };
        let mut short_media_msgs = messages.clone();
        short_media_msgs[1] = reply(&"detail ".repeat(200));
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
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 20_000, context_window: 20_000, ..CompactorConfig::default() },
        };

        let reply = |text: String| AgentMessage::assistant(text, Vec::new());
        let messages = vec![
            AgentMessage::user("start"),
            reply(format!("contains MID_HANDOFF_SECRET {}", "context ".repeat(1_200))),
            AgentMessage::user("go on with that"),
            reply(format!("more conversation {}", "history ".repeat(1_200))),
            AgentMessage::user("and the rest"),
            reply(format!("the last of it {}", "outcome ".repeat(1_200))),
            AgentMessage::user("latest question"),
        ];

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

        // 1. Both preview rebuilds name the archive afresh.
        let seams = DynamicSeams::new();
        assert_eq!(make_compactor(seams.clone(), false).reduces_checked(&req).await, Ok(true));
        let full_previews = seams.previewed.lock().unwrap().clone();
        assert_eq!(full_previews.len(), 2, "both Antigravity preview rebuilds must preview freshly");
        assert!(full_previews[0].contains("MID_HANDOFF_SECRET"), "first preview ran before rule change");
        assert!(!full_previews[1].contains("MID_HANDOFF_SECRET"), "second preview must redact with updated rules");
        assert!(full_previews[1].contains("[redacted]"));

        // 2. Where the store fails from the second rebuild on, that one names no archive instead of the first one's.
        let seams_fail = DynamicSeams::new();
        let compactor_fail = make_compactor(seams_fail.clone(), true);
        let meter = compactor_fail.parts.replay_meter(&req.trigger);
        let (summarized, planned) = compactor_fail.plan_preview(&req, &meter, &RestoreTime::default(), false).await;
        assert!(summarized);
        let summary_text = planned
            .expect("a rebuild without an archive")
            .result
            .messages
            .iter()
            .find(|m| m.source == Some(crate::message::Source::CompactSummary))
            .unwrap()
            .text();
        assert!(!summary_text.contains(super::super::fresh::TRANSCRIPT_POINTER_LEAD));
    }

    /// Defect caught: a walk that stops once the newest messages settle the question answered other than the whole
    /// conversation measured.
    #[tokio::test]
    async fn a_walk_back_decides_what_the_whole_conversation_decides() {
        struct From(u64);
        #[async_trait]
        impl HandoffSource for From {
            fn triggered(&self, dropped_tokens: u64) -> bool {
                dropped_tokens >= self.0
            }
            fn is_monotone(&self) -> bool {
                true
            }
            async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
                unreachable!()
            }
        }
        let seams = DynamicSeams::new();
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &*seams, replay_owner: &owner };
        let ctx = FreshContext { tail: TailContext { meter: &meter, rows: &*seams, archive: &*seams, redactor: &*seams, preview: true }, attachments: &*seams };
        let messages: Vec<AgentMessage> =
            (1..8).map(|i| AgentMessage::assistant("word ".repeat(30 * i), Vec::new())).chain([AgentMessage::user("go")]).collect();
        let input = FreshInput::read(&ctx, &messages).await;
        let whole = replaceable(&ctx, &messages).await.unwrap();
        for threshold in [1, whole.conversation / 2, whole.conversation, whole.conversation + 1] {
            for kept in [0, 40, whole.conversation] {
                let mut before = ReplaceableWalk::new(&meter, &input.source);
                let enough = before.drops_enough(&ctx, &From(threshold), kept).await.unwrap();
                assert_eq!(enough, whole.conversation - kept >= threshold, "{threshold} {kept}");
            }
        }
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
        let reply = |text: &str| AgentMessage::assistant(text.repeat(160), Vec::new());
        let messages =
            vec![AgentMessage::user("start"), reply("alpha "), reply("beta "), reply("gamma "), reply("delta "), AgentMessage::user("latest question")];
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &*seams, replay_owner: &owner };
        let ctx = FreshContext { tail: TailContext { meter: &meter, rows: &*seams, archive: &*seams, redactor: &*seams, preview: true }, attachments: &*seams };
        let input = FreshInput::read(&ctx, &messages).await;
        let full = replaceable(&ctx, &messages).await.expect("replaceable");
        assert!(full.conversation > 600, "full conversation ({}) must exceed 350 so full drop does not trigger", full.conversation);

        // The newest one or two messages alone drop no more than 350: they settle nothing for this source.
        let mut before = ReplaceableWalk::new(&meter, &input.source);
        assert!(before.readable(&ctx).await.unwrap());
        assert!(!before.drops_enough(&ctx, &*source, 0).await.unwrap());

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
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 20_000, context_window: 20_000, ..CompactorConfig::default() },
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

    #[tokio::test]
    async fn zero_dump_preview_skips_serialization_and_commit_persists_exact_archive() {
        use sha2::{Digest, Sha256};
        use std::sync::atomic::AtomicUsize;

        struct UniformStore {
            non_empty_previews: AtomicUsize,
            empty_previews: AtomicUsize,
            fail: AtomicBool,
            persisted: Mutex<Vec<String>>,
        }
        #[async_trait]
        impl ArtifactStore for UniformStore {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                if self.fail.load(Ordering::Relaxed) {
                    return None;
                }
                self.persisted.lock().unwrap().push(content.to_owned());
                let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                let path = format!("mem/{hash}.txt");
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash })
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                if self.fail.load(Ordering::Relaxed) {
                    return None;
                }
                if content.is_empty() {
                    self.empty_previews.fetch_add(1, Ordering::Relaxed);
                } else {
                    self.non_empty_previews.fetch_add(1, Ordering::Relaxed);
                }
                let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                let path = format!("mem/{hash}.txt");
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash })
            }
            fn is_uniform_content_addressed(&self) -> bool {
                true
            }
        }

        let store = Arc::new(UniformStore {
            non_empty_previews: AtomicUsize::new(0),
            empty_previews: AtomicUsize::new(0),
            fail: AtomicBool::new(false),
            persisted: Mutex::new(Vec::new()),
        });
        let redactor = Arc::new(SwitchableRedactor { redact_beta: AtomicBool::new(false) });
        let handoff = Arc::new(MutableHandoff { room_floor: Mutex::new(None) });
        let compactor = FreshCompactor {
            parts: Arc::new(FreshParts {
                media: Arc::new(NoMedia),
                replay_owner: ProviderId::from("openai"),
                rows: Arc::new(Rows),
                archive: store.clone(),
                attachments: Arc::new(NoAttachments),
                redactor: redactor.clone(),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(handoff),
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 100_000, context_window: 100_000, ..CompactorConfig::default() },
        };

        let mut messages = vec![AgentMessage::user("sys")];
        messages[0].message.role = mixdog_core_api::domain::provider::Role::System;
        for i in 0..30 {
            let mut u = AgentMessage::user(format!("turn {i} SECRET_ALPHA {}", "detail ".repeat(120)));
            u.typed = true;
            u.message_id = Some(format!("u-{i}"));
            messages.push(u);
            let cid = format!("c-{i}");
            let mut a = AgentMessage::assistant("work", vec![ToolCall { id: cid.clone(), name: "read".into(), arguments: json!({}), native_type: None }]);
            a.message_id = Some(format!("a-{i}"));
            messages.push(a);
            let mut t = AgentMessage::tool_text(cid, "body ".repeat(220), ToolKind::Normal);
            t.message_id = Some(format!("t-{i}"));
            messages.push(t);
        }
        let mut last = AgentMessage::user("continue");
        last.typed = true;
        last.message_id = Some("u-last".into());
        messages.push(last);

        let make_req = || CompactRequest {
            messages: &messages,
            budget_tokens: 10_000,
            trigger: CompactTrigger::Auto,
            require_reduction: true,
            reference_latest_attachments: false,
            active_turn: true,
            latest_user_prefix: "",
            tail_reminder: None,
            spent: None,
        };

        assert_eq!(compactor.reduces_checked(&make_req()).await, Ok(true));
        assert_eq!(store.non_empty_previews.load(Ordering::Relaxed), 0, "uniform store preview must not serialize transcript");
        assert!(store.empty_previews.load(Ordering::Relaxed) >= 1, "uniform store preview probes archive availability");

        let out = compactor.compact(make_req()).await.expect("commit succeeds");
        assert!(!out.skipped);
        assert_eq!(store.non_empty_previews.load(Ordering::Relaxed), 0, "plan_preview inside compact must stay zero-dump");
        {
            let persisted = store.persisted.lock().unwrap();
            assert_eq!(persisted.len(), 1, "commit persists archive exactly once");
            assert!(!persisted[0].contains("SECRET_ALPHA"), "commit archive must apply redaction");
        }
        let expected_header = super::super::fresh::compact_header(&Rows, &messages[1..]);
        let summary_msg = out.messages.iter().find(|m| m.source == Some(crate::message::Source::CompactSummary)).expect("summary present");
        assert!(summary_msg.text().starts_with(&expected_header), "commit summary header must carry exact real SHA-256");

        // Unavailable uniform archive still fails closed during preview.
        store.fail.store(true, Ordering::Relaxed);
        assert!(compactor.reduces_checked(&make_req()).await.is_err());
    }

    #[tokio::test]
    async fn fallback_preview_fails_closed_when_store_becomes_unavailable_after_summarized() {
        use std::sync::atomic::AtomicUsize;

        struct NoopRedactor;
        impl Redactor for NoopRedactor {
            fn redact(&self, rows: Vec<Value>) -> Vec<Value> {
                rows
            }
            fn is_noop(&self) -> bool {
                true
            }
        }

        struct FailAfterFirstPreview {
            preview_calls: AtomicUsize,
        }
        #[async_trait]
        impl ArtifactStore for FailAfterFirstPreview {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.preview(content).await
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                if self.preview_calls.fetch_add(1, Ordering::Relaxed) >= 1 {
                    return None;
                }
                Some(Artifact {
                    display_path: "mem/non-uniform.jsonl".into(),
                    path: "mem/non-uniform.jsonl".into(),
                    lines: content.lines().count().max(1),
                    sha256: "a1b2c3d4".repeat(8),
                })
            }
        }

        struct HighThresholdHandoff;
        #[async_trait]
        impl HandoffSource for HighThresholdHandoff {
            fn triggered(&self, dropped_tokens: u64) -> bool {
                dropped_tokens >= 500_000
            }
            fn is_monotone(&self) -> bool {
                true
            }
            async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
                unreachable!("below threshold")
            }
        }

        let archive = Arc::new(FailAfterFirstPreview { preview_calls: AtomicUsize::new(0) });
        let compactor = FreshCompactor {
            parts: Arc::new(FreshParts {
                media: Arc::new(NoMedia),
                replay_owner: ProviderId::from("openai"),
                rows: Arc::new(Rows),
                archive: archive.clone(),
                attachments: Arc::new(NoAttachments),
                redactor: Arc::new(NoopRedactor),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(Arc::new(HighThresholdHandoff)),
            config: CompactorConfig { reserve_tokens: 1_000, max_budget_tokens: 100_000, context_window: 16_000, ..CompactorConfig::default() },
        };

        let mut messages = vec![AgentMessage::user("task")];
        for i in 0..10 {
            let cid = format!("c-{i}");
            messages.push(AgentMessage::assistant("run", vec![ToolCall { id: cid.clone(), name: "bash".into(), arguments: json!({}), native_type: None }]));
            messages.push(AgentMessage::tool_text(cid, "line ".repeat(400), ToolKind::Normal));
        }
        messages.push(AgentMessage::user("next"));

        let req = CompactRequest {
            messages: &messages,
            budget_tokens: 10_000,
            trigger: CompactTrigger::Auto,
            require_reduction: true,
            reference_latest_attachments: false,
            active_turn: true,
            latest_user_prefix: "",
            tail_reminder: None,
            spent: None,
        };
        let meter = compactor.parts.replay_meter(&req.trigger);
        let (summarize, planned) = compactor.plan_preview(&req, &meter, &RestoreTime::default(), false).await;
        assert!(!summarize, "must fall back to by_rules below threshold");
        assert!(planned.is_err(), "by_rules preview must fail closed when archive becomes unavailable");
        assert!(archive.preview_calls.load(Ordering::Relaxed) >= 2, "by_rules must re-check archive availability");
    }

    /// Defect caught: the placeholder names of a fast preview cost more than real ones of digits alone, so a pass that
    /// reduces or fits by less than the difference was refused.
    #[tokio::test]
    async fn a_fast_preview_refuses_nothing_an_exact_one_accepts() {
        struct DigitsStore {
            uniform: bool,
        }
        #[async_trait]
        impl ArtifactStore for DigitsStore {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.preview(content).await
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                let sha256 = if content.is_empty() { "e3b0c442".repeat(8) } else { "7".repeat(64) };
                let path = format!("mem/{sha256}/{sha256}/{sha256}.jsonl");
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256 })
            }
            fn is_uniform_content_addressed(&self) -> bool {
                self.uniform
            }
        }

        struct From(u64);
        #[async_trait]
        impl HandoffSource for From {
            fn triggered(&self, dropped_tokens: u64) -> bool {
                dropped_tokens >= self.0
            }
            fn is_monotone(&self) -> bool {
                true
            }
            async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
                Ok(Handoff { text: minimum_valid_schema_summary(), usage: None, input_excludes_cache: false, summary_ms: 0.0, route: None })
            }
        }

        let compactor = |uniform: bool, threshold: u64| FreshCompactor {
            parts: Arc::new(FreshParts {
                media: Arc::new(NoMedia),
                replay_owner: ProviderId::from("openai"),
                rows: Arc::new(Rows),
                archive: Arc::new(DigitsStore { uniform }),
                attachments: Arc::new(NoAttachments),
                redactor: Arc::new(SwitchableRedactor { redact_beta: AtomicBool::new(false) }),
                blobs: Arc::new(EmptyBlobs),
                skills: None,
                file_restore: None,
            }),
            triggers: None,
            summary: Some(Arc::new(From(threshold))),
            config: CompactorConfig { context_window: 200_000, ..CompactorConfig::default() },
        };
        fn request(messages: &[AgentMessage], budget_tokens: u64) -> CompactRequest<'_> {
            CompactRequest {
                messages,
                budget_tokens,
                trigger: CompactTrigger::Auto,
                require_reduction: true,
                reference_latest_attachments: false,
                active_turn: false,
                latest_user_prefix: "",
                tail_reminder: None,
                spent: None,
            }
        }
        /// The size of the rebuild beside a summary, and whether it was measured on real names.
        async fn rebuilt(compactor: &FreshCompactor, request: &CompactRequest<'_>, exact: bool) -> (u64, bool) {
            let meter = compactor.parts.meter();
            let (summarized, planned) = compactor.plan_preview(request, &meter, &RestoreTime::default(), exact).await;
            assert!(summarized);
            let planned = planned.expect("a rebuild that fits");
            (meter.compact_messages(&planned.result.messages), planned.exact)
        }
        let conversation = |words: usize| {
            vec![
                AgentMessage::user("start on the parser rewrite"),
                AgentMessage::assistant("word ".repeat(words), Vec::new()),
                AgentMessage::user("now go on with the tests"),
                AgentMessage::assistant("the tests are written", Vec::new()),
                AgentMessage::user("what is left to be done"),
            ]
        };

        let uniform = compactor(true, 100);
        let twin = compactor(false, 100);
        let probe = conversation(4_000);
        let (exact, _) = rebuilt(&uniform, &request(&probe, 100_000), true).await;
        let size = |messages: &[AgentMessage]| uniform.parts.meter().compact_messages(messages);
        // A conversation a little larger than its exact rebuild.
        let missing = exact + SUMMARY_OUTPUT_TOKENS + 20 - size(&conversation(0));
        let messages = conversation(missing as usize * 4 / 5);
        let req = request(&messages, 100_000);
        let (fast, fast_is_exact) = rebuilt(&uniform, &req, false).await;
        let (exact, _) = rebuilt(&uniform, &req, true).await;
        assert!(!fast_is_exact);
        assert!(size(&messages) > exact + SUMMARY_OUTPUT_TOKENS && size(&messages) <= fast + SUMMARY_OUTPUT_TOKENS, "between the two measures");
        assert_eq!(twin.reduces_checked(&req).await, Ok(true));
        assert_eq!(uniform.reduces_checked(&req).await, Ok(true), "what the exact preview accepts");
        assert!(twin.summary_reduces(&req).await);
        assert!(uniform.summary_reduces(&req).await, "a summary reduces wherever the exact preview says so");
        let short = conversation(0);
        for compactor in [&twin, &uniform] {
            assert!(!compactor.summary_reduces(&request(&short, 100_000)).await, "smaller than a summary's own output");
        }
        assert!(!uniform.compact(req).await.expect("compacts").skipped);

        // A budget the exact rebuild just fits.
        let tight = request(&messages, exact);
        assert_eq!(rebuilt(&twin, &tight, false).await, (exact, true));
        assert_eq!(rebuilt(&uniform, &tight, false).await, (exact, true));

        // No summary is decided against on placeholder names.
        let above = compactor(true, 1_000_000);
        let req = request(&messages, 100_000);
        let meter = above.parts.meter();
        let (summarized, planned) = above.plan_preview(&req, &meter, &RestoreTime::default(), false).await;
        assert!(!summarized && planned.expect("a rebuild by rules").exact);
    }
}
