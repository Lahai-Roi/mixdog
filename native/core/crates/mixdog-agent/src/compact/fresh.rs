//! The fresh-context rebuild: protected prefix, the handoff summary (or the
//! previous one), a stable acknowledgement and the volatile tail, within the
//! compact budget. Rule-only when no handoff text is given.

use std::collections::HashMap;
use std::sync::LazyLock;

use async_trait::async_trait;
use mixdog_core_api::domain::provider::Content;
use mixdog_core_api::domain::provider::ContentPart;
use mixdog_core_api::domain::provider::ImageSource;
use mixdog_core_api::domain::provider::Role;
use mixdog_js::JsRegex;
use serde_json::Value as JsonValue;
use sha2::Digest;
use sha2::Sha256;

use super::estimate::LazyCostMemo;
use super::execution_tail::ArchiveSeed;
use super::execution_tail::ArchiveTemplate;
use super::execution_tail::Bound;
use super::execution_tail::MessageRows;
use super::execution_tail::ProbeArchive;
use super::execution_tail::TailContext;
use super::execution_tail::TailOptions;
use super::execution_tail::archive_and_header_live;
use super::execution_tail::build_execution_tail_live;
use super::execution_tail::max_hex_fill;
use super::file_restore::FileRestoreState;
use super::file_restore::FileRestorer;
use super::file_restore::RestoreOptions;
use super::live::{LiveView, SourceIndex, sanitized_cow};
use super::messages::context_ack_message;
use super::messages::latest_actual_user_instruction_index;
use super::messages::split_protected_context_indexed;
use super::skills::{CurrentSkills, SkillState, window_marker};
use super::summary_run::SUMMARY_OUTPUT_TOKENS;
use crate::effort::EffortSnapshot;
use crate::message::AgentMessage;
use crate::message::CompactStub;
use crate::message::Source;
use crate::message_row::role_name;
use crate::offload::Artifact;
use crate::project::is_summary_message;
use crate::project::strip_runtime_user_context;
use crate::project::stripped_content;
use crate::recovery::RoundEnd;
use crate::repair::sanitize_tool_pairs;

pub const SUMMARY_PREFIX: &str = "A previous model worked on this task and produced the compacted handoff summary below. Build on the work already done and avoid duplicating it. The summary covers the session; retained requests and execution records follow it. Actual tool outcomes take precedence over plans or older claims in the summary.";
pub const LATEST_TURN_EXCEEDS_CONTEXT: &str = "LATEST_TURN_EXCEEDS_CONTEXT";
/// Lead of the summary header line naming the dump of the transcript the summary replaced.
pub const TRANSCRIPT_POINTER_LEAD: &str = "Full transcript before this compaction:";

pub(crate) fn antigravity_fresh_replay_limit(provider: &str) -> Option<usize> {
    let provider = mixdog_js::js_trim(provider);
    (provider.eq_ignore_ascii_case(mixdog_ai::providers::antigravity_cli::PROVIDER_ID) || provider.eq_ignore_ascii_case("acp-antigravity-cli"))
        .then_some(mixdog_ai::providers::antigravity_cli::host::PROMPT_TEXT_LIMIT)
}

pub(crate) fn projected_fresh_replay_bytes(messages: &[AgentMessage], tail_reminder: Option<&str>) -> usize {
    let mut wire = crate::project::project_for_wire(messages);
    if let Some(text) = tail_reminder {
        wire.push(crate::send::tail_reminder_message(text));
    }
    mixdog_ai::providers::antigravity_cli::host::fresh_prompt_text_bytes(&wire)
}

/// Floor for the reserve-adjusted compact budget.
const MIN_EFFECTIVE_COMPACT_BUDGET_TOKENS: u64 = 1024;
const ACTIVE_TURN_CONTINUATION_HEAD: [&str; 6] = [
    "<system-reminder>",
    crate::project::ACTIVE_TURN_CONTINUATION_ANCHOR,
    "The latest real user request or task notification was already in progress when Compact ran.",
    "The handoff and retained execution records above describe progress so far. A plan is not evidence that a tool succeeded; use the recorded outcomes.",
    "A summary, plan, todo item or agent report is not permission: commit, push and other irreversible actions need a user request for that action that still stands, and without one they stay pending.",
    "Continue from that state without repeating progress messages or completed tool calls.",
];
const ACTIVE_TURN_CONTINUATION_TOOLS_WITH_ARCHIVE: &str =
    "Use tools only for incomplete or failed work, or to recover missing evidence from an execution archive.";
const ACTIVE_TURN_CONTINUATION_TOOLS_WITHOUT_ARCHIVE: &str = "Use tools only for incomplete or failed work.";
/// The tool rule of a conversation pinned to a harness preset, whose rules govern tool use.
const RELAXED_CONTINUATION_TOOLS_WITH_ARCHIVE: &str = "Use tools as the remaining work needs, including to recover missing evidence from an execution archive.";
const RELAXED_CONTINUATION_TOOLS_WITHOUT_ARCHIVE: &str = "Use tools as the remaining work needs.";
const ACTIVE_TURN_CONTINUATION_TAIL: [&str; 2] = ["</active-turn-continuation>", "</system-reminder>"];

/// A compacted conversation ready to hand off to a fresh session (such as an ACP agent session).
/// Retains structured message entries until delivery so unreachable execution-archive reminders and
/// compaction-generated archive stubs can be omitted/neutralized by structure without ever scanning
/// or rewriting genuine retained records.
#[derive(Clone, Debug, PartialEq)]
pub struct Handoff {
    body: HandoffBody,
    reminder: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
enum HandoffBody {
    Messages(Vec<AgentMessage>),
    Text(String),
}

impl Handoff {
    pub fn from_messages(messages: Vec<AgentMessage>) -> Self {
        Self { body: HandoffBody::Messages(messages), reminder: None }
    }

    pub fn from_text(text: impl Into<String>) -> Self {
        Self { body: HandoffBody::Text(text.into()), reminder: None }
    }

    pub fn with_reminder(mut self, reminder: String) -> Self {
        self.reminder = Some(reminder);
        self
    }

    /// Renders the handoff messages (and optional compaction Goal/todo reminder) into the text
    /// representation sent to an external agent. When `archive_accessible` is `false`, only
    /// runtime-generated compaction archive reminders and stubs are omitted or neutralized by
    /// structure; all retained records remain byte-for-byte intact.
    pub fn render_body(&self, archive_accessible: bool) -> String {
        let body = match &self.body {
            HandoffBody::Messages(messages) => render_handoff_messages(messages, archive_accessible),
            HandoffBody::Text(text) => text.clone(),
        };
        match &self.reminder {
            Some(reminder) if !reminder.is_empty() => {
                if body.is_empty() {
                    reminder.clone()
                } else {
                    format!("{body}\n\n{reminder}")
                }
            }
            _ => body,
        }
    }

    /// Renders the full handoff lead with [`SUMMARY_PREFIX`] applied once.
    pub fn render_lead(&self, archive_accessible: bool) -> String {
        handoff_lead(&self.render_body(archive_accessible))
    }
}

/// Text of `message` for an ACP handover/compaction summary: carries no old image bytes, replacing
/// each image part with a short text mark naming what it was. Only tool-produced images suggest
/// capturing or reading again; user-attached images cannot be re-captured by the agent.
fn handoff_message_text(message: &AgentMessage, tool_name: Option<&str>, archive_accessible: bool) -> String {
    if !archive_accessible && let Some(CompactStub::SupersededObservation { without_archive }) = &message.compact_stub {
        return without_archive.clone();
    }
    let mark = |what: String| {
        if message.role() == Role::Tool {
            format!("[image omitted from summary: {what}; capture or read again if needed]")
        } else {
            format!("[image omitted from summary: {what}]")
        }
    };
    match &message.message.content {
        Content::Text(text) if !archive_accessible && message.source == Some(Source::CompactSummary) => {
            text.lines().filter(|line| !line.starts_with(TRANSCRIPT_POINTER_LEAD)).collect::<Vec<_>>().join("\n")
        }
        Content::Text(text) => text.to_string(),
        Content::Parts(parts) => parts
            .iter()
            .filter_map(|part| match part {
                ContentPart::Text(text, _) if !text.is_empty() => Some(text.clone()),
                ContentPart::Image(source) => {
                    let what = match (tool_name, source) {
                        (Some(tool), ImageSource::Base64 { mime_type, .. }) if !mime_type.is_empty() => format!("{tool} ({mime_type})"),
                        (Some(tool), _) => tool.to_owned(),
                        (None, ImageSource::Base64 { mime_type, .. }) if !mime_type.is_empty() => mime_type.clone(),
                        (None, _) => "image".to_owned(),
                    };
                    Some(mark(what))
                }
                ContentPart::File { mime_type, filename, text: None, .. } if mime_type.trim().to_ascii_lowercase().starts_with("image/") => {
                    let what = filename.as_deref().map(str::trim).filter(|name| !name.is_empty()).map(str::to_owned).unwrap_or_else(|| match tool_name {
                        Some(tool) => format!("{tool} ({mime_type})"),
                        None => mime_type.clone(),
                    });
                    Some(mark(what))
                }
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

fn render_handoff_messages(messages: &[AgentMessage], archive_accessible: bool) -> String {
    let mut call_names: HashMap<&str, &str> = HashMap::new();
    for message in messages {
        if message.role() == Role::Assistant {
            for call in message.tool_calls() {
                call_names.insert(call.id.as_str(), call.name.as_str());
            }
        }
    }
    let mut text = Vec::new();
    for message in messages {
        if !archive_accessible && (message.source == Some(Source::CompactExecutionRecovery) || matches!(message.compact_stub, Some(CompactStub::ArchivedGroup)))
        {
            continue;
        }
        let name = (message.role() == Role::Tool).then(|| message.tool_call_id().and_then(|id| call_names.get(id).copied())).flatten();
        match message.role() {
            Role::Assistant => {
                let said = handoff_message_text(message, None, archive_accessible);
                let trimmed = mixdog_js::js_trim(&said);
                let mut parts = Vec::new();
                if !trimmed.is_empty() {
                    parts.push(said);
                }
                let archived_ids = match &message.compact_stub {
                    Some(CompactStub::ArchivedToolArgs(ids)) => ids.as_slice(),
                    _ => &[],
                };
                for call in message.tool_calls() {
                    let args = if !archive_accessible && archived_ids.iter().any(|id| id == &call.id) {
                        r#"{"omitted":"Tool call arguments omitted to fit context budget."}"#.to_owned()
                    } else {
                        match &call.arguments {
                            JsonValue::String(s) => s.clone(),
                            JsonValue::Null => "{}".to_owned(),
                            other => mixdog_js::json_stringify(other),
                        }
                    };
                    parts.push(format!("[tool call] {}({args})", call.name));
                }
                if !parts.is_empty() {
                    text.push(format!("## Assistant\n{}", parts.join("\n")));
                }
            }
            Role::Tool => {
                let said = if !archive_accessible && matches!(message.compact_stub, Some(CompactStub::ArchivedToolResult)) {
                    "[Tool result body omitted to fit context budget. This call already ran; run it again only if its exact content is needed.]".to_owned()
                } else {
                    handoff_message_text(message, name, archive_accessible)
                };
                let trimmed = mixdog_js::js_trim(&said);
                if !trimmed.is_empty() || name.is_some() {
                    let heading = match name {
                        Some(name) => format!("## Tool result ({name})"),
                        None => "## Tool result".to_owned(),
                    };
                    let body = if trimmed.is_empty() { "(empty result)".to_owned() } else { said };
                    text.push(format!("{heading}\n{body}"));
                }
            }
            _ => {
                let said = handoff_message_text(message, None, archive_accessible);
                if !mixdog_js::js_trim(&said).is_empty() {
                    text.push(format!("## User\n{said}"));
                }
            }
        }
    }
    text.join("\n\n")
}

/// Shared lead text for a compacted conversation handoff (such as a fresh ACP session starting from
/// Mixdog's compacted summary and retained records). Uses [`SUMMARY_PREFIX`] as the single source
/// of wording without duplicating it when `summary` already carries it, and removes only a
/// redundant leading `## User` heading so trailing whitespace in retained tool results stays intact.
pub fn handoff_lead(summary: &str) -> String {
    if mixdog_js::js_trim(summary).is_empty() {
        return SUMMARY_PREFIX.to_owned();
    }
    if let Some(rest) = summary.strip_prefix("## User\n").or_else(|| summary.strip_prefix("## User\r\n"))
        && rest.starts_with(SUMMARY_PREFIX)
    {
        return rest.to_owned();
    }
    if summary.contains(SUMMARY_PREFIX) {
        return summary.to_owned();
    }
    format!("{SUMMARY_PREFIX}\n\n{summary}")
}

/// Shared active-turn continuation reminder telling a model to resume an in-progress turn after
/// compaction without repeating completed work. When `archive_accessible` is `false`, the clause
/// referring to recovering missing evidence from an execution archive is omitted rather than
/// claiming access the session does not have.
pub fn active_turn_continuation_text(archive_accessible: bool) -> String {
    active_turn_continuation_text_with(archive_accessible, false)
}

/// [`active_turn_continuation_text`] whose tool rule is the relaxed one when `relaxed` (a conversation pinned to a harness
/// preset); every other line is the same.
pub fn active_turn_continuation_text_with(archive_accessible: bool, relaxed: bool) -> String {
    let tool_rule = match (relaxed, archive_accessible) {
        (false, true) => ACTIVE_TURN_CONTINUATION_TOOLS_WITH_ARCHIVE,
        (false, false) => ACTIVE_TURN_CONTINUATION_TOOLS_WITHOUT_ARCHIVE,
        (true, true) => RELAXED_CONTINUATION_TOOLS_WITH_ARCHIVE,
        (true, false) => RELAXED_CONTINUATION_TOOLS_WITHOUT_ARCHIVE,
    };
    ACTIVE_TURN_CONTINUATION_HEAD.into_iter().chain([tool_rule]).chain(ACTIVE_TURN_CONTINUATION_TAIL).collect::<Vec<_>>().join("\n")
}

/// What the attachment store knows about a message's media.
#[async_trait]
pub trait AttachmentSeam: Send + Sync {
    /// The message with its attachments carried by reference (this writes stored copies, so it
    /// is asynchronous; the two questions below read the message alone).
    async fn reference_media(&self, message: &AgentMessage) -> AgentMessage;
    fn has_referencable_media(&self, message: &AgentMessage) -> bool;
    /// Tokens the message's attachments alone cost.
    fn attachment_tokens(&self, message: &AgentMessage) -> u64;
    /// `referenceOversizedAttachments`: the transcript with the user messages whose attachments
    /// would crowd `context_window` carried by reference; `None` when nothing is rewritten.
    async fn preflight(&self, messages: &[AgentMessage], context_window: u64, native_pdf: bool) -> Option<Preflight> {
        let _ = (messages, context_window, native_pdf);
        None
    }
    /// `attachmentTextForPart` for the summarizer: a stored text attachment's text, `Gone` for a
    /// blob that is permanently unreadable, `None` when the part is not one; `Err` is a transient
    /// read failure.
    async fn stored_text(&self, part: &mixdog_core_api::domain::provider::ContentPart) -> Result<Option<super::text_utils::StoredText>, String> {
        let _ = part;
        Ok(None)
    }
}

/// What an attachment preflight rewrote (`referenceOversizedAttachments`' result).
#[derive(Clone, Debug, PartialEq)]
pub struct Preflight {
    pub messages: Vec<AgentMessage>,
    pub referenced_messages: usize,
    pub inline_tokens_before: u64,
    pub budget_tokens: u64,
}

pub struct FreshContext<'a> {
    pub tail: TailContext<'a>,
    pub attachments: &'a dyn AttachmentSeam,
}

#[derive(Clone, Debug, Default)]
pub struct FreshOptions {
    pub reserve_tokens: u64,
    /// The hard window the soft target may widen toward.
    pub max_budget_tokens: u64,
    pub context_window: u64,
    pub handoff_token_cap: Option<u64>,
    pub handoff_text: String,
    pub active_turn: bool,
    pub reference_latest_attachments: bool,
    /// Compact even when the transcript already fits.
    pub force: bool,
    pub preview: bool,
    pub preview_summary: bool,
    /// When true, post-compact file restoration is capped at half of reclaimed tokens so compaction
    /// always reduces the transcript size.
    pub require_reduction: bool,
    /// Node `latestUserPrefix`: the current Goal snapshot the kept latest request carries ahead of
    /// its text, or the standalone context row when no real request is left.
    pub latest_user_prefix: String,
    /// Ephemeral per-request tail reminder (`send.rs` `TailReminder`) appended on the next send,
    /// when known (`None` for manual/between-turns compaction).
    pub tail_reminder: Option<String>,
    /// The active-turn continuation takes the relaxed tool rule ([`active_turn_continuation_text_with`]).
    pub relaxed_continuation: bool,
    /// More messages follow the compacted list (a held summary's head): its trailing tool round is left open.
    pub open_end: bool,
}

/// How the compacted list's trailing tool round closes when its signed thinking no longer binds.
fn round_end(opts: &FreshOptions) -> RoundEnd {
    if opts.open_end {
        RoundEnd::Open
    } else if opts.active_turn {
        RoundEnd::Continue
    } else {
        RoundEnd::Close
    }
}

#[derive(Debug)]
pub enum FreshError {
    /// The latest turn alone does not fit the model (`LATEST_TURN_EXCEEDS_CONTEXT`).
    LatestTurnExceeds(String),
    /// A completed real handoff overflowed the ACP fresh-replay byte limit when only
    /// `available_room_bytes` remained for `\n\n{handoff}` beyond the mandatory frame.
    HandoffReplayOverflow {
        message: String,
        available_room_bytes: usize,
    },
    Failed(String),
}

impl FreshError {
    pub fn message(&self) -> &str {
        match self {
            Self::LatestTurnExceeds(text) | Self::Failed(text) | Self::HandoffReplayOverflow { message: text, .. } => text,
        }
    }
}

impl From<String> for FreshError {
    fn from(text: String) -> Self {
        Self::Failed(text)
    }
}

impl From<&str> for FreshError {
    fn from(text: &str) -> Self {
        Self::Failed(text.to_owned())
    }
}

#[derive(Debug)]
pub struct FreshResult {
    pub messages: Vec<AgentMessage>,
    /// False when the transcript already fit and was only sanitized.
    pub fresh_context: bool,
}

#[derive(Debug)]
pub(super) struct PlannedFresh {
    pub(super) result: FreshResult,
    pub(super) summary_body_tokens: u64,
}

/// The budget less the request reserve, floored so a huge tool surface cannot
/// leave a degenerate target.
pub fn effective_budget(budget_tokens: u64, reserve_tokens: u64) -> Result<u64, FreshError> {
    if budget_tokens == 0 {
        return Err("compact: budgetTokens must be > 0".into());
    }
    if reserve_tokens == 0 {
        return Ok(budget_tokens);
    }
    let remaining = budget_tokens.saturating_sub(reserve_tokens);
    if remaining >= MIN_EFFECTIVE_COMPACT_BUDGET_TOKENS {
        return Ok(remaining);
    }
    Ok(1.max(budget_tokens.min(MIN_EFFECTIVE_COMPACT_BUDGET_TOKENS)))
}

/// Dropped tool-result stubs that point at an id no longer in the transcript
/// go back to the missing-result stub.
pub fn reconcile_dedup_stubs(messages: Vec<AgentMessage>) -> Vec<AgentMessage> {
    let present: std::collections::HashSet<String> =
        messages.iter().filter(|m| m.role() == Role::Tool).filter_map(|m| m.tool_call_id().map(str::to_owned)).collect();
    messages
        .into_iter()
        .map(|mut m| {
            if m.role() != Role::Tool {
                return m;
            }
            let Content::Text(text) = &m.message.content else {
                return m;
            };
            if let Some(rest) = text.strip_prefix("[duplicate-of tool_use_id=")
                && let Some(end) = rest.find(']')
                && !rest[..end].is_empty()
                && !present.contains(&rest[..end])
            {
                m.message.content = Content::Text(mixdog_core_api::domain::provider::MISSING_TOOL_RESULT.to_owned().into());
            }
            m
        })
        .collect()
}

fn sanitized(messages: &[AgentMessage]) -> Vec<AgentMessage> {
    reconcile_dedup_stubs(sanitize_tool_pairs(messages))
}

pub(super) struct Source_ {
    pub(super) previous_summary: Option<AgentMessage>,
    pub(super) live: Vec<AgentMessage>,
    /// Original index in the `messages` slice for each entry of `live`, present when `sanitized`
    /// preserved 1:1 input indices (no tool messages or tool calls in `messages`).
    pub(super) live_input_indices: Option<Vec<usize>>,
}

pub(super) async fn split_fresh_source(ctx: &FreshContext<'_>, messages: &[AgentMessage]) -> Source_ {
    let preserves_indices = !messages.iter().any(|m| m.role() == Role::Tool || !m.tool_calls().is_empty());
    let mut redacted = sanitized(messages);
    super::redact::redact_tool_call_secrets_in_place(&mut redacted);
    let preserves_indices = preserves_indices && redacted.len() == messages.len();
    let split = split_protected_context_indexed(redacted);
    // A recovery or file-restore reminder right after the system prompt reads as protected
    // prefix and would outlive every pass; it belongs to the conversation.
    let is_recovery = |m: &AgentMessage| matches!(m.source, Some(Source::CompactExecutionRecovery | Source::CompactFileRestore));
    let mut conversation = Vec::new();
    let mut conversation_indices = Vec::new();
    for (idx, m) in split.protected_prefix {
        if is_recovery(&m) {
            conversation.push(m);
            conversation_indices.push(idx);
        }
    }
    for (idx, m) in split.conversation {
        conversation.push(m);
        conversation_indices.push(idx);
    }
    let previous_summary = conversation.iter().rev().find(|m| is_summary_message(m)).cloned();
    let latest_user = latest_actual_user_instruction_index(&conversation);
    // Project older requests before budgeting; the shared user-message rules still decide tail retention.
    let mut live = Vec::with_capacity(conversation.len());
    let mut live_input_indices = preserves_indices.then(|| Vec::with_capacity(conversation.len()));
    for (index, (m, orig_idx)) in conversation.into_iter().zip(conversation_indices).enumerate() {
        let kept = if Some(index) == latest_user { m } else { ctx.attachments.reference_media(&strip_runtime_user_context(&m)).await };
        if !is_summary_message(&kept) && !matches!(kept.source, Some(Source::CompactSkillWindow | Source::CompactFileRestore)) {
            live.push(kept);
            if let Some(indices) = &mut live_input_indices {
                indices.push(orig_idx);
            }
        }
    }
    Source_ { previous_summary, live, live_input_indices }
}

/// `messages=N sha256=… roles=…`: the header names the history the summary
/// replaced.
pub(super) fn compact_header(rows: &dyn MessageRows, old_history: &[AgentMessage]) -> String {
    let mut digest = Sha256::new();
    digest.update(b"[");
    let mut counts: Vec<(&str, usize)> = Vec::new();
    let mut buf = String::new();
    for (index, m) in old_history.iter().enumerate() {
        if index > 0 {
            digest.update(b",");
        }
        buf.clear();
        rows.write_row_json(m, &mut buf);
        digest.update(buf.as_bytes());
        let role = role_name(m.role());
        match counts.iter_mut().find(|(r, _)| *r == role) {
            Some((_, n)) => *n += 1,
            None => counts.push((role, 1)),
        }
    }
    digest.update(b"]");
    let hash = format!("{:x}", digest.finalize());
    let roles = counts.iter().map(|(r, n)| format!("{r}:{n}")).collect::<Vec<_>>().join(", ");
    let roles = if roles.is_empty() { "none".to_owned() } else { roles };
    format!("{SUMMARY_PREFIX}\nmessages={} sha256={} roles={roles}", old_history.len(), &hash[..16])
}

pub fn make_summary_message(content: String) -> AgentMessage {
    AgentMessage::sourced(Source::CompactSummary, content)
}

/// A memory digest's blocks start with one of these labels; they are kept
/// whole and joined by blank lines.
fn split_memory_handoff_root_blocks(text: &str) -> (String, Vec<String>) {
    static HEADER: std::sync::LazyLock<mixdog_js::JsRegex> = std::sync::LazyLock::new(|| {
        mixdog_js::JsRegex::new_static(r"^# (?:chunk \d+ root=\d+(?: category=\S+)?|raw_pending \d+ id=\d+|raw_terminal \d+ id=\d+)[ \t]*$", "m")
    });
    if mixdog_js::js_trim(text).is_empty() {
        return (String::new(), Vec::new());
    }
    let starts: Vec<usize> = HEADER.find_iter(text).map(|m| m.start).collect();
    if starts.is_empty() {
        return (mixdog_js::js_trim(text).to_owned(), Vec::new());
    }
    let preamble = mixdog_js::js_trim(&text[..starts[0]]).to_owned();
    let blocks = starts
        .iter()
        .enumerate()
        .map(|(i, start)| {
            let end = starts.get(i + 1).copied().unwrap_or(text.len());
            mixdog_js::js_trim(&text[*start..end]).to_owned()
        })
        .filter(|b| !b.is_empty())
        .collect();
    (preamble, blocks)
}

/// The header line pointing at `dump`, the transcript the summary replaced, for exact details the summary lacks.
fn transcript_pointer(dump: &Artifact) -> String {
    format!(
        "{TRANSCRIPT_POINTER_LEAD} {} (JSONL: line N+1 is message index N; an \"archivedMessage\" line names the file holding that message). Read it only for exact details this summary lacks, such as code, error text or output written earlier.",
        dump.display_path
    )
}

fn fresh_context_summary_message_from_header(
    ctx: &FreshContext<'_>,
    header: String,
    handoff: &str,
    transcript: Option<&Artifact>,
) -> (AgentMessage, usize, u64) {
    let handoff = mixdog_js::js_trim(handoff);
    let header = match transcript {
        Some(dump) => format!("{header}\n{}", transcript_pointer(dump)),
        None => header,
    };
    if handoff.is_empty() {
        return (make_summary_message(header), 0, 0);
    }
    let (preamble, blocks) = split_memory_handoff_root_blocks(handoff);
    let body =
        if blocks.is_empty() { handoff.to_owned() } else { std::iter::once(preamble).filter(|p| !p.is_empty()).chain(blocks).collect::<Vec<_>>().join("\n\n") };
    let header_len = header.len();
    let header_tokens = ctx.tail.meter.text_tokens_of(&header);
    let content = format!("{header}\n\n{body}");
    let body_bytes = content.len().saturating_sub(header_len);
    let body_tokens = ctx.tail.meter.text_tokens_of(&content).saturating_sub(header_tokens);
    (make_summary_message(content), body_bytes, body_tokens)
}

/// The user turn that tells the model to resume a request Compact (or a thinking repair) interrupted; `relaxed` for a
/// conversation pinned to a Freedog-based preset ([`active_turn_continuation_text_with`]).
pub(crate) fn active_turn_continuation_message(relaxed: bool) -> AgentMessage {
    AgentMessage::sourced(Source::ActiveTurnContinuation, active_turn_continuation_text_with(true, relaxed))
}

struct Tail {
    latest_user: Option<AgentMessage>,
    turn_input: bool,
    volatile: Vec<AgentMessage>,
    omitted_groups: usize,
}

struct Layout {
    summary: Option<AgentMessage>,
    summary_cost: Bound<u64>,
    summary_body_bytes: usize,
    summary_body_tokens: Bound<u64>,
    summary_with_reserve: Bound<u64>,
    extra_room_bytes: usize,
    tail: Tail,
    stable_head: Vec<AgentMessage>,
    finalized: Vec<AgentMessage>,
    finalized_min: Option<Vec<AgentMessage>>,
    mandatory_cost: Bound<u64>,
}

fn post_process_tail(
    mut volatile: Vec<AgentMessage>,
    skills: &SkillState<'_>,
    latest_user: &Option<AgentMessage>,
    continuation: &Option<AgentMessage>,
    opts: &FreshOptions,
) -> Vec<AgentMessage> {
    skills.reconcile_tail(&mut volatile);
    if let Some(latest) = latest_user
        && let Some(index) = volatile.iter().rposition(|m| m.role() == Role::User && m.message.content == latest.message.content)
    {
        volatile[index] = prepend_latest_user_context(&volatile[index], &opts.latest_user_prefix);
    }
    volatile.extend(continuation.clone());
    // Older compacted sessions may have only synthetic Goal turns left: the current snapshot is kept
    // without inventing a human instruction to attach it to.
    let prefix = mixdog_js::js_trim(&opts.latest_user_prefix);
    if latest_user.is_none() && !prefix.is_empty() {
        volatile.push(AgentMessage::sourced(Source::CompactContext, prefix));
    }
    volatile
}

fn make_stable_head(
    protected_prefix: &[AgentMessage],
    summary: &Option<AgentMessage>,
    turn_input: bool,
    previous_ack: &Option<AgentMessage>,
    volatile: &[AgentMessage],
) -> Vec<AgentMessage> {
    // Every pass rebuilds the ack; it keeps the previous ack's id so the
    // archive does not count an unchanged ack as dropped.
    let stable_ack = if turn_input && summary.is_some() {
        let mut ack = context_ack_message();
        if let Some(id) = previous_ack.as_ref().and_then(|a| a.message_id.clone())
            && !volatile.iter().any(|m| m.message_id.as_deref() == Some(id.as_str()))
        {
            ack.message_id = Some(id);
        }
        Some(ack)
    } else {
        None
    };
    let mut stable_head = protected_prefix.to_vec();
    stable_head.extend(summary.clone());
    stable_head.extend(stable_ack);
    stable_head
}

struct SummaryEnvelope {
    summary: Option<AgentMessage>,
    summary_min: Option<AgentMessage>,
    summary_cost: Option<Bound<u64>>,
    summary_body_bytes: usize,
    summary_body_tokens: Bound<u64>,
    summary_with_reserve: Option<Bound<u64>>,
    extra_room_bytes: usize,
}

struct ProbedSummary {
    msg_max: AgentMessage,
    msg_min: AgentMessage,
    cost: Bound<u64>,
    body_bytes: usize,
    body_tokens: Bound<u64>,
    with_reserve: Bound<u64>,
}

fn probed_summary_bounds(ctx: &FreshContext<'_>, live_len: usize, roles: &str, handoff: &str, template: Option<&ArchiveTemplate>) -> ProbedSummary {
    let h_min = "0000000000000000";
    let h_max = max_hex_fill(16);
    let build = |h: &str, art: Option<&Artifact>| {
        let header = format!("{SUMMARY_PREFIX}\nmessages={live_len} sha256={h} roles={roles}");
        fresh_context_summary_message_from_header(ctx, header, handoff, art)
    };
    let (msg_min, _, bt_min_corner) = build(h_min, template.map(|t| &t.min));
    let (msg_max, body_bytes, bt_max_corner) = build(&h_max, template.map(|t| &t.max));
    let cost_min = ctx.tail.meter.compact_message(&msg_min);
    let cost_max = ctx.tail.meter.compact_message(&msg_max);
    let cost = Bound { min: cost_min, max: cost_max };
    if handoff.is_empty() {
        return ProbedSummary {
            msg_max,
            msg_min,
            cost,
            body_bytes: 0,
            body_tokens: Bound::exact(0),
            with_reserve: cost.add(Bound::exact(SUMMARY_OUTPUT_TOKENS)),
        };
    }
    let wr_min_corner = cost_min.saturating_add(SUMMARY_OUTPUT_TOKENS.saturating_sub(bt_min_corner));
    let wr_max_corner = cost_max.saturating_add(SUMMARY_OUTPUT_TOKENS.saturating_sub(bt_max_corner));
    let mut bt_min = bt_min_corner.min(bt_max_corner);
    let mut bt_max = bt_min_corner.max(bt_max_corner);
    let mut wr_min = wr_min_corner.min(wr_max_corner);
    let mut wr_max = wr_min_corner.max(wr_max_corner);
    if let Some(t) = template {
        for (h, art) in [(h_min, &t.max), (h_max.as_str(), &t.min)] {
            let (msg, _, bt) = build(h, Some(art));
            let c = ctx.tail.meter.compact_message(&msg);
            let wr = c.saturating_add(SUMMARY_OUTPUT_TOKENS.saturating_sub(bt));
            bt_min = bt_min.min(bt);
            bt_max = bt_max.max(bt);
            wr_min = wr_min.min(wr);
            wr_max = wr_max.max(wr);
        }
    }
    ProbedSummary { msg_max, msg_min, cost, body_bytes, body_tokens: Bound { min: bt_min, max: bt_max }, with_reserve: Bound { min: wr_min, max: wr_max } }
}

fn build_layout_live(
    ctx: &FreshContext<'_>,
    messages: &[AgentMessage],
    history: &LazyCostMemo<'_>,
    index: &SourceIndex,
    envelope: SummaryEnvelope,
    tail: Tail,
    end: RoundEnd,
) -> Layout {
    let previous_ack = index.previous_ack_base_idx.map(|i| history.messages[i].clone());
    let stable_head = make_stable_head(&index.protected_prefix, &envelope.summary, tail.turn_input, &previous_ack, &tail.volatile);
    let mut assembled = stable_head.clone();
    assembled.extend(tail.volatile.iter().cloned());
    let finalized = finalize_assembled_with_effort(messages, index.last_effort.as_ref(), &assembled, end);
    let summary_cost = envelope.summary_cost.unwrap_or_else(|| Bound::exact(envelope.summary.as_ref().map_or(0, |s| ctx.tail.meter.compact_message(s))));
    let summary_with_reserve = envelope.summary_with_reserve.unwrap_or_else(|| Bound {
        min: summary_cost.min.saturating_add(SUMMARY_OUTPUT_TOKENS.saturating_sub(envelope.summary_body_tokens.max)),
        max: summary_cost.max.saturating_add(SUMMARY_OUTPUT_TOKENS.saturating_sub(envelope.summary_body_tokens.min)),
    });
    let mandatory_from_max = history.cost(&finalized).saturating_sub(summary_cost.max);
    Layout {
        summary: envelope.summary,
        summary_cost,
        summary_body_bytes: envelope.summary_body_bytes,
        summary_body_tokens: envelope.summary_body_tokens,
        summary_with_reserve,
        extra_room_bytes: envelope.extra_room_bytes,
        tail,
        stable_head,
        finalized,
        finalized_min: None,
        mandatory_cost: Bound::exact(mandatory_from_max),
    }
}

static GOAL_STATE_REMINDER: LazyLock<JsRegex> =
    LazyLock::new(|| JsRegex::new_static(r"<system-reminder>\s*<goal_state>[\s\S]*?<\/goal_state>\s*<\/system-reminder>\s*", "gi"));
static TODO_STATE_REMINDER: LazyLock<JsRegex> =
    LazyLock::new(|| JsRegex::new_static(r"<system-reminder>\s*<todo_state>[\s\S]*?<\/todo_state>\s*<\/system-reminder>\s*", "gi"));

/// `withRuntimeUserContext`'s content: text gains `prefix` and `suffix`, parts gain them as text blocks.
fn with_prefix(content: &Content, prefix: &str, suffix: &str) -> Content {
    match content {
        Content::Text(body) => Content::Text(format!("{prefix}{body}{suffix}").into()),
        Content::Parts(parts) => {
            let block = |text: &str| (!text.is_empty()).then(|| ContentPart::Text(text.to_owned(), None));
            Content::Parts(block(prefix).into_iter().chain(parts.iter().cloned()).chain(block(suffix)).collect())
        }
    }
}

/// The producer's `runtimeUserContext` (prefix, suffix) a user message's stored meta records.
fn runtime_user_context(meta: &serde_json::Map<String, JsonValue>, message: &AgentMessage) -> Option<(String, String)> {
    let context = meta.get("runtimeUserContext").filter(|_| message.role() == Role::User)?;
    Some((context.get("prefix")?.as_str()?.to_owned(), context.get("suffix")?.as_str()?.to_owned()))
}

fn strip_todo_state_context(message: &AgentMessage) -> AgentMessage {
    let Some(stored) = &message.stored else {
        return message.clone();
    };
    let mut row = stored.to_map();
    let mut meta = row.get("meta").and_then(JsonValue::as_object).cloned().unwrap_or_default();
    let Some((old_prefix, old_suffix)) = runtime_user_context(&meta, message) else {
        return message.clone();
    };
    let clean_prefix = TODO_STATE_REMINDER.replace_all_with(&old_prefix, |_| String::new());
    let clean_suffix = TODO_STATE_REMINDER.replace_all_with(&old_suffix, |_| String::new());
    if clean_prefix == old_prefix && clean_suffix == old_suffix {
        return message.clone();
    }
    let Some(content) = stripped_content(&message.message.content, &old_prefix, &old_suffix) else {
        return message.clone();
    };
    let new_prefix = match mixdog_js::js_trim(&clean_prefix) {
        "" => String::new(),
        kept => format!("{kept}\n\n"),
    };
    let content = with_prefix(&content, &new_prefix, &clean_suffix);
    if new_prefix.is_empty() && clean_suffix.is_empty() {
        meta.shift_remove("runtimeUserContext");
    } else {
        meta.insert("runtimeUserContext".to_owned(), serde_json::json!({ "prefix": new_prefix, "suffix": clean_suffix }));
    }
    if meta.is_empty() {
        row.shift_remove("meta");
    } else {
        row.insert("meta".to_owned(), JsonValue::Object(meta));
    }
    if let Content::Text(body) = &content {
        row.insert("content".to_owned(), JsonValue::String(body.to_string()));
    }
    let mut out = message.clone();
    out.message.content = content;
    out.stored = Some(std::sync::Arc::new(row.into()));
    out
}

/// `prependLatestUserContext`: the latest request with `prefix` (trimmed) ahead of its own text
/// as producer-owned runtime context. Its own context comes off first; a Goal or todo snapshot
/// its suffix carried is replaced by the one the prefix brings, and any stale todo snapshot is
/// removed even when the new prefix carries none.
fn prepend_latest_user_context(message: &AgentMessage, prefix: &str) -> AgentMessage {
    let text = mixdog_js::js_trim(prefix);
    if text.is_empty() {
        return strip_todo_state_context(message);
    }
    // A message the run built has no stored row yet: its text one is the base the meta rides on.
    let mut row = match (&message.stored, &message.message.content) {
        (Some(stored), _) => stored.to_map(),
        (None, Content::Text(_)) => serde_json::Map::new(),
        (None, Content::Parts(_)) => {
            let mut out = message.clone();
            out.message.content = with_prefix(&message.message.content, &format!("{text}\n\n"), "");
            return out;
        }
    };
    let mut meta = row.get("meta").and_then(JsonValue::as_object).cloned().unwrap_or_default();
    let context = runtime_user_context(&meta, message);
    let stripped = context.and_then(|(p, s)| stripped_content(&message.message.content, &p, &s).map(|content| (content, s)));
    let (content, mut suffix) = match stripped {
        Some((content, suffix)) => {
            // The kept suffix still carries the turn's agent list reminder: it stays told.
            meta.shift_remove("runtimeUserContext");
            if let Some(told) = meta.shift_remove("agentListing") {
                meta.insert("agentListing".to_owned(), told);
            }
            (content, suffix)
        }
        None => (message.message.content.clone(), String::new()),
    };
    if text.contains("<goal_state>") {
        suffix = GOAL_STATE_REMINDER.replace_all_with(&suffix, |_| String::new());
    }
    suffix = TODO_STATE_REMINDER.replace_all_with(&suffix, |_| String::new());
    let prefix = format!("{text}\n\n");
    let content = with_prefix(&content, &prefix, &suffix);
    if message.stored.is_none()
        && let Content::Text(body) = &content
    {
        row.insert("role".to_owned(), JsonValue::String("user".to_owned()));
        row.insert("content".to_owned(), JsonValue::String(body.to_string()));
    }
    meta.insert("runtimeUserContext".to_owned(), serde_json::json!({ "prefix": prefix, "suffix": suffix }));
    row.insert("meta".to_owned(), JsonValue::Object(meta));
    let mut out = message.clone();
    out.message.content = content;
    // The meta rides the stored row the host writes the message back over.
    out.stored = Some(std::sync::Arc::new(row.into()));
    out
}

fn finalize_assembled_with_effort(
    messages: &[AgentMessage],
    last_effort: Option<&EffortSnapshot>,
    assembled: &[AgentMessage],
    end: RoundEnd,
) -> Vec<AgentMessage> {
    let mut result = sanitized_cow(assembled).into_owned();
    if let Some(at) = result.iter().rposition(|m| m.source == Some(Source::CompactSkillWindow)) {
        result[at] = window_marker(result.len() - at - 1);
    }
    // Signatures cover what the model saw before them: compared against the request this result
    // becomes, after every edit (a Goal prefix, a referenced attachment, a shortened result).
    crate::recovery::rebind_thinking(messages, &mut result, end);
    rebase_effort_with(last_effort, result)
}

fn finalize_assembled(messages: &[AgentMessage], base: &[AgentMessage], assembled: &[AgentMessage], end: RoundEnd) -> Vec<AgentMessage> {
    let last_effort = base.iter().rev().find_map(|m| m.effort.clone());
    finalize_assembled_with_effort(messages, last_effort.as_ref(), assembled, end)
}

struct LiveLayoutResult {
    layout: Layout,
    tracked_redacted: HashMap<(usize, usize), JsonValue>,
    archive_scanned_all: bool,
    recovery_bytes_slack: (usize, usize),
}

struct LayoutRequest<'a> {
    messages: &'a [AgentMessage],
    budget_tokens: u64,
    opts: &'a FreshOptions,
    max_replay_bytes: Option<usize>,
    min_handoff_room_bytes: Option<usize>,
}

async fn fresh_layout_live(
    ctx: &FreshContext<'_>,
    history: &LazyCostMemo<'_>,
    live: &LiveView<'_>,
    skills: &SkillState<'_>,
    req: &LayoutRequest<'_>,
    mut probe_slot: Option<&mut Option<ProbeArchive>>,
) -> Result<Option<LiveLayoutResult>, FreshError> {
    let opts = req.opts;
    let handoff = mixdog_js::js_trim(&opts.handoff_text);
    let replace_conversation = replaces_conversation(opts);
    let mut tracked_redacted = HashMap::new();
    let mut archive_scanned_all = false;
    let is_probe = probe_slot.is_some();
    let (mut envelope, mut seed) = if replace_conversation {
        if let Some(slot) = probe_slot.take() {
            if slot.is_none() {
                *slot = Some(ProbeArchive::probe(ctx.tail.archive).await);
            }
            let template = match slot.as_ref().expect("probed") {
                ProbeArchive::Bounded(t) => Some(t.clone()),
                ProbeArchive::Unbounded => return Ok(None),
            };
            let roles = live.index.role_counts_string();
            let probed = probed_summary_bounds(ctx, live.len(), &roles, handoff, template.as_ref());
            let env = SummaryEnvelope {
                summary: Some(probed.msg_max),
                summary_min: Some(probed.msg_min),
                summary_cost: Some(probed.cost),
                summary_body_bytes: probed.body_bytes,
                summary_body_tokens: probed.body_tokens,
                summary_with_reserve: Some(probed.with_reserve),
                extra_room_bytes: 0,
            };
            (env, ArchiveSeed::Probe(slot))
        } else {
            let (header, dump) = archive_and_header_live(ctx, live, &mut tracked_redacted).await;
            archive_scanned_all = true;
            let (msg, body_bytes, body_tokens) = fresh_context_summary_message_from_header(ctx, header, handoff, dump.as_ref());
            let seed = match dump {
                Some(art) => ArchiveSeed::Ready(art),
                None => ArchiveSeed::Lazy,
            };
            let env = SummaryEnvelope {
                summary: Some(msg),
                summary_min: None,
                summary_cost: None,
                summary_body_bytes: body_bytes,
                summary_body_tokens: Bound::exact(body_tokens),
                summary_with_reserve: None,
                extra_room_bytes: 0,
            };
            (env, seed)
        }
    } else {
        let seed = match probe_slot.take() {
            Some(slot) => ArchiveSeed::Probe(slot),
            None => ArchiveSeed::Lazy,
        };
        let env = SummaryEnvelope {
            summary: live.previous_summary().cloned(),
            summary_min: None,
            summary_cost: None,
            summary_body_bytes: 0,
            summary_body_tokens: Bound::exact(0),
            summary_with_reserve: None,
            extra_room_bytes: 0,
        };
        (env, seed)
    };
    envelope.extra_room_bytes =
        if opts.preview && replace_conversation { req.min_handoff_room_bytes.unwrap_or(0).saturating_sub(envelope.summary_body_bytes) } else { 0 };
    let latest_user = match live.index.latest_user_live_idx {
        Some(idx) => Some(live.materialize_one(ctx, idx).await.into_owned()),
        None => None,
    };
    let pending = live.pending_task_notification_indices();
    let turn_input = latest_user.is_some() || !pending.is_empty();
    let continuation = if turn_input && opts.active_turn { live.active_turn_continuation(&pending, opts.relaxed_continuation) } else { None };
    let tail_options = TailOptions {
        context_window: if opts.context_window > 0 { opts.context_window } else { req.budget_tokens },
        preserve_conversation: !replace_conversation,
    };
    let tail_reminder = opts.tail_reminder.as_deref();
    let previous_ack = live.previous_ack().cloned();
    let extra_room_bytes = envelope.extra_room_bytes;
    let execution = {
        let summary_ref = &envelope.summary;
        let measure_closure = req.max_replay_bytes.map(|_| {
            let latest_user = &latest_user;
            let continuation = &continuation;
            let previous_ack = &previous_ack;
            move |execution_messages: Vec<AgentMessage>| -> usize {
                let volatile = post_process_tail(execution_messages, skills, latest_user, continuation, opts);
                let mut assembled = make_stable_head(&live.index.protected_prefix, summary_ref, turn_input, previous_ack, &volatile);
                assembled.extend(volatile);
                let finalized = finalize_assembled_with_effort(req.messages, live.index.last_effort.as_ref(), &assembled, round_end(opts));
                projected_fresh_replay_bytes(&finalized, tail_reminder).saturating_add(extra_room_bytes)
            }
        });
        let replay_fit = req.max_replay_bytes.zip(measure_closure.as_ref()).map(|(limit, f)| (f as &(dyn Fn(Vec<AgentMessage>) -> usize + Sync), limit));
        let tracked_arg = if is_probe || archive_scanned_all { None } else { Some(&mut tracked_redacted) };
        build_execution_tail_live(ctx, live, &tail_options, replay_fit, &mut seed, tracked_arg).await?
    };
    if execution.margin_tight {
        return Ok(None);
    }
    if !is_probe && matches!(seed, ArchiveSeed::Lazy) && execution.used_archive {
        archive_scanned_all = true;
    }
    let rep_max_cost = execution.recovery_compact_tokens.map(|_| ctx.tail.meter.compact_message(&execution.messages[0]));
    let rep_min_cost =
        execution.recovery_compact_tokens.and_then(|_| execution.min_messages.as_ref().map(|min_msgs| ctx.tail.meter.compact_message(&min_msgs[0])));
    let summary_min = envelope.summary_min.take();
    let volatile_min = execution.min_messages.map(|min_exec| post_process_tail(min_exec, skills, &latest_user, &continuation, opts));
    let volatile = post_process_tail(execution.messages, skills, &latest_user, &continuation, opts);
    let tail = Tail { latest_user, turn_input, volatile, omitted_groups: execution.omitted_groups };
    let mut layout = build_layout_live(ctx, req.messages, history, live.index, envelope, tail, round_end(opts));
    if let Some(volatile_min) = volatile_min {
        let summary_for_min = summary_min.or_else(|| layout.summary.clone());
        let stable_head_min = make_stable_head(&live.index.protected_prefix, &summary_for_min, turn_input, &previous_ack, &volatile_min);
        let mut assembled_min = stable_head_min;
        assembled_min.extend(volatile_min);
        let finalized_min = finalize_assembled_with_effort(req.messages, live.index.last_effort.as_ref(), &assembled_min, round_end(opts));
        let mandatory_from_min = history.cost(&finalized_min).saturating_sub(layout.summary_cost.min);
        let mandatory_from_max = layout.mandatory_cost.max;
        layout.mandatory_cost = if let Some(rec_bound) = execution.recovery_compact_tokens {
            let rec_max_c = rep_max_cost.expect("recovery present");
            let rec_min_c = rep_min_cost.expect("recovery present");
            Bound {
                min: mandatory_from_min.saturating_sub(rec_min_c.saturating_sub(rec_bound.min)),
                max: mandatory_from_max.saturating_add(rec_bound.max.saturating_sub(rec_max_c)),
            }
        } else {
            Bound { min: mandatory_from_min, max: mandatory_from_max }
        };
        layout.finalized_min = Some(finalized_min);
    } else if let Some(rec_bound) = execution.recovery_compact_tokens {
        let rec_max_c = rep_max_cost.expect("recovery present");
        let mandatory_from_max = layout.mandatory_cost.max;
        layout.mandatory_cost = Bound {
            min: mandatory_from_max.saturating_sub(rec_max_c.saturating_sub(rec_bound.min)),
            max: mandatory_from_max.saturating_add(rec_bound.max.saturating_sub(rec_max_c)),
        };
    }
    Ok(Some(LiveLayoutResult { layout, tracked_redacted, archive_scanned_all, recovery_bytes_slack: execution.recovery_bytes_slack }))
}

/// The preview carries the real summary envelope but no invented AI text.
fn replaces_conversation(opts: &FreshOptions) -> bool {
    !mixdog_js::js_trim(&opts.handoff_text).is_empty() || (opts.preview && opts.preview_summary)
}

/// The compact budget: the soft target, widened toward the model window when
/// the mandatory context and the handoff need more.
fn fresh_budget(target: u64, budget_tokens: u64, layout: &Layout, opts: &FreshOptions) -> Result<u64, FreshError> {
    if opts.max_budget_tokens <= budget_tokens {
        return Ok(target);
    }
    let required = layout.mandatory_cost.max + layout.summary_cost.max;
    Ok(effective_budget(opts.max_budget_tokens, opts.reserve_tokens)?.min(target.max(required)))
}

fn mandatory_overflows(budget: u64, cost: u64, summary: &Option<AgentMessage>) -> bool {
    cost > budget || (summary.is_some() && cost == budget)
}

fn count(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn assert_mandatory_fits(
    ctx: &FreshContext<'_>,
    budget: u64,
    cost: u64,
    summary: &Option<AgentMessage>,
    context_window: u64,
    latest_user: &Option<AgentMessage>,
) -> Result<(), FreshError> {
    if !mandatory_overflows(budget, cost, summary) {
        return Ok(());
    }
    let window = if context_window > 0 { format!("{}-token", count(context_window)) } else { "current".to_owned() };
    let attachments = latest_user.as_ref().map_or(0, |m| ctx.attachments.attachment_tokens(m));
    let cause = if attachments > 0 {
        format!("Its attachments alone are about {} tokens.", count(attachments))
    } else {
        "The latest message and protected session context (system rules, tool definitions) are that large.".to_owned()
    };
    Err(FreshError::LatestTurnExceeds(format!(
        "The latest message cannot fit this model ({LATEST_TURN_EXCEEDS_CONTEXT}): it needs about {} tokens, but the {window} window leaves {} for it. {cause} Shorten the message or move large pasted text into a file the model can read. A larger context window helps only if it holds {} tokens plus room for the answer.",
        count(cost),
        count(budget),
        count(cost),
    )))
}

/// Re-seeds the first user message with the last effort the transcript
/// recorded, so the rebuilt transcript keeps the session's effort.
fn rebase_effort_with(last: Option<&EffortSnapshot>, mut after: Vec<AgentMessage>) -> Vec<AgentMessage> {
    let Some(last) = last else {
        return after;
    };
    for m in &mut after {
        m.effort = None;
    }
    if let Some(first_user) = after.iter_mut().find(|m| m.role() == Role::User) {
        let mut seeded = last.clone();
        seeded.initial_effort = last.effort.clone();
        first_user.effort = Some(seeded);
    }
    after
}

pub async fn fresh_context_compact_messages(
    ctx: &FreshContext<'_>,
    messages: &[AgentMessage],
    budget_tokens: u64,
    opts: &FreshOptions,
) -> Result<FreshResult, FreshError> {
    fresh_context_compact_messages_with_skills(ctx, messages, budget_tokens, opts, None, None).await
}

pub async fn fresh_context_compact_messages_with_file_restore(
    ctx: &FreshContext<'_>,
    messages: &[AgentMessage],
    budget_tokens: u64,
    opts: &FreshOptions,
    file_restorer: Option<&dyn FileRestorer>,
) -> Result<FreshResult, FreshError> {
    fresh_context_compact_messages_with_skills(ctx, messages, budget_tokens, opts, None, file_restorer).await
}

pub(super) async fn fresh_context_compact_messages_with_skills(
    ctx: &FreshContext<'_>,
    messages: &[AgentMessage],
    budget_tokens: u64,
    opts: &FreshOptions,
    resolver: Option<&dyn CurrentSkills>,
    file_restorer: Option<&dyn FileRestorer>,
) -> Result<FreshResult, FreshError> {
    fresh_context_compact_messages_with_skills_and_room(ctx, messages, budget_tokens, opts, resolver, file_restorer, None).await.map(|planned| planned.result)
}

/// A held summary over `messages[..anchor]`, laid out as a compaction at the anchor would have laid it out, and the
/// messages from the anchor on after it verbatim: the head fits what the target leaves them.
pub(super) async fn fresh_context_compact_anchored(
    ctx: &FreshContext<'_>,
    messages: &[AgentMessage],
    anchor: usize,
    budget_tokens: u64,
    opts: &FreshOptions,
    resolver: Option<&dyn CurrentSkills>,
    file_restorer: Option<&dyn FileRestorer>,
) -> Result<FreshResult, FreshError> {
    let (covered, verbatim) = messages.split_at(anchor.min(messages.len()));
    let head_budget = budget_tokens.saturating_sub(ctx.tail.meter.compact_messages(verbatim)).max(1);
    // The turn goes on in the verbatim messages: the head takes no active-turn continuation and leaves its last round open;
    // the round the whole request ends on is closed once, over the assembled list.
    let head_opts = FreshOptions { active_turn: false, open_end: true, ..opts.clone() };
    let head = fresh_context_compact_messages_with_skills(ctx, covered, head_budget, &head_opts, resolver, file_restorer).await?;
    let mut assembled = head.messages;
    assembled.extend_from_slice(verbatim);
    Ok(FreshResult { messages: finalize_assembled(messages, messages, &assembled, round_end(opts)), fresh_context: head.fresh_context })
}

/// The handoff's fresh replay of `bytes` must leave the room its summary needs within the Antigravity CLI byte `limit`.
fn check_replay_room(layout: &Layout, bytes: usize, limit: usize, opts: &FreshOptions) -> Result<(), FreshError> {
    if bytes.saturating_add(layout.extra_room_bytes) <= limit {
        return Ok(());
    }
    let cannot_fit = || {
        format!(
            "Antigravity CLI fresh replay requires {bytes} bytes (limit {limit}): mandatory session context and latest message cannot fit without losing data. Shorten the message or move large text into a file."
        )
    };
    if opts.preview || mixdog_js::js_trim(&opts.handoff_text).is_empty() {
        let text = if bytes > limit {
            cannot_fit()
        } else {
            let available_room = limit.saturating_sub(bytes.saturating_sub(layout.summary_body_bytes));
            format!(
                "Antigravity CLI fresh replay leaves {available_room} bytes for compaction summary (limit {limit}), which did not improve after a previous summary overflowed; skipping automatic retry. Shorten the message, move large text into a file, or run /compact manually."
            )
        };
        return Err(FreshError::LatestTurnExceeds(text));
    }
    let mandatory_bytes = bytes.saturating_sub(layout.summary_body_bytes);
    Err(FreshError::HandoffReplayOverflow { message: cannot_fit(), available_room_bytes: limit.saturating_sub(mandatory_bytes) })
}

fn populate_tracked_redacted(live: &LiveView<'_>, tracked: &mut HashMap<(usize, usize), JsonValue>) {
    for (live_idx, msg) in live.iter_raw() {
        if msg.role() != Role::Assistant || msg.tool_calls().is_empty() {
            continue;
        }
        for (call_idx, call) in msg.tool_calls().iter().enumerate() {
            if super::file_restore::is_tracked_tool(call.name.as_str())
                && let Some(redacted) = super::redact::redact_arguments(&call.arguments)
                && super::file_restore::tracked_args_differ(call.name.as_str(), &call.arguments, &redacted)
            {
                tracked.insert((live_idx, call_idx), redacted);
            }
        }
    }
}

pub(super) struct CompactParams<'a> {
    pub(super) messages: &'a [AgentMessage],
    pub(super) budget_tokens: u64,
    pub(super) opts: &'a FreshOptions,
    pub(super) resolver: Option<&'a dyn CurrentSkills>,
    pub(super) file_restorer: Option<&'a dyn FileRestorer>,
    pub(super) min_handoff_room_bytes: Option<usize>,
}

pub(super) async fn fresh_context_compact_messages_with_skills_and_room(
    ctx: &FreshContext<'_>,
    messages: &[AgentMessage],
    budget_tokens: u64,
    opts: &FreshOptions,
    resolver: Option<&dyn CurrentSkills>,
    file_restorer: Option<&dyn FileRestorer>,
    min_handoff_room_bytes: Option<usize>,
) -> Result<PlannedFresh, FreshError> {
    let target = effective_budget(budget_tokens, opts.reserve_tokens)?;
    let base = sanitized_cow(messages);
    let mut history = LazyCostMemo::new(ctx.tail.meter, &base);
    let max_replay_bytes = antigravity_fresh_replay_limit(ctx.tail.meter.replay_owner.as_str());
    let tail_reminder = opts.tail_reminder.as_deref();
    if !opts.force && !history.base_tokens_exceed(target) && max_replay_bytes.is_none_or(|limit| projected_fresh_replay_bytes(&base, tail_reminder) <= limit) {
        return Ok(PlannedFresh { result: FreshResult { messages: base.into_owned(), fresh_context: false }, summary_body_tokens: 0 });
    }
    let index = SourceIndex::build(&base);
    let params = CompactParams { messages, budget_tokens, opts, resolver, file_restorer, min_handoff_room_bytes };
    fresh_context_compact_with_index(ctx, &base, &index, &mut history, &params).await
}

pub(super) async fn fresh_context_compact_with_index(
    ctx: &FreshContext<'_>,
    base: &[AgentMessage],
    index: &SourceIndex,
    history: &mut LazyCostMemo<'_>,
    params: &CompactParams<'_>,
) -> Result<PlannedFresh, FreshError> {
    let opts = params.opts;
    let messages = params.messages;
    let budget_tokens = params.budget_tokens;
    let target = effective_budget(budget_tokens, opts.reserve_tokens)?;
    let max_replay_bytes = antigravity_fresh_replay_limit(ctx.tail.meter.replay_owner.as_str());
    let tail_reminder = opts.tail_reminder.as_deref();
    if !opts.force && !history.base_tokens_exceed(target) && max_replay_bytes.is_none_or(|limit| projected_fresh_replay_bytes(base, tail_reminder) <= limit) {
        return Ok(PlannedFresh { result: FreshResult { messages: base.to_vec(), fresh_context: false }, summary_body_tokens: 0 });
    }
    let mut live = LiveView::new(base, index);
    let skills_live_first = if index.has_any_skills_hint { Some(live.materialize_all(ctx).await) } else { None };
    let skills_live_second: Option<Vec<AgentMessage>>;
    let mut skills = match skills_live_first.as_deref() {
        Some(owned) => SkillState::read(owned, params.resolver, index.skill_window_start, opts.preview).await.map_err(FreshError::Failed)?,
        None => SkillState::empty(),
    };
    let mut active_skills_live: Option<&[AgentMessage]> = skills_live_first.as_deref();
    let layout_req = LayoutRequest { messages, budget_tokens, opts, max_replay_bytes, min_handoff_room_bytes: params.min_handoff_room_bytes };
    let mut layout_res = fresh_layout_live(ctx, history, &live, &skills, &layout_req, None).await?.expect("exact layout");
    let mut budget = fresh_budget(target, budget_tokens, &layout_res.layout, opts)?;
    let replay_overflows = |finalized: &[AgentMessage]| max_replay_bytes.is_some_and(|limit| projected_fresh_replay_bytes(finalized, tail_reminder) > limit);
    let mut replay_bytes = None;
    let mut replay_needs_room = |layout: &Layout| {
        max_replay_bytes.is_some_and(|limit| {
            let bytes = projected_fresh_replay_bytes(&layout.finalized, tail_reminder);
            replay_bytes = Some(bytes);
            bytes.saturating_add(layout.extra_room_bytes) > limit
        })
    };
    if (opts.reference_latest_attachments
        || mandatory_overflows(budget, layout_res.layout.mandatory_cost.max, &layout_res.layout.summary)
        || replay_needs_room(&layout_res.layout))
        && let Some(latest) = index.latest_user_live_idx
        && ctx.attachments.has_referencable_media(live.raw(latest))
    {
        drop(skills);
        let latest_msg = live.materialize_one(ctx, latest).await.into_owned();
        live.latest_override = Some(ctx.attachments.reference_media(&latest_msg).await);
        skills_live_second = if index.has_any_skills_hint { Some(live.materialize_all(ctx).await) } else { None };
        skills = match skills_live_second.as_deref() {
            Some(owned) => SkillState::read(owned, params.resolver, index.skill_window_start, opts.preview).await.map_err(FreshError::Failed)?,
            None => SkillState::empty(),
        };
        active_skills_live = skills_live_second.as_deref();
        layout_res = fresh_layout_live(ctx, history, &live, &skills, &layout_req, None).await?.expect("exact layout");
        replay_bytes = None;
        budget = fresh_budget(target, budget_tokens, &layout_res.layout, opts)?;
    }
    let layout = layout_res.layout;
    let mut tracked_redacted = layout_res.tracked_redacted;
    assert_mandatory_fits(ctx, budget, layout.mandatory_cost.max, &layout.summary, opts.context_window, &layout.tail.latest_user)?;
    let mut known_final_bytes = if let Some(limit) = max_replay_bytes {
        let bytes = replay_bytes.unwrap_or_else(|| projected_fresh_replay_bytes(&layout.finalized, tail_reminder));
        check_replay_room(&layout, bytes, limit, opts)?;
        Some(bytes)
    } else {
        None
    };
    let room_uncapped = budget as i64 - layout.mandatory_cost.max as i64;
    let room = match opts.handoff_token_cap.filter(|cap| *cap > 0) {
        Some(cap) => room_uncapped.min(cap as i64),
        None => room_uncapped,
    };
    if layout.summary.is_some() && layout.summary_cost.max as i64 > room {
        return Err(FreshError::Failed(format!(
            "freshContextCompactMessages: complete handoff exceeds the compact budget={room}; refusing to drop older context"
        )));
    }
    let meter = ctx.tail.meter;
    let marker = window_marker(0);
    let marker_cost = meter.compact_message(&marker);
    let committed = layout.mandatory_cost.max + layout.summary_cost.max;
    let skill_budget = (target / 5).min(25_000).min(budget.saturating_sub(committed));
    let (skill_available, mut restored) = if skill_budget > marker_cost && skills.can_restore() {
        let split = layout.stable_head.len();
        let mut with_marker = layout.stable_head.clone();
        with_marker.push(marker.clone());
        with_marker.extend(layout.tail.volatile.iter().cloned());
        let with_marker_cost = history.cost(&finalize_assembled_with_effort(messages, index.last_effort.as_ref(), &with_marker, round_end(opts)));
        let base_with_window = if messages.get(split).is_some_and(|m| m.source == Some(Source::CompactSkillWindow) || m.text() == marker.text()) {
            with_marker_cost.max(history.cost(&sanitized_cow(&with_marker)))
        } else {
            with_marker_cost
        };
        let available = budget.saturating_sub(base_with_window).min(skill_budget - marker_cost);
        (available, skills.restore(active_skills_live.expect("skills live"), &layout.tail.volatile, available, meter))
    } else {
        (0, Vec::new())
    };
    let assemble_skills = |items: &[AgentMessage]| -> Vec<AgentMessage> {
        let mut stable = layout.stable_head.clone();
        stable.push(marker.clone());
        stable.extend(items.iter().cloned());
        stable.extend(layout.tail.volatile.iter().cloned());
        finalize_assembled_with_effort(messages, index.last_effort.as_ref(), &stable, round_end(opts))
    };
    let mut known_final_tokens = Some(committed);
    let after_skills = if restored.is_empty() {
        layout.finalized
    } else {
        let candidate = assemble_skills(&restored);
        if !replay_overflows(&candidate) {
            known_final_bytes = None;
            known_final_tokens = None;
            candidate
        } else {
            let reload = skills.reload_only(&layout.tail.volatile, skill_available, meter);
            if !reload.is_empty() {
                let fallback = assemble_skills(&reload);
                if !replay_overflows(&fallback) {
                    restored = reload;
                    known_final_bytes = None;
                    known_final_tokens = None;
                    fallback
                } else {
                    restored.clear();
                    layout.finalized
                }
            } else {
                restored.clear();
                layout.finalized
            }
        }
    };
    let replace_conversation = replaces_conversation(opts);
    let cwd = params.file_restorer.and_then(FileRestorer::cwd);
    let disk_restorer = params.file_restorer.filter(|r| r.reads_disk());
    if !layout_res.archive_scanned_all && (replace_conversation || layout.tail.omitted_groups > 0 || live.previous_file_restore().is_some()) {
        populate_tracked_redacted(&live, &mut tracked_redacted);
    }
    let file_state =
        FileRestoreState::extract_live(live.iter_raw(), Some(&tracked_redacted), live.previous_file_restore(), &layout.tail.volatile, cwd, disk_restorer).await;
    if has_media_parts(&after_skills) {
        known_final_tokens = None;
    }
    let result = if file_state.should_emit(replace_conversation, layout.tail.omitted_groups) {
        let after_skills_tokens = known_final_tokens.unwrap_or_else(|| history.cost(&after_skills));
        let available_budget = budget.saturating_sub(after_skills_tokens);
        // `reclaimed_cap` only competes with `available_budget` and `candidate_tokens < before_tokens` where `candidate_tokens <= budget`.
        let cap_needed = after_skills_tokens.saturating_add(available_budget.saturating_mul(2)).saturating_add(2).max(budget.saturating_add(1));
        let before_tokens_bounded = history.base_tokens_capped(cap_needed);
        let reclaimed_cap = before_tokens_bounded.saturating_sub(after_skills_tokens) / 2;
        let restore_opts = RestoreOptions { target_tokens: target, available_budget, reclaimed_cap, preview: opts.preview };
        let try_file_candidate = |file_msg: AgentMessage| -> Option<(Vec<AgentMessage>, u64, Option<usize>)> {
            let mut stable = layout.stable_head.clone();
            if !restored.is_empty() {
                stable.push(marker.clone());
                stable.extend(restored.iter().cloned());
            }
            stable.push(file_msg);
            stable.extend(layout.tail.volatile.iter().cloned());
            let candidate = finalize_assembled_with_effort(messages, index.last_effort.as_ref(), &stable, round_end(opts));
            let candidate_tokens = history.cost(&candidate);
            let within_reduction = !opts.require_reduction || candidate_tokens < before_tokens_bounded;
            if candidate_tokens > budget || !within_reduction {
                return None;
            }
            let bytes = max_replay_bytes.map(|_| projected_fresh_replay_bytes(&candidate, tail_reminder));
            if let (Some(b), Some(limit)) = (bytes, max_replay_bytes)
                && b > limit
            {
                return None;
            }
            Some((candidate, candidate_tokens, bytes))
        };
        let index_only = (max_replay_bytes.is_some() && disk_restorer.is_some() && !opts.preview).then(|| file_state.clone());
        let with_disk = match file_state.build(&layout.tail.volatile, disk_restorer, ctx.tail.redactor, meter, restore_opts).await {
            Some(file_msg) => try_file_candidate(file_msg),
            None => None,
        };
        if let Some((candidate, tok, bytes)) = with_disk {
            known_final_tokens = Some(tok);
            known_final_bytes = bytes;
            candidate
        } else if let Some(index_only) = index_only {
            match index_only.build(&layout.tail.volatile, None, ctx.tail.redactor, meter, restore_opts).await {
                Some(index_msg) => match try_file_candidate(index_msg) {
                    Some((candidate, tok, bytes)) => {
                        known_final_tokens = Some(tok);
                        known_final_bytes = bytes;
                        candidate
                    }
                    None => after_skills,
                },
                None => after_skills,
            }
        } else {
            after_skills
        }
    } else {
        after_skills
    };
    let final_tokens = known_final_tokens.unwrap_or_else(|| history.cost(&result));
    if final_tokens > budget {
        return Err(FreshError::Failed(format!("freshContextCompactMessages: compacted result exceeds budget={budget} (result={final_tokens})")));
    }
    if let Some(limit) = max_replay_bytes {
        let final_bytes = known_final_bytes.unwrap_or_else(|| projected_fresh_replay_bytes(&result, tail_reminder));
        if final_bytes > limit {
            return Err(FreshError::Failed(format!(
                "freshContextCompactMessages: compacted ACP fresh replay exceeds limit={limit} bytes (result={final_bytes})"
            )));
        }
    }
    Ok(PlannedFresh { result: FreshResult { messages: result, fresh_context: true }, summary_body_tokens: layout.summary_body_tokens.max })
}

pub(super) struct AnalyticalSuccess {
    pub(super) finalized: Vec<AgentMessage>,
    pub(super) finalized_min: Option<Vec<AgentMessage>>,
    pub(super) stable_head: Vec<AgentMessage>,
    pub(super) tail_volatile: Vec<AgentMessage>,
    pub(super) mandatory_cost: Bound<u64>,
    pub(super) summary_cost: Bound<u64>,
    pub(super) summary_body_tokens: Bound<u64>,
    pub(super) summary_with_reserve: Bound<u64>,
    pub(super) target: u64,
    pub(super) budget: Bound<u64>,
    pub(super) final_tokens: Bound<u64>,
    pub(super) final_bytes: Option<Bound<usize>>,
    pub(super) tail_omitted_groups: usize,
    pub(super) replace_conversation: bool,
}

pub(super) enum AnalyticalEval {
    /// Proven decision with derived exact bounds.
    /// In `Err((err, uses_probed))`, `uses_probed` is true when a probed bound is non-exact and
    /// could change a number formatted inside `err.message()`.
    Ready(Result<AnalyticalSuccess, (FreshError, bool)>),
    /// A decision straddles derived bounds (or store/skills/latest-attachment rewrite applies); use exact preview.
    NeedsExact,
}

pub(super) enum PreviewFileRestore {
    Unchanged,
    Added(u64),
    NeedsExact,
}

fn has_media_parts(messages: &[AgentMessage]) -> bool {
    messages.iter().any(|m| matches!(m.message.content, Content::Parts(_)))
}

/// Non-materialising analytical evaluator used by `FreshCompactor::reduces_checked` and
/// `FreshCompactor::compact` to avoid throwaway dry rebuilds and full-history archive previews.
pub(super) async fn evaluate_fresh_analytical(
    ctx: &FreshContext<'_>,
    base: &[AgentMessage],
    index: &SourceIndex,
    history: &LazyCostMemo<'_>,
    params: &CompactParams<'_>,
) -> AnalyticalEval {
    let opts = params.opts;
    let target = match effective_budget(params.budget_tokens, opts.reserve_tokens) {
        Ok(t) => t,
        Err(e) => return AnalyticalEval::Ready(Err((e, false))),
    };
    if !opts.force || index.has_any_skills_hint || (replaces_conversation(opts) && !ctx.tail.archive.is_uniform_content_addressed()) {
        return AnalyticalEval::NeedsExact;
    }
    let live = LiveView::new(base, index);
    if opts.reference_latest_attachments
        && let Some(latest) = index.latest_user_live_idx
        && ctx.attachments.has_referencable_media(live.raw(latest))
    {
        return AnalyticalEval::NeedsExact;
    }
    let max_replay_bytes = antigravity_fresh_replay_limit(ctx.tail.meter.replay_owner.as_str());
    let tail_reminder = opts.tail_reminder.as_deref();
    let skills = SkillState::empty();
    let layout_req = LayoutRequest {
        messages: params.messages,
        budget_tokens: params.budget_tokens,
        opts,
        max_replay_bytes,
        min_handoff_room_bytes: params.min_handoff_room_bytes,
    };
    let mut probe_slot: Option<ProbeArchive> = None;
    let Some(layout_res) = (match fresh_layout_live(ctx, history, &live, &skills, &layout_req, Some(&mut probe_slot)).await {
        Ok(res) => res,
        Err(_) => return AnalyticalEval::NeedsExact,
    }) else {
        return AnalyticalEval::NeedsExact;
    };
    let layout = layout_res.layout;
    let replace_conversation = replaces_conversation(opts);
    let has_summary = layout.summary.is_some();
    let final_tokens = layout.mandatory_cost.add(layout.summary_cost);
    let (mandatory_limit, budget) = if opts.max_budget_tokens <= params.budget_tokens {
        (target, Bound::exact(target))
    } else {
        let cap = match effective_budget(opts.max_budget_tokens, opts.reserve_tokens) {
            Ok(c) => c,
            Err(e) => return AnalyticalEval::Ready(Err((e, false))),
        };
        let b = Bound { min: cap.min(target.max(final_tokens.min)), max: cap.min(target.max(final_tokens.max)) };
        (cap, b)
    };
    let replay_bytes = max_replay_bytes.map(|_| {
        let b = projected_fresh_replay_bytes(&layout.finalized, tail_reminder);
        let (down, up) = layout_res.recovery_bytes_slack;
        Bound { min: b.saturating_sub(down), max: b.saturating_add(up) }
    });
    let mandatory_may_overflow = if has_summary { layout.mandatory_cost.max >= mandatory_limit } else { layout.mandatory_cost.max > mandatory_limit };
    let replay_may_need_room = max_replay_bytes.zip(replay_bytes).is_some_and(|(limit, b)| b.max.saturating_add(layout.extra_room_bytes) > limit);
    if (mandatory_may_overflow || replay_may_need_room)
        && let Some(latest) = index.latest_user_live_idx
        && ctx.attachments.has_referencable_media(live.raw(latest))
    {
        return AnalyticalEval::NeedsExact;
    }
    let mandatory_straddles = if has_summary {
        layout.mandatory_cost.min < mandatory_limit && layout.mandatory_cost.max >= mandatory_limit
    } else {
        layout.mandatory_cost.straddles_le(mandatory_limit)
    };
    if mandatory_straddles {
        return AnalyticalEval::NeedsExact;
    }
    if mandatory_may_overflow {
        let err = assert_mandatory_fits(ctx, budget.max, layout.mandatory_cost.max, &layout.summary, opts.context_window, &layout.tail.latest_user)
            .expect_err("mandatory guaranteed to overflow");
        return AnalyticalEval::Ready(Err((err, !layout.mandatory_cost.is_exact() || !budget.is_exact())));
    }
    if let (Some(limit), Some(bytes)) = (max_replay_bytes, replay_bytes) {
        let total = Bound { min: bytes.min.saturating_add(layout.extra_room_bytes), max: bytes.max.saturating_add(layout.extra_room_bytes) };
        if total.straddles_le(limit) {
            return AnalyticalEval::NeedsExact;
        }
        if total.min > limit {
            let err = check_replay_room(&layout, bytes.max, limit, opts).expect_err("replay room guaranteed to overflow");
            return AnalyticalEval::Ready(Err((err, !bytes.is_exact())));
        }
    }
    if has_summary {
        let cap_bound = opts.handoff_token_cap.filter(|cap| *cap > 0);
        let over_budget_true = final_tokens.min > mandatory_limit;
        let over_budget_false = final_tokens.max <= mandatory_limit;
        let over_cap_true = cap_bound.is_some_and(|cap| layout.summary_cost.min > cap);
        let over_cap_false = cap_bound.is_none_or(|cap| layout.summary_cost.max <= cap);
        if over_budget_true || over_cap_true {
            let cap_decided = cap_bound.is_some_and(|cap| cap <= budget.min.saturating_sub(layout.mandatory_cost.max));
            let room_exact = cap_decided || (budget.is_exact() && layout.mandatory_cost.is_exact());
            let room = if cap_decided {
                cap_bound.expect("cap") as i64
            } else {
                let uncapped = budget.max as i64 - layout.mandatory_cost.max as i64;
                cap_bound.map_or(uncapped, |cap| uncapped.min(cap as i64))
            };
            let err =
                FreshError::Failed(format!("freshContextCompactMessages: complete handoff exceeds the compact budget={room}; refusing to drop older context"));
            return AnalyticalEval::Ready(Err((err, !room_exact)));
        }
        if !(over_budget_false && over_cap_false) {
            return AnalyticalEval::NeedsExact;
        }
    }
    if final_tokens.straddles_le(mandatory_limit) {
        return AnalyticalEval::NeedsExact;
    }
    if final_tokens.min > mandatory_limit {
        return AnalyticalEval::Ready(Err((
            FreshError::Failed(format!("freshContextCompactMessages: compacted result exceeds budget={} (result={})", budget.max, final_tokens.max)),
            !final_tokens.is_exact() || !budget.is_exact(),
        )));
    }
    if let (Some(limit), Some(bytes)) = (max_replay_bytes, replay_bytes) {
        if bytes.straddles_le(limit) {
            return AnalyticalEval::NeedsExact;
        }
        if bytes.min > limit {
            return AnalyticalEval::Ready(Err((
                FreshError::Failed(format!("freshContextCompactMessages: compacted ACP fresh replay exceeds limit={limit} bytes (result={})", bytes.max)),
                !bytes.is_exact(),
            )));
        }
    }
    AnalyticalEval::Ready(Ok(AnalyticalSuccess {
        finalized: layout.finalized,
        finalized_min: layout.finalized_min,
        stable_head: layout.stable_head,
        tail_volatile: layout.tail.volatile,
        mandatory_cost: layout.mandatory_cost,
        summary_cost: layout.summary_cost,
        summary_body_tokens: layout.summary_body_tokens,
        summary_with_reserve: layout.summary_with_reserve,
        target,
        budget,
        final_tokens,
        final_bytes: replay_bytes,
        tail_omitted_groups: layout.tail.omitted_groups,
        replace_conversation,
    }))
}

/// Computes preview-mode file-restore token totals only when `reduces_checked` falls in the
/// narrow band `after_without_file <= before_tokens <= budget + reserve`.
pub(super) async fn preview_file_restore_totals(
    ctx: &FreshContext<'_>,
    base: &[AgentMessage],
    index: &SourceIndex,
    history: &mut LazyCostMemo<'_>,
    res: &AnalyticalSuccess,
    params: &CompactParams<'_>,
) -> PreviewFileRestore {
    if has_media_parts(&res.finalized) {
        return PreviewFileRestore::NeedsExact;
    }
    let opts = params.opts;
    let live = LiveView::new(base, index);
    let cwd = params.file_restorer.and_then(FileRestorer::cwd);
    let disk_restorer = params.file_restorer.filter(|r| r.reads_disk());
    let mut tracked_redacted = HashMap::new();
    populate_tracked_redacted(&live, &mut tracked_redacted);
    let file_state =
        FileRestoreState::extract_live(live.iter_raw(), Some(&tracked_redacted), live.previous_file_restore(), &res.tail_volatile, cwd, disk_restorer).await;
    if !file_state.should_emit(res.replace_conversation, res.tail_omitted_groups) {
        return PreviewFileRestore::Unchanged;
    }
    if !res.final_tokens.is_exact() || !res.budget.is_exact() || res.final_bytes.is_some_and(|b| !b.is_exact()) {
        return PreviewFileRestore::NeedsExact;
    }
    let final_tokens = res.final_tokens.max;
    let budget = res.budget.max;
    let available_budget = budget.saturating_sub(final_tokens);
    let cap_needed = final_tokens.saturating_add(available_budget.saturating_mul(2)).saturating_add(2).max(budget.saturating_add(1));
    let before_tokens_bounded = history.base_tokens_capped(cap_needed);
    let reclaimed_cap = before_tokens_bounded.saturating_sub(final_tokens) / 2;
    let restore_opts = RestoreOptions { target_tokens: res.target, available_budget, reclaimed_cap, preview: true };
    let Some(file_msg) = file_state.build(&res.tail_volatile, disk_restorer, ctx.tail.redactor, ctx.tail.meter, restore_opts).await else {
        return PreviewFileRestore::Unchanged;
    };
    let mut stable = res.stable_head.clone();
    stable.push(file_msg);
    stable.extend(res.tail_volatile.iter().cloned());
    let candidate = finalize_assembled_with_effort(params.messages, index.last_effort.as_ref(), &stable, round_end(opts));
    let candidate_tokens = history.cost(&candidate);
    let within_reduction = !opts.require_reduction || candidate_tokens < before_tokens_bounded;
    if candidate_tokens > budget || !within_reduction {
        return PreviewFileRestore::Unchanged;
    }
    let max_replay_bytes = antigravity_fresh_replay_limit(ctx.tail.meter.replay_owner.as_str());
    let tail_reminder = opts.tail_reminder.as_deref();
    let bytes = max_replay_bytes.map(|_| projected_fresh_replay_bytes(&candidate, tail_reminder));
    if let (Some(b), Some(limit)) = (bytes, max_replay_bytes)
        && b > limit
    {
        return PreviewFileRestore::Unchanged;
    }
    PreviewFileRestore::Added(candidate_tokens)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_header_hashes_the_exact_js_array_with_first_seen_role_order() {
        struct Rows;
        impl MessageRows for Rows {
            fn row(&self, message: &AgentMessage) -> JsonValue {
                serde_json::json!({"z": message.text(), "1": [true, null]})
            }
        }
        let history = [AgentMessage::assistant("한글\n\"a\"", Vec::new()), AgentMessage::user("😀"), AgentMessage::assistant("x", Vec::new())];
        for (messages, roles) in [(&history[..], "assistant:2, user:1"), (&history[..0], "none")] {
            let array = JsonValue::Array(messages.iter().map(|m| Rows.row(m)).collect());
            let hash = format!("{:x}", Sha256::digest(mixdog_js::json_stringify(&array).as_bytes()));
            let expected = format!("{SUMMARY_PREFIX}\nmessages={} sha256={} roles={roles}", messages.len(), &hash[..16]);
            assert_eq!(compact_header(&Rows, messages), expected);
        }
    }

    const LONG_NON_ASCII_WIN_PREFIX: &str =
        r"C:\Users\사용자_테스트\문서\프로젝트_한글_日本語_中文_🚀\긴_데이터_보관소_디렉터리_검증용_경로_추가확장_한국어_데이터폴더\tool-results\세션_한글_01\";
    const LONG_NON_ASCII_DISP_PREFIX: &str =
        "C:/Users/사용자_테스트/문서/프로젝트_한글_日本語_中文_🚀/긴_데이터_보관소_디렉터리_검증용_경로_추가확장_한국어_데이터폴더/tool-results/세션_한글_01/";

    struct TestNoMedia;
    impl super::super::estimate::MediaMeter for TestNoMedia {
        fn part(&self, _: &ContentPart) -> super::super::estimate::PartMeter {
            super::super::estimate::PartMeter { text: String::new(), tokens: 0 }
        }
    }

    struct TestRows;
    impl MessageRows for TestRows {
        fn row(&self, message: &AgentMessage) -> JsonValue {
            crate::message_row::row_of(message)
        }
    }

    struct TestNoRedaction;
    impl super::super::dropped::Redactor for TestNoRedaction {
        fn redact(&self, rows: Vec<JsonValue>) -> Vec<JsonValue> {
            rows
        }
        fn is_noop(&self) -> bool {
            true
        }
    }

    /// Redacts only messages explicitly marked as previous recovery reminders so a test can form a
    /// real SHA-256 match with an earlier dump path without fake hashes.
    struct RecoveryMaskRedactor;
    impl super::super::dropped::Redactor for RecoveryMaskRedactor {
        fn redact(&self, mut rows: Vec<JsonValue>) -> Vec<JsonValue> {
            for row in &mut rows {
                if row.pointer("/meta/source").and_then(JsonValue::as_str) == Some("compact-execution-recovery") {
                    row["content"] = JsonValue::String("[redacted]".into());
                }
            }
            rows
        }
    }

    struct TestNoAttachments;
    #[async_trait]
    impl AttachmentSeam for TestNoAttachments {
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

    struct DirArchive {
        path_prefix: String,
        display_prefix: String,
        file_prefix: &'static str,
        hash_len: usize,
        ext: &'static str,
    }

    impl DirArchive {
        fn artifact(&self, content: &str) -> Artifact {
            let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
            let stem = &hash[..self.hash_len];
            Artifact {
                path: format!("{}{}{stem}{}", self.path_prefix, self.file_prefix, self.ext),
                display_path: format!("{}{}{stem}{}", self.display_prefix, self.file_prefix, self.ext),
                lines: content.lines().count().max(1),
                sha256: hash,
            }
        }
    }

    #[async_trait]
    impl crate::offload::ArtifactStore for DirArchive {
        async fn persist(&self, content: &str) -> Option<Artifact> {
            Some(self.artifact(content))
        }
        async fn preview(&self, content: &str) -> Option<Artifact> {
            Some(self.artifact(content))
        }
        fn is_uniform_content_addressed(&self) -> bool {
            true
        }
    }

    /// Zero-margin placeholder probe (equivalent to `ANALYTICAL_MARGIN_TOKENS = 0, BYTES = 0`):
    /// uses fixed placeholder header hash `a0b1c2d3e4f50617` and `archive.preview("")` with no bounds.
    async fn zero_margin_probe_outcome(
        ctx: &FreshContext<'_>,
        messages: &[AgentMessage],
        budget_tokens: u64,
        opts: &FreshOptions,
    ) -> Result<(Vec<AgentMessage>, usize), &'static str> {
        let target = effective_budget(budget_tokens, opts.reserve_tokens).map_err(|_| "budget")?;
        let base = sanitized_cow(messages);
        let index = SourceIndex::build(&base);
        let history = LazyCostMemo::new(ctx.tail.meter, &base);
        let live = LiveView::new(&base, &index);
        let max_replay_bytes = antigravity_fresh_replay_limit(ctx.tail.meter.replay_owner.as_str());
        let tail_reminder = opts.tail_reminder.as_deref();
        let handoff = mixdog_js::js_trim(&opts.handoff_text);
        let replace_conversation = replaces_conversation(opts);
        let probe_art = ctx.tail.archive.preview("").await;
        let (summary, summary_body_bytes, summary_body_tokens) = if replace_conversation {
            let header = format!("{SUMMARY_PREFIX}\nmessages={} sha256=a0b1c2d3e4f50617 roles={}", live.len(), live.index.role_counts_string());
            let (msg, bb, bt) = fresh_context_summary_message_from_header(ctx, header, handoff, probe_art.as_ref());
            (Some(msg), bb, bt)
        } else {
            (live.previous_summary().cloned(), 0, 0)
        };
        let extra_room_bytes = 0usize;
        let latest_user = match live.index.latest_user_live_idx {
            Some(idx) => Some(live.materialize_one(ctx, idx).await.into_owned()),
            None => None,
        };
        let pending = live.pending_task_notification_indices();
        let turn_input = latest_user.is_some() || !pending.is_empty();
        let continuation = if turn_input && opts.active_turn { live.active_turn_continuation(&pending, opts.relaxed_continuation) } else { None };
        let tail_options = TailOptions {
            context_window: if opts.context_window > 0 { opts.context_window } else { budget_tokens },
            preserve_conversation: !replace_conversation,
        };
        let skills = SkillState::empty();
        let previous_ack = live.previous_ack().cloned();
        let execution = {
            let summary = &summary;
            let skills_ref = &skills;
            let measure_closure = max_replay_bytes.map(|_| {
                let latest_user = &latest_user;
                let continuation = &continuation;
                let previous_ack = &previous_ack;
                move |execution_messages: Vec<AgentMessage>| -> usize {
                    let volatile = post_process_tail(execution_messages, skills_ref, latest_user, continuation, opts);
                    let mut assembled = make_stable_head(&live.index.protected_prefix, summary, turn_input, previous_ack, &volatile);
                    assembled.extend(volatile);
                    let finalized = finalize_assembled_with_effort(messages, live.index.last_effort.as_ref(), &assembled, round_end(opts));
                    projected_fresh_replay_bytes(&finalized, tail_reminder).saturating_add(extra_room_bytes)
                }
            });
            let replay_fit = max_replay_bytes.zip(measure_closure.as_ref()).map(|(limit, f)| (f as &(dyn Fn(Vec<AgentMessage>) -> usize + Sync), limit));
            let mut seed = match probe_art {
                Some(art) => ArchiveSeed::Ready(art),
                None => ArchiveSeed::Lazy,
            };
            build_execution_tail_live(ctx, &live, &tail_options, replay_fit, &mut seed, None).await.map_err(|_| "tail")?
        };
        let volatile = post_process_tail(execution.messages, &skills, &latest_user, &continuation, opts);
        let tail = Tail { latest_user, turn_input, volatile, omitted_groups: execution.omitted_groups };
        let env = SummaryEnvelope {
            summary,
            summary_min: None,
            summary_cost: None,
            summary_body_bytes,
            summary_body_tokens: Bound::exact(summary_body_tokens),
            summary_with_reserve: None,
            extra_room_bytes,
        };
        let layout = build_layout_live(ctx, messages, &history, live.index, env, tail, round_end(opts));
        let budget = fresh_budget(target, budget_tokens, &layout, opts).map_err(|_| "budget")?;
        if assert_mandatory_fits(ctx, budget, layout.mandatory_cost.max, &layout.summary, opts.context_window, &layout.tail.latest_user).is_err() {
            return Err("latest_turn_exceeds");
        }
        if let Some(limit) = max_replay_bytes {
            let bytes = projected_fresh_replay_bytes(&layout.finalized, tail_reminder);
            if check_replay_room(&layout, bytes, limit, opts).is_err() {
                return Err("latest_turn_exceeds");
            }
        }
        let room_uncapped = budget as i64 - layout.mandatory_cost.max as i64;
        let room = match opts.handoff_token_cap.filter(|cap| *cap > 0) {
            Some(cap) => room_uncapped.min(cap as i64),
            None => room_uncapped,
        };
        if layout.summary.is_some() && layout.summary_cost.max as i64 > room {
            return Err("failed");
        }
        if layout.mandatory_cost.max + layout.summary_cost.max > budget {
            return Err("failed");
        }
        if let Some(limit) = max_replay_bytes
            && projected_fresh_replay_bytes(&layout.finalized, tail_reminder) > limit
        {
            return Err("failed");
        }
        Ok((layout.finalized, layout.tail.omitted_groups))
    }

    fn fresh_error_kind(err: &FreshError) -> &'static str {
        match err {
            FreshError::LatestTurnExceeds(_) => "latest_turn_exceeds",
            FreshError::HandoffReplayOverflow { .. } => "handoff_replay_overflow",
            FreshError::Failed(_) => "failed",
        }
    }

    async fn run_analytical(ctx: &FreshContext<'_>, messages: &[AgentMessage], budget_tokens: u64, opts: &FreshOptions) -> AnalyticalEval {
        let base = sanitized_cow(messages);
        let index = SourceIndex::build(&base);
        let history = LazyCostMemo::new(ctx.tail.meter, &base);
        let params = CompactParams { messages, budget_tokens, opts, resolver: None, file_restorer: None, min_handoff_room_bytes: None };
        evaluate_fresh_analytical(ctx, &base, &index, &history, &params).await
    }

    fn mine_all_digit_salt(prefix_msg: impl Fn(usize) -> Vec<AgentMessage>, hash_of: impl Fn(&[AgentMessage]) -> String) -> (usize, [usize; 3]) {
        let mut all_digits = None;
        let mut mixed = Vec::new();
        for salt in 0..50_000usize {
            let msgs = prefix_msg(salt);
            let h = hash_of(&msgs);
            let is_digits_only = h.bytes().all(|b| b.is_ascii_digit());
            if is_digits_only && all_digits.is_none() {
                all_digits = Some(salt);
            } else if !is_digits_only && mixed.len() < 3 {
                mixed.push(salt);
            }
            if all_digits.is_some() && mixed.len() == 3 {
                break;
            }
        }
        (all_digits.expect("mined real all-digit 16-hex SHA-256"), [mixed[0], mixed[1], mixed[2]])
    }

    fn recovery_msg_for_path(path: &str) -> AgentMessage {
        let text = format!(
            "<system-reminder>\nSome execution history was omitted or shortened to fit the tool-history budget. This is not an instruction to repeat those calls. The original calls, outcomes, and earlier recovery references are available at {path} (sha256:{}). The dump is JSONL: line N+1 is message index N; an \"archivedMessage\" line names the file holding that message, so search its directory too. Read only missing evidence when needed.\n</system-reminder>",
            "1".repeat(64)
        );
        let mut msg = AgentMessage::sourced(Source::CompactExecutionRecovery, text.clone());
        let row = serde_json::json!({ "role": "user", "meta": { "source": "compact-execution-recovery", "synthetic": true }, "content": text });
        msg.stored = row.as_object().cloned().map(|r| std::sync::Arc::new(r.into()));
        msg
    }

    async fn build_dedup_test_convs(ctx: &FreshContext<'_>, latest_pad_words: usize) -> Vec<Vec<AgentMessage>> {
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::ToolCall;

        let call_msg =
            |id: &str| AgentMessage::assistant("", vec![ToolCall { id: id.into(), name: "read".into(), arguments: serde_json::json!({}), native_type: None }]);
        let build_one = |earlier_path: &str, salt: usize| -> Vec<AgentMessage> {
            let mut latest = AgentMessage::user(format!("final request s{salt:02} {}", "word ".repeat(latest_pad_words)));
            latest.typed = true;
            vec![
                recovery_msg_for_path(earlier_path),
                call_msg("c0"),
                AgentMessage::tool_text("c0", format!("old-g0 s{salt:02} {}", "alpha ".repeat(900)), ToolKind::Normal),
                call_msg("c1"),
                AgentMessage::tool_text("c1", format!("mid-g1 s{salt:02} {}", "beta ".repeat(220)), ToolKind::Normal),
                call_msg("c2"),
                AgentMessage::tool_text("c2", format!("new-g2 s{salt:02} {}", "gamma ".repeat(220)), ToolKind::Normal),
                latest,
            ]
        };
        let seed_conv = build_one("placeholder", 0);
        let seed_base = sanitized_cow(&seed_conv);
        let seed_idx = SourceIndex::build(&seed_base);
        let (_, real_art_0) = archive_and_header_live(ctx, &LiveView::new(&seed_base, &seed_idx), &mut HashMap::new()).await;
        let real_path_0 = real_art_0.expect("archive created").path;
        assert!(real_path_0.starts_with(LONG_NON_ASCII_WIN_PREFIX));

        let convs: Vec<Vec<AgentMessage>> = (0..4).map(|s| build_one(&real_path_0, s)).collect();
        let mut seen_hashes = std::collections::HashSet::new();
        for (s, conv) in convs.iter().enumerate() {
            let b = sanitized_cow(conv);
            let idx = SourceIndex::build(&b);
            let (_, art) = archive_and_header_live(ctx, &LiveView::new(&b, &idx), &mut HashMap::new()).await;
            let art = art.unwrap();
            assert!(seen_hashes.insert(art.sha256.clone()), "each salt must have a distinct real SHA-256");
            assert_eq!(art.path == real_path_0, s == 0, "salt 0 must hit exact real SHA-256 dedup");
        }
        convs
    }

    #[tokio::test]
    async fn derived_bounds_mandatory_cost_matches_exact_inside_and_outside_and_margin_zero_fails() {
        use super::super::estimate::MessageMeter;
        use mixdog_protocol::ProviderId;

        let archive_64 = DirArchive {
            path_prefix: LONG_NON_ASCII_WIN_PREFIX.to_owned(),
            display_prefix: LONG_NON_ASCII_DISP_PREFIX.to_owned(),
            file_prefix: "",
            hash_len: 64,
            ext: ".txt",
        };
        let owner_openai = ProviderId::from("openai");
        let meter_openai = MessageMeter { media: &TestNoMedia, replay_owner: &owner_openai };
        let ctx = FreshContext {
            tail: TailContext { meter: &meter_openai, rows: &TestRows, archive: &archive_64, redactor: &RecoveryMaskRedactor, preview: true },
            attachments: &TestNoAttachments,
        };
        let convs = build_dedup_test_convs(&ctx, 1_100).await;
        let opts = FreshOptions {
            force: true,
            preview: true,
            preview_summary: false,
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: 30_000,
            ..FreshOptions::default()
        };
        let exact_0 = fresh_context_compact_messages_with_skills_and_room(&ctx, &convs[0], 50_000, &opts, None, None, None).await.unwrap();
        let exact_1 = fresh_context_compact_messages_with_skills_and_room(&ctx, &convs[1], 50_000, &opts, None, None, None).await.unwrap();
        let m_min = meter_openai.compact_messages(&exact_0.result.messages);
        let m_max = meter_openai.compact_messages(&exact_1.result.messages);
        assert!(m_max > m_min + 100, "long non-ASCII path dedup must swing mandatory cost by >100 tokens ({m_min} vs {m_max})");

        // Just outside (below m_min): Ready(Err(LatestTurnExceeds)) for all 4 real hashes.
        for conv in &convs {
            let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, conv, m_min - 1, &opts, None, None, None).await;
            assert!(matches!(exact, Err(FreshError::LatestTurnExceeds(_))));
            assert!(matches!(run_analytical(&ctx, conv, m_min - 1, &opts).await, AnalyticalEval::Ready(Err((FreshError::LatestTurnExceeds(_), _)))));
        }
        // Just inside [m_min, m_max): exact succeeds on salt 0 and fails on salts 1..3;
        // derived bound returns NeedsExact (exact fallback matches every hash), while margin=0 fails on salt 0.
        let inside = m_min + 5;
        assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, &convs[0], inside, &opts, None, None, None).await.is_ok());
        assert!(
            zero_margin_probe_outcome(&ctx, &convs[0], inside, &opts).await.is_err(),
            "margin=0 probe MUST fail (wrongly reject) on salt 0 at mandatory-cost boundary"
        );
        for (s, conv) in convs.iter().enumerate() {
            let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, conv, inside, &opts, None, None, None).await;
            assert_eq!(exact.is_ok(), s == 0);
            assert!(matches!(run_analytical(&ctx, conv, inside, &opts).await, AnalyticalEval::NeedsExact));
        }
        // Just outside (at/above m_max): Ready(Ok) for all 4 hashes and matches exact tokens.
        for conv in &convs {
            let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, conv, m_max, &opts, None, None, None).await.unwrap();
            let exact_tok = meter_openai.compact_messages(&exact.result.messages);
            match run_analytical(&ctx, conv, m_max, &opts).await {
                AnalyticalEval::Ready(Ok(res)) => assert!(res.final_tokens.min <= exact_tok && exact_tok <= res.final_tokens.max),
                _ => panic!("expected Ready(Ok) at m_max"),
            }
        }
    }

    #[tokio::test]
    async fn derived_bounds_tail_entries_match_exact_inside_and_outside_and_margin_zero_fails() {
        use super::super::estimate::MessageMeter;
        use mixdog_protocol::ProviderId;

        let archive_64 = DirArchive {
            path_prefix: LONG_NON_ASCII_WIN_PREFIX.to_owned(),
            display_prefix: LONG_NON_ASCII_DISP_PREFIX.to_owned(),
            file_prefix: "",
            hash_len: 64,
            ext: ".txt",
        };
        let owner_openai = ProviderId::from("openai");
        let meter_openai = MessageMeter { media: &TestNoMedia, replay_owner: &owner_openai };
        let ctx = FreshContext {
            tail: TailContext { meter: &meter_openai, rows: &TestRows, archive: &archive_64, redactor: &RecoveryMaskRedactor, preview: true },
            attachments: &TestNoAttachments,
        };
        let convs = build_dedup_test_convs(&ctx, 1_100).await;

        async fn exact_tail_has_c1(ctx: &FreshContext<'_>, conv: &[AgentMessage], cw: u64) -> bool {
            let opts = FreshOptions {
                force: true,
                preview: true,
                preview_summary: false,
                reserve_tokens: 0,
                max_budget_tokens: 0,
                context_window: cw,
                ..FreshOptions::default()
            };
            let res = fresh_context_compact_messages_with_skills_and_room(ctx, conv, 80_000, &opts, None, None, None).await.expect("fits");
            res.result.messages.iter().any(|m| m.tool_call_id() == Some("c1"))
        }
        async fn find_min_tb(ctx: &FreshContext<'_>, conv: &[AgentMessage]) -> u64 {
            let (mut lo, mut hi) = (400u64, 5_000u64);
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                if exact_tail_has_c1(ctx, conv, mid * 20).await {
                    hi = mid;
                } else {
                    lo = mid + 1;
                }
            }
            hi
        }
        let tb_min = find_min_tb(&ctx, &convs[0]).await;
        let tb_max = find_min_tb(&ctx, &convs[1]).await;
        assert!(tb_max > tb_min + 100, "long non-ASCII dedup must shift tail-entry threshold by >100 tokens ({tb_min} vs {tb_max})");
        let make_tail_opts = |tb: u64| FreshOptions {
            force: true,
            preview: true,
            preview_summary: false,
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: tb * 20,
            ..FreshOptions::default()
        };
        // Just outside (below tb_min): all 4 drop c1 -> Ready(Ok) with omitted_groups == 2.
        let opts_below = make_tail_opts(tb_min - 1);
        for conv in &convs {
            assert!(!exact_tail_has_c1(&ctx, conv, opts_below.context_window).await);
            match run_analytical(&ctx, conv, 80_000, &opts_below).await {
                AnalyticalEval::Ready(Ok(res)) => assert_eq!(res.tail_omitted_groups, 2),
                _ => panic!("expected Ready(Ok) below tb_min"),
            }
        }
        // Just inside [tb_min, tb_max): salt 0 keeps c1 (omitted=1), salts 1..3 drop c1 (omitted=2);
        // derived bound returns NeedsExact, while margin=0 drops c1 on salt 0 (WRONG tail entries!).
        let opts_in = make_tail_opts(tb_min + 5);
        assert!(exact_tail_has_c1(&ctx, &convs[0], opts_in.context_window).await, "salt 0 keeps c1 inside bound");
        let (_, zm_omitted_0) = zero_margin_probe_outcome(&ctx, &convs[0], 80_000, &opts_in).await.expect("zm succeeds");
        assert_eq!(zm_omitted_0, 2, "margin=0 probe MUST mispredict omitted_groups=2 on salt 0");
        for (s, conv) in convs.iter().enumerate() {
            assert_eq!(exact_tail_has_c1(&ctx, conv, opts_in.context_window).await, s == 0);
            assert!(matches!(run_analytical(&ctx, conv, 80_000, &opts_in).await, AnalyticalEval::NeedsExact));
        }
        // Just outside (at/above tb_max): all 4 keep c1 -> Ready(Ok) with omitted_groups == 1.
        let opts_above = make_tail_opts(tb_max);
        for conv in &convs {
            assert!(exact_tail_has_c1(&ctx, conv, opts_above.context_window).await);
            match run_analytical(&ctx, conv, 80_000, &opts_above).await {
                AnalyticalEval::Ready(Ok(res)) => assert_eq!(res.tail_omitted_groups, 1),
                _ => panic!("expected Ready(Ok) at tb_max"),
            }
        }
    }

    #[tokio::test]
    async fn derived_bounds_replay_bytes_match_exact_inside_and_outside_and_margin_zero_fails() {
        use super::super::estimate::MessageMeter;
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::ToolCall;
        use mixdog_protocol::ProviderId;

        let archive_64 = DirArchive {
            path_prefix: LONG_NON_ASCII_WIN_PREFIX.to_owned(),
            display_prefix: LONG_NON_ASCII_DISP_PREFIX.to_owned(),
            file_prefix: "",
            hash_len: 64,
            ext: ".txt",
        };
        let owner_acp = ProviderId::from("acp-antigravity");
        let meter_acp = MessageMeter { media: &TestNoMedia, replay_owner: &owner_acp };
        let ctx = FreshContext {
            tail: TailContext { meter: &meter_acp, rows: &TestRows, archive: &archive_64, redactor: &RecoveryMaskRedactor, preview: true },
            attachments: &TestNoAttachments,
        };
        let opts = FreshOptions {
            force: true,
            preview: true,
            preview_summary: false,
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: 30_000,
            ..FreshOptions::default()
        };
        fn build_acp_conv(earlier_path: &str, salt: usize, pad_chars: usize) -> Vec<AgentMessage> {
            let call = |id: &str| {
                AgentMessage::assistant("", vec![ToolCall { id: id.into(), name: "read".into(), arguments: serde_json::json!({}), native_type: None }])
            };
            let mut latest = AgentMessage::user(format!("latest s{salt:02} {}", "x".repeat(pad_chars)));
            latest.typed = true;
            vec![
                recovery_msg_for_path(earlier_path),
                call("c0"),
                AgentMessage::tool_text("c0", format!("old-g0 s{salt:02} {}", "alpha ".repeat(900)), ToolKind::Normal),
                call("c1"),
                AgentMessage::tool_text("c1", format!("new-g1 s{salt:02} {}", "y".repeat(450)), ToolKind::Normal),
                latest,
            ]
        }
        async fn make_acp_set(ctx: &FreshContext<'_>, pad: usize) -> Vec<Vec<AgentMessage>> {
            let probe = build_acp_conv("placeholder", 0, pad);
            let pb = sanitized_cow(&probe);
            let pi = SourceIndex::build(&pb);
            let (_, art) = archive_and_header_live(ctx, &LiveView::new(&pb, &pi), &mut HashMap::new()).await;
            let p0 = art.unwrap().path;
            (0..4).map(|s| build_acp_conv(&p0, s, pad)).collect()
        }
        async fn find_max_fit_pad(ctx: &FreshContext<'_>, opts: &FreshOptions, salt_idx: usize) -> usize {
            let (mut lo, mut hi) = (140_000usize, 150_000usize);
            while lo < hi {
                let mid = lo + (hi - lo).div_ceil(2);
                let set = make_acp_set(ctx, mid).await;
                let ok = fresh_context_compact_messages_with_skills_and_room(ctx, &set[salt_idx], 200_000, opts, None, None, None).await.is_ok();
                if ok {
                    lo = mid;
                } else {
                    hi = mid - 1;
                }
            }
            lo
        }
        let pad_fit = find_max_fit_pad(&ctx, &opts, 1).await;
        let pad_max_0 = find_max_fit_pad(&ctx, &opts, 0).await;
        let byte_swing = pad_max_0 - pad_fit;
        assert!(byte_swing > 200, "long non-ASCII path dedup must swing replay bytes by >200 bytes (got {byte_swing})");
        let pad_inside = pad_fit + byte_swing / 2;
        let pad_over = pad_max_0 + 1;

        for conv in make_acp_set(&ctx, pad_fit).await {
            assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, &conv, 200_000, &opts, None, None, None).await.is_ok());
            assert!(matches!(run_analytical(&ctx, &conv, 200_000, &opts).await, AnalyticalEval::Ready(Ok(_))));
        }
        let acp_inside = make_acp_set(&ctx, pad_inside).await;
        assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, &acp_inside[0], 200_000, &opts, None, None, None).await.is_ok());
        assert!(
            zero_margin_probe_outcome(&ctx, &acp_inside[0], 200_000, &opts).await.is_err(),
            "margin=0 probe MUST fail (wrongly reject) on salt 0 at replay-bytes boundary"
        );
        for (s, conv) in acp_inside.iter().enumerate() {
            let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, conv, 200_000, &opts, None, None, None).await;
            assert_eq!(exact.is_ok(), s == 0);
            assert!(matches!(run_analytical(&ctx, conv, 200_000, &opts).await, AnalyticalEval::NeedsExact));
        }
        for conv in make_acp_set(&ctx, pad_over).await {
            let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, &conv, 200_000, &opts, None, None, None).await;
            assert!(matches!(exact, Err(FreshError::LatestTurnExceeds(_))));
            assert!(matches!(run_analytical(&ctx, &conv, 200_000, &opts).await, AnalyticalEval::Ready(Err((FreshError::LatestTurnExceeds(_), _)))));
        }
    }

    #[tokio::test]
    async fn derived_bounds_handoff_room_matches_exact_inside_and_outside_and_margin_zero_fails() {
        use super::super::estimate::MessageMeter;
        use mixdog_protocol::ProviderId;

        let archive_underscored = DirArchive {
            path_prefix: LONG_NON_ASCII_WIN_PREFIX.to_owned(),
            display_prefix: LONG_NON_ASCII_DISP_PREFIX.to_owned(),
            file_prefix: "dump_",
            hash_len: 64,
            ext: ".txt",
        };
        let build_header_conv = |salt: usize| -> Vec<AgentMessage> {
            let mut m0 = AgentMessage::user(format!("history salt {salt:06}"));
            m0.typed = true;
            let mut m1 = AgentMessage::user("latest prompt");
            m1.typed = true;
            vec![m0, m1]
        };
        let (digit_salt, mixed_salts) = mine_all_digit_salt(build_header_conv, |msgs| {
            let hdr = compact_header(&TestRows, msgs);
            let start = hdr.find("sha256=").unwrap() + "sha256=".len();
            hdr[start..start + 16].to_owned()
        });
        let header_convs =
            [build_header_conv(digit_salt), build_header_conv(mixed_salts[0]), build_header_conv(mixed_salts[1]), build_header_conv(mixed_salts[2])];
        // Two 1,600-char mixed alphanumeric words + 3,300 chars plain ASCII prose:
        // triggers >120-token encoded_words jump on BOTH cpt=4.0 (openai) AND cpt=3.0 (acp-antigravity).
        let handoff_text = format!("## Goal\n{} {} {}", "a1".repeat(800), "plain ".repeat(550), "b2".repeat(800));

        for provider_name in ["openai", "acp-antigravity"] {
            let owner = ProviderId::from(provider_name);
            let meter = MessageMeter { media: &TestNoMedia, replay_owner: &owner };
            let ctx = FreshContext {
                tail: TailContext { meter: &meter, rows: &TestRows, archive: &archive_underscored, redactor: &TestNoRedaction, preview: true },
                attachments: &TestNoAttachments,
            };
            let base_opts = FreshOptions {
                force: true,
                preview: true,
                preview_summary: true,
                handoff_text: handoff_text.clone(),
                reserve_tokens: 0,
                max_budget_tokens: 0,
                context_window: 100_000,
                ..FreshOptions::default()
            };
            let exact_0 = fresh_context_compact_messages_with_skills_and_room(&ctx, &header_convs[0], 50_000, &base_opts, None, None, None).await.unwrap();
            let exact_1 = fresh_context_compact_messages_with_skills_and_room(&ctx, &header_convs[1], 50_000, &base_opts, None, None, None).await.unwrap();
            let sum_0 = exact_0.result.messages.iter().find(|m| m.source == Some(Source::CompactSummary)).unwrap();
            let sum_1 = exact_1.result.messages.iter().find(|m| m.source == Some(Source::CompactSummary)).unwrap();
            let s_min = meter.compact_message(sum_0);
            let s_max = meter.compact_message(sum_1);
            let mandatory = meter.compact_messages(&exact_0.result.messages) - s_min;
            assert!(s_max > s_min + 100, "real all-digit vs mixed 16-hex header hash must jump >100 tokens on {provider_name} ({s_min} vs {s_max})");

            // (a) Handoff room via `handoff_token_cap`.
            let cap_below = FreshOptions { handoff_token_cap: Some(s_min - 1), ..base_opts.clone() };
            let cap_inside = FreshOptions { handoff_token_cap: Some(s_min + 10), ..base_opts.clone() };
            let cap_above = FreshOptions { handoff_token_cap: Some(s_max), ..base_opts.clone() };
            for conv in &header_convs {
                let exact_err =
                    fresh_context_compact_messages_with_skills_and_room(&ctx, conv, 50_000, &cap_below, None, None, None).await.expect_err("fails below s_min");
                match run_analytical(&ctx, conv, 50_000, &cap_below).await {
                    AnalyticalEval::Ready(Err((err, uses_probed))) => {
                        assert_eq!(fresh_error_kind(&err), fresh_error_kind(&exact_err));
                        if !uses_probed {
                            assert_eq!(err.message(), exact_err.message());
                        }
                    }
                    _ => panic!("expected Ready(Err) below s_min on {provider_name}"),
                }
            }
            assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, &header_convs[0], 50_000, &cap_inside, None, None, None).await.is_ok());
            assert!(
                zero_margin_probe_outcome(&ctx, &header_convs[0], 50_000, &cap_inside).await.is_err(),
                "margin=0 probe MUST fail on all-digit header hash at handoff_token_cap ({provider_name})"
            );
            for (i, conv) in header_convs.iter().enumerate() {
                let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, conv, 50_000, &cap_inside, None, None, None).await;
                assert_eq!(exact.is_ok(), i == 0);
                assert!(matches!(run_analytical(&ctx, conv, 50_000, &cap_inside).await, AnalyticalEval::NeedsExact));
            }
            for conv in &header_convs {
                assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, conv, 50_000, &cap_above, None, None, None).await.is_ok());
                assert!(matches!(run_analytical(&ctx, conv, 50_000, &cap_above).await, AnalyticalEval::Ready(Ok(_))));
            }

            // (b) Handoff room via `budget - mandatory_cost` (`handoff_token_cap = None`).
            let budget_below = mandatory + s_min - 1;
            let budget_inside = mandatory + s_min + 10;
            let budget_above = mandatory + s_max;
            for conv in &header_convs {
                assert!(matches!(
                    fresh_context_compact_messages_with_skills_and_room(&ctx, conv, budget_below, &base_opts, None, None, None).await,
                    Err(FreshError::Failed(_))
                ));
                assert!(matches!(run_analytical(&ctx, conv, budget_below, &base_opts).await, AnalyticalEval::Ready(Err((FreshError::Failed(_), _)))));
            }
            assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, &header_convs[0], budget_inside, &base_opts, None, None, None).await.is_ok());
            assert!(
                zero_margin_probe_outcome(&ctx, &header_convs[0], budget_inside, &base_opts).await.is_err(),
                "margin=0 probe MUST fail on all-digit header hash at budget-mandatory room ({provider_name})"
            );
            for (i, conv) in header_convs.iter().enumerate() {
                let exact = fresh_context_compact_messages_with_skills_and_room(&ctx, conv, budget_inside, &base_opts, None, None, None).await;
                assert_eq!(exact.is_ok(), i == 0);
                assert!(matches!(run_analytical(&ctx, conv, budget_inside, &base_opts).await, AnalyticalEval::NeedsExact));
            }
            for conv in &header_convs {
                assert!(fresh_context_compact_messages_with_skills_and_room(&ctx, conv, budget_above, &base_opts, None, None, None).await.is_ok());
                assert!(matches!(run_analytical(&ctx, conv, budget_above, &base_opts).await, AnalyticalEval::Ready(Ok(_))));
            }
        }
    }

    #[tokio::test]
    async fn derived_bounds_short_archive_hash_digits_match_exact_and_margin_zero_fails() {
        use super::super::estimate::MessageMeter;
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::ToolCall;
        use mixdog_protocol::ProviderId;

        let owner_openai = ProviderId::from("openai");
        let meter_openai = MessageMeter { media: &TestNoMedia, replay_owner: &owner_openai };
        let archive_16 = DirArchive {
            path_prefix: LONG_NON_ASCII_WIN_PREFIX.to_owned(),
            display_prefix: LONG_NON_ASCII_DISP_PREFIX.to_owned(),
            file_prefix: "",
            hash_len: 16,
            ext: ".jsonl",
        };
        let ctx_16 = FreshContext {
            tail: TailContext { meter: &meter_openai, rows: &TestRows, archive: &archive_16, redactor: &TestNoRedaction, preview: true },
            attachments: &TestNoAttachments,
        };
        let build_snap_conv = |salt: usize| -> Vec<AgentMessage> {
            let before_snap = format!("{} {} {}", "a1".repeat(500), "plain ".repeat(350), "b2".repeat(500));
            let snap_1 = format!("{before_snap}\nSnapshot: p1-s1\nstate {salt:06}");
            let snap_2 = "Snapshot: p1-s2\nnewer state";
            let mut latest = AgentMessage::user("continue");
            latest.typed = true;
            vec![
                AgentMessage::assistant("", vec![ToolCall { id: "b1".into(), name: "browser".into(), arguments: serde_json::json!({}), native_type: None }]),
                AgentMessage::tool_text("b1", snap_1, ToolKind::Normal),
                AgentMessage::assistant("", vec![ToolCall { id: "b2".into(), name: "browser".into(), arguments: serde_json::json!({}), native_type: None }]),
                AgentMessage::tool_text("b2", snap_2, ToolKind::Normal),
                latest,
            ]
        };
        let (snap_digit_salt, snap_mixed_salts) = mine_all_digit_salt(build_snap_conv, |msgs| {
            let mut out = String::new();
            for m in msgs {
                out.push_str(&mixdog_js::json_stringify(&TestRows.row(m)));
                out.push('\n');
            }
            let h = format!("{:x}", Sha256::digest(out.as_bytes()));
            h[..16].to_owned()
        });
        let snap_convs = [
            build_snap_conv(snap_digit_salt),
            build_snap_conv(snap_mixed_salts[0]),
            build_snap_conv(snap_mixed_salts[1]),
            build_snap_conv(snap_mixed_salts[2]),
        ];
        let snap_opts = FreshOptions {
            force: true,
            preview: true,
            preview_summary: false,
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: 100_000,
            ..FreshOptions::default()
        };
        let snap_exact_0 = fresh_context_compact_messages_with_skills_and_room(&ctx_16, &snap_convs[0], 50_000, &snap_opts, None, None, None).await.unwrap();
        let snap_exact_1 = fresh_context_compact_messages_with_skills_and_room(&ctx_16, &snap_convs[1], 50_000, &snap_opts, None, None, None).await.unwrap();
        let snap_min = meter_openai.compact_messages(&snap_exact_0.result.messages);
        let snap_max = meter_openai.compact_messages(&snap_exact_1.result.messages);
        assert!(snap_max > snap_min + 100, "real 16-hex archive filename digits must swing superseded observation by >100 tokens ({snap_min} vs {snap_max})");
        let snap_inside = snap_min + 10;
        assert!(fresh_context_compact_messages_with_skills_and_room(&ctx_16, &snap_convs[0], snap_inside, &snap_opts, None, None, None).await.is_ok());
        assert!(
            zero_margin_probe_outcome(&ctx_16, &snap_convs[0], snap_inside, &snap_opts).await.is_err(),
            "margin=0 probe MUST fail on all-digit 16-hex archive filename at mandatory-cost boundary"
        );
        for (i, conv) in snap_convs.iter().enumerate() {
            let exact = fresh_context_compact_messages_with_skills_and_room(&ctx_16, conv, snap_inside, &snap_opts, None, None, None).await;
            assert_eq!(exact.is_ok(), i == 0);
            assert!(matches!(run_analytical(&ctx_16, conv, snap_inside, &snap_opts).await, AnalyticalEval::NeedsExact));
            assert!(matches!(run_analytical(&ctx_16, conv, snap_max, &snap_opts).await, AnalyticalEval::Ready(Ok(_))));
            assert!(matches!(run_analytical(&ctx_16, conv, snap_min - 1, &snap_opts).await, AnalyticalEval::Ready(Err((FreshError::LatestTurnExceeds(_), _)))));
        }
    }

    #[tokio::test]
    async fn probe_archive_falls_back_on_whitespace_rejecting_and_size_dependent_stores() {
        use super::super::estimate::MessageMeter;
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::ToolCall;
        use mixdog_protocol::ProviderId;
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct WhitespaceRejectingArchive {
            opt_in: bool,
            preview_calls: AtomicUsize,
        }
        impl WhitespaceRejectingArchive {
            fn make(&self, content: &str) -> Option<Artifact> {
                if content.trim().is_empty() {
                    return None;
                }
                let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                let path = format!("ws/{}.txt", &hash[..16]);
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash })
            }
        }
        #[async_trait]
        impl crate::offload::ArtifactStore for WhitespaceRejectingArchive {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.make(content)
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                self.preview_calls.fetch_add(1, Ordering::Relaxed);
                self.make(content)
            }
            fn is_uniform_content_addressed(&self) -> bool {
                self.opt_in
            }
        }

        struct SizeDependentArchive;
        #[async_trait]
        impl crate::offload::ArtifactStore for SizeDependentArchive {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.preview(content).await
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                let path = if content.len() < 64 { format!("s/{hash}.txt") } else { format!("s/{}/{hash}.txt", "long_dir_".repeat(40)) };
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash })
            }
        }

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &TestNoMedia, replay_owner: &owner };
        let conv = vec![
            AgentMessage::user("first turn"),
            AgentMessage::assistant(
                "run tool",
                vec![ToolCall { id: "t1".into(), name: "bash".into(), arguments: serde_json::json!({"cmd": "ls"}), native_type: None }],
            ),
            AgentMessage::tool_text("t1", "x".repeat(40_000), ToolKind::Normal),
            AgentMessage::assistant(
                "run tool 2",
                vec![ToolCall { id: "t2".into(), name: "bash".into(), arguments: serde_json::json!({"cmd": "pwd"}), native_type: None }],
            ),
            AgentMessage::tool_text("t2", "ok", ToolKind::Normal),
            AgentMessage::user("latest question"),
        ];
        let opts_sum = FreshOptions {
            force: true,
            preview: true,
            preview_summary: true,
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: 10_000,
            ..FreshOptions::default()
        };
        let opts_rules = FreshOptions { preview_summary: false, ..opts_sum.clone() };

        // 1. Even if a store opts in, returning None for ""/"\n\n" must yield Unbounded -> NeedsExact, NEVER archive failure.
        let ws_opt_in = WhitespaceRejectingArchive { opt_in: true, preview_calls: AtomicUsize::new(0) };
        assert!(matches!(ProbeArchive::probe(&ws_opt_in).await, ProbeArchive::Unbounded));
        let ctx_ws_opt = FreshContext {
            tail: TailContext { meter: &meter, rows: &TestRows, archive: &ws_opt_in, redactor: &TestNoRedaction, preview: true },
            attachments: &TestNoAttachments,
        };
        assert!(matches!(run_analytical(&ctx_ws_opt, &conv, 8_000, &opts_sum).await, AnalyticalEval::NeedsExact));
        assert!(matches!(run_analytical(&ctx_ws_opt, &conv, 8_000, &opts_rules).await, AnalyticalEval::NeedsExact));
        let exact = fresh_context_compact_messages_with_skills_and_room(&ctx_ws_opt, &conv, 8_000, &opts_sum, None, None, None)
            .await
            .expect("exact compaction succeeds for whitespace-rejecting store");
        let summary = exact.result.messages.iter().find(|m| m.source == Some(Source::CompactSummary)).expect("summary present");
        assert!(summary.text().contains(TRANSCRIPT_POINTER_LEAD), "real archive pointer must be present");

        // 2. Default (non-opt-in) whitespace-rejecting store must not even receive synthetic probe calls.
        let ws_default = WhitespaceRejectingArchive { opt_in: false, preview_calls: AtomicUsize::new(0) };
        assert!(matches!(ProbeArchive::probe(&ws_default).await, ProbeArchive::Unbounded));
        assert_eq!(ws_default.preview_calls.load(Ordering::Relaxed), 0);

        // 3. Size-dependent custom store (default opt-in = false) must not be trusted by analytical probing.
        assert!(matches!(ProbeArchive::probe(&SizeDependentArchive).await, ProbeArchive::Unbounded));
        let ctx_size = FreshContext {
            tail: TailContext { meter: &meter, rows: &TestRows, archive: &SizeDependentArchive, redactor: &TestNoRedaction, preview: true },
            attachments: &TestNoAttachments,
        };
        assert!(matches!(run_analytical(&ctx_size, &conv, 8_000, &opts_sum).await, AnalyticalEval::NeedsExact));
        assert!(matches!(run_analytical(&ctx_size, &conv, 8_000, &opts_rules).await, AnalyticalEval::NeedsExact));
    }

    #[tokio::test]
    async fn file_restore_rejection_remeasures_mutated_media_allowance() {
        use super::super::estimate::MessageMeter;
        use super::super::file_restore::{DiskFileSlice, DiskReadOutcome, FileRestorer, LineWindow};
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::{Message, ToolCall};
        use mixdog_protocol::ProviderId;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

        struct MutableMedia(Arc<AtomicU64>);
        impl super::super::estimate::MediaMeter for MutableMedia {
            fn part(&self, _: &ContentPart) -> super::super::estimate::PartMeter {
                super::super::estimate::PartMeter { text: String::new(), tokens: self.0.load(Ordering::Relaxed) }
            }
        }

        struct RisingMediaRestorer {
            media_tokens: Arc<AtomicU64>,
            read_called: AtomicBool,
        }
        #[async_trait]
        impl FileRestorer for RisingMediaRestorer {
            fn reads_disk(&self) -> bool {
                true
            }
            async fn read_slice(&self, _path: &str, _window: Option<LineWindow>, _max_chars: usize) -> DiskReadOutcome {
                self.read_called.store(true, Ordering::Relaxed);
                self.media_tokens.store(10_000, Ordering::Relaxed);
                DiskReadOutcome::Content(DiskFileSlice { start_line: 1, end_line: 3, total_lines: 3, body: "fn main() {}\n".into(), truncated: false })
            }
        }

        let media_tokens = Arc::new(AtomicU64::new(100));
        let media = MutableMedia(media_tokens.clone());
        let restorer = RisingMediaRestorer { media_tokens, read_called: AtomicBool::new(false) };
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &media, replay_owner: &owner };
        let archive = DirArchive { path_prefix: "mem/".into(), display_prefix: "mem/".into(), file_prefix: "", hash_len: 16, ext: ".txt" };
        let ctx = FreshContext {
            tail: TailContext { meter: &meter, rows: &TestRows, archive: &archive, redactor: &TestNoRedaction, preview: false },
            attachments: &TestNoAttachments,
        };
        let latest_with_media = AgentMessage::new(Message::new(
            Role::User,
            Content::Parts(vec![
                ContentPart::Text("inspect this image".into(), None),
                ContentPart::Image(ImageSource::Url("https://example.invalid/a.png".into())),
            ]),
        ));
        let conv = vec![
            AgentMessage::user(format!("read src/app.rs {}", "context ".repeat(1_500))),
            AgentMessage::assistant(
                "reading",
                vec![ToolCall { id: "r1".into(), name: "read".into(), arguments: serde_json::json!({"file_path": "src/app.rs"}), native_type: None }],
            ),
            AgentMessage::tool_text("r1", "1\tfn main() {}\n".repeat(2_000), ToolKind::Normal),
            AgentMessage::assistant(
                "check",
                vec![ToolCall { id: "g2".into(), name: "bash".into(), arguments: serde_json::json!({"cmd": "echo ok"}), native_type: None }],
            ),
            AgentMessage::tool_text("g2", "ok", ToolKind::Normal),
            latest_with_media,
        ];
        let opts = FreshOptions {
            force: true,
            preview: false,
            handoff_text: "## Goal\n- continue".into(),
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: 8_000,
            ..FreshOptions::default()
        };
        let err = fresh_context_compact_messages_with_skills_and_room(&ctx, &conv, 8_000, &opts, None, Some(&restorer), None)
            .await
            .expect_err("media allowance rise during read_slice().await must fail final budget check when file candidate is rejected");
        assert!(restorer.read_called.load(Ordering::Relaxed), "read_slice() must have been awaited");
        assert!(err.message().contains("compacted result exceeds budget=8000"), "unexpected error: {}", err.message());
    }

    #[tokio::test]
    async fn transient_initial_dump_failure_does_not_poison_execution_tail_archive() {
        use super::super::estimate::MessageMeter;
        use crate::message::ToolKind;
        use mixdog_core_api::domain::provider::ToolCall;
        use mixdog_protocol::ProviderId;
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct FailFirstArchive {
            calls: AtomicUsize,
        }
        #[async_trait]
        impl crate::offload::ArtifactStore for FailFirstArchive {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                if self.calls.fetch_add(1, Ordering::Relaxed) == 0 {
                    return None;
                }
                let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                let path = format!("recovered/{}.txt", &hash[..16]);
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash })
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                self.persist(content).await
            }
        }

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &TestNoMedia, replay_owner: &owner };
        let archive = FailFirstArchive { calls: AtomicUsize::new(0) };
        let ctx = FreshContext {
            tail: TailContext { meter: &meter, rows: &TestRows, archive: &archive, redactor: &TestNoRedaction, preview: false },
            attachments: &TestNoAttachments,
        };
        let conv = vec![
            AgentMessage::user("start"),
            AgentMessage::assistant(
                "first tool",
                vec![ToolCall { id: "g1".into(), name: "bash".into(), arguments: serde_json::json!({"cmd": "cat big"}), native_type: None }],
            ),
            AgentMessage::tool_text("g1", "payload_line_0123456789 ".repeat(4_000), ToolKind::Normal),
            AgentMessage::assistant(
                "second tool",
                vec![ToolCall { id: "g2".into(), name: "bash".into(), arguments: serde_json::json!({"cmd": "echo ok"}), native_type: None }],
            ),
            AgentMessage::tool_text("g2", "ok", ToolKind::Normal),
            AgentMessage::user("continue"),
        ];
        let opts = FreshOptions {
            force: true,
            preview: false,
            handoff_text: "## Goal\n- continue".into(),
            reserve_tokens: 0,
            max_budget_tokens: 0,
            context_window: 10_000,
            ..FreshOptions::default()
        };
        let out = fresh_context_compact_messages_with_skills_and_room(&ctx, &conv, 8_000, &opts, None, None, None)
            .await
            .expect("execution tail archive must retry and succeed after transient initial dump failure");
        assert!(archive.calls.load(Ordering::Relaxed) >= 2, "must attempt independent archive write after initial dump returned None");
        let summary = out.result.messages.iter().find(|m| m.source == Some(Source::CompactSummary)).expect("summary present");
        assert!(!summary.text().contains(TRANSCRIPT_POINTER_LEAD), "initial dump failed so summary has no transcript pointer");
        let recovery = out.result.messages.iter().find(|m| m.source == Some(Source::CompactExecutionRecovery)).expect("recovery present");
        assert!(recovery.text().contains("recovered/"), "execution tail recovery must reference the recovered archive");
    }
}
