//! Secret redaction for what compaction keeps or sends: `key: value` pairs in
//! raw strings, and tool-call arguments of messages kept verbatim.

use std::borrow::Cow;
use std::sync::LazyLock;

use mixdog_js::JsRegex;
use mixdog_js::is_js_space;
use mixdog_js::js_trim;
use regex::Captures;
use regex::Regex;
use serde_json::Value as JsonValue;

use crate::message::AgentMessage;

const KEY_WORD: &str = "(?:api[_-]?key|authorization|auth|cookie|credential|passwd|password|refresh[_-]?token|secret|token)";
const CAMEL_WORD: &str = "(?:Api[_-]?Key|Authorization|Auth|Cookie|Credential|Passwd|Password|Refresh[_-]?Token|Secret|Token)";
const REDACTED: &str = "[redacted]";

static KEY: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(&format!(r"(?:^|[_-]){KEY_WORD}(?:$|[_-])"), "i"));
static KEY_CAMEL: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(&format!("[a-z0-9]{CAMEL_WORD}s?$"), ""));

/// Opening marker of a PEM private-key block.
static PEM_PRIVATE_KEY_BEGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----").expect("constant pattern"));
/// Closing marker, matched only where a block's body ends.
static PEM_PRIVATE_KEY_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----").expect("constant pattern"));
/// Credentials embedded in URLs (`scheme://[user]:pass@host`), excluding user-only authority like `ssh://git@host`.
/// The second group is an image digest (`name:tag@sha256:`), which is not a credential.
static URL_CREDENTIALS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"([A-Za-z][A-Za-z0-9+.-]*://)[^/\s:@"'<>]*:[^@\s/"'<>]+@(sha(?:256|384|512):)?"#).expect("constant pattern"));
/// Standalone `Bearer <token>` / `Basic <b64>` auth values.
static AUTH_SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i:(?-u:\b)(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{12,})").expect("constant pattern"));
/// Bare provider/credential token shapes, aligned with `mixdog-ai` and `mixdog-browser-rules`.
static BARE_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?-u:\b)(?:sk-ant-[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9_-]{12,}|(?:rk|pk)-(?:live-|test-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})(?-u:\b)",
    )
    .expect("constant pattern")
});

/// One raw-pair matcher. `from_start` begins a search at index 0 and may open at the start of
/// the text; `after` is the same pattern for a search resumed past index 0 (`lastIndex > 0`
/// in Node), where `^` can no longer match, so it is searched on the remaining slice.
struct RawKey {
    from_start: JsRegex,
    after: JsRegex,
}

impl RawKey {
    fn new(body: &str, flags: &str) -> Self {
        Self {
            // `:(?!:)` leaves path separators (`auth::refresh`) intact while keeping `=`, `==`, `===`, and single `:` redacting.
            // A PowerShell environment assignment (`$env:API_TOKEN = …`) opens its key after the drive-like `$env:`.
            from_start: JsRegex::new_static(&format!(r#"((?:^|[\s,{{(?&]|\$[Ee][Nn][Vv]:)["']?{body}["']?\s*(?::(?!:)|=)\s*)"#), flags),
            after: JsRegex::new_static(&format!(r#"((?:[\s,{{(?&]|\$[Ee][Nn][Vv]:)["']?{body}["']?\s*(?::(?!:)|=)\s*)"#), flags),
        }
    }

    /// `exec` with `lastIndex = search`: the matched range in `text`.
    fn find_at(&self, text: &str, search: usize) -> Option<std::ops::Range<usize>> {
        if search == 0 {
            return self.from_start.find(text);
        }
        self.after.find(&text[search..]).map(|r| search + r.start..search + r.end)
    }
}

/// The two raw-pair matchers: any-case sensitive words with an optional
/// prefix/suffix segment, and case-sensitive camelCase keys.
static RAW_KEYS: LazyLock<[RawKey; 2]> = LazyLock::new(|| {
    let full = format!("(?:[A-Za-z0-9_-]*[_-])?{KEY_WORD}(?:[_-][A-Za-z0-9_-]*)?");
    [RawKey::new(&full, "i"), RawKey::new(&format!("[A-Za-z0-9_-]*[a-z0-9]{CAMEL_WORD}"), "")]
});
static HEADER_STYLE: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(r":\s*$", ""));

pub fn is_sensitive_key(key: &str) -> bool {
    KEY.is_match(key) || KEY_CAMEL.is_match(key)
}

/// Words joined by `-`, `.`, `_`, `/` or `~` (`rust-analyzer`, `src/compact/redact.rs`,
/// `HTTP-handling`): each part letters only, in one case or capitalized. A credential
/// mixes digits or case inside a part.
fn is_wordy(token: &str) -> bool {
    token.split(['-', '.', '_', '/', '~']).all(|part| {
        let bytes = part.as_bytes();
        bytes.len() <= 24
            && bytes.iter().all(u8::is_ascii_alphabetic)
            && (bytes.iter().all(u8::is_ascii_uppercase) || bytes.iter().skip(1).all(u8::is_ascii_lowercase))
    })
}

fn skip_hws(text: &str, mut pos: usize) -> usize {
    let bytes = text.as_bytes();
    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
        pos += 1;
    }
    pos
}

fn next_line_start(text: &str, pos: usize) -> Option<usize> {
    let rest = &text[pos..];
    if rest.starts_with("\r\n") {
        Some(pos + 2)
    } else if rest.starts_with('\n') {
        Some(pos + 1)
    } else if rest.starts_with("\\r\\n") {
        Some(pos + 4)
    } else if rest.starts_with("\\n") {
        Some(pos + 2)
    } else {
        None
    }
}

fn scan_pem_line_end(text: &str, start: usize) -> (usize, bool) {
    let bytes = text.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' | b'\n' => return (i, false),
            b'"' | b'\'' => return (i, true),
            b'\\' if text[i..].starts_with("\\n") || text[i..].starts_with("\\r\\n") => return (i, false),
            _ => i += 1,
        }
    }
    (bytes.len(), false)
}

fn is_pem_header_line(trimmed: &str) -> bool {
    let Some((name, _)) = trimmed.split_once(':') else {
        return false;
    };
    !name.is_empty() && name.as_bytes()[0].is_ascii_uppercase() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_pem_body_line(trimmed: &str) -> bool {
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-')) {
        return false;
    }
    let without_padding = trimmed.trim_end_matches('=');
    if !without_padding.contains('=') {
        return true;
    }
    // PGP CRC24 armor checksum (`=xxxx`).
    trimmed.starts_with('=') && trimmed.len() == 5 && !trimmed[1..].contains('=')
}

/// End of the key block opened at `begin_end`: its armor headers and body lines, and the END
/// line when one closes them. Anything else between two markers (code that names both) stays.
fn pem_block_end(text: &str, begin_end: usize) -> usize {
    let body_end = pem_body_end(text, begin_end);
    let Some(line_start) = next_line_start(text, skip_hws(text, body_end)) else {
        return body_end;
    };
    let marker = skip_hws(text, line_start);
    PEM_PRIVATE_KEY_END.find(&text[marker..]).map_or(body_end, |found| marker + found.end())
}

fn pem_body_end(text: &str, begin_end: usize) -> usize {
    let mut committed = begin_end;
    let mut pos = begin_end;
    let mut in_body = false;
    while let Some(line_start) = next_line_start(text, skip_hws(text, pos)) {
        let (line_end, hit_quote) = scan_pem_line_end(text, line_start);
        let trimmed = text[line_start..line_end].trim_matches([' ', '\t']);
        if trimmed.is_empty() {
            if in_body || hit_quote {
                break;
            }
            pos = line_end;
            continue;
        }
        let header = !in_body && is_pem_header_line(trimmed);
        if !header && !is_pem_body_line(trimmed) {
            break;
        }
        in_body |= !header;
        committed = line_end;
        pos = line_end;
        if hit_quote {
            break;
        }
    }
    committed
}

fn redact_pem_blocks(text: &str) -> Cow<'_, str> {
    if !text.contains("PRIVATE KEY") {
        return Cow::Borrowed(text);
    }
    let mut last = 0;
    let mut out: Option<String> = None;
    while let Some(found) = PEM_PRIVATE_KEY_BEGIN.find_at(text, last) {
        let end = pem_block_end(text, found.end());
        let buf = out.get_or_insert_with(|| String::with_capacity(text.len()));
        buf.push_str(&text[last..found.start()]);
        buf.push_str(REDACTED);
        last = end;
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&text[last..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(text),
    }
}

fn redact_secret_shapes_cow(text: Cow<'_, str>) -> Cow<'_, str> {
    let after_url =
        URL_CREDENTIALS.replace_all(&text, |caps: &Captures<'_>| if caps.get(2).is_some() { caps[0].to_owned() } else { format!("{}{REDACTED}@", &caps[1]) });
    let s1: &str = match &after_url {
        Cow::Owned(s) => s,
        Cow::Borrowed(_) => &text,
    };
    let after_auth = AUTH_SCHEME.replace_all(s1, |caps: &Captures<'_>| {
        if is_wordy(&caps[1]) {
            caps[0].to_owned()
        } else {
            let full = &caps[0];
            format!("{}{REDACTED}", &full[..full.len() - caps[1].len()])
        }
    });
    let s2: &str = match &after_auth {
        Cow::Owned(s) => s,
        Cow::Borrowed(_) => s1,
    };
    // Only the two-letter prefixes double as ordinary kebab-case ids (`sk-learn-compatible-api`).
    let kebab_id = |token: &str| ["sk-", "rk-", "pk-"].iter().any(|prefix| token.starts_with(prefix)) && is_wordy(token);
    let after_bare = BARE_SECRET.replace_all(s2, |caps: &Captures<'_>| if kebab_id(&caps[0]) { caps[0].to_owned() } else { REDACTED.to_owned() });
    match after_bare {
        Cow::Owned(s) => Cow::Owned(s),
        Cow::Borrowed(_) => match after_auth {
            Cow::Owned(s) => Cow::Owned(s),
            Cow::Borrowed(_) => match after_url {
                Cow::Owned(s) => Cow::Owned(s),
                Cow::Borrowed(_) => text,
            },
        },
    }
}

pub(super) fn redact_raw_secret_cow(text: &str) -> Cow<'_, str> {
    if text.is_empty() {
        return Cow::Borrowed("");
    }
    // Redact PEM blocks before key-value matching so `key=-----BEGIN ...` cannot leave body lines behind.
    let mut value = redact_pem_blocks(text);
    for key in RAW_KEYS.iter() {
        let Some(first) = key.find_at(&value, 0) else {
            continue;
        };
        let mut out = String::with_capacity(value.len());
        let mut last = 0;
        let mut next_match = Some(first);
        while let Some(found) = next_match {
            let prefix_end = found.end;
            out.push_str(&value[last..prefix_end]);
            let rest = &value[prefix_end..];
            let mut end = prefix_end;
            let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\''));
            if let Some(quote) = quote {
                end += 1;
                match value[end..].find(quote) {
                    Some(close) => end += close + 1,
                    None => end = value.len(),
                }
            } else {
                let header = HEADER_STYLE.is_match(&value[found.clone()]);
                let stop = |c: char| {
                    if header { matches!(c, ',' | ')' | '}' | '\n') } else { matches!(c, ',' | ')' | '}') || is_js_space(c) }
                };
                end += rest.find(stop).unwrap_or(rest.len());
            }
            out.push_str(REDACTED);
            last = end;
            next_match = key.find_at(&value, end);
        }
        out.push_str(&value[last..]);
        value = Cow::Owned(out);
    }
    redact_secret_shapes_cow(value)
}

/// Redacts PEM private keys, `key: value` / `key=value` secret pairs, URL
/// credentials, and bare provider/auth token shapes inside a raw string before
/// any cut can split a secret across a boundary.
pub fn redact_raw_secret_string(text: &str) -> String {
    redact_raw_secret_cow(text).into_owned()
}

/// Redaction-only walk of an argument value: shape and key order stay;
/// returns whether anything changed.
fn redact_value(value: &mut JsonValue, key: &str) -> bool {
    if is_sensitive_key(key) {
        let changed = value.as_str() != Some(REDACTED);
        *value = JsonValue::String(REDACTED.to_owned());
        return changed;
    }
    match value {
        JsonValue::String(text) => {
            let redacted = redact_raw_secret_cow(text);
            let changed = redacted.as_ref() != text.as_str();
            if changed {
                *text = redacted.into_owned();
            }
            changed
        }
        JsonValue::Array(items) => items.iter_mut().fold(false, |changed, item| redact_value(item, "") | changed),
        JsonValue::Object(map) => map.iter_mut().fold(false, |changed, (k, v)| redact_value(v, k) | changed),
        _ => false,
    }
}

/// Copy-on-write redaction walk: allocates nothing when no field changes.
fn redact_value_cow(value: &JsonValue, key: &str) -> Option<JsonValue> {
    if is_sensitive_key(key) {
        return (value.as_str() != Some(REDACTED)).then(|| JsonValue::String(REDACTED.to_owned()));
    }
    match value {
        JsonValue::String(text) => {
            let redacted = redact_raw_secret_cow(text);
            (redacted.as_ref() != text.as_str()).then(|| JsonValue::String(redacted.into_owned()))
        }
        JsonValue::Array(items) => {
            let mut out: Option<Vec<JsonValue>> = None;
            for (i, item) in items.iter().enumerate() {
                if let Some(changed) = redact_value_cow(item, "") {
                    let vec = out.get_or_insert_with(|| {
                        let mut v = Vec::with_capacity(items.len());
                        v.extend_from_slice(&items[..i]);
                        v
                    });
                    vec.push(changed);
                } else if let Some(vec) = &mut out {
                    vec.push(item.clone());
                }
            }
            out.map(JsonValue::Array)
        }
        JsonValue::Object(map) => {
            let mut out: Option<serde_json::Map<String, JsonValue>> = None;
            for (i, (k, v)) in map.iter().enumerate() {
                if let Some(changed) = redact_value_cow(v, k) {
                    let next = out.get_or_insert_with(|| {
                        let mut m = serde_json::Map::with_capacity(map.len());
                        for (pk, pv) in map.iter().take(i) {
                            m.insert(pk.clone(), pv.clone());
                        }
                        m
                    });
                    next.insert(k.clone(), changed);
                } else if let Some(next) = &mut out {
                    next.insert(k.clone(), v.clone());
                }
            }
            out.map(JsonValue::Object)
        }
        _ => None,
    }
}

/// A tool call's arguments with secrets redacted, shape kept (a string stays
/// a string); `None` when nothing changed, so the original stays byte-exact.
pub(super) fn redact_arguments(arguments: &JsonValue) -> Option<JsonValue> {
    match arguments {
        JsonValue::String(raw) => {
            let trimmed = js_trim(raw);
            if trimmed.starts_with(['[', '{'])
                && let Ok(mut parsed) = serde_json::from_str::<JsonValue>(trimmed)
            {
                return redact_value(&mut parsed, "").then(|| JsonValue::String(mixdog_js::json_stringify(&parsed)));
            }
            let redacted = redact_raw_secret_cow(raw);
            (redacted.as_ref() != raw.as_str()).then(|| JsonValue::String(redacted.into_owned()))
        }
        JsonValue::Object(_) | JsonValue::Array(_) => redact_value_cow(arguments, ""),
        _ => None,
    }
}

/// Redacts tool-call arguments on `message`, borrowing unchanged messages without cloning.
pub(super) fn redact_message_tool_calls_cow(message: &AgentMessage) -> Cow<'_, AgentMessage> {
    let calls = &message.message.tool_calls;
    if calls.is_empty() {
        return Cow::Borrowed(message);
    }
    let mut owned: Option<AgentMessage> = None;
    for (idx, call) in calls.iter().enumerate() {
        if let Some(redacted) = redact_arguments(&call.arguments) {
            let msg = owned.get_or_insert_with(|| message.clone());
            msg.message.tool_calls[idx].arguments = redacted;
        }
    }
    match owned {
        Some(msg) => Cow::Owned(msg),
        None => Cow::Borrowed(message),
    }
}

/// Messages kept verbatim through compaction with the secrets of their tool
/// calls redacted; structure, order and pairing are untouched.
pub fn redact_tool_call_secrets(messages: &[AgentMessage]) -> Vec<AgentMessage> {
    let mut copy = messages.to_vec();
    redact_tool_call_secrets_in_place(&mut copy);
    copy
}

pub(super) fn redact_tool_call_secrets_in_place(messages: &mut [AgentMessage]) {
    for message in messages {
        for call in &mut message.message.tool_calls {
            if let Some(redacted) = redact_arguments(&call.arguments) {
                call.arguments = redacted;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::redact_raw_secret_string;

    #[test]
    fn owned_redaction_reuses_calls_and_preserves_unmodified_json_text() {
        use mixdog_core_api::domain::provider::ToolCall;
        use serde_json::json;

        let call = |id: &str, arguments| ToolCall { id: id.into(), name: "read".into(), arguments, native_type: None };
        let original = [super::AgentMessage::assistant("kept", vec![call("a", json!({"nested":[{"password":null}]})), call("b", json!(" { \"safe\" : 1 } "))])];
        let mut owned = original.clone();
        let calls = owned[0].tool_calls().as_ptr();
        super::redact_tool_call_secrets_in_place(&mut owned);
        assert_eq!(owned[0].tool_calls().as_ptr(), calls);
        assert_eq!(owned[0].tool_calls()[0].arguments, json!({"nested":[{"password":"[redacted]"}]}));
        assert_eq!(owned[0].tool_calls()[1].arguments, json!(" { \"safe\" : 1 } "));
        assert_eq!(super::redact_tool_call_secrets(&original), owned);
        assert_eq!(original[0].tool_calls()[0].arguments, json!({"nested":[{"password":null}]}));
    }

    #[test]
    fn a_powershell_environment_assignment_of_a_secret_is_masked() {
        assert_eq!(redact_raw_secret_string(r#"$env:GITHUB_TOKEN="gh-value-1"; npm publish"#), "$env:GITHUB_TOKEN=[redacted]; npm publish");
        assert_eq!(redact_raw_secret_string("$Env:API_KEY = abc123 ; deploy"), "$Env:API_KEY = [redacted] ; deploy");
        assert_eq!(redact_raw_secret_string(r#"$env:PATH = "C:\bin""#), r#"$env:PATH = "C:\bin""#, "a variable that names no secret stays");
    }

    #[test]
    fn sound_precheck_matches_full_redaction_across_all_secret_families() {
        use serde_json::json;
        use std::borrow::Cow;

        let fixed_samples = [
            "plain text without secrets",
            "short",
            "myRefreshToken=abc123456",
            "userApi_Key: xyz987",
            "userApi-Key=xyz987",
            "ba\u{017f}ic abcdef1234567890",
            "Bearer abcdef1234567890",
            "https://alice:hunter2@example.com/path",
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg==\n-----END PRIVATE KEY-----",
            "token sk-ant-1234567890abcdef",
            "key ghp_1234567890abcdef1234",
            "aws AKIA1234567890ABCDEF",
            "gcp AIzaSyD12345678901234567890123456789012",
            "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig12345678",
        ];
        let mut generated: Vec<String> = fixed_samples.iter().map(|s| (*s).to_owned()).collect();
        for i in 0..8usize {
            let tail = format!("{i:02}AbCdEf9876543210");
            generated.push(format!("sk-ant-prod-{tail}"));
            generated.push(format!("sk-proj-{tail}"));
            generated.push(format!("rk-live-{tail}"));
            generated.push(format!("pk-test-{tail}"));
            generated.push(format!("gho_{tail}"));
            generated.push(format!("github_pat_{tail}"));
            generated.push(format!("xoxb-12345-{tail}"));
            generated.push(format!("ASIA{i}234567890ABCDEF"));
            generated.push(format!("AIza{:0<35}", format!("Sy{i}AbCdEf")));
            generated.push(format!("eyJ{tail}.eyJ{tail}.sig{tail}"));
            generated.push(format!("https://user{i}:pass{tail}@api.example.com/v1"));
            generated.push(format!("Authorization: Bearer {tail}"));
            generated.push(format!("$env:SECRET_TOKEN=\"{tail}\""));
            generated.push(format!("-----BEGIN RSA PRIVATE KEY-----\nMIIE{tail}\n-----END RSA PRIVATE KEY-----"));
            // Non-secret lookalikes must stay intact and borrow without allocating.
            generated.push(format!("sk-learn-compatible-api-{i} ssh://git@host/repo img:tag@sha256:abcdef0123456789"));
        }
        for sample in &generated {
            let full = redact_raw_secret_string(sample);
            let cow = super::redact_raw_secret_cow(sample);
            assert_eq!(cow.as_ref(), full.as_str(), "cow redaction diverged on {sample:?}");
            if full == *sample {
                assert!(matches!(cow, Cow::Borrowed(_)), "unchanged text should borrow without cloning: {sample:?}");
            } else {
                assert!(full.contains("[redacted]"), "secret family should redact: {sample:?}");
            }
        }
        // Escaped JSON key and camelCase key must still redact.
        let escaped = json!(r#"{"\u0070assword":"s3cret"}"#);
        assert_eq!(super::redact_arguments(&escaped), Some(json!(r#"{"password":"[redacted]"}"#)));
        let camel_refresh = json!({"myRefreshToken": "tok-123"});
        assert_eq!(super::redact_arguments(&camel_refresh), Some(json!({"myRefreshToken": "[redacted]"})));
    }
}
