//! The execution history a compaction keeps: recent tool-call groups within a
//! small budget, the user's instructions, unanswered notifications, and a
//! recovery reminder naming the archive of everything that was dropped.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::LazyLock;

use mixdog_core_api::domain::provider::Content;
use mixdog_core_api::domain::provider::Message;
use mixdog_core_api::domain::provider::Role;
use mixdog_js::JsRegex;
use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};

use super::dropped::Redactor;
use super::estimate::MessageMeter;
use super::fresh::{FreshContext, SUMMARY_PREFIX};
use super::live::LiveView;
use super::messages::is_compact_conversation_row;
use super::messages::is_plain_assistant_reply;
use super::messages::is_protected_context_ack;
use super::messages::latest_actual_user_instruction_index;
use super::messages::pending_task_notification_indexes;
use super::messages::request_start;
use super::observation::BackwardObservations;
use super::observation::stale_observations;
use super::observation::supersede_observation;
use super::redact::redact_message_tool_calls_cow;
use crate::message::AgentMessage;
use crate::message::CompactStub;
use crate::message::Source;
use crate::offload::Artifact;
use crate::offload::ArtifactStore;
use crate::project::is_actual_user_instruction;

const TOOL_HISTORY_CONTEXT_RATIO: f64 = 0.05;
/// The working set of recent execution evidence does not grow with the window.
const TOOL_HISTORY_MAX_TOKENS: u64 = 40_000;
const ARCHIVE_THRESHOLD_TOKENS: u64 = 512;
/// Only the newest reminder survives a compaction; it names the dumps it
/// replaced (each dump holds the reminder that preceded it).
const MAX_EARLIER_DUMPS: usize = 4;
const EARLIER_DUMPS_SEPARATOR: &str = " | ";
/// Below this a reference line saves little and every blob is one more file.
const ARCHIVE_BLOB_MIN_BYTES: usize = 16_384;
const ARCHIVE_FAILED: &str = "compact: execution history could not be archived; original context preserved";

static RECOVERY_PATH: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(r"available at (.+?) \(sha256:", ""));
static EARLIER_DUMPS: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(r"^Earlier dumps \(older first\): (.+)$", "m"));

/// A transcript message as the stored row Node wrote: model-visible fields in
/// stored key order, display ids and UI diffs left out.
pub trait MessageRows: Send + Sync {
    fn row(&self, message: &AgentMessage) -> JsonValue;

    /// Appends `JSON.stringify(self.row(message))` directly into `out`.
    fn write_row_json(&self, message: &AgentMessage, out: &mut String) {
        out.push_str(&mixdog_js::json_stringify(&self.row(message)));
    }
}

pub struct TailContext<'a> {
    pub meter: &'a MessageMeter<'a>,
    pub rows: &'a dyn MessageRows,
    pub archive: &'a dyn ArtifactStore,
    /// The session's sensitive-value redaction: the dump is a file like the session log.
    pub redactor: &'a dyn Redactor,
    /// Compute archive references without writing (a preview keeps the transcript).
    pub preview: bool,
}

impl TailContext<'_> {
    async fn store(&self, content: &str) -> Option<Artifact> {
        if self.preview { self.archive.preview(content).await } else { self.archive.persist(content).await }
    }
}

pub struct TailOptions {
    pub context_window: u64,
    pub preserve_conversation: bool,
}

#[derive(Debug)]
pub struct TailOutput {
    pub messages: Vec<AgentMessage>,
    pub tool_tokens: u64,
    pub tool_budget: u64,
    pub retained_groups: usize,
    pub omitted_groups: usize,
}

pub fn tool_history_budget(context_window: u64) -> u64 {
    if context_window == 0 {
        return 0;
    }
    ((context_window as f64 * TOOL_HISTORY_CONTEXT_RATIO).floor() as u64).min(TOOL_HISTORY_MAX_TOKENS)
}

fn execution_tokens(ctx: &TailContext<'_>, messages: &[AgentMessage]) -> u64 {
    if messages.is_empty() {
        return 0;
    }
    let rows: Vec<JsonValue> = messages.iter().map(|m| budget_row(ctx, m)).collect();
    ctx.meter.messages(messages).max(ctx.meter.text_tokens_of(&mixdog_js::json_stringify(&JsonValue::Array(rows))))
}

/// The stored row without what never reaches the model: UI diffs must not displace execution evidence.
fn budget_row(ctx: &TailContext<'_>, m: &AgentMessage) -> JsonValue {
    let mut row = ctx.rows.row(m);
    if let Some(fields) = row.as_object_mut() {
        fields.shift_remove("uiDiff");
        if let Some(meta) = fields.get_mut("meta").and_then(JsonValue::as_object_mut) {
            meta.shift_remove("compactStub");
            if meta.is_empty() {
                fields.shift_remove("meta");
            }
        }
    }
    without_message_ids(&mut row);
    row
}

#[derive(Clone, Copy)]
struct GroupSpan {
    start: usize,
    end: usize,
}

impl GroupSpan {
    fn len(self) -> usize {
        self.end - self.start
    }

    fn slice(self, messages: &[AgentMessage]) -> &[AgentMessage] {
        &messages[self.start..self.end]
    }
}

#[derive(Clone)]
enum KeptGroup {
    /// Unmodified range in the prepared `messages`, moved into the output without intermediate clones.
    Original(GroupSpan),
    /// Rewritten replacement for `start..end` (superseded observations, shrunk latest group, stand-in, or empty).
    Rewritten { end: usize, messages: Vec<AgentMessage> },
}

impl KeptGroup {
    fn into_messages(self, messages: &[AgentMessage]) -> Vec<AgentMessage> {
        match self {
            Self::Original(span) => span.slice(messages).to_vec(),
            Self::Rewritten { messages, .. } => messages,
        }
    }
}

type Kept = BTreeMap<usize, (KeptGroup, u64)>;

#[derive(Clone)]
struct Recovery {
    messages: Vec<AgentMessage>,
    tokens: u64,
}

impl Recovery {
    fn new(ctx: &TailContext<'_>, reminder: Option<AgentMessage>) -> Self {
        let messages: Vec<_> = reminder.into_iter().collect();
        Self { tokens: execution_tokens(ctx, &messages), messages }
    }
}

/// Each assistant tool-call turn with the tool results that directly follow it.
fn execution_groups(messages: &[AgentMessage]) -> Vec<GroupSpan> {
    let mut groups = Vec::new();
    let mut i = 0;
    while i < messages.len() {
        let m = &messages[i];
        if m.role() != Role::Assistant || m.tool_calls().is_empty() {
            i += 1;
            continue;
        }
        let start = i;
        while messages.get(i + 1).is_some_and(|n| n.role() == Role::Tool) {
            i += 1;
        }
        groups.push(GroupSpan { start, end: i + 1 });
        i += 1;
    }
    groups
}

/// The assistant message without its provider replay (opaque reasoning and a
/// duplicate of its calls) or its stored row's legacy encrypted `reasoningItems`;
/// every provider lowers content/calls without them.
fn without_replay(m: &AgentMessage) -> AgentMessage {
    let stored = m.stored.as_ref().map(|row| {
        if !row.contains_key("providerReplay") && !row.contains_key("reasoningItems") {
            return row.clone();
        }
        let mut row = row.to_map();
        row.shift_remove("providerReplay");
        row.shift_remove("reasoningItems");
        std::sync::Arc::new(row.into())
    });
    let source = &m.message;
    let mut message = Message::new(source.role, source.content.clone());
    message.cache_tier = source.cache_tier;
    message.tool_calls = source.tool_calls.clone();
    message.tool_call_id = source.tool_call_id.clone();
    message.is_error = source.is_error;
    message.phase = source.phase;
    message.thinking_blocks = source.thinking_blocks.clone();
    message.assistant_blocks = source.assistant_blocks.clone();
    message.native_tool_search = source.native_tool_search.clone();
    message.source = source.source;
    AgentMessage { message, stored, ..m.clone() }
}

/// Only the newest assistant message can still need its replay: an
/// in-progress tool loop continues from it. The earlier steps of that loop keep
/// their signed thinking too: the loop's request must start with it.
fn without_stale_replay(messages: &[AgentMessage]) -> Vec<AgentMessage> {
    let newest = messages.iter().rposition(|m| m.role() == Role::Assistant);
    let mut round_start = newest.unwrap_or(0);
    while round_start > 0 && matches!(messages[round_start - 1].role(), Role::Assistant | Role::Tool) {
        round_start -= 1;
    }
    messages
        .iter()
        .enumerate()
        .map(|(index, m)| {
            let open_round_thinking = index >= round_start && crate::recovery::has_signed_thinking(m);
            if m.role() == Role::Assistant && newest.is_some_and(|n| index < n) && !open_round_thinking { without_replay(m) } else { m.clone() }
        })
        .collect()
}
/// One message per line (JSONL): line N + 1 holds message index N. A line that
/// reaches `ARCHIVE_BLOB_MIN_BYTES` is stored once per session as its own
/// content-addressed file and the dump repeats only a reference to it. The session's sensitive
/// values are redacted in both (Node `redactSensitiveMessages`).
async fn serialize_archive(ctx: &TailContext<'_>, transcript: &[AgentMessage]) -> Result<String, String> {
    let rows = ctx.redactor.redact(transcript.iter().map(|m| ctx.rows.row(m)).collect());
    // Conservative capacity so oversized rows externalized to blobs do not pre-allocate their full size.
    let mut out = String::with_capacity(transcript.len().saturating_mul(256).min(64 * 1024));
    for (message, mut row) in transcript.iter().zip(rows) {
        without_message_ids(&mut row);
        let mut line = mixdog_js::json_stringify(&row);
        line.push('\n');
        if line.len() < ARCHIVE_BLOB_MIN_BYTES {
            out.push_str(&line);
            continue;
        }
        let blob = ctx.store(&line).await.ok_or(ARCHIVE_FAILED)?;
        let mut reference = serde_json::Map::new();
        reference.insert("path".to_owned(), JsonValue::String(blob.path));
        if let Some(id) = message.tool_call_id() {
            reference.insert("toolCallId".to_owned(), JsonValue::String(id.to_owned()));
        }
        let mut wrapper = serde_json::Map::new();
        wrapper.insert("archivedMessage".to_owned(), JsonValue::Object(reference));
        out.push_str(&mixdog_js::json_stringify(&JsonValue::Object(wrapper)));
        out.push('\n');
    }
    Ok(out)
}

/// `withoutMessageIdsReplacer` (`message-ids.mjs`): every `meta` whose `transcript.messageId` is a string loses the id and
/// its `reactions` (display bookkeeping), an emptied `transcript` and an emptied `meta` going with them.
fn without_message_ids(value: &mut JsonValue) -> bool {
    match value {
        JsonValue::Array(items) => items.iter_mut().fold(false, |changed, item| without_message_ids(item) | changed),
        JsonValue::Object(object) => {
            let mut changed = false;
            let strip = object.get("meta").and_then(|meta| meta.pointer("/transcript/messageId")).is_some_and(JsonValue::is_string);
            if strip && let Some(JsonValue::Object(meta)) = object.get_mut("meta") {
                changed = true;
                if let Some(JsonValue::Object(transcript)) = meta.get_mut("transcript") {
                    transcript.shift_remove("messageId");
                    transcript.shift_remove("reactions");
                    if transcript.is_empty() {
                        meta.shift_remove("transcript");
                    }
                }
                if meta.is_empty() {
                    object.shift_remove("meta");
                }
            }
            for v in object.values_mut() {
                changed |= without_message_ids(v);
            }
            changed
        }
        _ => false,
    }
}

/// Dump paths a recovery reminder names, oldest first.
fn recovery_archive_paths(m: &AgentMessage) -> Vec<String> {
    let content = m.text();
    let own = RECOVERY_PATH.captures(&content).and_then(|c| c.get(1)).map(str::to_owned);
    let mut paths: Vec<String> =
        EARLIER_DUMPS.captures(&content).and_then(|c| c.get(1)).map(|c| c.split(EARLIER_DUMPS_SEPARATOR).map(str::to_owned).collect()).unwrap_or_default();
    paths.extend(own);
    paths
}

fn earlier_recovery_paths(previous: &[AgentMessage]) -> Vec<String> {
    let mut seen = HashSet::new();
    previous.iter().flat_map(recovery_archive_paths).filter(|p| seen.insert(p.clone())).collect()
}

fn recovery_reminder_from_earlier(archive: &Artifact, earlier_all: &[String], latest: Option<GroupSpan>) -> AgentMessage {
    let earlier = &earlier_all[earlier_all.len().saturating_sub(MAX_EARLIER_DUMPS)..];
    let earlier_line = if earlier.is_empty() { String::new() } else { format!("\nEarlier dumps (older first): {}", earlier.join(EARLIER_DUMPS_SEPARATOR)) };
    let latest_line = latest
        .map_or(String::new(), |g| format!(" The latest execution group (message indices {}-{}) is on lines {}-{}.", g.start, g.end - 1, g.start + 1, g.end));
    let text = format!(
        "<system-reminder>\nSome execution history was omitted or shortened to fit the tool-history budget. This is not an instruction to repeat those calls. The original calls, outcomes, and earlier recovery references are available at {} (sha256:{}). The dump is JSONL: line N+1 is message index N; an \"archivedMessage\" line names the file holding that message, so search its directory too. Read only missing evidence when needed.{latest_line}{}\n</system-reminder>",
        archive.path, archive.sha256, earlier_line
    );
    let mut message = AgentMessage::sourced(Source::CompactExecutionRecovery, text.clone());
    // Node writes this row as `{ role, meta, content }`; the key order is part of what the budget measures.
    let row = serde_json::json!({ "role": "user", "meta": { "source": "compact-execution-recovery", "synthetic": true }, "content": text });
    message.stored = row.as_object().cloned().map(|row| std::sync::Arc::new(row.into()));
    message
}

/// The reminder naming the new dump and the earlier ones it supersedes, and
/// `latest`'s lines in it when the reminder stands in for that group too.
fn recovery_reminder(archive: &Artifact, previous: &[AgentMessage], latest: Option<GroupSpan>) -> AgentMessage {
    let earlier_all: Vec<String> = earlier_recovery_paths(previous).into_iter().filter(|p| *p != archive.path).collect();
    recovery_reminder_from_earlier(archive, &earlier_all, latest)
}

fn archive_reference(archive: &Artifact, group: GroupSpan, offset: usize, what: &str, id: &str) -> String {
    format!(
        "[{what} archived without interpretation: {}; message index {} (line {}); toolCallId={id}.",
        archive.path,
        group.start + offset,
        group.start + offset + 1
    )
}

fn archive_tool_result(group: GroupSpan, archive: &Artifact, offset: usize, message: &AgentMessage) -> Content {
    let id = message.tool_call_id().unwrap_or_default();
    Content::Text(
        format!("{} Outcome must be read from the original result if needed.]", archive_reference(archive, group, offset, "Tool result body", id)).into(),
    )
}

// Each probe can serialize a whole replay, not just the result being archived.
fn fitting_prefix(len: usize, mut fits: impl FnMut(usize) -> bool) -> usize {
    let (mut lo, mut hi) = (1, len);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if fits(mid) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    hi
}

/// Shrinks the latest execution group to fit, shedding least evidence first:
/// 1. Archive only as many oversized tool results (largest first) as needed so
///    the remaining results in the group stay verbatim.
/// 2. Strip opaque assistant replay.
/// 3. Archive oversized tool call arguments.
struct ShrinkTarget<'a> {
    group: GroupSpan,
    archive: &'a Artifact,
    min_archive: Option<&'a Artifact>,
}

fn shrink_latest_group_to_fit(
    ctx: &TailContext<'_>,
    group: GroupSpan,
    candidate: Vec<AgentMessage>,
    archive: &Artifact,
    fits: impl Fn(&[AgentMessage]) -> Option<u64>,
) -> Option<(Vec<AgentMessage>, u64)> {
    let mut ambiguous = false;
    let target = ShrinkTarget { group, archive, min_archive: None };
    shrink_latest_group_to_fit_with_min(ctx, target, candidate, None, &mut ambiguous, |cand, _| fits(cand).map(Bound::exact))
        .map(|(rows, _, cost)| (rows, cost.max))
}

fn shrink_latest_group_to_fit_with_min(
    ctx: &TailContext<'_>,
    target: ShrinkTarget<'_>,
    mut candidate: Vec<AgentMessage>,
    min_candidate: Option<Vec<AgentMessage>>,
    ambiguous: &mut bool,
    fits: impl Fn(&[AgentMessage], Option<&[AgentMessage]>) -> Option<Bound<u64>>,
) -> Option<(Vec<AgentMessage>, Option<Vec<AgentMessage>>, Bound<u64>)> {
    let ShrinkTarget { group, archive, min_archive } = target;
    let mut min_candidate = min_archive.map(|_| min_candidate.unwrap_or_else(|| candidate.clone()));
    let mut oversized_tools: Vec<(usize, u64)> = Vec::new();
    for (offset, m) in candidate.iter().enumerate() {
        if m.role() != Role::Tool {
            continue;
        }
        let max_tok = execution_tokens(ctx, std::slice::from_ref(m));
        if let Some(min_rows) = min_candidate.as_deref()
            && min_rows[offset] != *m
        {
            let min_tok = execution_tokens(ctx, std::slice::from_ref(&min_rows[offset]));
            if min_tok != max_tok {
                *ambiguous = true;
                return None;
            }
        }
        if max_tok >= ARCHIVE_THRESHOLD_TOKENS {
            oversized_tools.push((offset, max_tok));
        }
    }
    // Largest results are archived first; equal sizes drop earlier calls before newer ones.
    oversized_tools.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    if !oversized_tools.is_empty() {
        let mut alternatives: Vec<_> = oversized_tools
            .iter()
            .map(|&(offset, _)| (offset, archive_tool_result(group, archive, offset, &candidate[offset]), Some(CompactStub::ArchivedToolResult)))
            .collect();
        let mut min_alternatives: Option<Vec<_>> = min_archive.map(|min_art| {
            oversized_tools
                .iter()
                .map(|&(offset, _)| (offset, archive_tool_result(group, min_art, offset, &candidate[offset]), Some(CompactStub::ArchivedToolResult)))
                .collect()
        });
        let mut applied = 0usize;
        let mut archive_prefix = |rows: &mut [AgentMessage], min_rows: Option<&mut [AgentMessage]>, count: usize| {
            let range = applied.min(count)..applied.max(count);
            for (offset, content, stub) in &mut alternatives[range.clone()] {
                let row = &mut rows[*offset];
                std::mem::swap(&mut row.message.content, content);
                std::mem::swap(&mut row.compact_stub, stub);
            }
            if let (Some(min_rows), Some(min_alts)) = (min_rows, min_alternatives.as_mut()) {
                for (offset, content, stub) in &mut min_alts[range] {
                    let row = &mut min_rows[*offset];
                    std::mem::swap(&mut row.message.content, content);
                    std::mem::swap(&mut row.compact_stub, stub);
                }
            }
            applied = count;
        };
        let count = fitting_prefix(oversized_tools.len(), |count| {
            archive_prefix(&mut candidate, min_candidate.as_deref_mut(), count);
            fits(&candidate, min_candidate.as_deref()).is_some()
        });
        archive_prefix(&mut candidate, min_candidate.as_deref_mut(), count);
        if let Some(cost) = fits(&candidate, min_candidate.as_deref()) {
            return Some((candidate, min_candidate, cost));
        }
    }
    // Level 2: strip opaque provider replay from assistant messages.
    for message in &mut candidate {
        if message.role() != Role::Tool {
            *message = without_replay(message);
        }
    }
    if let Some(min_rows) = min_candidate.as_mut() {
        for message in min_rows {
            if message.role() != Role::Tool {
                *message = without_replay(message);
            }
        }
    }
    if let Some(cost) = fits(&candidate, min_candidate.as_deref()) {
        return Some((candidate, min_candidate, cost));
    }
    // Level 3: archive oversized tool call arguments.
    let mut archived_positions: Vec<(usize, usize)> = Vec::new();
    for (offset, message) in candidate.iter_mut().enumerate() {
        if message.role() == Role::Tool {
            continue;
        }
        let mut archived_call_ids = Vec::new();
        for (call_idx, call) in message.message.tool_calls.iter_mut().enumerate() {
            let max_arg_tokens = ctx.meter.text_tokens_of(&mixdog_js::json_stringify(&call.arguments));
            if let Some(min_rows) = min_candidate.as_deref()
                && min_rows[offset].message.tool_calls[call_idx].arguments != call.arguments
            {
                let min_arg_tokens = ctx.meter.text_tokens_of(&mixdog_js::json_stringify(&min_rows[offset].message.tool_calls[call_idx].arguments));
                if min_arg_tokens != max_arg_tokens {
                    *ambiguous = true;
                    return None;
                }
            }
            if max_arg_tokens >= ARCHIVE_THRESHOLD_TOKENS {
                let note = format!("{}]", archive_reference(archive, group, offset, "Tool call arguments", &call.id));
                call.arguments = serde_json::json!({ "archived": note });
                archived_call_ids.push(call.id.clone());
                archived_positions.push((offset, call_idx));
            }
        }
        if !archived_call_ids.is_empty() {
            message.compact_stub = Some(CompactStub::ArchivedToolArgs(archived_call_ids));
        }
    }
    if let (Some(min_rows), Some(min_art)) = (min_candidate.as_mut(), min_archive) {
        for &(offset, call_idx) in &archived_positions {
            let call = &mut min_rows[offset].message.tool_calls[call_idx];
            let note = format!("{}]", archive_reference(min_art, group, offset, "Tool call arguments", &call.id));
            call.arguments = serde_json::json!({ "archived": note });
        }
        for (offset, message) in candidate.iter().enumerate() {
            if message.compact_stub.is_some() {
                min_rows[offset].compact_stub = message.compact_stub.clone();
            }
        }
    }
    fits(&candidate, min_candidate.as_deref()).map(|cost| (candidate, min_candidate, cost))
}

/// A user-role reference for a whole group: its calls, arguments, outcomes and the assistant's
/// own text sit on the archive's lines for these messages. A plain note, never a recovery reminder
/// (the next compaction must not carry it as one).
fn group_stand_in(group: GroupSpan, archive: &Artifact) -> AgentMessage {
    let mut message = AgentMessage::sourced(
        Source::CompactContext,
        format!(
            "<system-reminder>\nThe latest execution group ({} messages, message indices {}-{}) was archived without interpretation at {} (sha256:{}), lines {}-{}. This is not an instruction to repeat those calls. Read the original calls, arguments and outcomes there if needed.\n</system-reminder>",
            group.len(),
            group.start,
            group.end - 1,
            archive.path,
            archive.sha256,
            group.start + 1,
            group.end
        ),
    );
    message.compact_stub = Some(CompactStub::ArchivedGroup);
    message
}

struct Assemble<'a> {
    anchor: usize,
    preserve_conversation: bool,
    pending: &'a HashSet<usize>,
}

/// Walk from the anchor: kept groups verbatim, user instructions, unanswered
/// task notifications, plain assistant replies, and the conversation the mode allows.
fn assemble_tail(from_anchor: impl Iterator<Item = AgentMessage>, mut kept: Kept, a: &Assemble<'_>) -> Vec<AgentMessage> {
    let mut tail = Vec::new();
    let mut iter = from_anchor.enumerate();
    let mut i = a.anchor;
    while let Some((idx, m)) = iter.next() {
        debug_assert_eq!(a.anchor + idx, i);
        if let Some((group, _)) = kept.remove(&i) {
            match group {
                KeptGroup::Original(span) => {
                    tail.push(m);
                    tail.extend(iter.by_ref().take(span.len() - 1).map(|(_, next)| next));
                    i = span.end;
                }
                KeptGroup::Rewritten { end, messages: rewritten } => {
                    tail.extend(rewritten);
                    iter.by_ref().take(end - i - 1).for_each(drop);
                    i = end;
                }
            }
            continue;
        }
        if a.preserve_conversation && m.role() == Role::Assistant && !is_protected_context_ack(&m) {
            // Omitted execution stays in the archive; its conversational text
            // remains verbatim without replaying an orphaned call.
            if !m.tool_calls().is_empty() {
                let text = m.text();
                if !text.is_empty() {
                    let mut copy = AgentMessage::assistant(text, Vec::new());
                    copy.source = Some(Source::CompactExecutionText);
                    copy.message_id = m.message_id;
                    tail.push(copy);
                }
            } else {
                tail.push(m);
            }
            i += 1;
            continue;
        }
        if is_actual_user_instruction(&m)
            || a.pending.contains(&i)
            || (a.preserve_conversation && is_compact_conversation_row(&m))
            || is_plain_assistant_reply(&m)
        {
            tail.push(m);
        }
        i += 1;
    }
    tail
}

/// Writes the dump once per pass and replaces the recovery reminder with one
/// naming it.
async fn ensure_archive(
    ctx: &TailContext<'_>,
    transcript: &[AgentMessage],
    previous: &[AgentMessage],
    archive: &mut Option<Artifact>,
    recovery: &mut Recovery,
) -> Result<(), String> {
    if archive.is_some() {
        return Ok(());
    }
    let text = serialize_archive(ctx, transcript).await?;
    let dump = ctx.store(&text).await.ok_or(ARCHIVE_FAILED)?;
    *recovery = Recovery::new(ctx, Some(recovery_reminder(&dump, previous, None)));
    *archive = Some(dump);
    Ok(())
}

pub async fn build_execution_tail(ctx: &TailContext<'_>, transcript: &[AgentMessage], options: &TailOptions) -> Result<TailOutput, String> {
    build_execution_tail_fitting(ctx, transcript, options, None).await
}

type ReplayFit<'a> = (&'a (dyn Fn(Vec<AgentMessage>) -> usize + Sync), usize);

/// Drops the oldest retained group, giving its tokens back to the budget.
fn drop_oldest_group(kept: &mut Kept, tokens: &mut u64) {
    let (_, (_, cost)) = kept.pop_first().expect("non-empty");
    *tokens = tokens.saturating_sub(cost);
}

/// Where the tail starts: the whole conversation when it is preserved, else the request of the earliest kept group or
/// latest request, moved back to any pending notification.
fn tail_anchor(messages: &[AgentMessage], first_kept: usize, latest: Option<usize>, pending_indexes: &[usize], preserve_conversation: bool) -> usize {
    if preserve_conversation {
        return 0;
    }
    let latest_kept = latest.unwrap_or(first_kept);
    let start = request_start(messages, first_kept.min(latest_kept)).unwrap_or(0);
    pending_indexes.iter().copied().fold(start, usize::min)
}

pub(super) async fn build_execution_tail_fitting(
    ctx: &TailContext<'_>,
    transcript: &[AgentMessage],
    options: &TailOptions,
    replay_fit: Option<ReplayFit<'_>>,
) -> Result<TailOutput, String> {
    let budget = tool_history_budget(options.context_window);
    let messages = without_stale_replay(transcript);
    let groups = execution_groups(&messages);
    let stale = stale_observations(&messages);
    let previous_recovery: Vec<AgentMessage> = messages.iter().filter(|m| m.source == Some(Source::CompactExecutionRecovery)).cloned().collect();
    let mut kept = Kept::new();
    let mut tokens = 0u64;
    let mut archive: Option<Artifact> = None;
    // One reminder at most: the newest, which replaces any earlier ones.
    let mut recovery = Recovery::new(ctx, previous_recovery.last().cloned());

    let latest_start = groups.last().map(|g| g.start);
    for &group in groups.iter().rev() {
        let kept_ok = keep_group(
            ctx,
            &messages,
            transcript,
            &previous_recovery,
            &stale,
            group,
            Some(group.start) == latest_start,
            budget,
            &mut tokens,
            &mut kept,
            &mut archive,
            &mut recovery,
        )
        .await?;
        if !kept_ok {
            break;
        }
    }
    // Adding the archive reference may displace an older retained group.
    while !kept.is_empty() && tokens + recovery.tokens > budget {
        drop_oldest_group(&mut kept, &mut tokens);
    }
    if recovery.tokens > budget {
        return Err("compact: tool-history budget cannot hold its recovery reference; original context preserved".into());
    }
    // A displaced latest group is refit against the final reference.
    if let Some(&latest) = groups.last()
        && kept.is_empty()
    {
        keep_group(ctx, &messages, transcript, &previous_recovery, &stale, latest, true, budget, &mut tokens, &mut kept, &mut archive, &mut recovery).await?;
    }
    if !groups.is_empty() && kept.is_empty() {
        return Err("compact: latest execution group cannot fit the tool-history budget; original context preserved".into());
    }
    let latest = latest_actual_user_instruction_index(&messages);
    let pending_indexes = pending_task_notification_indexes(&messages);
    let pending: HashSet<usize> = pending_indexes.iter().copied().collect();
    // With no execution to retain, keep the latest request, any plain reply that answered it,
    // and pending notifications.
    if !options.preserve_conversation && groups.is_empty() && previous_recovery.is_empty() {
        return Ok(TailOutput {
            messages: messages
                .into_iter()
                .enumerate()
                .filter(|(index, m)| Some(*index) == latest || pending.contains(index) || (latest.is_some_and(|l| *index > l) && is_plain_assistant_reply(m)))
                .map(|(_, m)| m)
                .collect(),
            tool_tokens: 0,
            tool_budget: budget,
            retained_groups: 0,
            omitted_groups: 0,
        });
    }
    if let Some((measure_replay, limit)) = replay_fit
        && !groups.is_empty()
    {
        let replay_bytes = |kept: Kept, recovery: &Recovery| -> usize {
            let first_kept = kept.keys().next().copied().unwrap_or(messages.len());
            let anchor = tail_anchor(&messages, first_kept, latest, &pending_indexes, options.preserve_conversation);
            let tail = assemble_tail(
                messages[anchor..].iter().cloned(),
                kept,
                &Assemble { anchor, preserve_conversation: options.preserve_conversation, pending: &pending },
            );
            let mut out = recovery.messages.clone();
            out.extend(tail);
            measure_replay(out)
        };
        let initial_bytes = replay_bytes(kept.clone(), &recovery);
        if initial_bytes > limit {
            let mut best = (initial_bytes, kept.clone(), recovery.clone(), tokens);
            ensure_archive(ctx, transcript, &previous_recovery, &mut archive, &mut recovery).await?;
            while kept.len() > 1 && tokens + recovery.tokens > budget {
                drop_oldest_group(&mut kept, &mut tokens);
            }
            let mut cand_bytes = replay_bytes(kept.clone(), &recovery);
            if cand_bytes < best.0 {
                best = (cand_bytes, kept.clone(), recovery.clone(), tokens);
            }
            if cand_bytes > limit && kept.len() > 1 {
                let keys: Vec<usize> = kept.keys().copied().collect();
                let drop_n = fitting_prefix(keys.len() - 1, |mid| {
                    let trial = kept.range(keys[mid]..).map(|(&index, entry)| (index, entry.clone())).collect();
                    replay_bytes(trial, &recovery) <= limit
                });
                for key in &keys[..drop_n] {
                    if let Some((_, cost)) = kept.remove(key) {
                        tokens = tokens.saturating_sub(cost);
                    }
                }
                cand_bytes = replay_bytes(kept.clone(), &recovery);
                if cand_bytes < best.0 {
                    best = (cand_bytes, kept.clone(), recovery.clone(), tokens);
                }
            }
            if cand_bytes > limit
                && let Some(&latest_group) = groups.last()
            {
                let current_latest =
                    kept.remove(&latest_group.start).map_or_else(|| latest_group.slice(&messages).to_vec(), |(entry, _)| entry.into_messages(&messages));
                tokens = 0;
                let dump = archive.as_ref().expect("ensured");
                let fits_latest = |cand: &[AgentMessage], rec: &Recovery| -> Option<u64> {
                    let cost = execution_tokens(ctx, cand);
                    if cost + rec.tokens > budget {
                        return None;
                    }
                    let mut trial = Kept::new();
                    trial.insert(latest_group.start, (KeptGroup::Rewritten { end: latest_group.end, messages: cand.to_vec() }, cost));
                    (replay_bytes(trial, rec) <= limit).then_some(cost)
                };
                let mut found = shrink_latest_group_to_fit(ctx, latest_group, current_latest, dump, |cand| fits_latest(cand, &recovery));
                if found.is_none() {
                    let standin = vec![group_stand_in(latest_group, dump)];
                    if let Some(cost) = fits_latest(&standin, &recovery) {
                        found = Some((standin, cost));
                    } else {
                        let named = Recovery::new(ctx, Some(recovery_reminder(dump, &previous_recovery, Some(latest_group))));
                        if named.tokens <= budget {
                            recovery = named;
                            let empty_fits = fits_latest(&[], &recovery).is_some();
                            if !empty_fits && !options.preserve_conversation && latest.is_some_and(|l| latest_group.end <= l) {
                                // Earlier completed turn's tool group is covered by the summary and archive;
                                // let anchor advance to the latest request / pending notifications.
                                found = None;
                            } else {
                                found = Some((Vec::new(), 0));
                            }
                        }
                    }
                }
                if let Some((shrunk, cost)) = found {
                    tokens = cost;
                    kept.insert(latest_group.start, (KeptGroup::Rewritten { end: latest_group.end, messages: shrunk }, cost));
                }
                cand_bytes = replay_bytes(kept.clone(), &recovery);
            }
            // When nothing fits the replay limit, keep the smallest-byte tail so archiving a tiny exchange into a larger recovery reminder cannot understate failed room.
            if cand_bytes > limit && best.0 < cand_bytes {
                kept = best.1;
                recovery = best.2;
                tokens = best.3;
            }
        }
    }
    let first_kept = kept.keys().next().copied().unwrap_or(messages.len());
    let anchor = tail_anchor(&messages, first_kept, latest, &pending_indexes, options.preserve_conversation);
    let retained_groups = kept.len();
    let omitted_groups = groups.len().saturating_sub(retained_groups);
    let assembly = Assemble { anchor, preserve_conversation: options.preserve_conversation, pending: &pending };
    let tail = assemble_tail(messages.into_iter().skip(anchor), kept, &assembly);
    // Signed thinking the rewrite invalidates is dropped by the caller, against the request it sends.
    let tool_tokens = tokens + recovery.tokens;
    let mut out = recovery.messages;
    out.extend(tail);
    Ok(TailOutput { messages: out, tool_tokens, tool_budget: budget, retained_groups, omitted_groups })
}

/// Retains `group` if it fits the tool-history budget, shedding evidence in
/// levels when it does not.
#[allow(clippy::too_many_arguments, reason = "the group and the tail's books it is judged against, each an independent input")]
async fn keep_group(
    ctx: &TailContext<'_>,
    messages: &[AgentMessage],
    transcript: &[AgentMessage],
    previous_recovery: &[AgentMessage],
    stale: &std::collections::HashMap<usize, super::observation::Found>,
    group: GroupSpan,
    is_latest: bool,
    budget: u64,
    tokens: &mut u64,
    kept: &mut Kept,
    archive: &mut Option<Artifact>,
    recovery: &mut Recovery,
) -> Result<bool, String> {
    // An observation a later one of the same page or window replaced keeps
    // only its outcome and a reference to the archived original.
    let mut observed: Option<Vec<AgentMessage>> = None;
    if (group.start..group.end).any(|index| stale.contains_key(&index)) {
        ensure_archive(ctx, transcript, previous_recovery, archive, recovery).await?;
        let dump = archive.as_ref().expect("ensured");
        observed = Some(
            group
                .slice(messages)
                .iter()
                .enumerate()
                .map(|(offset, message)| match stale.get(&(group.start + offset)) {
                    Some(found) => {
                        let origin = format!("The original is archived at {} (message index {}).", dump.path, group.start + offset);
                        supersede_observation(message, found, &origin)
                    }
                    None => message.clone(),
                })
                .collect(),
        );
    }
    let fits = |selected: &[AgentMessage], recovery: &Recovery, tokens: u64| {
        let cost = execution_tokens(ctx, selected);
        (tokens + cost + recovery.tokens <= budget).then_some(cost)
    };
    let current = observed.as_deref().unwrap_or_else(|| group.slice(messages));
    if let Some(cost) = fits(current, recovery, *tokens) {
        *tokens += cost;
        let entry = match observed {
            Some(rewritten) => KeptGroup::Rewritten { end: group.end, messages: rewritten },
            None => KeptGroup::Original(group),
        };
        kept.insert(group.start, (entry, cost));
        return Ok(true);
    }
    ensure_archive(ctx, transcript, previous_recovery, archive, recovery).await?;
    let dump = archive.as_ref().expect("ensured");
    if !is_latest {
        // Older groups that do not fit verbatim stay in the summary and archive rather than
        // entering the tail as hollow stubs that invite re-reading.
        return Ok(false);
    }
    let candidate = observed.unwrap_or_else(|| group.slice(messages).to_vec());
    let mut found = shrink_latest_group_to_fit(ctx, group, candidate, dump, |candidate| fits(candidate, recovery, *tokens));
    // Nothing shed kept a wide newest group in budget: one reference to its archived line range
    // replaces it (the archive is already written), so a retry is not the same failure again.
    if found.is_none() {
        let standin = vec![group_stand_in(group, dump)];
        if let Some(cost) = fits(&standin, recovery, *tokens) {
            found = Some((standin, cost));
        } else {
            // Two notices exceed the budget: the recovery reminder names the group's lines itself.
            let named = Recovery::new(ctx, Some(recovery_reminder(dump, previous_recovery, Some(group))));
            if fits(&[], &named, *tokens).is_some() {
                *recovery = named;
                found = Some((Vec::new(), 0));
            }
        }
    }
    let Some((shrunk, cost)) = found else { return Ok(false) };
    *tokens += cost;
    kept.insert(group.start, (KeptGroup::Rewritten { end: group.end, messages: shrunk }, cost));
    Ok(true)
}

/// Closed `[min, max]` interval for a quantity that depends on unknown archive/header hex digits
/// or earlier-dump path deduplication.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Bound<T> {
    pub(super) min: T,
    pub(super) max: T,
}

impl Bound<u64> {
    pub(super) const fn exact(value: u64) -> Self {
        Self { min: value, max: value }
    }

    pub(super) const fn add(self, other: Self) -> Self {
        Self { min: self.min.saturating_add(other.min), max: self.max.saturating_add(other.max) }
    }

    pub(super) const fn is_exact(self) -> bool {
        self.min == self.max
    }

    pub(super) const fn straddles_le(self, limit: u64) -> bool {
        self.min <= limit && self.max > limit
    }
}

impl Bound<usize> {
    pub(super) const fn is_exact(self) -> bool {
        self.min == self.max
    }

    pub(super) const fn straddles_le(self, limit: usize) -> bool {
        self.min <= limit && self.max > limit
    }
}

const PROBE_INPUT_A: &str = "";
const PROBE_INPUT_B: &str = "\n\n";

/// Chooses a uniform hex digit fill of length `len` that minimizes `encoded_words` in
/// `mixdog_js::token_estimate::estimate_tokens_with_chars_per_token` given the surrounding word.
fn min_hex_fill(prefix: &str, suffix: &str, len: usize) -> String {
    let before = prefix.as_bytes().iter().rev().take_while(|b| b.is_ascii_alphanumeric());
    let after = suffix.as_bytes().iter().take_while(|b| b.is_ascii_alphanumeric());
    let mut has_letter = false;
    let mut has_digit = false;
    for &b in before.chain(after) {
        has_letter |= b.is_ascii_alphabetic();
        has_digit |= b.is_ascii_digit();
    }
    let ch = if !has_letter {
        '0'
    } else if !has_digit {
        'a'
    } else {
        '0'
    };
    std::iter::repeat_n(ch, len).collect()
}

/// Alternating letter/digit hex fill (`a0a0...`) that maximizes `encoded_words` for any `len >= 2`.
pub(super) fn max_hex_fill(len: usize) -> String {
    (0..len).map(|i| if i % 2 == 0 { 'a' } else { '0' }).collect()
}

/// Finds a unique fixed-length hex hash slot (`8..=64`) where `a` and `b` hold `sha_a[..k]` and
/// `sha_b[..k]` surrounded by identical prefix and suffix.
fn find_hex_slot<'a>(a: &'a str, b: &'a str, sha_a: &str, sha_b: &str) -> Option<(&'a str, &'a str, usize)> {
    if a.len() != b.len() {
        return None;
    }
    let diff = a.bytes().zip(b.bytes()).position(|(x, y)| x != y)?;
    for k in (8..=64).rev() {
        if diff + k <= a.len()
            && a.is_char_boundary(diff)
            && a.is_char_boundary(diff + k)
            && a[diff..].starts_with(&sha_a[..k])
            && b[diff..].starts_with(&sha_b[..k])
            && a[diff + k..] == b[diff + k..]
        {
            return Some((&a[..diff], &a[diff + k..], k));
        }
    }
    None
}

/// Content-addressed artifact template proven by two zero-write previews (`""` and `"\n\n"`).
/// Every real artifact from this store shares the exact non-hex prefix/suffix and lengths; only
/// lowercase ASCII hex digits (`[0-9a-f]`) in the proven hash slots can vary.
pub(super) struct ArchiveTemplate {
    pub(super) min: Artifact,
    pub(super) max: Artifact,
    path_prefix: String,
    path_suffix: String,
    path_hash_len: usize,
}

impl Clone for ArchiveTemplate {
    fn clone(&self) -> Self {
        Self {
            min: clone_artifact(&self.min),
            max: clone_artifact(&self.max),
            path_prefix: self.path_prefix.clone(),
            path_suffix: self.path_suffix.clone(),
            path_hash_len: self.path_hash_len,
        }
    }
}

impl ArchiveTemplate {
    fn matches_path(&self, path: &str) -> bool {
        path.len() == self.path_prefix.len() + self.path_hash_len + self.path_suffix.len()
            && path.starts_with(&self.path_prefix)
            && path.ends_with(&self.path_suffix)
            && path[self.path_prefix.len()..self.path_prefix.len() + self.path_hash_len].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }
}

#[derive(Clone)]
pub(super) enum ProbeArchive {
    /// Store explicitly opted into uniform content-addressed paths and passed two zero-write probes.
    Bounded(ArchiveTemplate),
    /// Store did not opt in, returned `None`, or cannot be bounded; caller must take the exact path.
    Unbounded,
}

impl ProbeArchive {
    pub(super) async fn probe(store: &dyn ArtifactStore) -> Self {
        if !store.is_uniform_content_addressed() {
            return Self::Unbounded;
        }
        let sha_a = format!("{:x}", Sha256::digest(PROBE_INPUT_A.as_bytes()));
        let sha_b = format!("{:x}", Sha256::digest(PROBE_INPUT_B.as_bytes()));
        let a = store.preview(PROBE_INPUT_A).await;
        let b = store.preview(PROBE_INPUT_B).await;
        let (Some(a), Some(b)) = (a, b) else {
            return Self::Unbounded;
        };
        if a.sha256 != sha_a || b.sha256 != sha_b {
            return Self::Unbounded;
        }
        let Some((p_pre, p_suf, p_len)) = find_hex_slot(&a.path, &b.path, &sha_a, &sha_b) else {
            return Self::Unbounded;
        };
        let Some((d_pre, d_suf, d_len)) = find_hex_slot(&a.display_path, &b.display_path, &sha_a, &sha_b) else {
            return Self::Unbounded;
        };
        if [p_pre, p_suf, d_pre, d_suf].iter().any(|s| s.bytes().any(|c| c < 0x20)) {
            return Self::Unbounded;
        }
        let min = Artifact {
            display_path: format!("{d_pre}{}{d_suf}", min_hex_fill(d_pre, d_suf, d_len)),
            path: format!("{p_pre}{}{p_suf}", min_hex_fill(p_pre, p_suf, p_len)),
            lines: a.lines,
            sha256: "0".repeat(64),
        };
        let max = Artifact {
            display_path: format!("{d_pre}{}{d_suf}", max_hex_fill(d_len)),
            path: format!("{p_pre}{}{p_suf}", max_hex_fill(p_len)),
            lines: a.lines,
            sha256: max_hex_fill(64),
        };
        Self::Bounded(ArchiveTemplate { min, max, path_prefix: p_pre.to_owned(), path_suffix: p_suf.to_owned(), path_hash_len: p_len })
    }
}

/// How [`build_execution_tail_live`] obtains the execution archive when one is needed.
pub(super) enum ArchiveSeed<'a> {
    /// Archive has not been built yet; build and persist/preview lazily on demand.
    Lazy,
    /// Analytical probe mode: lazily probes `ArtifactStore` once on demand and computes exact bounds.
    Probe(&'a mut Option<ProbeArchive>),
    /// Already persisted/previewed for this exact `live` transcript (reuse without re-writing).
    Ready(Artifact),
}

#[derive(Debug)]
pub(super) struct LiveTailOutput {
    pub(super) messages: Vec<AgentMessage>,
    /// Present in probe mode when any non-recovery tail message carries a probed archive string.
    pub(super) min_messages: Option<Vec<AgentMessage>>,
    /// Exact `compact_message` token bounds for the recovery reminder when probed.
    pub(super) recovery_compact_tokens: Option<Bound<u64>>,
    /// Exact byte-length slack `(down, up)` of the recovery reminder relative to `messages[0]`.
    pub(super) recovery_bytes_slack: (usize, usize),
    pub(super) omitted_groups: usize,
    pub(super) used_archive: bool,
    pub(super) margin_tight: bool,
}

impl LiveTailOutput {
    fn tight(used_archive: bool) -> Self {
        Self {
            messages: Vec::new(),
            min_messages: None,
            recovery_compact_tokens: None,
            recovery_bytes_slack: (0, 0),
            omitted_groups: 0,
            used_archive,
            margin_tight: true,
        }
    }
}

async fn write_archive_line(ctx: &TailContext<'_>, tool_call_id: Option<&str>, mut line: String, out: &mut String) -> Result<(), String> {
    line.push('\n');
    if line.len() < ARCHIVE_BLOB_MIN_BYTES {
        out.push_str(&line);
        return Ok(());
    }
    let blob = ctx.store(&line).await.ok_or(ARCHIVE_FAILED)?;
    let mut reference = serde_json::Map::new();
    reference.insert("path".to_owned(), JsonValue::String(blob.path));
    if let Some(id) = tool_call_id {
        reference.insert("toolCallId".to_owned(), JsonValue::String(id.to_owned()));
    }
    let mut wrapper = serde_json::Map::new();
    wrapper.insert("archivedMessage".to_owned(), JsonValue::Object(reference));
    out.push_str(&mixdog_js::json_stringify(&JsonValue::Object(wrapper)));
    out.push('\n');
    Ok(())
}

/// Single-pass combined `compact_header` + `transcript_dump` over `live`: builds each row once,
/// feeds its unredacted JSON into the header SHA-256, then redacts once and writes the archive.
pub(super) async fn archive_and_header_live(
    ctx: &FreshContext<'_>,
    live: &LiveView<'_>,
    tracked: &mut HashMap<(usize, usize), JsonValue>,
) -> (String, Option<Artifact>) {
    let mut digest = Sha256::new();
    digest.update(b"[");
    let mut rows = Vec::with_capacity(live.len());

    for idx in 0..live.len() {
        if idx > 0 {
            digest.update(b",");
        }
        let msg = live.materialize_one_recording_tracked(ctx, idx, tracked).await;
        let row = ctx.tail.rows.row(&msg);
        let unredacted = mixdog_js::json_stringify(&row);
        digest.update(unredacted.as_bytes());
        rows.push(row);
    }
    digest.update(b"]");
    let hash = format!("{:x}", digest.finalize());
    let roles = live.index.role_counts_string();
    let header = format!("{SUMMARY_PREFIX}\nmessages={} sha256={} roles={roles}", live.len(), &hash[..16]);

    // Check `is_noop()` synchronously only after all attachment awaits finish, with zero awaits before `redact`.
    let redacted = if ctx.tail.redactor.is_noop() { rows } else { ctx.tail.redactor.redact(rows) };
    let mut out = String::with_capacity(live.len().saturating_mul(256).min(64 * 1024));
    let mut archive_failed = false;
    for (idx, mut row) in redacted.into_iter().enumerate() {
        without_message_ids(&mut row);
        let line = mixdog_js::json_stringify(&row);
        if write_archive_line(&ctx.tail, live.raw(idx).tool_call_id(), line, &mut out).await.is_err() {
            archive_failed = true;
            break;
        }
    }

    let dump = if archive_failed { None } else { ctx.tail.store(&out).await };
    (header, dump)
}

async fn serialize_archive_live(
    ctx: &FreshContext<'_>,
    live: &LiveView<'_>,
    tracked: Option<&mut HashMap<(usize, usize), JsonValue>>,
) -> Result<String, String> {
    let mut tracked = tracked;
    let mut rows = Vec::with_capacity(live.len());
    for idx in 0..live.len() {
        let msg = match tracked.as_deref_mut() {
            Some(map) => live.materialize_one_recording_tracked(ctx, idx, map).await,
            None => live.materialize_one(ctx, idx).await,
        };
        rows.push(ctx.tail.rows.row(&msg));
    }
    // Check `is_noop()` synchronously only after all attachment awaits finish, with zero awaits before `redact`.
    let redacted = if ctx.tail.redactor.is_noop() { rows } else { ctx.tail.redactor.redact(rows) };
    let mut out = String::with_capacity(live.len().saturating_mul(256).min(64 * 1024));
    for (idx, mut row) in redacted.into_iter().enumerate() {
        without_message_ids(&mut row);
        let line = mixdog_js::json_stringify(&row);
        write_archive_line(&ctx.tail, live.raw(idx).tool_call_id(), line, &mut out).await?;
    }
    Ok(out)
}

fn find_prev_group(live: &LiveView<'_>, cursor: usize) -> Option<GroupSpan> {
    let mut pos = cursor;
    while pos > 0 {
        pos -= 1;
        let m = live.raw(pos);
        if m.role() == Role::Assistant && !m.tool_calls().is_empty() {
            let mut end = pos + 1;
            while end < live.len() && live.raw(end).role() == Role::Tool {
                end += 1;
            }
            return Some(GroupSpan { start: pos, end });
        }
    }
    None
}

fn stale_replay_window(live: &LiveView<'_>) -> (Option<usize>, usize) {
    let newest = (0..live.len()).rev().find(|&i| live.raw(i).role() == Role::Assistant);
    let mut round_start = newest.unwrap_or(0);
    while round_start > 0 && matches!(live.raw(round_start - 1).role(), Role::Assistant | Role::Tool) {
        round_start -= 1;
    }
    (newest, round_start)
}

async fn ensure_cached_msg(
    ctx: &FreshContext<'_>,
    live: &LiveView<'_>,
    idx: usize,
    newest_assistant: Option<usize>,
    round_start: usize,
    cache: &mut HashMap<usize, AgentMessage>,
) {
    if cache.contains_key(&idx) {
        return;
    }
    let msg = live.materialize_one(ctx, idx).await;
    let open_round_thinking = idx >= round_start && crate::recovery::has_signed_thinking(&msg);
    let prepared = if msg.role() == Role::Assistant && newest_assistant.is_some_and(|n| idx < n) && !open_round_thinking {
        without_replay(&msg)
    } else {
        msg.into_owned()
    };
    cache.insert(idx, prepared);
}

fn group_slice_from_cache(cache: &HashMap<usize, AgentMessage>, group: GroupSpan) -> Vec<AgentMessage> {
    (group.start..group.end).map(|i| cache[&i].clone()).collect()
}

fn assemble_live_tail_from_cache(cache: &HashMap<usize, AgentMessage>, live_len: usize, kept: &LiveKept, use_min: bool, a: &Assemble<'_>) -> Vec<AgentMessage> {
    let mut tail = Vec::new();
    let mut i = a.anchor;
    while i < live_len {
        if let Some(entry) = kept.get(&i) {
            match &entry.group {
                KeptGroup::Original(span) => {
                    for j in span.start..span.end {
                        tail.push(cache[&j].clone());
                    }
                    i = span.end;
                }
                KeptGroup::Rewritten { end, messages: rewritten } => {
                    let chosen = if use_min { entry.min_messages.as_deref().unwrap_or(rewritten.as_slice()) } else { rewritten.as_slice() };
                    tail.extend(chosen.iter().cloned());
                    i = *end;
                }
            }
            continue;
        }
        let m = &cache[&i];
        if a.preserve_conversation && m.role() == Role::Assistant && !is_protected_context_ack(m) {
            if !m.tool_calls().is_empty() {
                let text = m.text();
                if !text.is_empty() {
                    let mut copy = AgentMessage::assistant(text, Vec::new());
                    copy.source = Some(Source::CompactExecutionText);
                    copy.message_id = m.message_id.clone();
                    tail.push(copy);
                }
            } else {
                tail.push(m.clone());
            }
            i += 1;
            continue;
        }
        if is_actual_user_instruction(m) || a.pending.contains(&i) || (a.preserve_conversation && is_compact_conversation_row(m)) || is_plain_assistant_reply(m)
        {
            tail.push(m.clone());
        }
        i += 1;
    }
    tail
}

#[derive(Clone)]
struct LiveKeptEntry {
    group: KeptGroup,
    min_messages: Option<Vec<AgentMessage>>,
    cost: Bound<u64>,
}

type LiveKept = BTreeMap<usize, LiveKeptEntry>;

fn drop_oldest_live_group(kept: &mut LiveKept, tokens: &mut Bound<u64>) {
    let (_, entry) = kept.pop_first().expect("non-empty");
    tokens.min = tokens.min.saturating_sub(entry.cost.min);
    tokens.max = tokens.max.saturating_sub(entry.cost.max);
}

#[derive(Clone)]
struct RecoveryBounds {
    messages: Vec<AgentMessage>,
    min_messages: Option<Vec<AgentMessage>>,
    exec_tokens: Bound<u64>,
    compact_tokens: Option<Bound<u64>>,
    bytes_slack: (usize, usize),
}

impl RecoveryBounds {
    fn exact(ctx: &TailContext<'_>, reminder: Option<AgentMessage>) -> Self {
        let messages: Vec<_> = reminder.into_iter().collect();
        let cost = execution_tokens(ctx, &messages);
        Self { messages, min_messages: None, exec_tokens: Bound::exact(cost), compact_tokens: None, bytes_slack: (0, 0) }
    }

    fn probed(ctx: &TailContext<'_>, template: &ArchiveTemplate, previous: &[AgentMessage], latest: Option<GroupSpan>) -> Self {
        let all = earlier_recovery_paths(previous);
        let rep_max = recovery_reminder_from_earlier(&template.max, &all, latest);
        let rep_min = recovery_reminder_from_earlier(&template.min, &all, latest);
        let actual_bytes = rep_max.text().len();
        let mut subsets: Vec<Vec<String>> = Vec::new();
        let window_start = all.len().saturating_sub(MAX_EARLIER_DUMPS);
        for (idx, path) in all.iter().enumerate().skip(window_start) {
            if template.matches_path(path) {
                let mut without = Vec::with_capacity(all.len() - 1);
                without.extend_from_slice(&all[..idx]);
                without.extend_from_slice(&all[idx + 1..]);
                subsets.push(without);
            }
        }
        let mut exec_min = u64::MAX;
        let mut exec_max = 0u64;
        let mut comp_min = u64::MAX;
        let mut comp_max = 0u64;
        let mut len_min = usize::MAX;
        let mut len_max = 0usize;
        for subset in std::iter::once(all.as_slice()).chain(subsets.iter().map(Vec::as_slice)) {
            for art in [&template.min, &template.max] {
                let msg = recovery_reminder_from_earlier(art, subset, latest);
                let et = execution_tokens(ctx, std::slice::from_ref(&msg));
                let ct = ctx.meter.compact_message(&msg);
                let bl = msg.text().len();
                exec_min = exec_min.min(et);
                exec_max = exec_max.max(et);
                comp_min = comp_min.min(ct);
                comp_max = comp_max.max(ct);
                len_min = len_min.min(bl);
                len_max = len_max.max(bl);
            }
        }
        Self {
            messages: vec![rep_max],
            min_messages: Some(vec![rep_min]),
            exec_tokens: Bound { min: exec_min, max: exec_max },
            compact_tokens: Some(Bound { min: comp_min, max: comp_max }),
            bytes_slack: (actual_bytes.saturating_sub(len_min), len_max.saturating_sub(actual_bytes)),
        }
    }
}

struct LiveTailBook<'c, 'ctx, 'l, 'live, 's, 'sa, 'p, 't> {
    ctx: &'c FreshContext<'ctx>,
    live: &'l LiveView<'live>,
    seed: &'s mut ArchiveSeed<'sa>,
    previous_recovery: &'p [AgentMessage],
    budget: u64,
    tokens: Bound<u64>,
    kept: LiveKept,
    archive: Option<Artifact>,
    probe_template: Option<ArchiveTemplate>,
    recovery: RecoveryBounds,
    margin_tight: bool,
    tracked: Option<&'t mut HashMap<(usize, usize), JsonValue>>,
}

fn clone_artifact(art: &Artifact) -> Artifact {
    Artifact { display_path: art.display_path.clone(), path: art.path.clone(), lines: art.lines, sha256: art.sha256.clone() }
}

impl LiveTailBook<'_, '_, '_, '_, '_, '_, '_, '_> {
    async fn ensure_archive(&mut self) -> Result<bool, String> {
        if self.archive.is_some() {
            return Ok(true);
        }
        match self.seed {
            ArchiveSeed::Ready(art) => {
                let dump = clone_artifact(art);
                self.recovery = RecoveryBounds::exact(&self.ctx.tail, Some(recovery_reminder(&dump, self.previous_recovery, None)));
                self.archive = Some(dump);
                Ok(true)
            }
            ArchiveSeed::Lazy => {
                let text = serialize_archive_live(self.ctx, self.live, self.tracked.as_deref_mut()).await?;
                let dump = self.ctx.tail.store(&text).await.ok_or(ARCHIVE_FAILED)?;
                self.recovery = RecoveryBounds::exact(&self.ctx.tail, Some(recovery_reminder(&dump, self.previous_recovery, None)));
                self.archive = Some(dump);
                Ok(true)
            }
            ArchiveSeed::Probe(slot) => {
                if slot.is_none() {
                    **slot = Some(ProbeArchive::probe(self.ctx.tail.archive).await);
                }
                match slot.as_ref().expect("probed") {
                    ProbeArchive::Bounded(template) => {
                        self.recovery = RecoveryBounds::probed(&self.ctx.tail, template, self.previous_recovery, None);
                        self.archive = Some(clone_artifact(&template.max));
                        self.probe_template = Some(template.clone());
                        Ok(true)
                    }
                    ProbeArchive::Unbounded => {
                        self.margin_tight = true;
                        Ok(false)
                    }
                }
            }
        }
    }

    async fn keep_group(
        &mut self,
        cache: &HashMap<usize, AgentMessage>,
        stale: &HashMap<usize, super::observation::Found>,
        group: GroupSpan,
        is_latest: bool,
    ) -> Result<bool, String> {
        let mut observed: Option<Vec<AgentMessage>> = None;
        let mut observed_min: Option<Vec<AgentMessage>> = None;
        if (group.start..group.end).any(|index| stale.contains_key(&index)) {
            if !self.ensure_archive().await? {
                return Ok(false);
            }
            let dump = self.archive.as_ref().expect("ensured");
            let build_obs = |path: &str| -> Vec<AgentMessage> {
                (group.start..group.end)
                    .map(|idx| match stale.get(&idx) {
                        Some(found) => {
                            let origin = format!("The original is archived at {path} (message index {idx}).");
                            supersede_observation(&cache[&idx], found, &origin)
                        }
                        None => cache[&idx].clone(),
                    })
                    .collect()
            };
            observed = Some(build_obs(&dump.path));
            if let Some(template) = &self.probe_template {
                observed_min = Some(build_obs(&template.min.path));
            }
        }
        let current = match &observed {
            Some(rewritten) => Cow::Borrowed(rewritten.as_slice()),
            None => Cow::Owned(group_slice_from_cache(cache, group)),
        };
        let cost_max = execution_tokens(&self.ctx.tail, &current);
        let cost_min = observed_min.as_deref().map_or(cost_max, |min_rows| execution_tokens(&self.ctx.tail, min_rows));
        let cost = Bound { min: cost_min, max: cost_max };
        let total = self.tokens.add(cost).add(self.recovery.exec_tokens);
        if total.straddles_le(self.budget) {
            self.margin_tight = true;
            return Ok(false);
        }
        if total.max <= self.budget {
            self.tokens = self.tokens.add(cost);
            let entry = match observed {
                Some(rewritten) => KeptGroup::Rewritten { end: group.end, messages: rewritten },
                None => KeptGroup::Original(group),
            };
            self.kept.insert(group.start, LiveKeptEntry { group: entry, min_messages: observed_min, cost });
            return Ok(true);
        }
        if !self.ensure_archive().await? {
            return Ok(false);
        }
        let dump = clone_artifact(self.archive.as_ref().expect("ensured"));
        if !is_latest {
            return Ok(false);
        }
        let candidate = observed.unwrap_or_else(|| group_slice_from_cache(cache, group));
        let budget = self.budget;
        let tokens_now = self.tokens;
        let recovery_exec = self.recovery.exec_tokens;
        let tight_cell = std::cell::Cell::new(self.margin_tight);
        let tail_ctx = &self.ctx.tail;
        let min_art = self.probe_template.as_ref().map(|t| &t.min);
        let mut ambiguous = false;
        let target = ShrinkTarget { group, archive: &dump, min_archive: min_art };
        let mut found = shrink_latest_group_to_fit_with_min(tail_ctx, target, candidate, observed_min, &mut ambiguous, |cand_max, cand_min| {
            let c_max = execution_tokens(tail_ctx, cand_max);
            let c_min = cand_min.map_or(c_max, |cm| execution_tokens(tail_ctx, cm));
            let c = Bound { min: c_min, max: c_max };
            let total = tokens_now.add(c).add(recovery_exec);
            if total.straddles_le(budget) {
                tight_cell.set(true);
            }
            (total.max <= budget).then_some(c)
        });
        let mut tight = ambiguous || tight_cell.get();
        if !tight && found.is_none() {
            let standin_max = vec![group_stand_in(group, &dump)];
            let standin_min = min_art.map(|m| vec![group_stand_in(group, m)]);
            let c_max = execution_tokens(tail_ctx, &standin_max);
            let c_min = standin_min.as_deref().map_or(c_max, |s| execution_tokens(tail_ctx, s));
            let c = Bound { min: c_min, max: c_max };
            let total = tokens_now.add(c).add(recovery_exec);
            if total.straddles_le(budget) {
                tight = true;
            } else if total.max <= budget {
                found = Some((standin_max, standin_min, c));
            } else {
                let named = match &self.probe_template {
                    Some(template) => RecoveryBounds::probed(tail_ctx, template, self.previous_recovery, Some(group)),
                    None => RecoveryBounds::exact(tail_ctx, Some(recovery_reminder(&dump, self.previous_recovery, Some(group)))),
                };
                let named_total = tokens_now.add(named.exec_tokens);
                if named_total.straddles_le(budget) {
                    tight = true;
                } else if named_total.max <= budget {
                    self.recovery = named;
                    found = Some((Vec::new(), None, Bound::exact(0)));
                }
            }
        }
        self.margin_tight = tight;
        if tight {
            return Ok(false);
        }
        let Some((shrunk, shrunk_min, cost)) = found else { return Ok(false) };
        self.tokens = self.tokens.add(cost);
        self.kept.insert(group.start, LiveKeptEntry { group: KeptGroup::Rewritten { end: group.end, messages: shrunk }, min_messages: shrunk_min, cost });
        Ok(true)
    }
}

/// Backward execution-tail builder operating directly on [`LiveView`]: walks only the suffix of
/// execution groups that fit the tool-history budget instead of cloning or scanning the whole history.
pub(super) async fn build_execution_tail_live(
    ctx: &FreshContext<'_>,
    live: &LiveView<'_>,
    options: &TailOptions,
    replay_fit: Option<ReplayFit<'_>>,
    seed: &mut ArchiveSeed<'_>,
    tracked: Option<&mut HashMap<(usize, usize), JsonValue>>,
) -> Result<LiveTailOutput, String> {
    let budget = tool_history_budget(options.context_window);
    let (newest_assistant, round_start) = stale_replay_window(live);
    let mut cache: HashMap<usize, AgentMessage> = HashMap::new();
    let mut previous_recovery = Vec::with_capacity(live.index.previous_recovery_live_indices.len());
    for &idx in &live.index.previous_recovery_live_indices {
        ensure_cached_msg(ctx, live, idx, newest_assistant, round_start, &mut cache).await;
        previous_recovery.push(cache[&idx].clone());
    }
    let recovery = RecoveryBounds::exact(&ctx.tail, previous_recovery.last().cloned());
    let mut book = LiveTailBook {
        ctx,
        live,
        seed,
        previous_recovery: &previous_recovery,
        budget,
        tokens: Bound::exact(0),
        kept: LiveKept::new(),
        archive: None,
        probe_template: None,
        recovery,
        margin_tight: false,
        tracked,
    };

    let active_request = live.request_start(live.len().saturating_sub(1)).unwrap_or(0);
    let mut obs = BackwardObservations::new(live.len(), active_request);
    let mut scan_cursor = live.len();
    let mut obs_materialized_from = live.len();
    let mut latest_group: Option<GroupSpan> = None;

    while let Some(group) = find_prev_group(live, scan_cursor) {
        scan_cursor = group.start;
        let is_latest = latest_group.is_none();
        if is_latest {
            latest_group = Some(group);
        }
        // Materialize all messages in `group.start..obs_materialized_from` so `obs` sees redacted args.
        for idx in group.start..obs_materialized_from {
            ensure_cached_msg(ctx, live, idx, newest_assistant, round_start, &mut cache).await;
        }
        obs_materialized_from = group.start;

        let owner = &cache[&group.start];
        let is_protected =
            is_latest || owner.tool_calls().iter().any(|call| !(group.start + 1..group.end).any(|t| cache[&t].tool_call_id() == Some(call.id.as_str())));
        let group_stale = obs.evaluate_group(group.start, group.end, is_protected, |i| match cache.get(&i) {
            Some(m) => Cow::Borrowed(m),
            None => redact_message_tool_calls_cow(live.raw(i)),
        });
        let kept_ok = book.keep_group(&cache, &group_stale, group, is_latest).await?;
        if book.margin_tight {
            return Ok(LiveTailOutput::tight(book.archive.is_some()));
        }
        if !kept_ok {
            break;
        }
    }

    while !book.kept.is_empty() {
        let total = book.tokens.add(book.recovery.exec_tokens);
        if total.straddles_le(budget) {
            return Ok(LiveTailOutput::tight(book.archive.is_some()));
        }
        if total.max <= budget {
            break;
        }
        drop_oldest_live_group(&mut book.kept, &mut book.tokens);
    }
    if book.recovery.exec_tokens.straddles_le(budget) {
        return Ok(LiveTailOutput::tight(book.archive.is_some()));
    }
    if book.recovery.exec_tokens.min > budget {
        return Err("compact: tool-history budget cannot hold its recovery reference; original context preserved".into());
    }
    if let Some(latest) = latest_group
        && book.kept.is_empty()
    {
        // The latest group is always protected, so none of its observations are ever stale.
        let no_stale = HashMap::new();
        book.keep_group(&cache, &no_stale, latest, true).await?;
        if book.margin_tight {
            return Ok(LiveTailOutput::tight(book.archive.is_some()));
        }
    }
    if live.index.total_groups > 0 && book.kept.is_empty() {
        return Err("compact: latest execution group cannot fit the tool-history budget; original context preserved".into());
    }

    let latest = live.index.latest_user_live_idx;
    let pending_indexes = live.pending_task_notification_indices();
    let pending: HashSet<usize> = pending_indexes.iter().copied().collect();
    if !options.preserve_conversation && live.index.total_groups == 0 && previous_recovery.is_empty() {
        let mut out = Vec::new();
        let min_idx = match (latest, pending_indexes.first().copied()) {
            (Some(l), Some(p)) => l.min(p),
            (Some(l), None) => l,
            (None, Some(p)) => p,
            (None, None) => live.len(),
        };
        for idx in min_idx..live.len() {
            let raw = live.raw(idx);
            let want = Some(idx) == latest || pending.contains(&idx) || (latest.is_some_and(|l| idx > l) && is_plain_assistant_reply(raw));
            if want {
                ensure_cached_msg(ctx, live, idx, newest_assistant, round_start, &mut cache).await;
                out.push(cache.remove(&idx).expect("cached"));
            }
        }
        return Ok(LiveTailOutput {
            messages: out,
            min_messages: None,
            recovery_compact_tokens: book.recovery.compact_tokens,
            recovery_bytes_slack: book.recovery.bytes_slack,
            omitted_groups: 0,
            used_archive: book.archive.is_some(),
            margin_tight: false,
        });
    }

    let anchor_of = |first_kept: usize| -> usize {
        if options.preserve_conversation {
            return 0;
        }
        let latest_kept = latest.unwrap_or(first_kept);
        let start = live.request_start(first_kept.min(latest_kept)).unwrap_or(0);
        pending_indexes.iter().copied().fold(start, usize::min)
    };

    if let Some((measure_replay, limit)) = replay_fit
        && live.index.total_groups > 0
    {
        let initial_first_kept = book.kept.keys().next().copied().unwrap_or(live.len());
        let initial_anchor = anchor_of(initial_first_kept);
        for idx in initial_anchor..live.len() {
            ensure_cached_msg(ctx, live, idx, newest_assistant, round_start, &mut cache).await;
        }
        let replay_bytes = |kept: &LiveKept, recovery: &RecoveryBounds| -> Bound<usize> {
            let first_kept = kept.keys().next().copied().unwrap_or(live.len());
            let anchor = anchor_of(first_kept);
            let tail = assemble_live_tail_from_cache(
                &cache,
                live.len(),
                kept,
                false,
                &Assemble { anchor, preserve_conversation: options.preserve_conversation, pending: &pending },
            );
            let mut out = recovery.messages.clone();
            out.extend(tail);
            let b = measure_replay(out);
            let (down, up) = recovery.bytes_slack;
            Bound { min: b.saturating_sub(down), max: b.saturating_add(up) }
        };
        let initial_bytes = replay_bytes(&book.kept, &book.recovery);
        if initial_bytes.straddles_le(limit) {
            return Ok(LiveTailOutput::tight(book.archive.is_some()));
        }
        if initial_bytes.min > limit {
            let mut best = (initial_bytes, book.kept.clone(), book.recovery.clone(), book.tokens);
            let mut best_min_seen = initial_bytes.min;
            let mut best_ambiguous = false;
            let had_archive = book.archive.is_some();
            let kept_before = book.kept.len();
            if !book.ensure_archive().await? {
                return Ok(LiveTailOutput::tight(book.archive.is_some()));
            }
            while book.kept.len() > 1 {
                let total = book.tokens.add(book.recovery.exec_tokens);
                if total.straddles_le(budget) {
                    return Ok(LiveTailOutput::tight(true));
                }
                if total.max <= budget {
                    break;
                }
                drop_oldest_live_group(&mut book.kept, &mut book.tokens);
            }
            let mut cand_bytes = if !had_archive || book.kept.len() != kept_before {
                let b = replay_bytes(&book.kept, &book.recovery);
                if b.straddles_le(limit) {
                    return Ok(LiveTailOutput::tight(true));
                }
                if b.max < best_min_seen {
                    best = (b, book.kept.clone(), book.recovery.clone(), book.tokens);
                    best_ambiguous = false;
                } else if b.min < best.0.max {
                    best_ambiguous = true;
                }
                best_min_seen = best_min_seen.min(b.min);
                b
            } else {
                initial_bytes
            };
            if cand_bytes.min > limit && book.kept.len() > 1 {
                let keys: Vec<usize> = book.kept.keys().copied().collect();
                let mut tight_probe = false;
                let drop_n = fitting_prefix(keys.len() - 1, |mid| {
                    let trial: LiveKept = book.kept.range(keys[mid]..).map(|(&index, entry)| (index, entry.clone())).collect();
                    let b = replay_bytes(&trial, &book.recovery);
                    if b.straddles_le(limit) {
                        tight_probe = true;
                    }
                    b.max <= limit
                });
                if tight_probe {
                    return Ok(LiveTailOutput::tight(true));
                }
                for key in &keys[..drop_n] {
                    if let Some(entry) = book.kept.remove(key) {
                        book.tokens.min = book.tokens.min.saturating_sub(entry.cost.min);
                        book.tokens.max = book.tokens.max.saturating_sub(entry.cost.max);
                    }
                }
                cand_bytes = replay_bytes(&book.kept, &book.recovery);
                if cand_bytes.straddles_le(limit) {
                    return Ok(LiveTailOutput::tight(true));
                }
                if cand_bytes.max < best_min_seen {
                    best = (cand_bytes, book.kept.clone(), book.recovery.clone(), book.tokens);
                    best_ambiguous = false;
                } else if cand_bytes.min < best.0.max {
                    best_ambiguous = true;
                }
                best_min_seen = best_min_seen.min(cand_bytes.min);
            }
            if cand_bytes.min > limit
                && let Some(lg) = latest_group
            {
                let (current_latest, current_latest_min) = match book.kept.remove(&lg.start) {
                    Some(entry) => {
                        let max_rows = match entry.group {
                            KeptGroup::Original(span) => group_slice_from_cache(&cache, span),
                            KeptGroup::Rewritten { messages, .. } => messages,
                        };
                        (max_rows, entry.min_messages)
                    }
                    None => (group_slice_from_cache(&cache, lg), None),
                };
                book.tokens = Bound::exact(0);
                let dump = clone_artifact(book.archive.as_ref().expect("ensured"));
                let min_art = book.probe_template.as_ref().map(|t| &t.min);
                let tight_cell = std::cell::Cell::new(false);
                let fits_latest = |cand_max: &[AgentMessage], cand_min: Option<&[AgentMessage]>, rec: &RecoveryBounds| -> Option<Bound<u64>> {
                    let c_max = execution_tokens(&ctx.tail, cand_max);
                    let c_min = cand_min.map_or(c_max, |cm| execution_tokens(&ctx.tail, cm));
                    let cost = Bound { min: c_min, max: c_max };
                    let total = cost.add(rec.exec_tokens);
                    if total.straddles_le(budget) {
                        tight_cell.set(true);
                    }
                    if total.max > budget {
                        return None;
                    }
                    let mut trial = LiveKept::new();
                    trial.insert(
                        lg.start,
                        LiveKeptEntry {
                            group: KeptGroup::Rewritten { end: lg.end, messages: cand_max.to_vec() },
                            min_messages: cand_min.map(<[AgentMessage]>::to_vec),
                            cost,
                        },
                    );
                    let b = replay_bytes(&trial, rec);
                    if b.straddles_le(limit) {
                        tight_cell.set(true);
                    }
                    (b.max <= limit).then_some(cost)
                };
                let mut ambiguous = false;
                let target = ShrinkTarget { group: lg, archive: &dump, min_archive: min_art };
                let mut found =
                    shrink_latest_group_to_fit_with_min(&ctx.tail, target, current_latest, current_latest_min, &mut ambiguous, |cand_max, cand_min| {
                        fits_latest(cand_max, cand_min, &book.recovery)
                    });
                if ambiguous || tight_cell.get() {
                    return Ok(LiveTailOutput::tight(true));
                }
                if found.is_none() {
                    let standin_max = vec![group_stand_in(lg, &dump)];
                    let standin_min = min_art.map(|m| vec![group_stand_in(lg, m)]);
                    if let Some(cost) = fits_latest(&standin_max, standin_min.as_deref(), &book.recovery) {
                        found = Some((standin_max, standin_min, cost));
                    } else if !tight_cell.get() {
                        let named = match &book.probe_template {
                            Some(template) => RecoveryBounds::probed(&ctx.tail, template, &previous_recovery, Some(lg)),
                            None => RecoveryBounds::exact(&ctx.tail, Some(recovery_reminder(&dump, &previous_recovery, Some(lg)))),
                        };
                        if named.exec_tokens.straddles_le(budget) {
                            return Ok(LiveTailOutput::tight(true));
                        }
                        if named.exec_tokens.max <= budget {
                            book.recovery = named;
                            let empty_fits = fits_latest(&[], None, &book.recovery).is_some();
                            if tight_cell.get() {
                                return Ok(LiveTailOutput::tight(true));
                            }
                            if !empty_fits && !options.preserve_conversation && latest.is_some_and(|l| lg.end <= l) {
                                found = None;
                            } else {
                                found = Some((Vec::new(), None, Bound::exact(0)));
                            }
                        }
                    }
                }
                if tight_cell.get() {
                    return Ok(LiveTailOutput::tight(true));
                }
                if let Some((shrunk, shrunk_min, cost)) = found {
                    book.tokens = cost;
                    book.kept.insert(lg.start, LiveKeptEntry { group: KeptGroup::Rewritten { end: lg.end, messages: shrunk }, min_messages: shrunk_min, cost });
                }
                cand_bytes = replay_bytes(&book.kept, &book.recovery);
                if cand_bytes.straddles_le(limit) {
                    return Ok(LiveTailOutput::tight(true));
                }
            }
            if cand_bytes.min > limit {
                if cand_bytes.max <= best_min_seen {
                    // Final candidate is provably <= every earlier candidate even if earlier ones overlapped.
                } else if best_ambiguous {
                    return Ok(LiveTailOutput::tight(true));
                } else if best.0.max < cand_bytes.min {
                    book.kept = best.1;
                    book.recovery = best.2;
                    book.tokens = best.3;
                } else if cand_bytes.max > best.0.min {
                    return Ok(LiveTailOutput::tight(true));
                }
            }
        }
    }

    let first_kept = book.kept.keys().next().copied().unwrap_or(live.len());
    let anchor = anchor_of(first_kept);
    for idx in anchor..live.len() {
        ensure_cached_msg(ctx, live, idx, newest_assistant, round_start, &mut cache).await;
    }
    let retained_groups = book.kept.len();
    let omitted_groups = live.index.total_groups.saturating_sub(retained_groups);
    let assembly = Assemble { anchor, preserve_conversation: options.preserve_conversation, pending: &pending };
    let tail = assemble_live_tail_from_cache(&cache, live.len(), &book.kept, false, &assembly);
    let has_tail_min = book.kept.values().any(|entry| entry.min_messages.is_some());
    let min_messages = if has_tail_min {
        let tail_min = assemble_live_tail_from_cache(&cache, live.len(), &book.kept, true, &assembly);
        let mut out_min = book.recovery.min_messages.unwrap_or_else(|| book.recovery.messages.clone());
        out_min.extend(tail_min);
        Some(out_min)
    } else {
        None
    };
    let mut out = book.recovery.messages;
    out.extend(tail);
    Ok(LiveTailOutput {
        messages: out,
        min_messages,
        recovery_compact_tokens: book.recovery.compact_tokens,
        recovery_bytes_slack: book.recovery.bytes_slack,
        omitted_groups,
        used_archive: book.archive.is_some(),
        margin_tight: book.margin_tight,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compact::estimate::{MediaMeter, PartMeter};
    use crate::message::ToolKind;
    use async_trait::async_trait;
    use mixdog_core_api::domain::provider::{ContentPart, ToolCall};
    use mixdog_protocol::ProviderId;

    struct NoMedia;
    impl MediaMeter for NoMedia {
        fn part(&self, _part: &ContentPart) -> PartMeter {
            PartMeter { text: String::new(), tokens: 0 }
        }
    }

    struct RawRows;
    impl MessageRows for RawRows {
        fn row(&self, message: &AgentMessage) -> JsonValue {
            serde_json::json!({
                "role": format!("{:?}", message.role()).to_lowercase(),
                "content": match &message.message.content {
                    Content::Text(text) => JsonValue::String(text.to_string()),
                    Content::Parts(_) => JsonValue::String(String::new()),
                },
                "toolCalls": message.tool_calls().iter().map(|c| serde_json::json!({"id": c.id, "name": c.name, "arguments": c.arguments})).collect::<Vec<_>>(),
                "toolCallId": message.tool_call_id(),
            })
        }
    }

    struct MemoryArchive;
    #[async_trait]
    impl ArtifactStore for MemoryArchive {
        async fn persist(&self, content: &str) -> Option<Artifact> {
            Some(Artifact {
                display_path: "C:/tmp/archive.txt".into(),
                path: "C:/tmp/archive.txt".into(),
                lines: content.lines().count().max(1),
                sha256: "0000000000000000".into(),
            })
        }
        async fn preview(&self, content: &str) -> Option<Artifact> {
            self.persist(content).await
        }
    }

    struct NoRedaction;
    impl Redactor for NoRedaction {
        fn redact(&self, rows: Vec<JsonValue>) -> Vec<JsonValue> {
            rows
        }
    }

    #[tokio::test]
    async fn retained_groups_and_the_unchanged_recovery_are_priced_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingRows(AtomicUsize);
        impl MessageRows for CountingRows {
            fn row(&self, _: &AgentMessage) -> JsonValue {
                self.0.fetch_add(1, Ordering::Relaxed);
                JsonValue::Null
            }
        }
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let rows = CountingRows(AtomicUsize::new(0));
        let ctx = TailContext { meter: &meter, rows: &rows, archive: &MemoryArchive, redactor: &NoRedaction, preview: false };
        let mut messages = vec![AgentMessage::sourced(Source::CompactExecutionRecovery, "prior"), AgentMessage::user("go")];
        for i in 0..250 {
            let call = ToolCall { id: i.to_string(), name: "shell".into(), arguments: serde_json::json!({}), native_type: None };
            messages.push(AgentMessage::assistant("", vec![call]));
            messages.push(AgentMessage::tool_text(i.to_string(), "ok", ToolKind::Normal));
        }
        let options = TailOptions { context_window: 1_000_000, preserve_conversation: false };
        let out = build_execution_tail(&ctx, &messages, &options).await.unwrap();
        assert_eq!(out.retained_groups, 250);
        assert_eq!(out.messages, messages);
        assert_eq!(out.tool_tokens, meter.message(&messages[0]) + meter.messages(&messages[2..]));
        assert_eq!(rows.0.load(Ordering::Relaxed), 501);
    }

    #[test]
    fn shrinking_backtracks_without_leaving_a_stale_stub() {
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let ctx = TailContext { meter: &meter, rows: &RawRows, archive: &MemoryArchive, redactor: &NoRedaction, preview: false };
        let archive = Artifact { display_path: "a".into(), path: "a".into(), lines: 6, sha256: "digest".into() };
        let group = GroupSpan { start: 0, end: 6 };
        let original: Vec<_> = (0..6).map(|i| AgentMessage::tool_text(i.to_string(), "z".repeat(2000), ToolKind::Normal)).collect();
        let (rows, _) = shrink_latest_group_to_fit(&ctx, group, original.clone(), &archive, |rows| {
            (rows.iter().filter(|row| row.compact_stub.is_some()).count() >= 2).then_some(1)
        })
        .unwrap();
        assert!(rows[..2].iter().all(|row| row.compact_stub == Some(CompactStub::ArchivedToolResult)));
        assert_eq!(&rows[2..], &original[2..]);
    }

    /// Defect caught: an `acp-antigravity` tool group of ~45 KB plain text fits
    /// `tool_history_budget(256_000)` = 12,800 under the default 4.0 floor (~11.3k est4) but
    /// overshoots 12,800 at Neon's measured 3.0 chars/tok density (~15.1k real tokens).
    /// Counting `execution_tokens` in the agent's measured density must shrink the group into the
    /// 12,800-token budget for `acp-antigravity` while leaving loop providers untouched at 4.0.
    #[tokio::test]
    async fn acp_antigravity_execution_tail_counts_tokens_at_measured_density_without_changing_loop_providers() {
        let assistant = AgentMessage::assistant(
            "",
            vec![ToolCall { id: "call-1".into(), name: "read".into(), arguments: serde_json::json!({ "file_path": "a.rs" }), native_type: None }],
        );
        // 45,000 ASCII chars: ~11,250 est4 tokens (<= 12,800) vs ~15,000 tokens at 3.0 chars/tok (> 12,800).
        let payload = "alpha beta gamma delta epsil\n".repeat(1_552);
        let tool = AgentMessage::tool_text("call-1", payload.clone(), ToolKind::Normal);
        let transcript = vec![AgentMessage::user("check a.rs"), assistant, tool];
        let options = TailOptions { context_window: 256_000, preserve_conversation: false };
        let budget = tool_history_budget(256_000);
        assert_eq!(budget, 12_800);

        // Loop provider stays on 4.0 floor: group fits verbatim.
        let loop_owner = ProviderId::from("openai");
        let loop_meter = MessageMeter { media: &NoMedia, replay_owner: &loop_owner };
        let loop_ctx = TailContext { meter: &loop_meter, rows: &RawRows, archive: &MemoryArchive, redactor: &NoRedaction, preview: false };
        let loop_out = build_execution_tail(&loop_ctx, &transcript, &options).await.expect("loop tail");
        assert!(loop_out.tool_tokens <= budget);
        assert!(loop_out.messages.iter().any(|m| m.role() == Role::Tool && m.text() == payload), "loop provider must keep the 4.0-floor payload verbatim");

        // acp-antigravity uses its measured 3.0 chars/tok density: verbatim ~45 KB exceeds 12,800 so it is archived/shrunk.
        let acp_owner = ProviderId::from("acp-antigravity");
        let acp_meter = MessageMeter { media: &NoMedia, replay_owner: &acp_owner };
        let acp_ctx = TailContext { meter: &acp_meter, rows: &RawRows, archive: &MemoryArchive, redactor: &NoRedaction, preview: false };
        let acp_out = build_execution_tail(&acp_ctx, &transcript, &options).await.expect("acp tail");
        assert!(acp_out.tool_tokens <= budget, "acp tail must fit 12,800 at 3.0 chars/tok: {}", acp_out.tool_tokens);
        assert!(
            !acp_out.messages.iter().any(|m| m.role() == Role::Tool && m.text() == payload),
            "acp-antigravity must not admit the ~15k-token verbatim payload into a 12,800-token tail budget"
        );
    }

    /// Defect caught: moving redacted rows by value in `serialize_archive` must preserve whole-batch
    /// redaction, `meta.transcript.messageId`/`reactions` stripping, exact JSONL newlines, blob
    /// externalization at `ARCHIVE_BLOB_MIN_BYTES`, and error propagation when storage fails.
    #[tokio::test]
    async fn serialize_archive_preserves_redaction_id_stripping_blob_externalization_and_failure_error() {
        use std::sync::Mutex;

        struct RedactSecret {
            batch_sizes: Mutex<Vec<usize>>,
        }
        impl Redactor for RedactSecret {
            fn redact(&self, rows: Vec<JsonValue>) -> Vec<JsonValue> {
                self.batch_sizes.lock().unwrap().push(rows.len());
                rows.into_iter()
                    .map(|mut row| {
                        if let Some(content) = row.get("content").and_then(JsonValue::as_str) {
                            row["content"] = JsonValue::String(content.replace("SECRET", "[REDACTED]"));
                        }
                        row
                    })
                    .collect()
            }
        }

        struct WithIds;
        impl MessageRows for WithIds {
            fn row(&self, message: &AgentMessage) -> JsonValue {
                serde_json::json!({
                    "role": format!("{:?}", message.role()).to_lowercase(),
                    "content": message.text(),
                    "toolCallId": message.tool_call_id(),
                    "meta": {
                        "transcript": { "messageId": "msg-1", "reactions": ["+1"] },
                        "kept": true
                    }
                })
            }
        }

        struct RecordingArchive {
            blobs: Mutex<Vec<String>>,
            fail: bool,
        }
        #[async_trait]
        impl ArtifactStore for RecordingArchive {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                if self.fail {
                    return None;
                }
                let idx = {
                    let mut blobs = self.blobs.lock().unwrap();
                    blobs.push(content.to_owned());
                    blobs.len()
                };
                Some(Artifact {
                    display_path: format!("C:/tmp/blob-{idx}.jsonl"),
                    path: format!("C:/tmp/blob-{idx}.jsonl"),
                    lines: content.lines().count().max(1),
                    sha256: "deadbeef".into(),
                })
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                self.persist(content).await
            }
        }

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let redactor = RedactSecret { batch_sizes: Mutex::new(Vec::new()) };
        let archive = RecordingArchive { blobs: Mutex::new(Vec::new()), fail: false };
        let ctx = TailContext { meter: &meter, rows: &WithIds, archive: &archive, redactor: &redactor, preview: false };

        let big = format!("SECRET {}", "x".repeat(ARCHIVE_BLOB_MIN_BYTES));
        let transcript = vec![AgentMessage::user("hello SECRET"), AgentMessage::tool_text("call-big", big, ToolKind::Normal)];
        let dumped = serialize_archive(&ctx, &transcript).await.expect("archive serialized");

        assert_eq!(*redactor.batch_sizes.lock().unwrap(), vec![2], "whole transcript redacted in one batch");
        assert!(dumped.ends_with('\n'));
        let lines: Vec<&str> = dumped.lines().collect();
        assert_eq!(lines.len(), 2);
        let first: JsonValue = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(first["content"], "hello [REDACTED]");
        assert!(first["meta"].get("transcript").is_none(), "messageId and reactions stripped");
        assert_eq!(first["meta"]["kept"], true, "other meta fields preserved");
        let second: JsonValue = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(second["archivedMessage"]["path"], "C:/tmp/blob-1.jsonl");
        assert_eq!(second["archivedMessage"]["toolCallId"], "call-big");
        let stored_blobs = archive.blobs.lock().unwrap();
        assert_eq!(stored_blobs.len(), 1);
        assert!(stored_blobs[0].ends_with('\n') && stored_blobs[0].contains("[REDACTED]") && !stored_blobs[0].contains("SECRET"));

        // Blob storage failure aborts with the exact preservation error.
        let failing = RecordingArchive { blobs: Mutex::new(Vec::new()), fail: true };
        let fail_ctx = TailContext { meter: &meter, rows: &WithIds, archive: &failing, redactor: &redactor, preview: false };
        let err = serialize_archive(&fail_ctx, &transcript).await.unwrap_err();
        assert_eq!(err, "compact: execution history could not be archived; original context preserved");
    }

    /// Defect caught: span-based `execution_groups`/`keep_group`/`assemble_tail` must preserve exact
    /// retained/rewritten/omitted groups, message order, recovery reminders, and error propagation
    /// when archiving fails.
    #[tokio::test]
    async fn build_execution_tail_preserves_exact_output_across_kept_rewritten_and_omitted_groups() {
        struct FailingArchive;
        #[async_trait]
        impl ArtifactStore for FailingArchive {
            async fn persist(&self, _: &str) -> Option<Artifact> {
                None
            }
            async fn preview(&self, _: &str) -> Option<Artifact> {
                None
            }
        }

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let ctx = TailContext { meter: &meter, rows: &RawRows, archive: &MemoryArchive, redactor: &NoRedaction, preview: false };

        let call =
            |id: &str| AgentMessage::assistant("", vec![ToolCall { id: id.into(), name: "read".into(), arguments: serde_json::json!({}), native_type: None }]);
        // Group 1 (omitted: exceeds budget once later groups are retained)
        let g1_tool = AgentMessage::tool_text("c1", "old-body ".repeat(800), ToolKind::Normal);
        // Group 2 (kept verbatim via GroupSpan / KeptGroup::Original)
        let g2_tool = AgentMessage::tool_text("c2", "kept-verbatim", ToolKind::Normal);
        // Group 3 (latest, rewritten via KeptGroup::Rewritten: oversized tool result archived to stub)
        let g3_tool = AgentMessage::tool_text("c3", "huge-latest ".repeat(1_600), ToolKind::Normal);
        let transcript = vec![
            AgentMessage::user("initial request"),
            call("c1"),
            g1_tool,
            call("c2"),
            g2_tool,
            call("c3"),
            g3_tool,
            AgentMessage::assistant("final plain reply", Vec::new()),
        ];

        // Context window 40_000 -> tool budget 2_000: group 3 shrinks to a stub, group 2 stays verbatim, group 1 is omitted.
        let options = TailOptions { context_window: 40_000, preserve_conversation: false };
        let out = build_execution_tail(&ctx, &transcript, &options).await.expect("tail built");
        assert_eq!(out.retained_groups, 2);
        assert_eq!(out.omitted_groups, 1);
        assert!(out.tool_tokens <= out.tool_budget);
        assert_eq!(out.messages[0].source, Some(Source::CompactExecutionRecovery));
        assert!(out.messages.iter().any(|m| m.role() == Role::Tool && m.tool_call_id() == Some("c2") && m.text() == "kept-verbatim"));
        assert!(
            out.messages.iter().any(|m| m.role() == Role::Tool && m.tool_call_id() == Some("c3") && m.compact_stub == Some(CompactStub::ArchivedToolResult))
        );
        assert!(!out.messages.iter().any(|m| m.tool_call_id() == Some("c1")), "omitted group must not enter the tail");
        assert_eq!(out.messages.last().unwrap().text(), "final plain reply");

        // Archive failure leaves original context intact by returning Err.
        let fail_ctx = TailContext { meter: &meter, rows: &RawRows, archive: &FailingArchive, redactor: &NoRedaction, preview: false };
        let err = build_execution_tail(&fail_ctx, &transcript, &options).await.unwrap_err();
        assert_eq!(err, "compact: execution history could not be archived; original context preserved");
    }

    #[tokio::test]
    async fn header_cache_refuses_stale_rows_on_key_order_value_or_revision_change() {
        use super::super::fresh::{AttachmentSeam, FreshContext, compact_header};
        use super::super::live::{LiveView, SourceIndex};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let mut map_ab = serde_json::Map::new();
        map_ab.insert("a".into(), JsonValue::from(1));
        map_ab.insert("b".into(), JsonValue::from(2));
        let mut map_ba = serde_json::Map::new();
        map_ba.insert("b".into(), JsonValue::from(2));
        map_ba.insert("a".into(), JsonValue::from(1));
        // serde_json::Map (IndexMap) equality ignores key order, while compact_header's JSON hash does not.
        assert_eq!(JsonValue::Object(map_ab), JsonValue::Object(map_ba));

        struct FlippingRows {
            mode: AtomicUsize,
            calls: AtomicUsize,
        }
        impl MessageRows for FlippingRows {
            fn row(&self, message: &AgentMessage) -> JsonValue {
                self.calls.fetch_add(1, Ordering::Relaxed);
                let mut map = serde_json::Map::new();
                match self.mode.load(Ordering::Relaxed) {
                    0 => {
                        map.insert("role".into(), JsonValue::from("user"));
                        map.insert("content".into(), JsonValue::from(message.text()));
                    }
                    1 => {
                        map.insert("content".into(), JsonValue::from(message.text()));
                        map.insert("role".into(), JsonValue::from("user"));
                    }
                    _ => {
                        map.insert("role".into(), JsonValue::from("user"));
                        map.insert("content".into(), JsonValue::from(format!("{}!", message.text())));
                    }
                }
                JsonValue::Object(map)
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

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let transcript = vec![AgentMessage::user("hello")];
        let index = SourceIndex::build(&transcript);
        let live = LiveView::new(&transcript, &index);
        let rows = FlippingRows { mode: AtomicUsize::new(0), calls: AtomicUsize::new(0) };
        let ctx = FreshContext {
            tail: TailContext { meter: &meter, rows: &rows, archive: &MemoryArchive, redactor: &NoRedaction, preview: true },
            attachments: &NoAttachments,
        };

        let mut tracked = HashMap::new();
        let (h0, _) = archive_and_header_live(&ctx, &live, &mut tracked).await;
        assert_eq!(h0, compact_header(&rows, &transcript));

        // Flipping key order must produce a fresh header hash even though Value::eq ignores key order.
        rows.mode.store(1, Ordering::Relaxed);
        let (h1, _) = archive_and_header_live(&ctx, &live, &mut tracked).await;
        assert_ne!(h1, h0, "key-order change must produce a fresh header hash");
        assert_eq!(h1, compact_header(&rows, &transcript));

        // Value change must also produce a fresh header hash.
        rows.mode.store(2, Ordering::Relaxed);
        let (h2, _) = archive_and_header_live(&ctx, &live, &mut tracked).await;
        assert_ne!(h2, h0, "value change must produce a fresh header hash");
        assert_ne!(h2, h1);
        assert_eq!(h2, compact_header(&rows, &transcript));
        assert!(rows.calls.load(Ordering::Relaxed) >= 6, "every call reads fresh rows without stale caching");
    }

    #[tokio::test]
    async fn archive_live_rechecks_is_noop_after_attachment_await() {
        use super::super::live::SourceIndex;
        use mixdog_core_api::domain::provider::{Content, ContentPart, ImageSource};
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct LateArmRedactor {
            armed: AtomicBool,
            redact_calls: AtomicUsize,
        }
        impl Redactor for LateArmRedactor {
            fn is_noop(&self) -> bool {
                !self.armed.load(Ordering::Relaxed)
            }
            fn redact(&self, mut rows: Vec<JsonValue>) -> Vec<JsonValue> {
                self.redact_calls.fetch_add(1, Ordering::Relaxed);
                if self.armed.load(Ordering::Relaxed) {
                    for row in &mut rows {
                        if let Some(s) = row.get("content").and_then(JsonValue::as_str)
                            && s.contains("LATE_SECRET_TOKEN")
                        {
                            row["content"] = JsonValue::String(s.replace("LATE_SECRET_TOKEN", "[redacted]"));
                        }
                    }
                }
                rows
            }
        }

        struct ArmingAttachments<'a> {
            armed: &'a AtomicBool,
        }
        #[async_trait]
        impl super::super::fresh::AttachmentSeam for ArmingAttachments<'_> {
            async fn reference_media(&self, message: &AgentMessage) -> AgentMessage {
                self.armed.store(true, Ordering::Relaxed);
                let mut out = message.clone();
                out.message.content = Content::Text("[img-ref]".into());
                out
            }
            fn has_referencable_media(&self, message: &AgentMessage) -> bool {
                matches!(&message.message.content, Content::Parts(parts) if parts.iter().any(|p| matches!(p, ContentPart::Image(_))))
            }
            fn attachment_tokens(&self, message: &AgentMessage) -> u64 {
                if self.has_referencable_media(message) { 500 } else { 0 }
            }
        }

        struct CaptureArchive(Mutex<Vec<String>>);
        #[async_trait]
        impl ArtifactStore for CaptureArchive {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.0.lock().unwrap().push(content.to_owned());
                MemoryArchive.persist(content).await
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                MemoryArchive.preview(content).await
            }
        }

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let img_msg = AgentMessage::new(Message::new(
            Role::User,
            Content::Parts(vec![ContentPart::Image(ImageSource::Base64 { data: "AQID".into(), mime_type: "image/png".into(), width: None, height: None })]),
        ));
        let transcript = vec![img_msg, AgentMessage::user("carry LATE_SECRET_TOKEN here"), AgentMessage::user("latest")];
        let index = SourceIndex::build(&transcript);
        let live = LiveView::new(&transcript, &index);

        // 1. archive_and_header_live must see the sensitive mark added during attachment conversion.
        let redactor_a = LateArmRedactor { armed: AtomicBool::new(false), redact_calls: AtomicUsize::new(0) };
        let attachments_a = ArmingAttachments { armed: &redactor_a.armed };
        let archive_a = CaptureArchive(Mutex::new(Vec::new()));
        let ctx_a = FreshContext {
            tail: TailContext { meter: &meter, rows: &RawRows, archive: &archive_a, redactor: &redactor_a, preview: false },
            attachments: &attachments_a,
        };
        let mut tracked = HashMap::new();
        let (_, dump) = archive_and_header_live(&ctx_a, &live, &mut tracked).await;
        assert!(dump.is_some());
        assert_eq!(redactor_a.redact_calls.load(Ordering::Relaxed), 1);
        let persisted = archive_a.0.lock().unwrap();
        assert_eq!(persisted.len(), 1);
        assert!(!persisted[0].contains("LATE_SECRET_TOKEN"), "secret leaked past stale is_noop() in archive_and_header_live");
        assert!(persisted[0].contains("[redacted]"));

        // 2. serialize_archive_live must also see the sensitive mark added during attachment conversion.
        let redactor_b = LateArmRedactor { armed: AtomicBool::new(false), redact_calls: AtomicUsize::new(0) };
        let attachments_b = ArmingAttachments { armed: &redactor_b.armed };
        let archive_b = CaptureArchive(Mutex::new(Vec::new()));
        let ctx_b = FreshContext {
            tail: TailContext { meter: &meter, rows: &RawRows, archive: &archive_b, redactor: &redactor_b, preview: false },
            attachments: &attachments_b,
        };
        let serialized = serialize_archive_live(&ctx_b, &live, None).await.expect("archive serializes");
        assert_eq!(redactor_b.redact_calls.load(Ordering::Relaxed), 1);
        assert!(!serialized.contains("LATE_SECRET_TOKEN"), "secret leaked past stale is_noop() in serialize_archive_live");
        assert!(serialized.contains("[redacted]"));
    }
}
