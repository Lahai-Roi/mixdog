//! Zero-copy transcript sanitization and virtual live-source indexing for compaction.
//!
//! Replaces eager full-history clones in `sanitized` and `split_fresh_source` with a single
//! linear structural scan over the input slice plus on-demand per-message materialization.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

use mixdog_core_api::domain::provider::{Content, Role};
use serde_json::Value as JsonValue;

use super::file_restore::tracked_args_differ;
use super::fresh::{FreshContext, active_turn_continuation_message, reconcile_dedup_stubs};
use super::messages::{is_plain_assistant_reply, is_protected_context_ack, reference_files_manifest};
use super::redact::{redact_arguments, redact_message_tool_calls_cow, redact_tool_call_secrets_in_place};
use crate::effort::EffortSnapshot;
use crate::message::{AgentMessage, Source};
use crate::message_row::role_name;
use crate::project::{is_actual_user_instruction, is_injected_skill_body, is_protected_context_user, is_summary_message, strip_runtime_user_context};
use crate::repair::sanitize_tool_pairs;

fn check_clean_call_id<'a>(messages: &'a [AgentMessage], id: &'a str, placed: &mut HashSet<&'a str>, next: &mut usize) -> bool {
    if id.is_empty() || !placed.insert(id) {
        return true;
    }
    let Some(res) = messages.get(*next) else {
        return false;
    };
    if res.role() != Role::Tool || res.tool_call_id() != Some(id) {
        return false;
    }
    if let Content::Text(text) = &res.message.content
        && text.starts_with("[duplicate-of tool_use_id=")
    {
        return false;
    }
    *next += 1;
    true
}

/// Checks whether `reconcile_dedup_stubs(sanitize_tool_pairs(messages))` is a byte-exact no-op.
fn is_sanitized_clean(messages: &[AgentMessage]) -> bool {
    let mut placed: HashSet<&str> = HashSet::new();
    let mut i = 0;
    while i < messages.len() {
        let m = &messages[i];
        if m.role() == Role::Tool {
            return false;
        }
        if m.role() != Role::Assistant {
            i += 1;
            continue;
        }
        let mut next = i + 1;
        for call in &m.message.tool_calls {
            if !check_clean_call_id(messages, call.id.as_str(), &mut placed, &mut next) {
                return false;
            }
        }
        if let Some(blocks) = m.message.assistant_blocks.as_ref().and_then(JsonValue::as_array) {
            for block in blocks {
                if block.get("type").and_then(JsonValue::as_str) == Some("tool_use")
                    && let Some(id) = block.get("id").and_then(JsonValue::as_str)
                    && !check_clean_call_id(messages, id, &mut placed, &mut next)
                {
                    return false;
                }
            }
        }
        i = next;
    }
    true
}

/// Zero-copy `sanitized`: borrows `messages` when tool pairs and dedup stubs are already clean,
/// falling back to the full repair path otherwise.
pub(super) fn sanitized_cow(messages: &[AgentMessage]) -> Cow<'_, [AgentMessage]> {
    if is_sanitized_clean(messages) {
        Cow::Borrowed(messages)
    } else {
        Cow::Owned(reconcile_dedup_stubs(sanitize_tool_pairs(messages)))
    }
}

pub(super) fn has_runtime_user_context(message: &AgentMessage) -> bool {
    message.role() == Role::User
        && message.stored.as_ref().and_then(|row| row.get("meta")).and_then(|meta| meta.get("runtimeUserContext")).is_some()
}

pub(super) fn strip_runtime_user_context_cow(message: &AgentMessage) -> Cow<'_, AgentMessage> {
    if has_runtime_user_context(message) { Cow::Owned(strip_runtime_user_context(message)) } else { Cow::Borrowed(message) }
}

fn push_run(runs: &mut Vec<Range<usize>>, idx: usize) {
    if let Some(last) = runs.last_mut()
        && last.end == idx
    {
        last.end = idx + 1;
    } else {
        runs.push(idx..idx + 1);
    }
}

fn is_recovery(m: &AgentMessage) -> bool {
    matches!(m.source, Some(Source::CompactExecutionRecovery | Source::CompactFileRestore))
}

fn skill_window_span(m: &AgentMessage) -> Option<usize> {
    m.stored.as_ref()?.get("meta")?.get("span")?.as_u64().and_then(|s| usize::try_from(s).ok())
}

fn starts_with_skill_tag(content: &Content) -> bool {
    match content {
        Content::Text(text) => mixdog_js::js_trim_start(text).starts_with("<skill>"),
        Content::Parts(parts) => {
            let mut buf = String::new();
            for part in parts {
                if let mixdog_core_api::domain::provider::ContentPart::Text(text, _) = part {
                    let s = if buf.is_empty() { mixdog_js::js_trim_start(text) } else { text.as_str() };
                    buf.push_str(s);
                    if buf.len() >= "<skill>".len() {
                        return buf.starts_with("<skill>");
                    }
                }
            }
            buf.starts_with("<skill>")
        }
    }
}

fn message_has_skill_hint(m: &AgentMessage) -> bool {
    matches!(
        m.source,
        Some(Source::Skill | Source::CompactSkillReload | Source::CompactSkillRestore | Source::CompactSkillWindow | Source::SkillUpdateNotice)
    ) || (m.role() == Role::User
        && (is_injected_skill_body(m)
            || starts_with_skill_tag(&m.message.content)
            || (has_runtime_user_context(m) && starts_with_skill_tag(&strip_runtime_user_context(m).message.content))))
        || m.tool_calls().iter().any(|c| matches!(c.name.as_str(), "Skill" | "skill_view"))
}

/// Compact structural index over a sanitized `base` transcript.
/// Holds only O(1) prefix/metadata and contiguous index runs (typically 1 range).
pub(super) struct SourceIndex {
    pub(super) protected_prefix: Vec<AgentMessage>,
    pub(super) previous_summary_base_idx: Option<usize>,
    pub(super) previous_ack_base_idx: Option<usize>,
    pub(super) previous_file_restore_base_idx: Option<usize>,
    pub(super) live_runs: Vec<Range<usize>>,
    pub(super) live_len: usize,
    pub(super) latest_user_live_idx: Option<usize>,
    pub(super) skill_window_start: usize,
    pub(super) previous_recovery_live_indices: Vec<usize>,
    pub(super) total_groups: usize,
    pub(super) role_counts: Vec<(&'static str, usize)>,
    pub(super) last_effort: Option<EffortSnapshot>,
    pub(super) has_any_skills_hint: bool,
}

impl SourceIndex {
    pub(super) fn build(base: &[AgentMessage]) -> Self {

        let mut protected_prefix = Vec::new();
        let mut recovery_prefix_runs: Vec<Range<usize>> = Vec::new();
        let mut conv_tail_runs: Vec<Range<usize>> = Vec::new();
        let mut prefix_mode = true;
        let mut previous_was_protected = false;
        let mut last_effort_base_idx: Option<usize> = None;

        for (idx, m) in base.iter().enumerate() {
            if m.effort.is_some() {
                last_effort_base_idx = Some(idx);
            }
            if m.role() == Role::System {
                if is_recovery(m) {
                    push_run(&mut recovery_prefix_runs, idx);
                } else {
                    protected_prefix.push(m.clone());
                }
                previous_was_protected = false;
                continue;
            }
            if prefix_mode && is_protected_context_user(m) {
                if is_recovery(m) {
                    push_run(&mut recovery_prefix_runs, idx);
                } else {
                    protected_prefix.push(m.clone());
                }
                previous_was_protected = true;
                continue;
            }
            if prefix_mode
                && let Some(manifest) = reference_files_manifest(m)
            {
                if is_recovery(&manifest) {
                    push_run(&mut recovery_prefix_runs, idx);
                } else {
                    protected_prefix.push(manifest);
                }
                previous_was_protected = true;
                continue;
            }
            if prefix_mode && previous_was_protected && is_protected_context_ack(m) {
                if is_recovery(m) {
                    push_run(&mut recovery_prefix_runs, idx);
                } else {
                    protected_prefix.push(m.clone());
                }
                previous_was_protected = false;
                continue;
            }
            prefix_mode = false;
            previous_was_protected = false;
            push_run(&mut conv_tail_runs, idx);
        }
        redact_tool_call_secrets_in_place(&mut protected_prefix);

        let mut conv_runs = recovery_prefix_runs;
        for run in conv_tail_runs {
            if let Some(last) = conv_runs.last_mut()
                && last.end == run.start
            {
                last.end = run.end;
            } else {
                conv_runs.push(run);
            }
        }

        // Single pass over `conversation` to extract summary/ack/file-restore, skill window, and latest user.
        let mut previous_summary_base_idx = None;
        let mut previous_ack_base_idx = None;
        let mut previous_file_restore_base_idx = None;
        let mut prev_was_summary = false;
        let mut latest_user_conv_pos: Option<usize> = None;
        let mut non_window_non_summary_count = 0usize;
        let mut skill_window_start = 0usize;
        let mut conv_pos = 0usize;

        for run in &conv_runs {
            for base_idx in run.clone() {
                let m = &base[base_idx];
                if prev_was_summary {
                    previous_ack_base_idx = is_protected_context_ack(m).then_some(base_idx);
                    prev_was_summary = false;
                }
                if m.source == Some(Source::CompactFileRestore) {
                    previous_file_restore_base_idx = Some(base_idx);
                }
                let is_sum = is_summary_message(m);
                if is_sum {
                    previous_summary_base_idx = Some(base_idx);
                    previous_ack_base_idx = None;
                    prev_was_summary = true;
                }
                if m.source == Some(Source::CompactSkillWindow) {
                    skill_window_start = skill_window_span(m).map_or(0, |span| non_window_non_summary_count.saturating_add(span));
                } else if !is_sum {
                    non_window_non_summary_count += 1;
                }
                if is_actual_user_instruction(m) {
                    latest_user_conv_pos = Some(conv_pos);
                }
                conv_pos += 1;
            }
        }

        // Build `live_runs` and structural counts in one pass over `conv_runs`.
        let mut live_runs: Vec<Range<usize>> = Vec::with_capacity(conv_runs.len());
        let mut live_len = 0usize;
        let mut latest_user_live_idx = None;
        let mut previous_recovery_live_indices = Vec::new();
        let mut total_groups = 0usize;
        let mut role_counts: Vec<(&'static str, usize)> = Vec::with_capacity(4);
        let mut has_any_skills_hint = false;

        let mut pos = 0usize;
        for run in &conv_runs {
            for base_idx in run.clone() {
                let m = &base[base_idx];
                let is_latest = Some(pos) == latest_user_conv_pos;
                let stripped_is_summary = !is_latest && has_runtime_user_context(m) && is_summary_message(&strip_runtime_user_context(m));
                let excluded = is_summary_message(m)
                    || stripped_is_summary
                    || matches!(m.source, Some(Source::CompactSkillWindow | Source::CompactFileRestore));
                if !excluded {
                    let live_idx = live_len;
                    push_run(&mut live_runs, base_idx);
                    if is_latest {
                        latest_user_live_idx = Some(live_idx);
                    } else if has_runtime_user_context(m)
                        && latest_user_conv_pos.is_none_or(|latest| pos > latest)
                        && is_actual_user_instruction(&strip_runtime_user_context(m))
                    {
                        latest_user_live_idx = Some(live_idx);
                    }
                    if m.source == Some(Source::CompactExecutionRecovery) {
                        previous_recovery_live_indices.push(live_idx);
                    }
                    if m.role() == Role::Assistant && !m.tool_calls().is_empty() {
                        total_groups += 1;
                    }
                    let role = role_name(m.role());
                    match role_counts.iter_mut().find(|(r, _)| *r == role) {
                        Some((_, n)) => *n += 1,
                        None => role_counts.push((role, 1)),
                    }
                    if !has_any_skills_hint && message_has_skill_hint(m) {
                        has_any_skills_hint = true;
                    }
                    live_len += 1;
                }
                pos += 1;
            }
        }

        Self {
            protected_prefix,
            previous_summary_base_idx,
            previous_ack_base_idx,
            previous_file_restore_base_idx,
            live_runs,
            live_len,
            latest_user_live_idx,
            skill_window_start,
            previous_recovery_live_indices,
            total_groups,
            role_counts,
            last_effort: last_effort_base_idx.and_then(|idx| base[idx].effort.clone()),
            has_any_skills_hint,
        }
    }

    pub(super) fn base_idx(&self, live_idx: usize) -> usize {
        if self.live_runs.len() == 1 {
            return self.live_runs[0].start + live_idx;
        }
        let mut remaining = live_idx;
        for run in &self.live_runs {
            let len = run.end - run.start;
            if remaining < len {
                return run.start + remaining;
            }
            remaining -= len;
        }
        panic!("live_idx {live_idx} out of bounds (live_len={})", self.live_len);
    }

    pub(super) fn role_counts_string(&self) -> String {
        if self.role_counts.is_empty() {
            return "none".to_owned();
        }
        self.role_counts.iter().map(|(r, n)| format!("{r}:{n}")).collect::<Vec<_>>().join(", ")
    }
}

/// Borrowed view over the virtual `live` conversation derived from `base` + `SourceIndex`.
pub(super) struct LiveView<'a> {
    pub(super) base: &'a [AgentMessage],
    pub(super) index: &'a SourceIndex,
    pub(super) latest_override: Option<AgentMessage>,
}

impl<'a> LiveView<'a> {
    pub(super) fn new(base: &'a [AgentMessage], index: &'a SourceIndex) -> Self {
        Self { base, index, latest_override: None }
    }

    pub(super) fn len(&self) -> usize {
        self.index.live_len
    }

    pub(super) fn is_empty(&self) -> bool {
        self.index.live_len == 0
    }

    pub(super) fn raw(&self, live_idx: usize) -> &AgentMessage {
        if Some(live_idx) == self.index.latest_user_live_idx
            && let Some(override_msg) = &self.latest_override
        {
            return override_msg;
        }
        &self.base[self.index.base_idx(live_idx)]
    }

    pub(super) fn raw_borrowed(&self, live_idx: usize) -> &'a AgentMessage {
        &self.base[self.index.base_idx(live_idx)]
    }

    pub(super) fn previous_summary(&self) -> Option<&'a AgentMessage> {
        self.index.previous_summary_base_idx.map(|i| &self.base[i])
    }

    pub(super) fn previous_ack(&self) -> Option<&'a AgentMessage> {
        self.index.previous_ack_base_idx.map(|i| &self.base[i])
    }

    pub(super) fn previous_file_restore(&self) -> Option<&'a AgentMessage> {
        self.index.previous_file_restore_base_idx.map(|i| &self.base[i])
    }

    pub(super) fn iter_raw(&self) -> impl Iterator<Item = (usize, &AgentMessage)> {
        let mut live_idx = 0usize;
        self.index.live_runs.iter().flat_map(|run| run.clone()).map(move |base_idx| {
            let idx = live_idx;
            live_idx += 1;
            let msg = if Some(idx) == self.index.latest_user_live_idx
                && let Some(override_msg) = &self.latest_override
            {
                override_msg
            } else {
                &self.base[base_idx]
            };
            (idx, msg)
        })
    }

    /// Materializes `live[live_idx]` with tool-call secret redaction, runtime-context stripping,
    /// and older-message attachment referencing. Borrows unchanged messages without cloning.
    pub(super) async fn materialize_one(&self, ctx: &FreshContext<'_>, live_idx: usize) -> Cow<'_, AgentMessage> {
        if Some(live_idx) == self.index.latest_user_live_idx {
            if let Some(override_msg) = &self.latest_override {
                return Cow::Borrowed(override_msg);
            }
            return redact_message_tool_calls_cow(self.raw_borrowed(live_idx));
        }
        let msg = self.raw_borrowed(live_idx);
        let redacted = redact_message_tool_calls_cow(msg);
        let stripped = match &redacted {
            Cow::Borrowed(m) => strip_runtime_user_context_cow(m),
            Cow::Owned(m) => {
                if has_runtime_user_context(m) {
                    Cow::Owned(strip_runtime_user_context(m))
                } else {
                    redacted
                }
            }
        };
        if ctx.attachments.has_referencable_media(&stripped) || ctx.attachments.attachment_tokens(&stripped) > 0 {
            Cow::Owned(ctx.attachments.reference_media(&stripped).await)
        } else {
            stripped
        }
    }

    /// Same as [`Self::materialize_one`], additionally recording any tracked-tool argument redaction
    /// so `FileRestoreState::extract_live` never re-runs `redact_arguments`.
    pub(super) async fn materialize_one_recording_tracked(
        &self,
        ctx: &FreshContext<'_>,
        live_idx: usize,
        tracked: &mut HashMap<(usize, usize), JsonValue>,
    ) -> Cow<'_, AgentMessage> {
        if Some(live_idx) == self.index.latest_user_live_idx {
            if let Some(override_msg) = &self.latest_override {
                return Cow::Borrowed(override_msg);
            }
            return redact_with_tracked(self.raw_borrowed(live_idx), live_idx, tracked);
        }
        let msg = self.raw_borrowed(live_idx);
        let redacted = redact_with_tracked(msg, live_idx, tracked);
        let stripped = match &redacted {
            Cow::Borrowed(m) => strip_runtime_user_context_cow(m),
            Cow::Owned(m) => {
                if has_runtime_user_context(m) {
                    Cow::Owned(strip_runtime_user_context(m))
                } else {
                    redacted
                }
            }
        };
        if ctx.attachments.has_referencable_media(&stripped) || ctx.attachments.attachment_tokens(&stripped) > 0 {
            Cow::Owned(ctx.attachments.reference_media(&stripped).await)
        } else {
            stripped
        }
    }

    pub(super) async fn materialize_all(&self, ctx: &FreshContext<'_>) -> Vec<AgentMessage> {
        let mut out = Vec::with_capacity(self.len());
        for idx in 0..self.len() {
            out.push(self.materialize_one(ctx, idx).await.into_owned());
        }
        out
    }

    /// Equivalent to `pending_task_notification_indexes(&live)`, walking backwards from the end.
    pub(super) fn pending_task_notification_indices(&self) -> Vec<usize> {
        let mut pending = Vec::new();
        for idx in (0..self.len()).rev() {
            let m = self.raw(idx);
            if is_plain_assistant_reply(m) {
                break;
            }
            if m.role() == Role::User && m.source == Some(Source::TaskNotification) {
                pending.push(idx);
            }
        }
        pending.reverse();
        pending
    }

    /// Equivalent to `request_start(&live, index)`, walking backwards from `index`.
    pub(super) fn request_start(&self, index: usize) -> Option<usize> {
        if self.is_empty() {
            return None;
        }
        let end = (index + 1).min(self.len());
        let mut fallback = None;
        for idx in (0..end).rev() {
            let m = self.raw(idx);
            let actual = if Some(idx) != self.index.latest_user_live_idx && has_runtime_user_context(m) {
                is_actual_user_instruction(&strip_runtime_user_context(m))
            } else {
                is_actual_user_instruction(m)
            };
            if actual {
                if m.source != Some(Source::Steering) {
                    return Some(idx);
                }
                if fallback.is_none() {
                    fallback = Some(idx);
                }
            }
        }
        fallback
    }

    /// Equivalent to `active_turn_continuation(&live, relaxed)`.
    pub(super) fn active_turn_continuation(&self, pending: &[usize], relaxed: bool) -> Option<AgentMessage> {
        let input = self.index.latest_user_live_idx.max(pending.last().copied())?;
        let existing = |m: &AgentMessage| {
            m.role() == Role::User
                && (m.source == Some(Source::ActiveTurnContinuation)
                    || matches!(&m.message.content, Content::Text(t) if t.contains(crate::project::ACTIVE_TURN_CONTINUATION_ANCHOR)))
        };
        let activity = |m: &AgentMessage| m.role() == Role::Tool || (m.role() == Role::Assistant && !is_protected_context_ack(m));
        let mut any = false;
        for idx in (input + 1)..self.len() {
            let m = self.raw(idx);
            if existing(m) || activity(m) {
                any = true;
                break;
            }
        }
        any.then(|| active_turn_continuation_message(relaxed))
    }
}

fn redact_with_tracked<'a>(
    message: &'a AgentMessage,
    live_idx: usize,
    tracked: &mut HashMap<(usize, usize), JsonValue>,
) -> Cow<'a, AgentMessage> {
    let calls = &message.message.tool_calls;
    if calls.is_empty() {
        return Cow::Borrowed(message);
    }
    let mut owned: Option<AgentMessage> = None;
    for (call_idx, call) in calls.iter().enumerate() {
        if let Some(redacted) = redact_arguments(&call.arguments) {
            if tracked_args_differ(call.name.as_str(), &call.arguments, &redacted) {
                tracked.insert((live_idx, call_idx), redacted.clone());
            }
            let msg = owned.get_or_insert_with(|| message.clone());
            msg.message.tool_calls[call_idx].arguments = redacted;
        }
    }
    match owned {
        Some(msg) => Cow::Owned(msg),
        None => Cow::Borrowed(message),
    }
}

#[cfg(test)]
mod tests {
    use mixdog_core_api::domain::provider::{ContentPart, ToolCall};
    use serde_json::json;

    use super::*;
    use crate::message::ToolKind;

    fn call(id: &str) -> ToolCall {
        ToolCall { id: id.into(), name: "read".into(), arguments: json!({}), native_type: None }
    }

    #[test]
    fn sanitized_cow_borrows_clean_transcripts_and_matches_repair_on_dirty_inputs() {
        let clean = vec![
            AgentMessage::user("go"),
            AgentMessage::assistant("run", vec![call("c1"), call("c2")]),
            AgentMessage::tool_text("c1", "r1", ToolKind::Normal),
            AgentMessage::tool_text("c2", "r2", ToolKind::Normal),
            AgentMessage::assistant("done", Vec::new()),
        ];
        assert!(matches!(sanitized_cow(&clean), Cow::Borrowed(_)));
        assert_eq!(sanitized_cow(&clean).as_ref(), reconcile_dedup_stubs(sanitize_tool_pairs(&clean)).as_slice());

        let dirty_cases = [
            vec![AgentMessage::tool_text("orphan", "x", ToolKind::Normal)],
            vec![AgentMessage::assistant("missing", vec![call("m1")])],
            vec![
                AgentMessage::assistant("dup", vec![call("d1"), call("d1")]),
                AgentMessage::tool_text("d1", "r1", ToolKind::Normal),
                AgentMessage::tool_text("d1", "r2", ToolKind::Normal),
            ],
            vec![
                AgentMessage::assistant("stub", vec![call("s1")]),
                AgentMessage::tool_text("s1", "[duplicate-of tool_use_id=gone]", ToolKind::Normal),
            ],
        ];
        for dirty in dirty_cases {
            let cow = sanitized_cow(&dirty);
            assert!(matches!(cow, Cow::Owned(_)));
            assert_eq!(cow.as_ref(), reconcile_dedup_stubs(sanitize_tool_pairs(&dirty)).as_slice());
        }
    }

    #[test]
    fn source_index_detects_skill_hints_across_restore_parts_and_plain_user_skill_bodies() {
        let plain_skill = vec![AgentMessage::user("\n  <skill>\n<name>deck</name>\nbody\n</skill>")];
        assert!(SourceIndex::build(&plain_skill).has_any_skills_hint);

        let parts_skill = vec![AgentMessage::user_content(Content::Parts(vec![
            ContentPart::Text("<ski".into(), None),
            ContentPart::Text("ll>\n<name>deck</name>\nbody\n</skill>".into(), None),
        ]))];
        assert!(SourceIndex::build(&parts_skill).has_any_skills_hint);

        let restored_skill = vec![AgentMessage::sourced(Source::CompactSkillRestore, "restored")];
        assert!(SourceIndex::build(&restored_skill).has_any_skills_hint);

        let ordinary = vec![AgentMessage::user("plain request"), AgentMessage::assistant("ok", Vec::new())];
        assert!(!SourceIndex::build(&ordinary).has_any_skills_hint);
    }
}
