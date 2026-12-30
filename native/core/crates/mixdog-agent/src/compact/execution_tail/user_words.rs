//! The user's own words, carried from one compaction to the next by code and never through a summary: what they allowed,
//! forbade, took back or asked for stands as they wrote it.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::LazyLock;

use mixdog_core_api::domain::provider::{Content, ContentPart, Role};
use mixdog_js::{JsRegex, js_trim, utf16_len};

use super::quote::Quoter;
use super::{GroupSpan, KeptGroup, KeptRows, TailContext, execution_tokens, without_replay};
use crate::compact::conversation::{asks_user, head_tail_bounded};
use crate::compact::messages::{is_protected_context_ack, latest_actual_user_instruction_index, request_start};
use crate::compact::sizes::{QUESTION_HEAD_CHARS, QUESTION_MAX_CHARS, QUESTION_TAIL_CHARS};
use crate::message::{AgentMessage, Source};
use crate::project::{is_actual_user_instruction, strip_runtime_user_context};

/// A message this short may say nothing without the question it answers (UTF-16 units).
const TERSE_ANSWER_CHARS: usize = 10;
/// No message is cut below this part of the room: from there on the oldest are left to the summary instead.
const LEAST_SHARE_OF_ROOM: u64 = 8;

/// Something the user said.
#[derive(Clone, Copy)]
enum Said {
    Message(usize),
    /// Their answer to a question tool, with the question.
    Answer(GroupSpan),
}

/// What keeping one of them adds to the kept rows.
struct Carried {
    said: Said,
    /// The rows in its place where it is not kept as it stands.
    rewritten: Option<Vec<AgentMessage>>,
    question: Option<(usize, AgentMessage)>,
    tokens: u64,
}

/// Per-item memo populated lazily on the first halving pass that visits an entry of `said`.
enum SaidCache {
    Message {
        base_tokens: u64,
        longest_utf16: Option<usize>,
        /// Cached `(assistant_index, question_message, question_tokens)` for `question_before`.
        question: Option<Option<(usize, AgentMessage, u64)>>,
    },
    Answer {
        asked: Vec<AgentMessage>,
        tokens: u64,
    },
}

pub(super) struct Words<'a, 'q> {
    pub(super) ctx: &'a TailContext<'a>,
    pub(super) messages: &'a [AgentMessage],
    pub(super) groups: &'a [GroupSpan],
    pub(super) quoter: &'q Quoter<'a>,
    /// The messages from here on are kept anyway.
    pub(super) uncovered: usize,
    pub(super) room: u64,
}

impl Words<'_, '_> {
    /// Keeps the request in progress whole, and the messages before it newest first in `room`: where they do not all fit,
    /// the longest are cut in the middle, then the questions go, and then the oldest are left to the summary. Whether any was cut or
    /// left out.
    pub(super) fn keep(&self, rows: &mut KeptRows, kept: &mut BTreeMap<usize, KeptGroup>) -> bool {
        let latest = latest_actual_user_instruction_index(self.messages);
        let started = latest.and_then(|at| request_start(self.messages, at));
        for index in latest.into_iter().chain(started) {
            rows.words.insert(index);
        }
        let uncovered_bound = self.uncovered.min(self.messages.len());
        let mut forced: Vec<usize> = rows.words.iter().copied().filter(|&index| index < uncovered_bound).collect();
        forced.sort_unstable();
        for index in forced.into_iter().chain(uncovered_bound..self.messages.len()) {
            if is_actual_user_instruction(&self.messages[index])
                && let Some((at, question)) = self.question_before(index, rows, kept)
            {
                rows.rewritten.insert(at, question);
            }
        }
        let mut said: Vec<Said> = (0..uncovered_bound)
            .filter(|index| !rows.words.contains(index) && is_actual_user_instruction(&self.messages[*index]))
            .map(Said::Message)
            .collect();
        let answered = |group: &&GroupSpan| {
            group.start < self.uncovered && !kept.contains_key(&group.start) && group.slice(self.messages).iter().any(|m| m.tool_calls().iter().any(asks_user))
        };
        said.extend(self.groups.iter().filter(answered).map(|group| Said::Answer(*group)));
        said.sort_by_key(|said| match said {
            Said::Message(index) => *index,
            Said::Answer(group) => group.start,
        });
        let mut memo: Vec<Option<SaidCache>> = (0..said.len()).map(|_| None).collect();
        let mut most = self.room;
        let mut questions = true;
        let (carried, all) = loop {
            let (carried, all) = self.fitting(&said, &mut memo, most, questions, rows, kept);
            if all || !questions {
                break (carried, all);
            }
            if most <= 1 || most / 2 < self.room / LEAST_SHARE_OF_ROOM {
                questions = false;
            } else {
                most /= 2;
            }
        };
        let mut shortened = !all;
        for one in carried {
            match one.said {
                Said::Message(index) => {
                    rows.words.insert(index);
                    if let Some(message) = one.rewritten.and_then(|rows| rows.into_iter().next()) {
                        shortened = true;
                        rows.rewritten.insert(index, message);
                    }
                }
                Said::Answer(group) => {
                    kept.insert(group.start, KeptGroup::Rewritten { end: group.end, messages: one.rewritten.unwrap_or_default(), tokens: one.tokens });
                }
            }
            if let Some((at, question)) = one.question {
                rows.rewritten.insert(at, question);
            }
        }
        shortened
    }

    /// The newest of `said` that fit, none longer than `most`; whether that is all of them.
    fn fitting(
        &self,
        said: &[Said],
        memo: &mut [Option<SaidCache>],
        most: u64,
        questions: bool,
        rows: &KeptRows,
        kept: &BTreeMap<usize, KeptGroup>,
    ) -> (Vec<Carried>, bool) {
        let mut room = self.room;
        let mut carried = Vec::new();
        for pos in (0..said.len()).rev() {
            let one = self.carried(said[pos], &mut memo[pos], most, questions, rows, kept);
            if one.tokens > room {
                return (carried, false);
            }
            room -= one.tokens;
            carried.push(one);
        }
        (carried, true)
    }

    fn carried(
        &self,
        said: Said,
        slot: &mut Option<SaidCache>,
        most: u64,
        questions: bool,
        rows: &KeptRows,
        kept: &BTreeMap<usize, KeptGroup>,
    ) -> Carried {
        match said {
            Said::Message(index) => {
                let entry = slot.get_or_insert_with(|| SaidCache::Message {
                    base_tokens: execution_tokens(self.ctx, std::slice::from_ref(&self.messages[index])),
                    longest_utf16: None,
                    question: None,
                });
                let SaidCache::Message { base_tokens, longest_utf16, question } = entry else {
                    unreachable!("message cache slot");
                };
                let base_tokens = *base_tokens;
                let cut = if base_tokens > most {
                    let longest = *longest_utf16.get_or_insert_with(|| longest_text_utf16(&self.messages[index]));
                    self.cut_with_longest(index, longest, most as f64 / base_tokens as f64)
                } else {
                    None
                };
                let (q_entry, q_tokens) = if questions {
                    let cached_q = question.get_or_insert_with(|| {
                        self.question_before(index, rows, kept).map(|(at, msg)| {
                            let tok = execution_tokens(self.ctx, std::slice::from_ref(&msg));
                            (at, msg, tok)
                        })
                    });
                    match cached_q {
                        Some((at, msg, tok)) => (Some((*at, msg.clone())), *tok),
                        None => (None, 0),
                    }
                } else {
                    (None, 0)
                };
                let msg_tokens = cut.as_ref().map_or(base_tokens, |cut| execution_tokens(self.ctx, std::slice::from_ref(cut)));
                Carried { said, rewritten: cut.map(|cut| vec![cut]), question: q_entry, tokens: msg_tokens + q_tokens }
            }
            Said::Answer(group) => {
                let entry = slot.get_or_insert_with(|| {
                    let asked = only_questions(group.slice(self.messages));
                    let tokens = execution_tokens(self.ctx, &asked);
                    SaidCache::Answer { asked, tokens }
                });
                let SaidCache::Answer { asked, tokens } = entry else {
                    unreachable!("answer cache slot");
                };
                Carried { said, tokens: *tokens, rewritten: Some(asked.clone()), question: None }
            }
        }
    }

    /// The message at `index` cut in the middle to about `share` of its length.
    fn cut_with_longest(&self, index: usize, longest: usize, share: f64) -> Option<AgentMessage> {
        let message = &self.messages[index];
        // The mark takes some of it.
        let max = ((longest as f64 * share) as usize).saturating_sub(80).max(80);
        self.quoter.message(message, index, max, max * 3 / 5, max * 2 / 5)
    }

    /// What the assistant said right before a terse message, unless it is kept anyway.
    fn question_before(&self, index: usize, rows: &KeptRows, kept: &BTreeMap<usize, KeptGroup>) -> Option<(usize, AgentMessage)> {
        let message = &self.messages[index];
        if own_words_len(message) > TERSE_ANSWER_CHARS {
            return None;
        }
        let at = self.messages[..index]
            .iter()
            .rposition(|m| is_actual_user_instruction(m) || (m.role() == Role::Assistant && !is_protected_context_ack(m) && has_non_empty_text(m)))
            .filter(|at| self.messages[*at].role() == Role::Assistant)?;
        let in_kept_step = kept.range(..=at).next_back().is_some_and(|(_, group)| at < group.end());
        if in_kept_step || at >= self.uncovered || rows.always.contains(&at) || rows.recent.contains(&at) {
            return None;
        }
        let mut question = without_replay(&self.messages[at]);
        let text = head_tail_bounded(&question.text(), QUESTION_MAX_CHARS, QUESTION_HEAD_CHARS, QUESTION_TAIL_CHARS);
        question.message.content = Content::Text(text.into());
        question.message.tool_calls.clear();
        question.message.clear_recorded_form();
        question.source = Some(Source::CompactExecutionText);
        question.stored = None;
        Some((at, question))
    }
}

fn longest_text_utf16(message: &AgentMessage) -> usize {
    match &message.message.content {
        Content::Text(text) => utf16_len(text),
        Content::Parts(parts) => parts.iter().map(|part| if let ContentPart::Text(text, _) = part { utf16_len(text) } else { 0 }).max().unwrap_or(0),
    }
}

fn has_non_empty_text(message: &AgentMessage) -> bool {
    match &message.message.content {
        Content::Text(text) => !text.as_str().trim().is_empty(),
        Content::Parts(_) => !message.text().trim().is_empty(),
    }
}

fn has_runtime_user_context(message: &AgentMessage) -> bool {
    message.role() == Role::User
        && message.stored.as_ref().and_then(|row| row.get("meta")).and_then(|meta| meta.get("runtimeUserContext")).is_some()
}

/// The length of what the person wrote in `message` (UTF-16 units), without what the runtime put around it.
fn own_words_len(message: &AgentMessage) -> usize {
    static REMINDER: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(r"<system-reminder>[\s\S]*?</system-reminder>", "gi"));
    let stripped;
    let content = if has_runtime_user_context(message) {
        stripped = strip_runtime_user_context(message);
        &stripped.message.content
    } else {
        &message.message.content
    };
    let text: Cow<'_, str> = match content {
        Content::Text(text) => Cow::Borrowed(text.as_str()),
        // A text part with a record is the runtime's word on an attached file.
        Content::Parts(parts) => {
            Cow::Owned(parts.iter().filter_map(|part| if let ContentPart::Text(text, None) = part { Some(text.as_str()) } else { None }).collect())
        }
    };
    if !text.contains('<') {
        return utf16_len(js_trim(&text));
    }
    utf16_len(js_trim(&REMINDER.replace_all_with(&text, |_| String::new())))
}

/// The step with nothing but its questions to the user and their answers.
fn only_questions(rows: &[AgentMessage]) -> Vec<AgentMessage> {
    let asked: Vec<&str> = rows.iter().flat_map(|m| m.tool_calls()).filter(|call| asks_user(call)).map(|call| call.id.as_str()).collect();
    rows.iter()
        .filter(|m| m.role() != Role::Tool || m.tool_call_id().is_some_and(|id| asked.contains(&id)))
        .map(|m| {
            if m.role() == Role::Tool {
                return m.clone();
            }
            let mut out = without_replay(m);
            out.message.tool_calls.retain(asks_user);
            out.message.clear_recorded_form();
            out
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compact::dropped::Redactor;
    use crate::compact::estimate::{MediaMeter, MessageMeter, PartMeter};
    use crate::compact::execution_tail::MessageRows;
    use crate::message::ToolKind;
    use crate::offload::{Artifact, ArtifactStore};
    use async_trait::async_trait;
    use mixdog_core_api::domain::provider::ToolCall;
    use mixdog_protocol::ProviderId;
    use serde_json::Value as JsonValue;

    struct NoMedia;
    impl MediaMeter for NoMedia {
        fn part(&self, _: &ContentPart) -> PartMeter {
            PartMeter { text: String::new(), tokens: 0 }
        }
    }

    struct SimpleRows;
    impl MessageRows for SimpleRows {
        fn row(&self, message: &AgentMessage) -> JsonValue {
            crate::message_row::row_of(message)
        }
    }

    struct NoRedaction;
    impl Redactor for NoRedaction {
        fn redact(&self, rows: Vec<JsonValue>) -> Vec<JsonValue> {
            rows
        }
    }

    struct DummyArchive;
    #[async_trait]
    impl ArtifactStore for DummyArchive {
        async fn persist(&self, _: &str) -> Option<Artifact> {
            None
        }
        async fn preview(&self, _: &str) -> Option<Artifact> {
            None
        }
    }

    #[test]
    fn memoized_words_keep_handles_halving_terse_questions_and_ask_user_groups() {
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let ctx = TailContext { meter: &meter, rows: &SimpleRows, archive: &DummyArchive, redactor: &NoRedaction, preview: true };

        let mut u0 = AgentMessage::user(format!("first detailed requirement {}", "context ".repeat(300)));
        u0.typed = true;
        let a0 = AgentMessage::assistant("Should I deploy to staging?", Vec::new());
        let mut u1 = AgentMessage::user("<system-reminder>ignore</system-reminder> yes");
        u1.typed = true;
        assert_eq!(own_words_len(&u1), 3, "system-reminder must be excluded from own_words_len");
        let a1 = AgentMessage::assistant(
            "asking",
            vec![ToolCall { id: "q1".into(), name: "ask_user".into(), arguments: serde_json::json!({"question": "confirm?"}), native_type: None }],
        );
        let t1 = AgentMessage::tool_text("q1", "approved", ToolKind::Normal);
        let mut u2 = AgentMessage::user("final active request");
        u2.typed = true;

        let messages = vec![u0, a0, u1, a1, t1, u2];
        let groups = vec![GroupSpan { start: 3, end: 5 }];
        let quoter = Quoter::new(&messages, "0123456789abcdef");

        // Tight room forces multiple halving passes before keeping cut u0, terse u1 + question a0, and ask_user group.
        let mut rows = KeptRows::default();
        let mut kept = BTreeMap::new();
        let shortened = Words { ctx: &ctx, messages: &messages, groups: &groups, quoter: &quoter, uncovered: messages.len(), room: 500 }
            .keep(&mut rows, &mut kept);
        assert!(shortened, "tight room should cut the long earlier user message");
        assert!(rows.words.contains(&5), "latest user request kept");
        assert!(rows.words.contains(&2), "terse user answer kept");
        assert!(rows.rewritten.contains_key(&1), "assistant question before terse answer carried");
        assert!(kept.contains_key(&3), "ask_user group retained");
        if rows.words.contains(&0) {
            assert!(rows.rewritten.contains_key(&0), "long u0 must be shortened when kept under tight room");
        }
    }

    #[test]
    fn a_room_smaller_than_its_least_share_leaves_earlier_words_to_the_summary() {
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &NoMedia, replay_owner: &owner };
        let ctx = TailContext { meter: &meter, rows: &SimpleRows, archive: &DummyArchive, redactor: &NoRedaction, preview: true };
        let typed = |text: &str| {
            let mut message = AgentMessage::user(text);
            message.typed = true;
            message
        };
        let messages =
            vec![typed("an earlier request that does not fit"), AgentMessage::assistant("answered", Vec::new()), typed("the request now in progress")];
        let quoter = Quoter::new(&messages, "0123456789abcdef");
        for room in [0, 1, 3, 7] {
            let mut rows = KeptRows::default();
            let mut kept = BTreeMap::new();
            let shortened = Words { ctx: &ctx, messages: &messages, groups: &[], quoter: &quoter, uncovered: messages.len(), room }.keep(&mut rows, &mut kept);
            assert!(shortened, "room {room}");
            assert!(rows.words.contains(&2), "the request in progress stays at room {room}");
            assert!(!rows.words.contains(&0), "the earlier request is left out at room {room}");
            assert!(rows.rewritten.is_empty() && kept.is_empty(), "room {room}");
        }
    }
}
