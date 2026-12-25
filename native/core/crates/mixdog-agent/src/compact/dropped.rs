//! The ids a compaction took out of the model context: the stable ids of
//! the messages whose text left, and the tool calls that left, in `before`
//! order. The log keeps every pre-compaction item; these ids tell the store
//! which rows to show as archived.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use mixdog_core_api::domain::provider::Content;
use mixdog_core_api::domain::provider::ContentPart;
use mixdog_core_api::domain::provider::Role;
use mixdog_js::js_trim;
use mixdog_protocol::message_class::message_shown;
use mixdog_protocol::message_class::messages_shown;
use mixdog_protocol::message_class::user_text::UserText;
use serde_json::Value;

use super::blob_reads::{BlobReads, with_blobs};
use super::execution_tail::MessageRows;
use crate::env::{CompactError, Dropped};
use crate::message::AgentMessage;

/// The session's sensitive-value redaction of stored rows (Node `_messagesForDisk`), applied
/// before the transcript decides what a row shows. The composition implements it over the
/// sensitive store.
pub trait Redactor: Send + Sync {
    fn redact(&self, rows: Vec<Value>) -> Vec<Value>;

    /// Whether this redactor is currently a no-op (for example, a session with zero sensitive marks).
    fn is_noop(&self) -> bool {
        false
    }
}

/// The stored row of a kept message that lost part of itself: Node's projection copy keeps
/// every field of the row but `toolCalls`, re-adding only the lost calls, and holds the text
/// only when it was lost.
fn lost_part_row(mut row: Value, lost_text: bool, lost_calls: &HashSet<&str>) -> Value {
    let Some(fields) = row.as_object_mut() else {
        return row;
    };
    let calls = fields.shift_remove("toolCalls").or_else(|| fields.shift_remove("tool_calls"));
    if !lost_text {
        fields.insert("content".into(), Value::String(String::new()));
    }
    if !lost_calls.is_empty() {
        let mut lost = match calls {
            Some(Value::Array(calls)) => calls,
            _ => Vec::new(),
        };
        lost.retain(|call| call.get("id").and_then(Value::as_str).is_some_and(|id| lost_calls.contains(id)));
        fields.insert("toolCalls".into(), Value::Array(lost));
    }
    row
}

/// What left the context, as the archive projection holds it.
#[cfg(test)]
struct Projection<'a> {
    count: u64,
    rows: Vec<Value>,
    text_ids: Vec<&'a str>,
    call_ids: Vec<&'a str>,
}

enum DroppedEntry {
    Whole(usize),
    Partial { index: usize, lost_text: bool, call_start: usize, call_end: usize },
}

struct DroppedPlan<'a> {
    count: u64,
    entries: Vec<DroppedEntry>,
    text_ids: Vec<&'a str>,
    call_ids: Vec<&'a str>,
}

fn has_text(content: &Content) -> bool {
    match content {
        Content::Text(text) => !js_trim(text).is_empty(),
        Content::Parts(parts) => parts.iter().any(|part| matches!(part, ContentPart::Text(text, _) if !js_trim(text).is_empty())),
    }
}

fn unique(ids: Vec<&str>) -> Vec<String> {
    let mut seen = HashSet::with_capacity(ids.len());
    ids.into_iter().filter(|id| seen.insert(*id)).map(str::to_owned).collect()
}

fn plan_projection<'a>(before: &'a [AgentMessage], after: &[AgentMessage]) -> DroppedPlan<'a> {
    let mut retained_text = HashMap::with_capacity(after.len());
    let mut retained_calls = HashSet::new();
    for copy in after {
        let Some(id) = copy.message_id.as_deref().filter(|id| !id.is_empty()) else { continue };
        let text = retained_text.entry(id).or_insert(false);
        *text = *text || has_text(&copy.message.content);
        retained_calls.extend(copy.tool_calls().iter().map(|call| (id, call.id.as_str())));
    }
    let mut out = DroppedPlan { count: 0, entries: Vec::new(), text_ids: Vec::new(), call_ids: Vec::new() };
    for (index, message) in before.iter().enumerate() {
        let Some(id) = message.message_id.as_deref().filter(|id| !id.is_empty()) else {
            continue;
        };
        let calls = message.tool_calls().iter().map(|call| call.id.as_str()).filter(|call| !call.is_empty());
        if let Some(&kept_text) = retained_text.get(id) {
            let call_start = out.call_ids.len();
            out.call_ids.extend(calls.filter(|call| !retained_calls.contains(&(id, *call))));
            let call_end = out.call_ids.len();
            let lost_text = !kept_text && has_text(&message.message.content);
            if call_start == call_end && !lost_text {
                continue;
            }
            if lost_text {
                out.text_ids.push(id);
            }
            out.entries.push(DroppedEntry::Partial { index, lost_text, call_start, call_end });
        } else {
            out.count += 1;
            out.entries.push(DroppedEntry::Whole(index));
            out.text_ids.push(id);
            out.call_ids.extend(calls);
        }
        if message.role() == Role::Tool
            && let Some(result) = message.tool_call_id().filter(|id| !id.is_empty())
        {
            out.call_ids.push(result);
        }
    }
    out
}

fn entry_row(before: &[AgentMessage], call_ids: &[&str], entry: &DroppedEntry, stored: &dyn MessageRows) -> Value {
    match *entry {
        DroppedEntry::Whole(index) => stored.row(&before[index]),
        DroppedEntry::Partial { index, lost_text, call_start, call_end } => {
            let lost: HashSet<&str> = call_ids[call_start..call_end].iter().copied().collect();
            lost_part_row(stored.row(&before[index]), lost_text, &lost)
        }
    }
}

fn pick_probe_entry(before: &[AgentMessage], entries: &[DroppedEntry]) -> Option<usize> {
    // Only pick an entry that can be self-contained visible without tool-result lookup.
    let role_of = |e: &DroppedEntry| match *e {
        DroppedEntry::Whole(i) | DroppedEntry::Partial { index: i, .. } => &before[i],
    };
    entries
        .iter()
        .position(|e| {
            let m = role_of(e);
            (m.role() == Role::User && m.typed && has_text(&m.message.content)) || (m.role() == Role::Assistant && has_text(&m.message.content))
        })
        .or_else(|| entries.iter().position(|e| role_of(e).role() == Role::User))
}

/// Checks visibility of one redacted row without relying on any tool-result lookup:
/// for assistant rows, `toolCalls` are omitted so a tool call hidden by its result can never
/// falsely mark the row visible against an empty result map.
fn row_self_contained_shown(row: &Value, text: &mut UserText<'_>) -> bool {
    let empty = HashMap::new();
    if row.get("role").and_then(Value::as_str) == Some("assistant")
        && let Some(obj) = row.as_object()
        && (obj.contains_key("toolCalls") || obj.contains_key("tool_calls"))
    {
        let mut without_calls = obj.clone();
        without_calls.shift_remove("toolCalls");
        without_calls.shift_remove("tool_calls");
        return message_shown(&Value::Object(without_calls), text, &empty);
    }
    message_shown(row, text, &empty)
}

fn redact_if_needed(redactor: &dyn Redactor, rows: Vec<Value>) -> Vec<Value> {
    if redactor.is_noop() { rows } else { redactor.redact(rows) }
}

/// The count of messages with an id absent from `after` and the identities of what left,
/// reported only when the transcript shows a row for it (otherwise 0 and `None`). The rows are
/// redacted first and then classified by the transcript's own visibility rule.
pub fn dropped_summary(
    before: &[AgentMessage],
    after: &[AgentMessage],
    stored: &dyn MessageRows,
    redactor: &dyn Redactor,
    text: &mut UserText<'_>,
) -> (u64, Option<Dropped>) {
    let plan = plan_projection(before, after);
    if plan.entries.is_empty() {
        let rows = redact_if_needed(redactor, Vec::new());
        if !messages_shown(&rows, text).into_iter().any(|shown| shown) {
            return (0, None);
        }
        return (plan.count, Some(Dropped { message_ids: unique(plan.text_ids), call_ids: unique(plan.call_ids) }));
    }
    if plan.entries.len() > 1
        && let Some(probe_idx) = pick_probe_entry(before, &plan.entries)
    {
        let probe = redact_if_needed(redactor, vec![entry_row(before, &plan.call_ids, &plan.entries[probe_idx], stored)]);
        if probe.iter().any(|row| row_self_contained_shown(row, text)) {
            return (plan.count, Some(Dropped { message_ids: unique(plan.text_ids), call_ids: unique(plan.call_ids) }));
        }
    }
    let rows: Vec<Value> = plan.entries.iter().map(|e| entry_row(before, &plan.call_ids, e, stored)).collect();
    let rows = redact_if_needed(redactor, rows);
    if !messages_shown(&rows, text).into_iter().any(|shown| shown) {
        return (0, None);
    }
    (plan.count, Some(Dropped { message_ids: unique(plan.text_ids), call_ids: unique(plan.call_ids) }))
}

/// Async version of [`dropped_summary`] for `FreshCompactor::dropped_by`: avoids cloning `before`
/// and short-circuits visibility on a single dropped row before materialising the remaining rows.
pub(super) async fn dropped_summary_async(
    before: &[AgentMessage],
    after: &[AgentMessage],
    stored: &Arc<dyn MessageRows>,
    redactor: &Arc<dyn Redactor>,
    blobs: &dyn BlobReads,
) -> Result<(u64, Option<Dropped>), CompactError> {
    let plan = plan_projection(before, after);
    if plan.entries.len() > 1
        && let Some(probe_idx) = pick_probe_entry(before, &plan.entries)
    {
        let probe = redact_if_needed(&**redactor, vec![entry_row(before, &plan.call_ids, &plan.entries[probe_idx], &**stored)]);
        let shown = with_blobs(blobs, move |b| {
            let mut user_text = UserText::new(b);
            probe.iter().any(|row| row_self_contained_shown(row, &mut user_text))
        })
        .await
        .map_err(|unavailable| CompactError::Failed(unavailable.to_string()))?;
        if shown {
            return Ok((plan.count, Some(Dropped { message_ids: unique(plan.text_ids), call_ids: unique(plan.call_ids) })));
        }
    }
    let rows: Vec<Value> = plan.entries.iter().map(|e| entry_row(before, &plan.call_ids, e, &**stored)).collect();
    let rows = redact_if_needed(&**redactor, rows);
    let shown = with_blobs(blobs, move |b| messages_shown(&rows, &mut UserText::new(b)).into_iter().any(|shown| shown))
        .await
        .map_err(|unavailable| CompactError::Failed(unavailable.to_string()))?;
    if !shown {
        return Ok((0, None));
    }
    Ok((plan.count, Some(Dropped { message_ids: unique(plan.text_ids), call_ids: unique(plan.call_ids) })))
}

/// `compactionArchiveProjection`, in `before` order.
#[cfg(test)]
fn projection<'a>(before: &'a [AgentMessage], after: &[AgentMessage], stored: &dyn MessageRows) -> Projection<'a> {
    let plan = plan_projection(before, after);
    let rows = plan.entries.iter().map(|e| entry_row(before, &plan.call_ids, e, stored)).collect();
    Projection { count: plan.count, rows, text_ids: plan.text_ids, call_ids: plan.call_ids }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mixdog_core_api::domain::provider::ToolCall;
    use serde_json::json;

    struct Rows;
    impl MessageRows for Rows {
        fn row(&self, message: &AgentMessage) -> Value {
            crate::message_row::row_of(message)
        }
    }

    #[test]
    fn visibility_is_checked_after_redaction_even_for_missing_ids() {
        use mixdog_protocol::message_class::user_text::{Blobs, ReadError};

        struct Hidden;
        impl Blobs for Hidden {
            fn text_within(&self, _: &str, _: u64) -> Result<Option<String>, ReadError> {
                unreachable!()
            }
        }
        impl Redactor for Hidden {
            fn redact(&self, rows: Vec<Value>) -> Vec<Value> {
                assert_eq!(rows.len(), 1);
                Vec::new()
            }
        }
        let mut message = AgentMessage::user("hidden");
        message.message_id = Some("missing".into());
        let (count, ids) = dropped_summary(&[message], &[], &Rows, &Hidden, &mut UserText::new(&Hidden));
        assert_eq!(count, 0);
        assert!(ids.is_none());
    }

    #[test]
    fn duplicate_rows_union_kept_parts_but_count_each_missing_row_in_order() {
        let row = |id: &str, text: &str, calls: &[&str]| {
            let calls = calls.iter().map(|call| ToolCall { id: (*call).into(), name: "read".into(), arguments: json!({}), native_type: None }).collect();
            let mut message = AgentMessage::assistant(text, calls);
            message.message_id = Some(id.into());
            message
        };
        let before =
            [row("a", "kept", &["one", "two", "three"]), row("b", "gone", &["two", "four"]), row("b", "also gone", &["five"]), row("c", "lost text", &[])];
        let after = [row("a", "", &["one"]), row("a", "kept", &["three"]), row("c", "", &["two"])];
        let out = projection(&before, &after, &Rows);
        assert_eq!(out.count, 2);
        assert_eq!(unique(out.text_ids), ["b", "c"]);
        assert_eq!(unique(out.call_ids), ["two", "four", "five"]);
        assert_eq!(out.rows[0]["content"], "");
        assert_eq!(out.rows[0]["toolCalls"].as_array().unwrap().len(), 1);
        assert_eq!(out.rows[0]["toolCalls"][0]["id"], "two");
    }

    #[test]
    fn visibility_probe_does_not_falsely_show_a_tool_call_hidden_by_its_result() {
        use mixdog_protocol::message_class::user_text::{Blobs, ReadError};

        struct NoBlobs;
        impl Blobs for NoBlobs {
            fn text_within(&self, _: &str, _: u64) -> Result<Option<String>, ReadError> {
                Ok(None)
            }
        }
        struct PassThrough;
        impl Redactor for PassThrough {
            fn redact(&self, rows: Vec<Value>) -> Vec<Value> {
                rows
            }
        }
        let mut assistant =
            AgentMessage::assistant("", vec![ToolCall { id: "s1".into(), name: "Skill".into(), arguments: json!({ "name": "docx" }), native_type: None }]);
        assistant.message_id = Some("m-asst".into());
        let mut result = AgentMessage::tool_text("s1", "Loaded built-in skill: docx", crate::message::ToolKind::Normal);
        result.message_id = Some("m-tool".into());
        let (count, dropped) = dropped_summary(&[assistant, result], &[], &Rows, &PassThrough, &mut UserText::new(&NoBlobs));
        assert_eq!(count, 0);
        assert!(dropped.is_none());
    }
}
