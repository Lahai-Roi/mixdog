//! Older work beside a summary: quoted, every cut naming the archive line that holds the whole.

use std::borrow::Cow;
use std::collections::HashMap;

use mixdog_core_api::domain::provider::{Content, ContentPart, Role, ToolCall};
use mixdog_js::utf16_len;

use super::without_replay;
use crate::compact::conversation::{Quoted, asks_user, head_tail_bounded, quoted_arguments, quoted_result};
use crate::compact::sizes::{QUOTE_HEAD_CHARS, QUOTE_MAX_CHARS, QUOTE_TAIL_CHARS};
use crate::message::{AgentMessage, CompactStub};

/// Content no longer than what would stand for it stays.
const FILE_CONTENT_LEAST_CHARS: usize = 240;
const OMITTED: &str = " chars omitted]";
const WHOLE_AT: &str = "; whole: line ";

struct CallEntry<'a> {
    at: usize,
    call: &'a ToolCall,
}

enum NameBucket<'a> {
    Raw(Vec<CallEntry<'a>>),
    /// Maps unwrapped `json_stringify(arguments)` to the highest message index where it ran.
    Indexed(HashMap<String, usize>),
}

pub(super) struct Quoter<'a> {
    /// The archive's name: the start of its hash, which is its file's name.
    archive: String,
    /// Borrowed transcript for lazy reverse indexing of later tool calls.
    messages: &'a [AgentMessage],
    /// Tool calls at indices `indexed_down_to..messages.len()` have been indexed into `calls_by_name`.
    indexed_down_to: usize,
    /// Later calls grouped by unwrapped tool name; buckets upgrade lazily to O(1) hash maps on first lookup.
    calls_by_name: HashMap<&'a str, NameBucket<'a>>,
}

impl<'a> Quoter<'a> {
    pub(super) fn new(messages: &'a [AgentMessage], archive_sha256: &str) -> Self {
        let archive = archive_sha256.chars().take(8).collect();
        Self { archive, messages, indexed_down_to: messages.len(), calls_by_name: HashMap::new() }
    }

    fn ensure_indexed_after(&mut self, step: usize) {
        let target = step.saturating_add(1).min(self.messages.len());
        while self.indexed_down_to > target {
            self.indexed_down_to -= 1;
            let at = self.indexed_down_to;
            for call in self.messages[at].tool_calls() {
                let (name, args) = crate::limits::unwrap_tool_call(&call.name, &call.arguments);
                match self.calls_by_name.entry(name).or_insert_with(|| NameBucket::Raw(Vec::new())) {
                    NameBucket::Raw(entries) => entries.push(CallEntry { at, call }),
                    NameBucket::Indexed(map) => {
                        let key = mixdog_js::json_stringify(args);
                        map.entry(key).and_modify(|max_at: &mut usize| *max_at = (*max_at).max(at)).or_insert(at);
                    }
                }
            }
        }
    }

    fn was_run_later(&mut self, call: &ToolCall, step: usize) -> bool {
        self.ensure_indexed_after(step);
        let (name, args) = crate::limits::unwrap_tool_call(&call.name, &call.arguments);
        let Some(bucket) = self.calls_by_name.get_mut(name) else {
            return false;
        };
        let map = match bucket {
            NameBucket::Indexed(map) => map,
            NameBucket::Raw(entries) => {
                let mut built: HashMap<String, usize> = HashMap::with_capacity(entries.len());
                for entry in entries.drain(..) {
                    let (_, later_args) = crate::limits::unwrap_tool_call(&entry.call.name, &entry.call.arguments);
                    let key = mixdog_js::json_stringify(later_args);
                    built.entry(key).and_modify(|max_at: &mut usize| *max_at = (*max_at).max(entry.at)).or_insert(entry.at);
                }
                *bucket = NameBucket::Indexed(built);
                let NameBucket::Indexed(map) = bucket else { unreachable!() };
                map
            }
        };
        let target = mixdog_js::json_stringify(args);
        map.get(&target).is_some_and(|&max_at| max_at > step)
    }
    fn place(&self, index: usize) -> String {
        format!("line {} of archive {}", index + 1, self.archive)
    }

    /// `cut` with the place of the whole in its own omission mark; a cut before it names an older archive keeps that name.
    fn placed(&self, cut: String, index: usize) -> String {
        if cut.contains(WHOLE_AT) {
            return cut;
        }
        let mark = format!(" chars omitted; whole: {}]", self.place(index));
        if cut.contains(OMITTED) { cut.replacen(OMITTED, &mark, 1) } else { format!("{cut}\n[cut; whole: {}]", self.place(index)) }
    }

    fn cut_text(&self, text: &str, index: usize, max: usize, head: usize, tail: usize) -> Option<String> {
        (utf16_len(text) > max).then(|| self.placed(head_tail_bounded(text, max, head, tail), index))
    }

    /// `message` with every text over `max` cut to its start and end; `None` where none is.
    pub(super) fn message(&self, message: &AgentMessage, index: usize, max: usize, head: usize, tail: usize) -> Option<AgentMessage> {
        let mut changed = false;
        let mut cut = |text: &str| {
            let cut = self.cut_text(text, index, max, head, tail);
            changed |= cut.is_some();
            cut.unwrap_or_else(|| text.to_owned())
        };
        let content = match &message.message.content {
            Content::Text(text) => Content::Text(cut(text).into()),
            Content::Parts(parts) => Content::Parts(
                parts
                    .iter()
                    .map(|part| match part {
                        ContentPart::Text(text, tier) => ContentPart::Text(cut(text), tier.clone()),
                        other => other.clone(),
                    })
                    .collect(),
            ),
        };
        changed.then(|| {
            let mut out = message.clone();
            out.message.content = content;
            out
        })
    }

    /// A notice, an agent's report in one, or a reply, as a quote.
    pub(super) fn notice(&self, message: &AgentMessage, index: usize) -> AgentMessage {
        self.message(message, index, QUOTE_MAX_CHARS, QUOTE_HEAD_CHARS, QUOTE_TAIL_CHARS).unwrap_or_else(|| message.clone())
    }

    /// A tool step (`rows`, which start at message `start`): its calls and results, each cut to a quote.
    pub(super) fn step(&mut self, rows: &[AgentMessage], start: usize) -> Vec<AgentMessage> {
        let calls: Vec<&ToolCall> = rows.iter().flat_map(|m| m.tool_calls()).collect();
        rows.iter()
            .enumerate()
            .map(|(offset, m)| {
                let index = start + offset;
                if m.role() != Role::Tool {
                    return self.request(m, index);
                }
                match calls.iter().find(|call| Some(call.id.as_str()) == m.tool_call_id()) {
                    Some(call) if m.compact_stub.is_none() => self.result(call, m, index, start),
                    _ => m.clone(),
                }
            })
            .collect()
    }

    fn request(&self, m: &AgentMessage, index: usize) -> AgentMessage {
        let stripped = without_replay(m);
        let mut out = self.message(&stripped, index, QUOTE_MAX_CHARS, QUOTE_HEAD_CHARS, QUOTE_TAIL_CHARS).unwrap_or(stripped);
        for call in &mut out.message.tool_calls {
            if asks_user(call) || call.arguments.get("archived").is_some() {
                continue;
            }
            let Some(mut shorter) = quoted_arguments(&call.arguments) else { continue };
            if let Some(fields) = shorter.as_object_mut() {
                fields.insert("archived".to_owned(), format!("whole: {}", self.place(index)).into());
            }
            call.arguments = shorter;
        }
        // The provider's own record of the step would bring back what is cut.
        out.message.clear_recorded_form();
        out
    }

    fn result(&mut self, call: &ToolCall, m: &AgentMessage, index: usize, step: usize) -> AgentMessage {
        let text: Cow<'_, str> = match &m.message.content {
            Content::Text(t) => Cow::Borrowed(t.as_str()),
            Content::Parts(_) => Cow::Owned(m.text()),
        };
        let long = utf16_len(&text) > FILE_CONTENT_LEAST_CHARS;
        let ran_later = long && !asks_user(call) && self.was_run_later(call, step);
        let left_out = |why: &str| {
            let mut out = m.clone();
            out.message.content = Content::Text(format!("[{why} It is {}.]", self.place(index)).into());
            out.compact_stub = Some(CompactStub::ArchivedToolResult);
            out
        };
        if ran_later {
            return left_out("Run again later; this earlier answer is left out.");
        }
        match quoted_result(call, m) {
            Quoted::FileContent if long => left_out("File content left out; read what you need of it that <restored-files> lacks, as it is now."),
            Quoted::Cut(cut) if !text.contains(WHOLE_AT) => {
                let mut out = m.clone();
                let cut = self.placed(cut, index);
                out.message.content = match &m.message.content {
                    Content::Text(_) => Content::Text(cut.into()),
                    Content::Parts(_) => Content::Parts(vec![ContentPart::Text(cut, None)]),
                };
                out
            }
            _ => m.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message::ToolKind;

    #[test]
    fn lazy_quoter_matches_eager_later_run_lookup_and_stays_suffix_scoped() {
        let call = |id: &str, name: &str, args: serde_json::Value| ToolCall { id: id.into(), name: name.into(), arguments: args, native_type: None };
        let long_body = "output line ".repeat(40);
        let mut flipped = serde_json::Map::new();
        flipped.insert("b".into(), serde_json::json!(2));
        flipped.insert("a".into(), serde_json::json!(1));
        let messages = vec![
            // Older unvisited prefix (indices 0..2) must not be indexed when quoting later steps.
            AgentMessage::assistant("", vec![call("c0", "bash", serde_json::json!({"cmd": "old"}))]),
            AgentMessage::tool_text("c0", long_body.clone(), ToolKind::Normal),
            // Step at index 2: same call repeated later at index 6 via call_tool wrapper.
            AgentMessage::assistant("", vec![call("c1", "grep", serde_json::json!({"a": 1, "b": 2}))]),
            AgentMessage::tool_text("c1", long_body.clone(), ToolKind::Normal),
            // Step at index 4: flipped key order must NOT match {"a":1,"b":2}.
            AgentMessage::assistant("", vec![call("c2", "grep", serde_json::Value::Object(flipped))]),
            AgentMessage::tool_text("c2", long_body.clone(), ToolKind::Normal),
            // Step at index 6: repeats {"a":1,"b":2} via call_tool wrapper.
            AgentMessage::assistant(
                "",
                vec![call("c3", "call_tool", serde_json::json!({"name": "grep", "arguments": {"a": 1, "b": 2}}))],
            ),
            AgentMessage::tool_text("c3", long_body, ToolKind::Normal),
        ];

        let mut quoter = Quoter::new(&messages, "abcdef0123456789");
        assert_eq!(quoter.indexed_down_to, messages.len(), "constructor must not scan transcript");

        // Quoting step at 4 only indexes 5..8, and does not treat flipped key order as matching step 6.
        let s4 = quoter.step(&messages[4..6], 4);
        assert_eq!(quoter.indexed_down_to, 5);
        assert!(!s4[1].text().contains("Run again later"), "different JSON key order must not alias");

        // Quoting step at 2 indexes 3..5 and finds the wrapped match at 6.
        let s2 = quoter.step(&messages[2..4], 2);
        assert_eq!(quoter.indexed_down_to, 3, "prefix 0..3 stays untouched");
        assert!(s2[1].text().contains("Run again later"), "wrapped later repeat must be detected");
        assert_eq!(s2[1].compact_stub, Some(CompactStub::ArchivedToolResult));

        // Out-of-order re-query of step 6 (latest) must still report not run later.
        let s6 = quoter.step(&messages[6..8], 6);
        assert!(!s6[1].text().contains("Run again later"));
    }
}
