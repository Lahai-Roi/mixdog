//! The execution history a compaction keeps: recent tool-call groups within a
//! small budget, the user's instructions, unanswered notifications, and a
//! recovery reminder naming the archive of everything that was dropped.
//! Beside a summary only the newest group is whole: older ones and the
//! notifications are quotes, and the replies are the summary's to tell.

mod quote;
mod user_words;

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

use super::dropped::Redactor;
use super::estimate::MessageMeter;
use super::estimate::PER_MESSAGE_TOKENS;
use super::messages::is_compact_conversation_row;
use super::messages::is_plain_assistant_reply;
use super::messages::is_protected_context_ack;
use super::messages::latest_actual_user_instruction_index;
use super::messages::pending_task_notification_indexes;
use super::messages::request_start;
use super::observation::BackwardObservations;
use super::observation::supersede_observation;
use super::sizes::{CompactSizes, NEWEST_STEP_MAX_TOKENS, WITHOUT_SUMMARY_MAX_TOKENS, in_window};
use crate::message::AgentMessage;
use crate::message::CompactStub;
use crate::message::Source;
use crate::offload::Artifact;
use crate::offload::ArtifactStore;
use crate::project::is_actual_user_instruction;
use crate::project::is_injected_skill_body;
use quote::Quoter;
use user_words::Words;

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

    /// [`Self::row`] without what only a card shows: what an archive, a budget or a hash of the history may hold.
    fn model_row(&self, message: &AgentMessage) -> JsonValue {
        let mut row = self.row(message);
        mixdog_protocol::message_class::without_display_facts(&mut row);
        row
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

#[derive(Clone, Copy, Debug, Default)]
pub struct TailOptions {
    pub context_window: u64,
    pub preserve_conversation: bool,
    /// The provider's tokens to one estimated token; 0 reads as 1.
    pub token_calibration: f64,
    /// The first message the summary does not cover: everything from there on is kept, cut where it has to be.
    pub uncovered: Option<usize>,
    pub sizes: CompactSizes,
}

#[derive(Debug)]
pub struct TailOutput {
    pub messages: Vec<AgentMessage>,
    pub tool_tokens: u64,
    pub tool_budget: u64,
    pub retained_groups: usize,
    pub omitted_groups: usize,
}

fn execution_tokens(ctx: &TailContext<'_>, messages: &[AgentMessage]) -> u64 {
    if messages.is_empty() {
        return 0;
    }
    let rows: Vec<JsonValue> = messages.iter().map(|m| budget_row(ctx, m)).collect();
    ctx.meter.messages(messages).max(ctx.meter.text_tokens_of(&mixdog_js::json_stringify(&JsonValue::Array(rows))))
}

/// The stored fields a model reads.
const MODEL_FIELDS: [&str; 9] =
    ["role", "content", "toolCalls", "toolCallId", "nativeToolSearch", "providerReplay", "thinkingBlocks", "assistantBlocks", "reasoningItems"];

/// The stored row without what never reaches the model: UI diffs, timings and ids must not displace execution evidence.
fn budget_row(ctx: &TailContext<'_>, m: &AgentMessage) -> JsonValue {
    let mut row = ctx.rows.model_row(m);
    if let Some(fields) = row.as_object_mut() {
        fields.retain(|name, _| MODEL_FIELDS.contains(&name.as_str()));
    }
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
    /// Unmodified range in [`TranscriptView`], moved into the output without intermediate clones.
    Original { span: GroupSpan, tokens: u64 },
    /// Rewritten replacement for `start..end` (superseded observations, shrunk latest group, stand-in, or empty).
    Rewritten { end: usize, messages: Vec<AgentMessage>, tokens: u64 },
}

impl KeptGroup {
    fn end(&self) -> usize {
        match self {
            Self::Original { span, .. } => span.end,
            Self::Rewritten { end, .. } => *end,
        }
    }

    fn tokens(&self) -> u64 {
        match self {
            Self::Original { tokens, .. } | Self::Rewritten { tokens, .. } => *tokens,
        }
    }

    fn materialize(&self, view: &TranscriptView<'_>) -> Vec<AgentMessage> {
        match self {
            Self::Original { span, .. } => view.slice_cow(*span).into_owned(),
            Self::Rewritten { messages, .. } => messages.clone(),
        }
    }

    fn extend_into(&self, view: &TranscriptView<'_>, out: &mut Vec<AgentMessage>) {
        match self {
            Self::Original { span, .. } => {
                for idx in span.start..span.end {
                    out.push(view.get(idx).into_owned());
                }
            }
            Self::Rewritten { messages, .. } => out.extend_from_slice(messages),
        }
    }
}

/// Borrowed view over a transcript that lazily applies `without_stale_replay` only to touched assistant
/// messages instead of cloning the whole history upfront.
struct TranscriptView<'a> {
    transcript: &'a [AgentMessage],
    newest_assistant: Option<usize>,
    round_start: usize,
    prefix_kept: bool,
}

impl<'a> TranscriptView<'a> {
    fn new(transcript: &'a [AgentMessage], prefix_kept: bool) -> Self {
        let newest_assistant = transcript.iter().rposition(|m| m.role() == Role::Assistant);
        let mut round_start = newest_assistant.unwrap_or(0);
        while round_start > 0 && matches!(transcript[round_start - 1].role(), Role::Assistant | Role::Tool) {
            round_start -= 1;
        }
        Self { transcript, newest_assistant, round_start, prefix_kept }
    }

    fn raw(&self) -> &'a [AgentMessage] {
        self.transcript
    }

    fn strips_replay(&self, index: usize) -> bool {
        let m = &self.transcript[index];
        if m.role() != Role::Assistant || self.newest_assistant.is_none_or(|n| index >= n) {
            return false;
        }
        let open_round_thinking = self.prefix_kept && index >= self.round_start && crate::recovery::has_signed_thinking(m);
        !open_round_thinking
    }

    fn get(&self, index: usize) -> Cow<'a, AgentMessage> {
        if self.strips_replay(index) {
            Cow::Owned(without_replay(&self.transcript[index]))
        } else {
            Cow::Borrowed(&self.transcript[index])
        }
    }

    fn slice_cow(&self, span: GroupSpan) -> Cow<'a, [AgentMessage]> {
        if (span.start..span.end).any(|index| self.strips_replay(index)) {
            Cow::Owned((span.start..span.end).map(|index| self.get(index).into_owned()).collect())
        } else {
            Cow::Borrowed(span.slice(self.transcript))
        }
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

/// The newest message the model wrote: a notification after it has been read by nothing yet.
fn last_written(messages: &[AgentMessage]) -> Option<usize> {
    messages.iter().rposition(|m| m.role() == Role::Assistant && !is_protected_context_ack(m))
}

fn is_unread_notification(m: &AgentMessage, index: usize, written: Option<usize>) -> bool {
    m.source == Some(Source::TaskNotification) && m.role() == Role::User && written.is_none_or(|written| index > written)
}

/// What the messages after a held summary take of the room for recent work, quoted: what decides whether the summary can
/// still be swapped in.
pub(super) fn least_verbatim_tokens(ctx: &TailContext<'_>, messages: &[AgentMessage]) -> u64 {
    let view = TranscriptView::new(messages, false);
    let groups = execution_groups(messages);
    let mut quoter = Quoter::new(messages, "00000000");
    least_tokens_from(ctx, &view, &groups, &mut quoter, 0)
}

/// What the messages from `from` on take quoted, but for the newest step and what stands outside every size.
fn least_tokens_from(ctx: &TailContext<'_>, view: &TranscriptView<'_>, groups: &[GroupSpan], quoter: &mut Quoter<'_>, from: usize) -> u64 {
    let raw = view.raw();
    if from >= raw.len() {
        return 0;
    }
    let written = last_written(raw);
    let in_group: HashSet<usize> = groups.iter().filter(|g| g.end > from).flat_map(|g| g.start.max(from)..g.end).collect();
    let older = groups.split_last().map_or(&[][..], |(_, older)| older);
    let steps: u64 = older
        .iter()
        .filter(|g| g.start >= from)
        .map(|g| {
            let slice = view.slice_cow(*g);
            execution_tokens(ctx, &quoter.step(&slice, g.start))
        })
        .sum();
    let rows = raw.iter().enumerate().skip(from).filter(|(index, m)| {
        !in_group.contains(index) && !is_actual_user_instruction(m) && !is_injected_skill_body(m) && !is_unread_notification(m, *index, written)
    });
    steps
        + rows
            .map(|(index, _)| {
                let m = view.get(index);
                execution_tokens(ctx, &[quoter.notice(&m, index)])
            })
            .sum::<u64>()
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

/// Told each message's [`MessageRows::model_row`] as JSON, before any redaction, as an archive is written.
pub(super) type OnRow<'a> = &'a mut (dyn FnMut(usize, &AgentMessage, &str) + Send);

/// One message per line (JSONL): line N + 1 holds message index N. A line that
/// reaches `ARCHIVE_BLOB_MIN_BYTES` is stored once per session as its own
/// content-addressed file and the dump repeats only a reference to it. The session's sensitive
/// values are redacted in both (Node `redactSensitiveMessages`).
async fn serialize_archive(ctx: &TailContext<'_>, transcript: &[AgentMessage], mut on_row: Option<OnRow<'_>>) -> Result<String, String> {
    let mut model_row = |index: usize| {
        let row = ctx.rows.model_row(&transcript[index]);
        let json = on_row.as_mut().map(|on_row| {
            let json = mixdog_js::json_stringify(&row);
            on_row(index, &transcript[index], &json);
            json
        });
        (row, json)
    };
    // Redaction reads the transcript whole; without any each row is written and let go before the next is made.
    let mut redacted =
        if ctx.redactor.is_noop() { None } else { Some(ctx.redactor.redact((0..transcript.len()).map(|index| model_row(index).0).collect()).into_iter()) };
    // Bounded capacity estimate so oversized rows externalized to blobs do not pre-allocate their full size.
    let est_cap: usize = transcript
        .iter()
        .map(|m| {
            let text_len = match &m.message.content {
                Content::Text(t) => t.as_str().len(),
                Content::Parts(_) => 512,
            };
            (text_len + 128).min(ARCHIVE_BLOB_MIN_BYTES)
        })
        .sum();
    let mut out = String::with_capacity(est_cap.min(4 * 1024 * 1024));
    for (index, message) in transcript.iter().enumerate() {
        let (mut row, json) = match &mut redacted {
            Some(rows) => match rows.next() {
                Some(row) => (row, None),
                None => break,
            },
            None => model_row(index),
        };
        let stripped = without_message_ids(&mut row);
        let mut line = json.filter(|_| !stripped).unwrap_or_else(|| mixdog_js::json_stringify(&row));
        if line.len() + 1 < ARCHIVE_BLOB_MIN_BYTES {
            out.push_str(&line);
            out.push('\n');
            continue;
        }
        line.push('\n');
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
/// its `reactions` (display bookkeeping), an emptied `transcript` and an emptied `meta` going with them. Whether any did.
fn without_message_ids(value: &mut JsonValue) -> bool {
    match value {
        JsonValue::Array(items) => items.iter_mut().fold(false, |stripped, item| without_message_ids(item) | stripped),
        JsonValue::Object(object) => {
            let strip = object.get("meta").and_then(|meta| meta.pointer("/transcript/messageId")).is_some_and(JsonValue::is_string);
            if strip && let Some(JsonValue::Object(meta)) = object.get_mut("meta") {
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
            object.values_mut().fold(strip, |stripped, value| without_message_ids(value) | stripped)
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

/// The reminder naming the new dump and the earlier ones it supersedes, and
/// `latest`'s lines in it when the reminder stands in for that group too.
fn recovery_reminder(archive: &Artifact, previous: &[AgentMessage], latest: Option<GroupSpan>) -> AgentMessage {
    let mut seen = HashSet::new();
    let earlier_all: Vec<String> = previous.iter().flat_map(recovery_archive_paths).filter(|p| seen.insert(p.clone())).filter(|p| *p != archive.path).collect();
    let earlier = &earlier_all[earlier_all.len().saturating_sub(MAX_EARLIER_DUMPS)..];
    let earlier_line = if earlier.is_empty() { String::new() } else { format!("\nEarlier dumps (older first): {}", earlier.join(EARLIER_DUMPS_SEPARATOR)) };
    let latest_line = latest
        .map_or(String::new(), |g| format!(" The latest execution group (message indices {}-{}) is on lines {}-{}.", g.start, g.end - 1, g.start + 1, g.end));
    let text = format!(
        "<system-reminder>\nSome execution history was omitted or shortened. Do not repeat those calls: the originals are available at {} (sha256:{}). It is JSONL: line N+1 is message index N; an \"archivedMessage\" line names the file holding that message, so search its directory too. Read there only what is missing.{latest_line}{}\n</system-reminder>",
        archive.path, archive.sha256, earlier_line
    );
    let mut message = AgentMessage::sourced(Source::CompactExecutionRecovery, text.clone());
    // Node writes this row as `{ role, meta, content }`; the key order is part of what the budget measures.
    let row = serde_json::json!({ "role": "user", "meta": { "source": "compact-execution-recovery", "synthetic": true }, "content": text });
    message.stored = row.as_object().cloned().map(|row| std::sync::Arc::new(row.into()));
    message
}

fn archive_reference(archive: &Artifact, group: GroupSpan, offset: usize, what: &str, id: &str) -> String {
    format!(
        "[{what} archived without interpretation: {}; message index {} (line {}); toolCallId={id}.",
        archive.path,
        group.start + offset,
        group.start + offset + 1
    )
}

fn archived_tool_result(group: GroupSpan, archive: &Artifact, offset: usize, message: &AgentMessage) -> Content {
    let id = message.tool_call_id().unwrap_or_default();
    let reference = archive_reference(archive, group, offset, "Tool result body", id);
    Content::Text(format!("{reference} Outcome must be read from the original result if needed.]").into())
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
fn shrink_latest_group_to_fit(
    ctx: &TailContext<'_>,
    group: GroupSpan,
    mut candidate: Vec<AgentMessage>,
    archive: &Artifact,
    fits: impl Fn(&[AgentMessage]) -> bool,
) -> Option<Vec<AgentMessage>> {
    let mut oversized_tools: Vec<(usize, u64)> = candidate
        .iter()
        .enumerate()
        .filter(|(_, m)| m.role() == Role::Tool)
        .map(|(offset, m)| (offset, execution_tokens(ctx, std::slice::from_ref(m))))
        .filter(|(_, tokens)| *tokens >= ARCHIVE_THRESHOLD_TOKENS)
        .collect();
    // Largest results are archived first; equal sizes drop earlier calls before newer ones.
    oversized_tools.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    if !oversized_tools.is_empty() {
        // What stands in for each result, swapped with it as the probes go back and forth.
        let mut others: Vec<_> = oversized_tools
            .iter()
            .map(|&(offset, _)| (offset, archived_tool_result(group, archive, offset, &candidate[offset]), Some(CompactStub::ArchivedToolResult)))
            .collect();
        let mut archived = 0;
        let mut archive_prefix = |rows: &mut [AgentMessage], count: usize| {
            for (offset, content, stub) in &mut others[archived.min(count)..archived.max(count)] {
                std::mem::swap(&mut rows[*offset].message.content, content);
                std::mem::swap(&mut rows[*offset].compact_stub, stub);
            }
            archived = count;
        };
        let count = fitting_prefix(oversized_tools.len(), |count| {
            archive_prefix(&mut candidate, count);
            fits(&candidate)
        });
        archive_prefix(&mut candidate, count);
        if fits(&candidate) {
            return Some(candidate);
        }
    }
    // Level 2: strip opaque provider replay from assistant messages.
    for message in &mut candidate {
        if message.role() != Role::Tool {
            *message = without_replay(message);
        }
    }
    if fits(&candidate) {
        return Some(candidate);
    }
    // Level 3: archive oversized tool call arguments.
    for (offset, message) in candidate.iter_mut().enumerate() {
        if message.role() == Role::Tool {
            continue;
        }
        let mut archived_call_ids = Vec::new();
        for call in &mut message.message.tool_calls {
            if ctx.meter.text_tokens_of(&mixdog_js::json_stringify(&call.arguments)) >= ARCHIVE_THRESHOLD_TOKENS {
                let note = format!("{}]", archive_reference(archive, group, offset, "Tool call arguments", &call.id));
                call.arguments = serde_json::json!({ "archived": note });
                archived_call_ids.push(call.id.clone());
            }
        }
        if !archived_call_ids.is_empty() {
            message.compact_stub = Some(CompactStub::ArchivedToolArgs(archived_call_ids));
        }
    }
    fits(&candidate).then_some(candidate)
}

/// A user-role reference for a whole group: its calls, arguments, outcomes and the assistant's
/// own text sit on the archive's lines for these messages. A plain note, never a recovery reminder
/// (the next compaction must not carry it as one).
fn group_stand_in(group: GroupSpan, archive: &Artifact) -> AgentMessage {
    let mut message = AgentMessage::sourced(
        Source::CompactContext,
        format!(
            "<system-reminder>\nThe latest execution group ({} messages, message indices {}-{}) was archived without interpretation at {} (sha256:{}), lines {}-{}. Do not repeat those calls: read the originals there if needed.\n</system-reminder>",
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

/// The rows outside a tool-call group that a rebuild beside a summary keeps.
#[derive(Default)]
struct KeptRows {
    /// Kept wherever the tail starts: what the summary does not cover, and what nothing has read yet.
    always: HashSet<usize>,
    /// Notifications in the room for recent work, and the newest reply.
    recent: HashSet<usize>,
    /// The user's own messages.
    words: HashSet<usize>,
    /// What stands in place of a row that is not kept as it is.
    rewritten: HashMap<usize, AgentMessage>,
    /// A replay of limited length keeps only what follows the tail's start.
    anchored: bool,
}

struct Assemble<'a> {
    anchor: usize,
    preserve_conversation: bool,
    rows: &'a KeptRows,
}

/// Kept groups verbatim, user instructions, unanswered task notifications, plain assistant replies, and the conversation
/// the mode allows.
fn assemble_tail<'a>(view: &TranscriptView<'_>, kept: impl IntoIterator<Item = (usize, &'a KeptGroup)>, a: &Assemble<'_>) -> Vec<AgentMessage> {
    let raw = view.raw();
    let mut tail = Vec::new();
    let mut kept = kept.into_iter().peekable();
    if !a.preserve_conversation {
        let mut indices: Vec<usize> = a.rows.always.iter().copied().filter(|&i| i < raw.len()).collect();
        let min_index = if a.rows.anchored { a.anchor } else { 0 };
        indices.extend(a.rows.recent.iter().copied().filter(|&i| i >= min_index && i < raw.len()));
        indices.extend(a.rows.words.iter().copied().filter(|&i| i >= min_index && i < raw.len()));
        indices.extend(a.rows.rewritten.keys().copied().filter(|&i| i >= min_index && i < raw.len()));
        indices.sort_unstable();
        indices.dedup();
        let mut row_iter = indices.into_iter().peekable();
        loop {
            match (kept.peek().copied(), row_iter.peek().copied()) {
                (Some((start, group)), Some(row_idx)) if start <= row_idx => {
                    kept.next();
                    group.extend_into(view, &mut tail);
                    let end = group.end();
                    while row_iter.next_if(|&idx| idx < end).is_some() {}
                }
                (_, Some(row_idx)) => {
                    row_iter.next();
                    if let Some(rewritten) = a.rows.rewritten.get(&row_idx) {
                        tail.push(rewritten.clone());
                    } else {
                        tail.push(view.get(row_idx).into_owned());
                    }
                }
                (Some((_, group)), None) => {
                    kept.next();
                    group.extend_into(view, &mut tail);
                }
                (None, None) => break,
            }
        }
        return tail;
    }
    let mut i = 0;
    while let Some(m) = raw.get(i) {
        if let Some((_, group)) = kept.next_if(|(start, _)| *start == i) {
            group.extend_into(view, &mut tail);
            i = group.end();
            continue;
        }
        if m.role() == Role::Assistant && !is_protected_context_ack(m) {
            // Omitted execution stays in the archive; its conversational text
            // remains verbatim without replaying an orphaned call.
            if !m.tool_calls().is_empty() {
                let text = m.text();
                if !text.is_empty() {
                    let mut copy = AgentMessage::assistant(text, Vec::new());
                    copy.source = Some(Source::CompactExecutionText);
                    copy.message_id = m.message_id.clone();
                    tail.push(copy);
                }
            } else {
                tail.push(view.get(i).into_owned());
            }
            i += 1;
            continue;
        }
        let keep = is_actual_user_instruction(m) || is_compact_conversation_row(m) || a.rows.always.contains(&i);
        if keep {
            if let Some(rewritten) = a.rows.rewritten.get(&i) {
                tail.push(rewritten.clone());
            } else {
                tail.push(view.get(i).into_owned());
            }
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
    dump: Option<&Artifact>,
    zero_dump: bool,
    archive: &mut Option<Artifact>,
    recovery: &mut Vec<AgentMessage>,
) -> Result<(), String> {
    if archive.is_none() {
        let stored = match dump {
            Some(dump) => dump.clone(),
            None if zero_dump => ctx.archive.preview("").await.ok_or(ARCHIVE_FAILED)?,
            None => {
                let text = serialize_archive(ctx, transcript, None).await?;
                ctx.store(&text).await.ok_or(ARCHIVE_FAILED)?
            }
        };
        *recovery = vec![recovery_reminder(&stored, previous, None)];
        *archive = Some(stored);
    }
    Ok(())
}

/// The whole of `transcript` as the dump a recovery reminder names. Artifacts are content-addressed, so the
/// execution archive a pass writes of the same transcript is this file; `None` when it could not be stored.
pub(super) async fn transcript_dump(ctx: &TailContext<'_>, transcript: &[AgentMessage], on_row: Option<OnRow<'_>>) -> Option<Artifact> {
    let text = serialize_archive(ctx, transcript, on_row).await.ok()?;
    ctx.store(&text).await
}

pub async fn build_execution_tail(ctx: &TailContext<'_>, transcript: &[AgentMessage], options: &TailOptions) -> Result<TailOutput, String> {
    build_execution_tail_fitting(ctx, transcript, options, None, false, None).await
}

type ReplayFit<'a> = (&'a (dyn Fn(Vec<AgentMessage>) -> usize + Sync), usize);

/// Drops the oldest retained group, giving its cached tokens back to the budget.
fn drop_oldest_group(kept: &mut BTreeMap<usize, KeptGroup>, tokens: &mut u64) {
    let oldest = *kept.keys().next().expect("non-empty");
    let removed = kept.remove(&oldest).expect("present");
    *tokens = tokens.saturating_sub(removed.tokens());
}

/// Where the tail starts: the whole conversation when it is preserved, else the request of the earliest kept group or
/// latest request.
fn tail_anchor(messages: &[AgentMessage], first_kept: usize, latest: Option<usize>, preserve_conversation: bool) -> usize {
    if preserve_conversation {
        return 0;
    }
    let latest_kept = latest.unwrap_or(first_kept);
    request_start(messages, first_kept.min(latest_kept)).unwrap_or(0)
}

fn is_protected_group(transcript: &[AgentMessage], group: GroupSpan, is_latest: bool) -> bool {
    if is_latest {
        return true;
    }
    let calls = transcript[group.start].tool_calls();
    if calls.is_empty() {
        return false;
    }
    let tools = &transcript[group.start + 1..group.end];
    calls.iter().any(|call| !tools.iter().any(|m| m.tool_call_id() == Some(call.id.as_str())))
}

/// `dump` is the [`transcript_dump`] of this transcript where the pass has made one already.
pub(super) async fn build_execution_tail_fitting(
    ctx: &TailContext<'_>,
    transcript: &[AgentMessage],
    options: &TailOptions,
    dump: Option<&Artifact>,
    zero_dump: bool,
    replay_fit: Option<ReplayFit<'_>>,
) -> Result<TailOutput, String> {
    let room = |tokens| in_window(tokens, options.context_window, options.token_calibration);
    let view = TranscriptView::new(transcript, options.preserve_conversation);
    let uncovered = options.uncovered.unwrap_or(transcript.len()).min(transcript.len());
    let groups = execution_groups(transcript);
    let latest = latest_actual_user_instruction_index(transcript);
    let previous_recovery: Vec<AgentMessage> = transcript.iter().filter(|m| m.source == Some(Source::CompactExecutionRecovery)).cloned().collect();
    let active_request = request_start(transcript, transcript.len().saturating_sub(1)).unwrap_or(0);
    let mut books = Books {
        kept: BTreeMap::new(),
        tokens: 0,
        dump: dump.cloned(),
        archive: None,
        // One reminder at most: the newest, which replaces any earlier ones.
        recovery: previous_recovery.last().cloned().into_iter().collect(),
        rows: KeptRows::default(),
        observations: BackwardObservations::new(transcript.len(), active_request),
    };
    let source = TailSource { ctx, view: &view, transcript, previous_recovery: &previous_recovery, groups: &groups, zero_dump };
    let budget = if options.preserve_conversation {
        let budget = room(WITHOUT_SUMMARY_MAX_TOKENS);
        source.keep_whole_steps(budget, &mut books).await?;
        if replay_fit.is_none()
            && let Some(newest) = groups.last()
        {
            books.rows.always.extend((newest.end..transcript.len()).filter(|index| is_injected_skill_body(&transcript[*index])));
        }
        budget
    } else {
        let (newest, recent) = (room(NEWEST_STEP_MAX_TOKENS), room(options.sizes.recent_work));
        let words = replay_fit.is_none().then(|| room(options.sizes.user_words));
        source.keep_beside_summary(newest, recent, words, uncovered, &mut books).await?;
        newest + recent
    };
    let Books { mut kept, mut tokens, dump, mut archive, mut recovery, rows, .. } = books;
    if execution_tokens(ctx, &recovery) > budget {
        return Err("compact: tool-history budget cannot hold its recovery reference; original context preserved".into());
    }
    if !groups.is_empty() && kept.is_empty() {
        return Err("compact: latest execution group cannot fit the tool-history budget; original context preserved".into());
    }
    if let Some((measure_replay, limit)) = replay_fit
        && !groups.is_empty()
    {
        // The bytes of the replay that keeps the groups from message `from` on.
        let replay_bytes = |kept: &BTreeMap<usize, KeptGroup>, from: usize, recovery: &[AgentMessage]| -> usize {
            let kept = || kept.range(from..).map(|(start, group)| (*start, group));
            let first_kept = kept().next().map_or(transcript.len(), |(start, _)| start);
            let anchor = tail_anchor(transcript, first_kept, latest, options.preserve_conversation);
            let mut out = recovery.to_vec();
            out.extend(assemble_tail(&view, kept(), &Assemble { anchor, preserve_conversation: options.preserve_conversation, rows: &rows }));
            measure_replay(out)
        };
        let initial_bytes = replay_bytes(&kept, 0, &recovery);
        if initial_bytes > limit {
            let mut best = (initial_bytes, kept.clone(), recovery.clone(), tokens);
            ensure_archive(ctx, transcript, &previous_recovery, dump.as_ref(), zero_dump, &mut archive, &mut recovery).await?;
            let recovery_tokens = execution_tokens(ctx, &recovery);
            while kept.len() > 1 && tokens + recovery_tokens > budget {
                drop_oldest_group(&mut kept, &mut tokens);
            }
            let mut cand_bytes = replay_bytes(&kept, 0, &recovery);
            if cand_bytes < best.0 {
                best = (cand_bytes, kept.clone(), recovery.clone(), tokens);
            }
            if cand_bytes > limit && kept.len() > 1 {
                let keys: Vec<usize> = kept.keys().copied().collect();
                let drop_n = fitting_prefix(keys.len() - 1, |mid| replay_bytes(&kept, keys[mid], &recovery) <= limit);
                for key in &keys[..drop_n] {
                    if let Some(removed) = kept.remove(key) {
                        tokens = tokens.saturating_sub(removed.tokens());
                    }
                }
                cand_bytes = replay_bytes(&kept, 0, &recovery);
                if cand_bytes < best.0 {
                    best = (cand_bytes, kept.clone(), recovery.clone(), tokens);
                }
            }
            if cand_bytes > limit
                && let Some(&latest_group) = groups.last()
            {
                let current_latest =
                    kept.remove(&latest_group.start).map_or_else(|| view.slice_cow(latest_group).into_owned(), |entry| entry.materialize(&view));
                tokens = 0;
                let dump = archive.as_ref().expect("ensured");
                let fits_latest = |cand: &[AgentMessage], rec: &[AgentMessage]| -> bool {
                    let cand_tokens = execution_tokens(ctx, cand);
                    if cand_tokens + execution_tokens(ctx, rec) > budget {
                        return false;
                    }
                    let mut trial = BTreeMap::new();
                    trial.insert(latest_group.start, KeptGroup::Rewritten { end: latest_group.end, messages: cand.to_vec(), tokens: cand_tokens });
                    replay_bytes(&trial, 0, rec) <= limit
                };
                let mut found = shrink_latest_group_to_fit(ctx, latest_group, current_latest, dump, |cand| fits_latest(cand, &recovery));
                if found.is_none() {
                    let standin = vec![group_stand_in(latest_group, dump)];
                    if fits_latest(&standin, &recovery) {
                        found = Some(standin);
                    } else {
                        let named = vec![recovery_reminder(dump, &previous_recovery, Some(latest_group))];
                        if execution_tokens(ctx, &named) <= budget {
                            recovery = named;
                            let empty_fits = fits_latest(&[], &recovery);
                            if !empty_fits && !options.preserve_conversation && latest.is_some_and(|l| latest_group.end <= l) {
                                // Earlier completed turn's tool group is covered by the summary and archive;
                                // let anchor advance to the latest request / pending notifications.
                                found = None;
                            } else {
                                found = Some(Vec::new());
                            }
                        }
                    }
                }
                if let Some(shrunk) = found {
                    tokens = execution_tokens(ctx, &shrunk);
                    kept.insert(latest_group.start, KeptGroup::Rewritten { end: latest_group.end, messages: shrunk, tokens });
                }
                cand_bytes = replay_bytes(&kept, 0, &recovery);
            }
            // When nothing fits the replay limit, keep the smallest-byte tail so archiving a tiny exchange into a larger recovery reminder cannot understate failed room.
            if cand_bytes > limit && best.0 < cand_bytes {
                kept = best.1;
                recovery = best.2;
                tokens = best.3;
            }
        }
    }
    let first_kept = kept.keys().next().copied().unwrap_or(transcript.len());
    let anchor = tail_anchor(transcript, first_kept, latest, options.preserve_conversation);
    let retained_groups = kept.len();
    let omitted_groups = groups.len().saturating_sub(retained_groups);
    let assembly = Assemble { anchor, preserve_conversation: options.preserve_conversation, rows: &rows };
    let tail = assemble_tail(&view, kept.iter().map(|(start, group)| (*start, group)), &assembly);
    // Signed thinking the rewrite invalidates is dropped by the caller, against the request it sends.
    let tool_tokens = tokens + execution_tokens(ctx, &recovery);
    let mut out = recovery;
    out.extend(tail);
    Ok(TailOutput { messages: out, tool_tokens, tool_budget: budget, retained_groups, omitted_groups })
}

/// What a pass keeps so far.
struct Books {
    kept: BTreeMap<usize, KeptGroup>,
    /// What the kept groups take.
    tokens: u64,
    /// The archive of the whole transcript, once written; `archive` holds it once the reminder names it.
    dump: Option<Artifact>,
    archive: Option<Artifact>,
    recovery: Vec<AgentMessage>,
    rows: KeptRows,
    /// Suffix-only backward stale-observation tracker.
    observations: BackwardObservations,
}

struct TailSource<'a> {
    ctx: &'a TailContext<'a>,
    view: &'a TranscriptView<'a>,
    transcript: &'a [AgentMessage],
    previous_recovery: &'a [AgentMessage],
    groups: &'a [GroupSpan],
    zero_dump: bool,
}

impl TailSource<'_> {
    async fn ensure_archive(&self, books: &mut Books) -> Result<(), String> {
        ensure_archive(self.ctx, self.transcript, self.previous_recovery, books.dump.as_ref(), self.zero_dump, &mut books.archive, &mut books.recovery).await
    }

    /// Whether message `index` holds the instructions of a skill the newest step loaded.
    fn loaded_by_newest_step(&self, index: usize) -> bool {
        self.groups.last().is_some_and(|newest| index >= newest.end) && is_injected_skill_body(&self.transcript[index])
    }

    /// Where no summary stands in for older work: whole steps, newest first, while they fit.
    async fn keep_whole_steps(&self, budget: u64, books: &mut Books) -> Result<(), String> {
        for (rank, group) in self.groups.iter().rev().enumerate() {
            if !self.keep_whole(*group, rank == 0, budget, books).await? {
                break;
            }
        }
        // Adding the archive reference may displace an older retained group.
        let recovery_tokens = execution_tokens(self.ctx, &books.recovery);
        while !books.kept.is_empty() && books.tokens + recovery_tokens > budget {
            drop_oldest_group(&mut books.kept, &mut books.tokens);
        }
        // A displaced latest group is refit against the final reference.
        if let Some(latest) = self.groups.last()
            && books.kept.is_empty()
        {
            self.keep_whole(*latest, true, budget, books).await?;
        }
        Ok(())
    }

    /// Beside a summary: the newest step whole within `newest`; the steps and notifications before it quoted within `recent`,
    /// newest first; everything the summary does not cover (from `uncovered`) and what nothing has read yet, whatever it
    /// takes; and the user's own messages within `words`.
    async fn keep_beside_summary(&self, newest: u64, recent: u64, words: Option<u64>, uncovered: usize, books: &mut Books) -> Result<(), String> {
        let (ctx, raw) = (self.ctx, self.view.raw());
        // Named in every quote; the reminder names it only once something is cut or left out.
        if books.dump.is_none() {
            books.dump = if self.zero_dump { ctx.archive.preview("").await } else { transcript_dump(ctx, self.transcript, None).await };
        }
        let dump = books.dump.clone();
        let mut quoter = Quoter::new(raw, dump.as_ref().map_or("", |dump| &dump.sha256));
        let older = match self.groups.split_last() {
            Some((latest, older)) => {
                self.keep_whole(*latest, true, newest, books).await?;
                older
            }
            None => self.groups,
        };
        let written = last_written(raw);
        books.rows.anchored = words.is_none();
        // Notifications no reply has answered yet are what the turn works on: whole while they fit.
        let mut used: u64 = 0;
        for index in pending_task_notification_indexes(raw).into_iter().rev().filter(|index| *index < uncovered) {
            if !is_unread_notification(&raw[index], index, written) {
                if used.saturating_add(PER_MESSAGE_TOKENS) > recent {
                    continue;
                }
                let viewed = self.view.get(index);
                let cost = execution_tokens(ctx, std::slice::from_ref(&*viewed));
                if used + cost <= recent {
                    books.rows.always.insert(index);
                    used += cost;
                }
            }
        }
        // What the messages the summary does not cover take, those still ahead of the walk.
        let mut owed = least_tokens_from(ctx, self.view, self.groups, &mut quoter, uncovered);
        let mut left_out = false;
        let mut steps = older.iter().rev().peekable();
        let in_newest = self.groups.last().copied();
        let mut index = raw.len();
        while index > 0 {
            if left_out
                && index <= uncovered
                && used.saturating_add(owed).saturating_add(PER_MESSAGE_TOKENS) > recent
                && words.is_some()
                && written.is_some_and(|w| index <= w)
                && in_newest.is_none_or(|latest| index <= latest.start)
            {
                break;
            }
            index -= 1;
            let must = index >= uncovered;
            if let Some(latest) = in_newest.filter(|latest| (latest.start..latest.end).contains(&index)) {
                index = latest.start;
                continue;
            }
            if let Some(&&group) = steps.peek()
                && index < group.end
            {
                steps.next();
                index = group.start;
                if group.start < uncovered
                    && (left_out || used.saturating_add(owed).saturating_add((group.len() as u64).saturating_mul(PER_MESSAGE_TOKENS)) > recent)
                {
                    left_out = true;
                    continue;
                }
                let whole = self.with_superseded(group, false, books).await?;
                let (quoted, cost, changed) = {
                    let original = self.view.slice_cow(group);
                    let rows = whole.as_deref().unwrap_or(original.as_ref());
                    let quoted = quoter.step(rows, group.start);
                    let cost = execution_tokens(ctx, &quoted);
                    let changed = quoted.as_slice() != original.as_ref();
                    (quoted, cost, changed)
                };
                if group.start >= uncovered {
                    owed = owed.saturating_sub(cost);
                } else if left_out || used + owed + cost > recent {
                    left_out = true;
                    continue;
                }
                used += cost;
                if changed {
                    self.ensure_archive(books).await?;
                }
                books.tokens += cost;
                books.kept.insert(group.start, KeptGroup::Rewritten { end: group.end, messages: quoted, tokens: cost });
                continue;
            }
            let message = &raw[index];
            if books.rows.always.contains(&index) {
                continue;
            }
            if is_injected_skill_body(message) {
                // Stands outside every size, with the load that is kept; elsewhere, and where a replay of limited length has no
                // room to spare, a line asks for its reload.
                if words.is_some() && (must || self.loaded_by_newest_step(index)) {
                    books.rows.always.insert(index);
                }
            } else if is_actual_user_instruction(message) {
                if must {
                    books.rows.always.insert(index);
                } else if words.is_none() {
                    books.rows.words.insert(index);
                }
            } else if is_unread_notification(message, index, written) {
                books.rows.always.insert(index);
            } else if must || is_compact_conversation_row(message) {
                if !must && used.saturating_add(owed).saturating_add(PER_MESSAGE_TOKENS) > recent {
                    continue;
                }
                let (quoted, changed) = {
                    let viewed = self.view.get(index);
                    let mut quoted = quoter.notice(&viewed, index);
                    // No row is cut whose whole no archive holds.
                    let mut changed = quoted != *viewed;
                    if dump.is_none() && changed {
                        if !must {
                            continue;
                        }
                        quoted = viewed.into_owned();
                        changed = false;
                    }
                    (quoted, changed)
                };
                let cost = execution_tokens(ctx, std::slice::from_ref(&quoted));
                if must {
                    owed = owed.saturating_sub(cost);
                    books.rows.always.insert(index);
                } else if used + owed + cost > recent {
                    continue;
                } else {
                    books.rows.recent.insert(index);
                }
                used += cost;
                if changed {
                    self.ensure_archive(books).await?;
                    books.rows.rewritten.insert(index, quoted);
                }
            } else if Some(index) == written && is_plain_assistant_reply(message) {
                // What the user's next message answers.
                let (cost, maybe_quoted) = {
                    let viewed = self.view.get(index);
                    let cost = execution_tokens(ctx, std::slice::from_ref(&*viewed));
                    if cost > recent / 4 {
                        if dump.is_none() {
                            continue;
                        }
                        let quoted = quoter.notice(&viewed, index);
                        let qcost = execution_tokens(ctx, std::slice::from_ref(&quoted));
                        (qcost, Some(quoted))
                    } else {
                        (cost, None)
                    }
                };
                if let Some(quoted) = maybe_quoted {
                    self.ensure_archive(books).await?;
                    books.rows.rewritten.insert(index, quoted);
                }
                used += cost;
                books.rows.recent.insert(index);
            }
        }
        let mut shortened = left_out;
        if let Some(room) = words {
            let room = if dump.is_some() { room } else { u64::MAX };
            shortened |= Words { ctx, messages: raw, groups: self.groups, quoter: &quoter, uncovered, room }.keep(&mut books.rows, &mut books.kept);
        }
        if shortened {
            self.ensure_archive(books).await?;
        }
        Ok(())
    }

    /// `group` with each observation a later one of the same page or window replaced reduced to its outcome and a reference
    /// to the archived original; `None` where it holds none.
    async fn with_superseded(&self, group: GroupSpan, is_latest: bool, books: &mut Books) -> Result<Option<Vec<AgentMessage>>, String> {
        let protected = is_protected_group(self.transcript, group, is_latest);
        let stale = books.observations.evaluate_group(group.start, group.end, protected, |index| Cow::Borrowed(&self.transcript[index]));
        if stale.is_empty() {
            return Ok(None);
        }
        self.ensure_archive(books).await?;
        let dump = books.archive.as_ref().expect("ensured");
        let original = self.view.slice_cow(group);
        let rows = original.iter().enumerate().map(|(offset, message)| match stale.get(&(group.start + offset)) {
            Some(found) => {
                let origin = format!("The original is archived at {} (message index {}).", dump.path, group.start + offset);
                supersede_observation(message, found, &origin)
            }
            None => message.clone(),
        });
        Ok(Some(rows.collect()))
    }

    /// Retains `group` whole if it fits `budget`; the newest one sheds evidence in levels where it does not.
    async fn keep_whole(&self, group: GroupSpan, newest: bool, budget: u64, books: &mut Books) -> Result<bool, String> {
        let ctx = self.ctx;
        let observed = self.with_superseded(group, newest, books).await?;
        let current_tokens = match &observed {
            Some(rewritten) => execution_tokens(ctx, rewritten),
            None => execution_tokens(ctx, self.view.slice_cow(group).as_ref()),
        };
        let recovery_tokens = execution_tokens(ctx, &books.recovery);
        if books.tokens + current_tokens + recovery_tokens <= budget {
            books.tokens += current_tokens;
            let entry = match observed {
                Some(rewritten) => KeptGroup::Rewritten { end: group.end, messages: rewritten, tokens: current_tokens },
                None => KeptGroup::Original { span: group, tokens: current_tokens },
            };
            books.kept.insert(group.start, entry);
            return Ok(true);
        }
        self.ensure_archive(books).await?;
        let dump = books.archive.as_ref().expect("ensured");
        if !newest {
            // Older groups that do not fit verbatim stay in the summary and archive rather than
            // entering the tail as hollow stubs that invite re-reading.
            return Ok(false);
        }
        let recovery_tokens = execution_tokens(ctx, &books.recovery);
        let base_tokens = books.tokens;
        let fits_recovery = |selected: &[AgentMessage]| base_tokens + execution_tokens(ctx, selected) + recovery_tokens <= budget;
        let candidate = observed.unwrap_or_else(|| self.view.slice_cow(group).into_owned());
        let mut found = shrink_latest_group_to_fit(ctx, group, candidate, dump, fits_recovery);
        // Nothing shed kept a wide newest group in budget: one reference to its archived line range
        // replaces it (the archive is already written), so a retry is not the same failure again.
        if found.is_none() {
            let standin = vec![group_stand_in(group, dump)];
            if fits_recovery(&standin) {
                found = Some(standin);
            } else {
                // Two notices exceed the budget: the recovery reminder names the group's lines itself.
                let named = vec![recovery_reminder(dump, self.previous_recovery, Some(group))];
                if base_tokens + execution_tokens(ctx, &named) <= budget {
                    books.recovery = named;
                    found = Some(Vec::new());
                }
            }
        }
        let Some(shrunk) = found else { return Ok(false) };
        let shrunk_tokens = execution_tokens(ctx, &shrunk);
        books.tokens += shrunk_tokens;
        books.kept.insert(group.start, KeptGroup::Rewritten { end: group.end, messages: shrunk, tokens: shrunk_tokens });
        Ok(true)
    }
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

    #[test]
    fn shrinking_backtracks_without_leaving_a_stale_stub() {
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let ctx = TailContext { meter: &meter, rows: &RawRows, archive: &MemoryArchive, redactor: &NoRedaction, preview: false };
        let archive = Artifact { display_path: "a".into(), path: "a".into(), lines: 6, sha256: "digest".into() };
        let group = GroupSpan { start: 0, end: 6 };
        let original: Vec<_> = (0..6).map(|i| AgentMessage::tool_text(i.to_string(), "z".repeat(4000), ToolKind::Normal)).collect();
        let enough = |rows: &[AgentMessage]| rows.iter().filter(|row| row.compact_stub.is_some()).count() >= 2;
        let rows = shrink_latest_group_to_fit(&ctx, group, original.clone(), &archive, enough).unwrap();
        assert!(rows[..2].iter().all(|row| row.compact_stub == Some(CompactStub::ArchivedToolResult)));
        assert_eq!(&rows[2..], &original[2..]);
    }

    /// Defect caught: a transcript with nothing to redact is archived row by row, and what it wrote or told of a row
    /// differed from the pass that redacts the whole of it.
    #[tokio::test]
    async fn an_archive_with_nothing_to_redact_is_the_one_a_redactor_that_changes_nothing_writes() {
        struct Noop;
        impl Redactor for Noop {
            fn redact(&self, rows: Vec<JsonValue>) -> Vec<JsonValue> {
                rows
            }
            fn is_noop(&self) -> bool {
                true
            }
        }
        struct WithIds;
        impl MessageRows for WithIds {
            fn row(&self, message: &AgentMessage) -> JsonValue {
                let meta = serde_json::json!({ "transcript": { "messageId": "msg-1" } });
                serde_json::json!({ "content": message.text(), "meta": if message.role() == Role::User { meta } else { JsonValue::Null } })
            }
        }
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let transcript =
            [AgentMessage::user("with an id"), AgentMessage::assistant("without", Vec::new()), AgentMessage::user("x".repeat(ARCHIVE_BLOB_MIN_BYTES))];
        let mut written = Vec::new();
        for redactor in [&NoRedaction as &dyn Redactor, &Noop] {
            let ctx = TailContext { meter: &meter, rows: &WithIds, archive: &MemoryArchive, redactor, preview: false };
            let mut told = Vec::new();
            let mut on_row = |index: usize, _: &AgentMessage, json: &str| told.push((index, json.to_owned()));
            let text = serialize_archive(&ctx, &transcript, Some(&mut on_row)).await.unwrap();
            let rows: Vec<_> = transcript.iter().map(|m| mixdog_js::json_stringify(&WithIds.model_row(m))).enumerate().collect();
            assert_eq!(told, rows);
            written.push(text);
        }
        assert_eq!(written[0], written[1]);
        assert!(!written[0].contains("msg-1"), "{}", written[0]);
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
        let dumped = serialize_archive(&ctx, &transcript, None).await.expect("archive serialized");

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
        let err = serialize_archive(&fail_ctx, &transcript, None).await.unwrap_err();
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
        let mut g1_call = call("c1");
        g1_call.message.content = Content::Text("old-text ".repeat(800).into());
        let g1_tool = AgentMessage::tool_text("c1", "old-body", ToolKind::Normal);
        // Group 2 (kept verbatim via GroupSpan / KeptGroup::Original)
        let g2_tool = AgentMessage::tool_text("c2", "kept-verbatim", ToolKind::Normal);
        // Group 3 (latest, rewritten via KeptGroup::Rewritten: oversized tool result archived to stub)
        let g3_tool = AgentMessage::tool_text("c3", "huge-latest ".repeat(1_600), ToolKind::Normal);
        let transcript = vec![
            AgentMessage::user("initial request"),
            g1_call,
            g1_tool,
            call("c2"),
            g2_tool,
            call("c3"),
            g3_tool,
            AgentMessage::assistant("final plain reply", Vec::new()),
        ];

        // Context window 8_000: group 3 shrinks to a stub, group 2 is short enough to stay as it is, group 1 is omitted.
        let options = TailOptions { context_window: 8_000, preserve_conversation: false, ..Default::default() };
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
    async fn zero_dump_preview_and_short_circuit_tail_match_exact_selection_and_budget() {
        use sha2::{Digest, Sha256};
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct UniformArchive {
            non_empty_previews: AtomicUsize,
        }
        #[async_trait]
        impl ArtifactStore for UniformArchive {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.preview(content).await
            }
            async fn preview(&self, content: &str) -> Option<Artifact> {
                if !content.is_empty() {
                    self.non_empty_previews.fetch_add(1, Ordering::Relaxed);
                }
                let hash = format!("{:x}", Sha256::digest(content.as_bytes()));
                let path = format!("C:/tmp/tool-results/{hash}.txt");
                Some(Artifact { display_path: path.clone(), path, lines: content.lines().count().max(1), sha256: hash })
            }
            fn is_uniform_content_addressed(&self) -> bool {
                true
            }
        }

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let uniform = UniformArchive { non_empty_previews: AtomicUsize::new(0) };

        let mut transcript = vec![AgentMessage::user("root goal")];
        for i in 0..16 {
            let cid = format!("c{i}");
            let target = if i % 2 == 0 { "src/hot.rs" } else { "src/other.rs" };
            transcript.push(AgentMessage::assistant(
                format!("step {i}"),
                vec![ToolCall { id: cid.clone(), name: "read".into(), arguments: serde_json::json!({"file_path": target}), native_type: None }],
            ));
            transcript.push(AgentMessage::tool_text(cid, format!("line content for step {i} ").repeat(120), ToolKind::Normal));
        }
        transcript.push(AgentMessage::assistant("ready for next step", Vec::new()));
        transcript.push(AgentMessage::user("continue"));

        let options = TailOptions { context_window: 16_000, preserve_conversation: false, ..Default::default() };
        let exact_ctx = TailContext { meter: &meter, rows: &RawRows, archive: &uniform, redactor: &NoRedaction, preview: true };
        let zero_dump_out = build_execution_tail_fitting(&exact_ctx, &transcript, &options, None, true, None).await.expect("zero-dump preview");
        assert_eq!(uniform.non_empty_previews.load(Ordering::Relaxed), 0, "zero-dump preview must not serialize full transcript");

        let exact_out = build_execution_tail_fitting(&exact_ctx, &transcript, &options, None, false, None).await.expect("exact preview");
        assert!(uniform.non_empty_previews.load(Ordering::Relaxed) >= 1, "exact preview serializes full transcript");

        assert_eq!(zero_dump_out.retained_groups, exact_out.retained_groups);
        assert_eq!(zero_dump_out.omitted_groups, exact_out.omitted_groups);
        assert_eq!(zero_dump_out.tool_budget, exact_out.tool_budget);
        assert_eq!(zero_dump_out.tool_tokens, exact_out.tool_tokens);
        assert_eq!(zero_dump_out.messages.len(), exact_out.messages.len());
    }
}
