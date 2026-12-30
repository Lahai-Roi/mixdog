//! The secrets a session has filled (`session-secrets.ts`) and the one way to redact them
//! (`secret-markers.ts`): every filled value is remembered for its session, in memory only and
//! until the session ends, so a field showing it is masked in place and every later reply of that
//! session is searched for it when it is long enough to search for; and whether a secret field may
//! still hold focus (captures are withheld meanwhile).

use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::PoisonError;

use mixdog_js::utf16_len;
use mixdog_services::memory::sensitive::search_floor;
use mixdog_services::memory::sensitive::searchable;
use serde_json::Value;

/// What replaces a filled secret wherever it later appears in tool output.
pub const REDACTED_MARKER: &str = "[redacted]";
/// What replaces a Computer Use saved-login password wherever it later appears.
pub const SAVED_LOGIN_MARKER: &str = "[saved login]";
/// Every marker any redactor writes.
const SECRET_MARKERS: [&str; 2] = [REDACTED_MARKER, SAVED_LOGIN_MARKER];

/// [start, end) of every marker in `text`, in order.
fn marker_spans(text: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    for marker in SECRET_MARKERS {
        let mut from = 0;
        while let Some(at) = text[from..].find(marker).map(|i| i + from) {
            spans.push((at, at + marker.len()));
            from = at + marker.len();
        }
    }
    spans.sort_by_key(|span| span.0);
    spans
}

/// The UTF-16 units at which an observation cuts a shown text, shortest first: `format_value` and `observation_text` of the computer
/// helper, and the text sample of an undecided wait (`computer_verify`).
const CUTS: [usize; 6] = [40, 60, 80, 120, 200, 300];

/// The texts `secret` is shown as: itself, with each kind of line break, and on one line with its double quotes made single, as an
/// observation shows a field's value (`format_value`); and each of them as JSON string text, once and inside another JSON text.
/// Only a spelling long enough to search for is added.
fn spellings(secret: &str) -> Vec<String> {
    let lines = secret.replace("\r\n", "\n").replace('\r', "\n");
    let one_line = lines.split(['\n', '\t']).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ").trim().to_owned();
    let quoted = one_line.replace('"', "'");
    let mut shown = vec![secret.to_owned(), lines.replace('\n', "\r\n"), lines.replace('\n', "\r"), lines, one_line, quoted];
    for _ in 0..2 {
        let escaped: Vec<String> = shown.iter().map(|text| Value::from(text.as_str()).to_string()).map(|text| text[1..text.len() - 1].to_owned()).collect();
        shown.extend(escaped);
    }
    let mut kept: Vec<String> = Vec::new();
    for text in shown {
        if !kept.contains(&text) && (text == secret || searchable(&text)) {
            kept.push(text);
        }
    }
    kept
}

/// The start and end of the quoted text that `text[start..end]` ends, `None` when no quote closes it there. The two quotes around a
/// text are escaped alike, and what is escaped inside it stands before the closing one as whole escapes.
fn quoted_text(text: &str, start: usize, end: usize) -> Option<(usize, usize)> {
    let escapes = |at: usize| text[..at].bytes().rev().take_while(|byte| *byte == b'\\').count();
    let closing = end + text[end..].bytes().take_while(|byte| *byte == b'\\').count();
    if !text[closing..].starts_with('"') {
        return None;
    }
    let opening = text[..start].rmatch_indices('"').map(|(at, _)| at).find(|at| (escapes(closing) + 1).is_multiple_of(escapes(*at) + 1))?;
    let to = closing - escapes(opening);
    (start < to).then_some((opening + 1, to))
}

/// `end`, or the end of the quoted text that `text[start..end]` ends when that is before it: the last backslash of a secret can be
/// the first one of the closing quote's escape, which stays.
fn within_quotes(text: &str, start: usize, end: usize) -> usize {
    quoted_text(text, start, end).map_or(end, |(_, to)| to.min(end))
}

/// Where the next occurrence of `secret` (non-empty) in `text` starts and ends.
fn whole(text: &str, secret: &str, from: usize) -> Option<(usize, usize)> {
    let start = text[from..].find(secret)? + from;
    Some((start, within_quotes(text, start, start + secret.len())))
}

/// Whether a cut can have ended the quoted text `shown`, which would have gone on with `next`: with it the text is longer than one
/// of [`CUTS`], as it stands or as what the JSON string text it is spells.
fn ends_at_a_cut(shown: &str, next: char) -> bool {
    let units = utf16_len(shown);
    CUTS.iter().any(|cut| units <= *cut && *cut < units + next.len_utf16())
        || serde_json::from_str::<String>(&format!("\"{shown}\"")).is_ok_and(|spelled| spelled != shown && ends_at_a_cut(&spelled, next))
}

/// Where the next beginning of `secret` stands in `text` that a cut ended: one that ends a quoted text of the length a cut leaves
/// (true), or one as long as the shortest cut (false). Any other one goes on as an ordinary word may, and is left.
fn cut(text: &str, secret: &str, from: usize) -> Option<(usize, usize, bool)> {
    let head = secret.char_indices().nth(search_floor()).map(|(at, _)| &secret[..at])?;
    let mut at = from;
    while let Some(start) = text[at..].find(head).map(|i| i + at) {
        let shared: usize = text[start..].chars().zip(secret.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a.len_utf8()).sum();
        if let Some(next) = secret[shared..].chars().next() {
            let end = within_quotes(text, start, start + shared);
            let ends_quoted = quoted_text(text, start, start + shared).is_some_and(|(from, to)| ends_at_a_cut(&text[from..to], next));
            if ends_quoted || utf16_len(&text[start..end]) >= CUTS[0] {
                return Some((start, end, ends_quoted));
            }
        }
        at = start + text[start..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

/// `text` with each occurrence that `find` names, from a place in the text on, replaced by `marker`, except one lying
/// entirely inside markers. An occurrence that partly overlaps a marker replaces that marker
/// whole, so no marker is left broken.
fn redact_found(text: &str, marker: &str, find: impl Fn(&str, usize) -> Option<(usize, usize)>) -> String {
    let spans = marker_spans(text);
    let mut next = String::new();
    let mut copied = 0;
    let mut at = find(text, 0);
    while let Some((start, end)) = at {
        let touched: Vec<&(usize, usize)> = spans.iter().filter(|(from, to)| *from < end && start < *to).collect();
        let mut reach = start;
        for (from, to) in touched.iter().map(|span| **span) {
            if from > reach {
                break;
            }
            reach = reach.max(to);
        }
        if reach >= end {
            let step = text[start..].chars().next().map_or(1, char::len_utf8);
            at = find(text, start + step);
            continue;
        }
        let from = start.min(touched.first().map_or(start, |span| span.0));
        let to = end.max(touched.last().map_or(end, |span| span.1));
        next.push_str(if from > copied { &text[copied..from] } else { "" });
        next.push_str(marker);
        copied = to;
        at = find(text, to);
    }
    next.push_str(&text[copied..]);
    next
}

/// `text` with every one of `secrets` (non-empty) replaced by `marker` in each of its [`spellings`],
/// longest first, so a secret containing a shorter one is replaced whole, and then what a cut left of
/// one; passes repeated until no secret occurs outside the markers: a replacement can join a secret
/// that holds marker text (`a[redacted]`) to the text before it, so one pass is not enough. The
/// result is stable.
pub fn redact_secrets(text: &str, secrets: &[String], marker: &str) -> String {
    let mut spelled: Vec<String> = secrets.iter().flat_map(|secret| spellings(secret)).collect();
    spelled.sort_by_key(|text| std::cmp::Reverse(utf16_len(text)));
    let mut out = text.to_owned();
    loop {
        let before = out.clone();
        for secret in &spelled {
            out = redact_found(&out, marker, |text, from| whole(text, secret, from));
        }
        // Spellings begin alike: the one the text is written in goes on to the cut, where another stops before it or runs past the
        // closing quote.
        let nearest = |text: &str, from: usize| {
            let found = spelled.iter().filter_map(|secret| cut(text, secret, from));
            found.min_by_key(|(start, end, ends_quoted)| (*start, !ends_quoted, std::cmp::Reverse(*end))).map(|(start, end, _)| (start, end))
        };
        out = redact_found(&out, marker, nearest);
        if out == before {
            return out;
        }
    }
}

#[derive(Default)]
struct Sessions {
    secrets: HashMap<String, Vec<String>>,
    focused: HashSet<String>,
}

/// The filled secrets and secret-field focus of every session. Never printed: it has no `Debug`.
#[derive(Default)]
pub struct SessionSecrets {
    sessions: Mutex<Sessions>,
}

impl SessionSecrets {
    pub fn new() -> Self {
        Self::default()
    }

    fn held(&self) -> MutexGuard<'_, Sessions> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// `remember`: `value` is hidden from `session` until `forget`: every non-empty value is kept,
    /// so a field holding it is masked in place whatever its length ([`Self::holds`]), and replies
    /// are searched for it when it is [`searchable`]. A username is no secret and is never
    /// registered. An empty value hides nothing (replacing it would mark every character
    /// boundary), so it is not kept.
    pub fn remember(&self, session: &str, value: &str) {
        if session.is_empty() || value.is_empty() {
            return;
        }
        let mut sessions = self.held();
        let secrets = sessions.secrets.entry(session.to_owned()).or_default();
        if !secrets.iter().any(|secret| secret == value) {
            secrets.push(value.to_owned());
        }
    }

    /// `secretsOf`, in the order they were filled.
    pub fn secrets_of(&self, session: &str) -> Vec<String> {
        self.held().secrets.get(session).cloned().unwrap_or_default()
    }

    /// Whether `value` is, whole, a secret `session` filled, of any length: a field showing it is where that secret is known to be.
    pub fn holds(&self, session: &str, value: &str) -> bool {
        self.held().secrets.get(session).is_some_and(|secrets| secrets.iter().any(|secret| secret == value))
    }

    /// The [`searchable`] secrets of `session`, longest first (UTF-16 length, ties in fill order).
    pub(super) fn searched(&self, session: &str) -> Vec<String> {
        let mut secrets: Vec<String> = self.secrets_of(session).into_iter().filter(|secret| searchable(secret)).collect();
        secrets.sort_by_key(|secret| std::cmp::Reverse(utf16_len(secret)));
        secrets
    }

    /// `redact`: `text` with every secret [`Self::searched`] for replaced by [`REDACTED_MARKER`]; markers already in `text` are
    /// left as they are.
    pub fn redact(&self, session: &str, text: &str) -> String {
        redact_secrets(text, &self.searched(session), REDACTED_MARKER)
    }

    /// `forget`: the session ended; its secrets and focus leave memory.
    pub fn forget(&self, session: &str) {
        let mut sessions = self.held();
        sessions.secrets.remove(session);
        sessions.focused.take(session);
    }

    /// `armFocus`: a secret field of `session` may hold focus; captures are withheld.
    pub fn arm_focus(&self, session: &str) {
        self.held().focused.insert(session.to_owned());
    }

    pub fn clear_focus(&self, session: &str) {
        self.held().focused.take(session);
    }

    pub fn focus_armed(&self, session: &str) -> bool {
        self.held().focused.contains(session)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `format_value` of the computer helper: breaks to one space, trimmed, cut at `maximum` UTF-16 units, quotes made single.
    fn shown(value: &str, maximum: usize) -> String {
        let mut line = String::new();
        let mut in_break = false;
        for character in value.chars() {
            let breaks = matches!(character, '\r' | '\n' | '\t');
            if !breaks {
                line.push(character);
            } else if !in_break {
                line.push(' ');
            }
            in_break = breaks;
        }
        let mut cut = String::new();
        for character in line.trim().chars() {
            if utf16_len(&cut) + character.len_utf16() > maximum {
                break;
            }
            cut.push(character);
        }
        cut.replace('"', "'")
    }

    /// Made-up secrets as a field shows them: cut at each length an observation cuts at, on their own and after other text, with
    /// their quotes changed, and in a reply's JSON text, once and nested. Nothing of the secret is left in any of them.
    #[test]
    fn a_cut_or_escaped_secret_is_hidden_wherever_an_observation_shows_it() {
        let secrets = [
            format!("Vq7-{}", "k9Zt\"q'\\mW3 ".repeat(14)),
            format!("\r\n가짜 비밀 \"번호\"\\\n{}\t끝", "둘째 줄 0x7F\r\n".repeat(20)),
            "C:\\made\\up \"pass\"\nword".to_owned(),
        ];
        for secret in &secrets {
            let held = SessionSecrets::new();
            held.remember("s1", secret);
            for maximum in [40, 80, 120, 200, 300] {
                for before in ["", "login: "] {
                    let value = shown(&format!("{before}{secret}"), maximum);
                    // The break the secret begins with is a space of its own after other text.
                    let before = if !before.is_empty() && secret.starts_with('\r') { "login:  " } else { before };
                    let line = format!("[s3:e0] Edit \"Token\" id=\"token\" value=\"{value}\" @10,20");
                    let reply = serde_json::json!({ "text": line, "elements": [{ "name": "Token", "value": value }] }).to_string();
                    let nested = serde_json::json!({ "error": reply }).to_string();
                    let want = format!("value=\"{before}[redacted]\" @10,20");
                    assert!(held.redact("s1", &line).ends_with(&want), "{maximum}: {}", held.redact("s1", &line));
                    let clean = serde_json::json!({
                        "text": format!("[s3:e0] Edit \"Token\" id=\"token\" value=\"{before}[redacted]\" @10,20"),
                        "elements": [{ "name": "Token", "value": format!("{before}[redacted]") }],
                    })
                    .to_string();
                    assert_eq!(held.redact("s1", &reply), clean, "{maximum}");
                    assert_eq!(held.redact("s1", &nested), serde_json::json!({ "error": clean }).to_string(), "{maximum}");
                }
            }
            for whole in [secret.clone(), secret.replace("\r\n", "\n"), secret.replace("\r\n", "\n").replace('\n', "\r\n")] {
                assert_eq!(held.redact("s1", &format!("wrote {whole}!")), "wrote [redacted]!");
                let quoted = serde_json::json!({ "text": whole }).to_string();
                assert_eq!(held.redact("s1", &quoted), r#"{"text":"[redacted]"}"#);
            }
        }
    }

    /// Wherever in a secret the cut falls after other text, what is left of it is hidden once it is long enough to search for, and the
    /// text around it stays whole: the quote that closes it, and the reply's JSON.
    #[test]
    fn a_secret_cut_after_other_text_is_hidden_at_every_place_a_cut_falls() {
        for secret in [format!("Vq7-{}", "k9Zt\"q'\\mW3 ".repeat(14)), "C:\\made\\up \"pass\" \\\\ and the rest of it, which goes on".to_owned()] {
            let held = SessionSecrets::new();
            held.remember("s1", &secret);
            for maximum in CUTS {
                for left in search_floor()..=30 {
                    let before = format!("{}\\ ", "a".repeat(maximum - left - 2));
                    let value = shown(&format!("{before}{secret}"), maximum);
                    let reply = serde_json::json!({ "text": format!("value=\"{value}\" @1"), "value": value }).to_string();
                    let nested = serde_json::json!({ "error": reply }).to_string();
                    let clean = serde_json::json!({ "text": format!("value=\"{before}[redacted]\" @1"), "value": format!("{before}[redacted]") }).to_string();
                    assert_eq!(held.redact("s1", &reply), clean, "{maximum} {left}");
                    assert_eq!(held.redact("s1", &nested), serde_json::json!({ "error": clean }).to_string(), "{maximum} {left}");
                }
            }
        }
    }

    /// The beginning of a secret that is an ordinary word, also at the end of a long quoted text no cut ended, a short secret, and a
    /// secret whose one-line spelling is short leave ordinary text as it is.
    #[test]
    fn ordinary_text_that_begins_like_a_secret_stays() {
        let held = SessionSecrets::new();
        for secret in ["password-93!x", "4821", "\n\n\n\n\nok"] {
            held.remember("s1", secret);
        }
        let ordinary = "[s1:e4821] Edit \"Password\" id=\"password\" value=\"ok, the password was reset 4821 times\" @1,2 password";
        assert_eq!(held.redact("s1", ordinary), ordinary);
        let long = "[s1:e2] Text \"Type the new one into the box below the old password\" @1,2";
        assert_eq!(held.redact("s1", long), long);
    }

    /// The browser engine registers each box of an eight-box code and the code they spell: every box is held, so a field
    /// showing one is masked in place, but replies are searched for the code alone.
    #[test]
    fn the_boxes_of_a_code_are_held_and_only_the_code_is_searched_for() {
        let secrets = SessionSecrets::new();
        let code = "DC1T5E2A";
        for character in code.chars() {
            secrets.remember("s1", &character.to_string());
        }
        secrets.remember("s1", code);
        let ordinary = "UNTRUSTED PAGE CONTENT\n[p1-s2-e3] textbox\n[lines 1-250] {\"maxResults\":5}";
        assert_eq!(secrets.redact("s1", ordinary), ordinary);
        assert_eq!(secrets.redact("s1", &format!("code {code} accepted")), "code [redacted] accepted");
        assert!(code.chars().all(|character| secrets.holds("s1", &character.to_string())));
        assert!(secrets.holds("s1", code) && !secrets.holds("s1", "DC1") && !secrets.holds("s2", "5"));
    }

    /// A Computer Use reply is JSON text, which spells `\` and `"` with a `\` before them; a text that only begins like a secret
    /// is none.
    #[test]
    fn a_secret_is_hidden_as_it_is_and_inside_json_and_its_beginning_is_not() {
        let secrets = SessionSecrets::new();
        let phrase = "first \"half\" and C:\\end";
        let key: String = (0..100).map(|n| format!("k{n:03}")).collect();
        secrets.remember("s1", phrase);
        secrets.remember("s1", &key);
        assert_eq!(secrets.redact("s1", &format!("reads {phrase}.")), "reads [redacted].");
        assert_eq!(secrets.redact("s1", &serde_json::json!({ "value": phrase, "name": &key }).to_string()), r#"{"value":"[redacted]","name":"[redacted]"}"#);
        // As long as the shortest cut of an observation, a beginning is hidden as what a cut left.
        let alike = format!("{}-other", &key[..CUTS[0] - 1]);
        assert_eq!(secrets.redact("s1", &alike), alike);
        assert!(secrets.holds("s1", phrase) && !secrets.holds("s1", &key[..120]));
    }
}
