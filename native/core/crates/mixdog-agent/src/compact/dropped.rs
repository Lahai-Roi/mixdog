//! The ids a compaction took out of the model context: the stable ids of
//! the messages whose text left, and the tool calls that left, in `before`
//! order. The log keeps every pre-compaction item; these ids tell the store
//! which rows to show as archived.

use std::collections::{HashMap, HashSet};

use mixdog_core_api::domain::provider::Content;
use mixdog_core_api::domain::provider::ContentPart;
use mixdog_core_api::domain::provider::Role;
use mixdog_js::js_trim;
use mixdog_protocol::message_class::messages_shown;
use mixdog_protocol::message_class::user_text::UserText;
use serde_json::Value;

use super::execution_tail::MessageRows;
use crate::env::Dropped;
use crate::message::AgentMessage;

/// The session's sensitive-value redaction of stored rows (Node `_messagesForDisk`), applied
/// before the transcript decides what a row shows. The composition implements it over the
/// sensitive store.
pub trait Redactor: Send + Sync {
    fn redact(&self, rows: Vec<Value>) -> Vec<Value>;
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
struct Projection<'a> {
    count: u64,
    rows: Vec<Value>,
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
    let mut seen = HashSet::new();
    ids.into_iter().filter(|id| seen.insert(*id)).map(str::to_owned).collect()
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
    let Projection { count, rows, text_ids, call_ids } = projection(before, after, stored);
    let rows = redactor.redact(rows);
    if !messages_shown(&rows, text).into_iter().any(|shown| shown) {
        return (0, None);
    }
    (count, Some(Dropped { message_ids: unique(text_ids), call_ids: unique(call_ids) }))
}

/// `compactionArchiveProjection`, in `before` order.
fn projection<'a>(before: &'a [AgentMessage], after: &[AgentMessage], stored: &dyn MessageRows) -> Projection<'a> {
    let mut retained_text = HashMap::new();
    let mut retained_calls = HashSet::new();
    for copy in after {
        let Some(id) = copy.message_id.as_deref().filter(|id| !id.is_empty()) else { continue };
        let text = retained_text.entry(id).or_insert(false);
        *text = *text || has_text(&copy.message.content);
        retained_calls.extend(copy.tool_calls().iter().map(|call| (id, call.id.as_str())));
    }
    let mut out = Projection { count: 0, rows: Vec::new(), text_ids: Vec::new(), call_ids: Vec::new() };
    for message in before {
        let Some(id) = message.message_id.as_deref().filter(|id| !id.is_empty()) else {
            continue;
        };
        let calls = message.tool_calls().iter().map(|call| call.id.as_str()).filter(|call| !call.is_empty());
        if let Some(&kept_text) = retained_text.get(id) {
            let start = out.call_ids.len();
            out.call_ids.extend(calls.filter(|call| !retained_calls.contains(&(id, *call))));
            let lost_text = !kept_text && has_text(&message.message.content);
            if start == out.call_ids.len() && !lost_text {
                continue;
            }
            if lost_text {
                out.text_ids.push(id);
            }
            let lost = out.call_ids[start..].iter().copied().collect();
            out.rows.push(lost_part_row(stored.row(message), lost_text, &lost));
        } else {
            out.count += 1;
            out.rows.push(stored.row(message));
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
        let before = [
            row("a", "kept", &["one", "two", "three"]),
            row("b", "gone", &["two", "four"]),
            row("b", "also gone", &["five"]),
            row("c", "lost text", &[]),
        ];
        let after = [row("a", "", &["one"]), row("a", "kept", &["three"]), row("c", "", &["two"])];
        let out = projection(&before, &after, &Rows);
        assert_eq!(out.count, 2);
        assert_eq!(unique(out.text_ids), ["b", "c"]);
        assert_eq!(unique(out.call_ids), ["two", "four", "five"]);
        assert_eq!(out.rows[0]["content"], "");
        assert_eq!(out.rows[0]["toolCalls"].as_array().unwrap().len(), 1);
        assert_eq!(out.rows[0]["toolCalls"][0]["id"], "two");
    }
}
