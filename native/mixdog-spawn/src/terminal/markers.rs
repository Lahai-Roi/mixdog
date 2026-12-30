//! Command activity of one tab, read from the private OSC markers Mixdog's shell integration
//! prints:
//!   ESC ] 697 ; P BEL        a prompt is showing
//!   ESC ] 697 ; C BEL        the line just entered starts running
//!   ESC ] 697 ; D ; <n> BEL  the command finished with exit code n
//!   ESC ] 697 ; W ; <width> ; <length> ; <keys> BEL  a line is read behind a prompt (see [`PromptLine`])
//! (ST = ESC \ is accepted in place of BEL.) The scanner removes every complete marker from the
//! stream before it is buffered or shown, so a replay trimmed mid-sequence can never expose
//! marker text. It works on bytes, on the reader thread.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::time::Duration;

use mixdog_rt::TimerHandle;

use super::prompt_line::PromptLine;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Marker {
    Prompt,
    Start,
    Done { exit_code: Option<i64> },
    Line(PromptLine),
}

const PREFIX: &[u8] = b"\x1b]697;";
/// Longest marker body worth waiting for across chunks ("D;-2147483648").
const MAX_BODY: usize = 24;

fn parse(body: &[u8]) -> Option<Marker> {
    match body {
        b"P" => Some(Marker::Prompt),
        b"C" => Some(Marker::Start),
        b"D" => Some(Marker::Done { exit_code: None }),
        _ if body.starts_with(b"W;") => PromptLine::parse(std::str::from_utf8(&body[2..]).ok()?).map(Marker::Line),
        _ => {
            let digits = body.strip_prefix(b"D;")?;
            let negative = digits.first() == Some(&b'-');
            let digits = if negative { &digits[1..] } else { digits };
            if digits.is_empty() || digits.len() > 10 || !digits.iter().all(u8::is_ascii_digit) {
                return None;
            }
            let value: i64 = std::str::from_utf8(digits).ok()?.parse().ok()?;
            Some(Marker::Done { exit_code: Some(if negative { -value } else { value }) })
        }
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    haystack.get(from..)?.windows(needle.len()).position(|w| w == needle).map(|at| at + from)
}

/// Streaming marker reader and stripper over decoded text. Positions and the 24-character
/// marker bound count UTF-16 units, as the Node twin counts string indices. A chunk ending where
/// a marker may begin holds that tail back until the next chunk (or [`flush`](Self::flush))
/// decides it; every complete marker is removed from the returned text. The tail is released on
/// the next chunk, at the end of the stream, or by the tab's 50 ms flush ([`crate::terminal::HELD_FLUSH`]).
#[derive(Default)]
pub struct MarkerScanner {
    carry: String,
}

impl MarkerScanner {
    /// Release held-back text as output.
    pub fn flush(&mut self) -> String {
        std::mem::take(&mut self.carry)
    }

    /// Text is held back, waiting for the chunk that decides whether it starts a marker.
    pub fn is_holding(&self) -> bool {
        !self.carry.is_empty()
    }

    /// Zero-copy scan over valid UTF-8: borrows `data` when `carry` is empty and no marker is present.
    pub fn scan_cow<'a>(&mut self, data: &'a str) -> (Cow<'a, str>, Vec<Marker>) {
        let input: Cow<'a, str> = if self.carry.is_empty() {
            Cow::Borrowed(data)
        } else {
            let mut combined = std::mem::take(&mut self.carry);
            combined.push_str(data);
            Cow::Owned(combined)
        };
        let bytes = input.as_bytes();
        let first = find_bytes(bytes, PREFIX, 0);
        if first.is_none() && matches!(input, Cow::Borrowed(_)) {
            let held = (1..=(PREFIX.len() - 1).min(bytes.len())).rev().find(|&len| bytes.ends_with(&PREFIX[..len])).unwrap_or(0);
            if held == 0 {
                return (Cow::Borrowed(data), Vec::new());
            }
            let split = bytes.len() - held;
            self.carry.push_str(&data[split..]);
            return (Cow::Borrowed(&data[..split]), Vec::new());
        }
        let mut markers = Vec::new();
        let mut out = String::with_capacity(input.len());
        let mut from = 0usize;
        let mut next_match = first;
        while let Some(start) = next_match {
            let body = start + PREFIX.len();
            let rest = &input[body..];
            let mut u16_off = 0usize;
            let mut found_end: Option<(usize, usize)> = None;
            let mut exceeded = false;
            let mut chars = rest.char_indices().peekable();
            while let Some((byte_rel, ch)) = chars.next() {
                if u16_off > MAX_BODY {
                    exceeded = true;
                    break;
                }
                if ch == '\x07' {
                    found_end = Some((byte_rel, 1));
                    break;
                }
                if ch == '\x1b' && chars.peek().is_some_and(|&(_, next)| next == '\\') {
                    found_end = Some((byte_rel, 2));
                    break;
                }
                u16_off += ch.len_utf16();
            }
            if found_end.is_none() && u16_off > MAX_BODY {
                exceeded = true;
            }
            let search = match (found_end, exceeded) {
                (None, false) => {
                    // Unterminated so far: hold it for the rest.
                    out.push_str(&input[from..start]);
                    self.carry.push_str(&input[start..]);
                    return (Cow::Owned(out), markers);
                }
                (None, true) => body,
                (Some((end_rel, term_len)), _) => {
                    let body_bytes = &rest.as_bytes()[..end_rel];
                    if body_bytes.is_ascii() {
                        if let Some(marker) = parse(body_bytes) {
                            markers.push(marker);
                        }
                    }
                    out.push_str(&input[from..start]);
                    from = body + end_rel + term_len;
                    from
                }
            };
            next_match = find_bytes(bytes, PREFIX, search);
        }
        // A chunk ending inside the prefix itself ("…\x1b]69").
        let held = (1..=(PREFIX.len() - 1).min(bytes.len() - from)).rev().find(|&len| bytes.ends_with(&PREFIX[..len])).unwrap_or(0);
        out.push_str(&input[from..bytes.len() - held]);
        if held > 0 {
            self.carry.push_str(&input[bytes.len() - held..]);
        }
        (Cow::Owned(out), markers)
    }

    pub fn scan(&mut self, data: &str) -> (String, Vec<Marker>) {
        let (out, markers) = self.scan_cow(data);
        (out.into_owned(), markers)
    }
}

#[derive(Default)]
pub struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    /// Zero-copy UTF-8 streaming decode: borrows `bytes` when `pending` is empty and no replacement is needed.
    pub fn push_cow<'a>(&mut self, bytes: &'a [u8]) -> Cow<'a, str> {
        if self.pending.is_empty() {
            match std::str::from_utf8(bytes) {
                Ok(valid) => return Cow::Borrowed(valid),
                Err(error) if error.error_len().is_none() => {
                    let (valid, after) = bytes.split_at(error.valid_up_to());
                    self.pending.extend_from_slice(after);
                    // `valid_up_to()` guarantees `valid` is valid UTF-8.
                    return Cow::Borrowed(std::str::from_utf8(valid).expect("valid UTF-8 prefix"));
                }
                Err(_) => {}
            }
        }
        let mut owned_input;
        let mut rest: &[u8] = if self.pending.is_empty() {
            bytes
        } else {
            owned_input = std::mem::take(&mut self.pending);
            owned_input.extend_from_slice(bytes);
            owned_input.as_slice()
        };
        let mut text = String::with_capacity(rest.len());
        loop {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    text.push_str(valid);
                    return Cow::Owned(text);
                }
                Err(error) => {
                    let (valid, after) = rest.split_at(error.valid_up_to());
                    text.push_str(std::str::from_utf8(valid).expect("valid UTF-8 prefix"));
                    match error.error_len() {
                        None => {
                            self.pending.extend_from_slice(after);
                            return Cow::Owned(text);
                        }
                        Some(length) => {
                            text.push('\u{FFFD}');
                            rest = &after[length..];
                        }
                    }
                }
            }
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.push_cow(bytes).into_owned()
    }

    /// The end of the stream: a character left incomplete is lost.
    pub fn finish(&mut self) -> String {
        if std::mem::take(&mut self.pending).is_empty() { String::new() } else { "\u{FFFD}".to_owned() }
    }
}

/// `finished`: a command completed while no view had the tab focused; the next focus clears it
/// back to `idle`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ActivityState {
    Idle,
    Running,
    Finished,
}

impl ActivityState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::Finished => "finished",
        }
    }
}

/// How long a view's focus holds without being renewed (`TERMINAL_FOCUS_LEASE_MS`): the renderer renews it every 10 s while it
/// shows the tab, so a window that vanished without closing its connection cannot keep the tab focused.
pub const FOCUS_LEASE: Duration = Duration::from_secs(30);

/// The lease of one view's focus: which arming is current, and its timer.
struct FocusLease {
    epoch: u64,
    timer: Option<TimerHandle>,
}

impl FocusLease {
    fn cancel(self) {
        if let Some(timer) = self.timer {
            let _ = timer.cancel();
        }
    }
}

/// One tab's activity state. Starts unknown (`None`); only markers move it, so a shell without
/// integration never leaves unknown. A view's focus lasts until it unfocuses, its connection
/// closes, or its lease ([`FOCUS_LEASE`]) lapses unrenewed.
pub struct ActivityTracker {
    current: Option<ActivityState>,
    focus: BTreeSet<String>,
    leases: BTreeMap<String, FocusLease>,
    last_epoch: u64,
    infer_start_from_submit: bool,
    /// The shell was given a line ([`Self::may_be_busy`]).
    submitted: bool,
    /// The shell exited ([`Self::exit`]): the state stays ended, whatever its last output or a view still reports.
    ended: bool,
}

impl ActivityTracker {
    /// `infer_start_from_submit`: the integration reports prompts only (cmd), so a line
    /// submitted at a prompt is what starts a command.
    pub fn new(infer_start_from_submit: bool) -> Self {
        Self { current: None, focus: BTreeSet::new(), leases: BTreeMap::new(), last_epoch: 0, infer_start_from_submit, submitted: false, ended: false }
    }

    pub fn state(&self) -> Option<ActivityState> {
        self.current
    }

    fn set(&mut self, state: Option<ActivityState>) -> Option<Option<ActivityState>> {
        if self.ended || self.current == state {
            return None;
        }
        self.current = state;
        Some(state)
    }

    /// Each method returns the new state when it changed.
    pub fn marker(&mut self, marker: Marker) -> Option<Option<ActivityState>> {
        if marker == Marker::Start {
            return self.set(Some(ActivityState::Running));
        }
        if self.current == Some(ActivityState::Running) {
            let next = if self.focus.is_empty() { ActivityState::Finished } else { ActivityState::Idle };
            return self.set(Some(next));
        }
        if marker == Marker::Prompt && self.current.is_none() {
            return self.set(Some(ActivityState::Idle));
        }
        None
    }

    /// Input written to the PTY (keystrokes, pastes, agent commands).
    pub fn input(&mut self, data: &str) -> Option<Option<ActivityState>> {
        let submits = data.contains('\r');
        self.submitted |= submits;
        let settled = matches!(self.current, Some(ActivityState::Idle | ActivityState::Finished));
        if !self.infer_start_from_submit || !settled || !submits {
            return None;
        }
        self.set(Some(ActivityState::Running))
    }

    /// Whether the shell may be at work: it reports a command running, or it reports nothing (a WSL shell, one without the integration)
    /// and was given a line, whose end nothing tells.
    pub fn may_be_busy(&self) -> bool {
        self.current.map_or(self.submitted && !self.ended, |state| state == ActivityState::Running)
    }

    /// `client` names one view (a connection). Focusing clears `finished`.
    pub fn set_focus(&mut self, client: &str, focused: bool) -> Option<Option<ActivityState>> {
        if !focused {
            self.focus.remove(client);
            if let Some(lease) = self.leases.remove(client) {
                lease.cancel();
            }
            return None;
        }
        self.focus.insert(client.to_owned());
        if self.current == Some(ActivityState::Finished) {
            return self.set(Some(ActivityState::Idle));
        }
        None
    }

    /// Starts (or renews) the lease of `client`'s focus: `arm` is given the arming's number and returns the timer that, at the end of the
    /// lease, calls [`Self::lapse_focus`] with it. A renewal replaces the earlier timer.
    pub fn lease_focus(&mut self, client: &str, arm: impl FnOnce(u64) -> Option<TimerHandle>) {
        self.last_epoch += 1;
        let epoch = self.last_epoch;
        let timer = arm(epoch);
        if let Some(old) = self.leases.insert(client.to_owned(), FocusLease { epoch, timer }) {
            old.cancel();
        }
    }

    /// The lease numbered `epoch` of `client`'s focus ran out: the focus ends. A lease renewed since (another number) or ended is left.
    pub fn lapse_focus(&mut self, client: &str, epoch: u64) {
        if self.leases.get(client).is_some_and(|lease| lease.epoch == epoch) {
            self.leases.remove(client);
            self.focus.remove(client);
        }
    }

    /// The shell exited: nothing reports any more.
    pub fn exit(&mut self) -> Option<Option<ActivityState>> {
        self.focus.clear();
        for (_, lease) in std::mem::take(&mut self.leases) {
            lease.cancel();
        }
        let change = self.set(None);
        self.ended = true;
        change
    }
}

#[cfg(test)]
mod focus_lease {
    use super::*;

    fn finished_after_a_command(tracker: &mut ActivityTracker) -> Option<ActivityState> {
        tracker.marker(Marker::Start);
        tracker.marker(Marker::Done { exit_code: Some(0) });
        tracker.state()
    }

    /// A prompt the shell printed before it was ended can be read after the end: the ended tab stays ended (it was reported idle again,
    /// after its end, and counted as a live terminal).
    #[test]
    fn a_marker_read_after_the_exit_does_not_revive_the_activity() {
        let mut tracker = ActivityTracker::new(false);
        tracker.marker(Marker::Prompt);
        assert_eq!(tracker.exit(), Some(None));
        assert_eq!(tracker.marker(Marker::Prompt), None);
        assert_eq!(tracker.marker(Marker::Start), None);
        assert_eq!(tracker.state(), None);
    }

    #[test]
    fn a_shell_is_idle_only_where_it_says_so_or_was_given_nothing_to_do() {
        let mut silent = ActivityTracker::new(false);
        assert!(!silent.may_be_busy(), "nothing was asked of it");
        silent.input("ls");
        assert!(!silent.may_be_busy(), "a line not entered yet");
        silent.input("\r");
        assert!(silent.may_be_busy());
        silent.exit();
        assert!(!silent.may_be_busy());

        let mut reporting = ActivityTracker::new(false);
        reporting.input("ls\r");
        assert!(reporting.may_be_busy(), "typed ahead of the first prompt");
        reporting.marker(Marker::Prompt);
        assert!(!reporting.may_be_busy());
        reporting.marker(Marker::Start);
        assert!(reporting.may_be_busy());
        reporting.marker(Marker::Done { exit_code: Some(0) });
        assert!(!reporting.may_be_busy());
    }

    /// A view whose focus lease lapses no longer counts as focused: a command that completes then leaves the tab `finished`, not `idle`
    /// (a window that vanished without closing its connection cannot keep a tab focused).
    #[test]
    fn a_lapsed_focus_no_longer_keeps_the_tab_idle() {
        let mut tracker = ActivityTracker::new(false);
        tracker.set_focus("view", true);
        tracker.lease_focus("view", |_| None);
        tracker.lapse_focus("view", tracker.last_epoch);
        assert!(!tracker.focused_by("view"));
        assert_eq!(finished_after_a_command(&mut tracker), Some(ActivityState::Finished));
    }

    /// A renewal makes the earlier arming's lapse stale: the focus stands.
    #[test]
    fn a_renewed_focus_survives_the_earlier_lapse() {
        let mut tracker = ActivityTracker::new(false);
        tracker.set_focus("view", true);
        tracker.lease_focus("view", |_| None);
        let first = tracker.last_epoch;
        tracker.set_focus("view", true);
        tracker.lease_focus("view", |_| None);
        tracker.lapse_focus("view", first);
        assert!(tracker.focused_by("view"));
        assert_eq!(finished_after_a_command(&mut tracker), Some(ActivityState::Idle));
    }

    /// An unfocus ends the lease with the focus; a later lapse of its arming finds nothing.
    #[test]
    fn an_unfocus_ends_the_lease() {
        let mut tracker = ActivityTracker::new(false);
        tracker.set_focus("view", true);
        tracker.lease_focus("view", |_| None);
        let epoch = tracker.last_epoch;
        tracker.set_focus("view", false);
        tracker.set_focus("other", true);
        tracker.lapse_focus("view", epoch);
        assert!(tracker.focused_by("other"));
        assert!(!tracker.focused_by("view"));
    }

    /// The lease is the 30 s of `TERMINAL_FOCUS_LEASE_MS`, longer than the renderer's 10 s renewal.
    #[test]
    fn the_lease_is_thirty_seconds() {
        assert_eq!(FOCUS_LEASE, Duration::from_secs(30));
    }

    /// M2: normal UTF-8 and ANSI-colored chunks borrow without copying or UTF-16 round-trips; markers still strip cleanly.
    #[test]
    fn decoder_and_scanner_borrow_plain_and_ansi_chunks_with_zero_copies() {
        let mut decoder = Utf8Decoder::default();
        let mut scanner = MarkerScanner::default();

        let plain = b"\x1b[32mhello world\x1b[0m line 2 \xf0\x9f\x98\x80\r\n";
        let decoded = decoder.push_cow(plain);
        assert!(matches!(decoded, Cow::Borrowed(_)), "valid UTF-8 borrows input bytes");
        let (scanned, markers) = scanner.scan_cow(&decoded);
        assert!(matches!(scanned, Cow::Borrowed(_)), "plain/ANSI output borrows without copying");
        assert!(markers.is_empty());
        assert_eq!(scanned.as_bytes(), plain);

        // Trailing partial UTF-8 sequence still borrows the valid prefix.
        let partial = b"prefix\xf0\x9f";
        let decoded_prefix = decoder.push_cow(partial);
        assert!(matches!(decoded_prefix, Cow::Borrowed("prefix")));
        let decoded_rest = decoder.push_cow(b"\x98\x80tail");
        assert_eq!(decoded_rest, "😀tail");

        // Markers with BEL, ST, split across chunks, and UTF-16 MAX_BODY=24 non-BMP boundary.
        let (out1, m1) = scanner.scan_cow("a\x1b]697;P\x07b\x1b]697;D;-7\x1b\\c\x1b]69");
        assert_eq!(out1, "abc");
        assert_eq!(m1, vec![Marker::Prompt, Marker::Done { exit_code: Some(-7) }]);
        assert!(scanner.is_holding());
        let (out2, m2) = scanner.scan_cow("7;C\x07d");
        assert_eq!(out2, "d");
        assert_eq!(m2, vec![Marker::Start]);
        assert!(!scanner.is_holding());

        // 12 emojis = 24 UTF-16 units (at MAX_BODY): held as unterminated; 13 emojis = 26 > MAX_BODY: not held.
        let twelve = format!("\x1b]697;{}", "😀".repeat(12));
        let (o12, _) = scanner.scan_cow(&twelve);
        assert_eq!(o12, "");
        assert!(scanner.is_holding());
        assert_eq!(scanner.flush(), twelve);

        let thirteen = format!("\x1b]697;{}", "😀".repeat(13));
        let (o13, _) = scanner.scan_cow(&thirteen);
        assert_eq!(o13, thirteen);
        assert!(!scanner.is_holding());
    }
}
