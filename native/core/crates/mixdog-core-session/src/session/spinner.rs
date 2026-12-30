//! The running turn's spinner as Node's TUI store sets it when a turn begins (`turn.mjs` `runTurn`: `busy: true` and a spinner
//! whose verb is `pickVerb(turn.index)`, `labels.mjs:7-9`, over the shared pool, `spinner-verbs.mjs`; `turn.index` is the
//! session's completed turns, `beginTurn`'s `getState().stats.turns`).

use serde_json::Value;
use serde_json::json;

/// `spinner-verbs.mjs` `SPINNER_VERBS`, in order.
const SPINNER_VERBS: [&str; 187] = [
    "Accomplishing",
    "Actioning",
    "Actualizing",
    "Architecting",
    "Baking",
    "Beaming",
    "Beboppin'",
    "Befuddling",
    "Billowing",
    "Blanching",
    "Bloviating",
    "Boogieing",
    "Boondoggling",
    "Booping",
    "Bootstrapping",
    "Brewing",
    "Bunning",
    "Burrowing",
    "Calculating",
    "Canoodling",
    "Caramelizing",
    "Cascading",
    "Catapulting",
    "Cerebrating",
    "Channeling",
    "Channelling",
    "Choreographing",
    "Churning",
    "Clauding",
    "Coalescing",
    "Cogitating",
    "Combobulating",
    "Composing",
    "Computing",
    "Concocting",
    "Considering",
    "Contemplating",
    "Cooking",
    "Crafting",
    "Creating",
    "Crunching",
    "Crystallizing",
    "Cultivating",
    "Deciphering",
    "Deliberating",
    "Determining",
    "Dilly-dallying",
    "Discombobulating",
    "Doing",
    "Doodling",
    "Drizzling",
    "Ebbing",
    "Effecting",
    "Elucidating",
    "Embellishing",
    "Enchanting",
    "Envisioning",
    "Evaporating",
    "Fermenting",
    "Fiddle-faddling",
    "Finagling",
    "Flambéing",
    "Flibbertigibbeting",
    "Flowing",
    "Flummoxing",
    "Fluttering",
    "Forging",
    "Forming",
    "Frolicking",
    "Frosting",
    "Gallivanting",
    "Galloping",
    "Garnishing",
    "Generating",
    "Gesticulating",
    "Germinating",
    "Gitifying",
    "Grooving",
    "Gusting",
    "Harmonizing",
    "Hashing",
    "Hatching",
    "Herding",
    "Honking",
    "Hullaballooing",
    "Hyperspacing",
    "Ideating",
    "Imagining",
    "Improvising",
    "Incubating",
    "Inferring",
    "Infusing",
    "Ionizing",
    "Jitterbugging",
    "Julienning",
    "Kneading",
    "Leavening",
    "Levitating",
    "Lollygagging",
    "Manifesting",
    "Marinating",
    "Meandering",
    "Metamorphosing",
    "Misting",
    "Moonwalking",
    "Moseying",
    "Mulling",
    "Mustering",
    "Musing",
    "Nebulizing",
    "Nesting",
    "Newspapering",
    "Noodling",
    "Nucleating",
    "Orbiting",
    "Orchestrating",
    "Osmosing",
    "Perambulating",
    "Percolating",
    "Perusing",
    "Philosophising",
    "Photosynthesizing",
    "Pollinating",
    "Pondering",
    "Pontificating",
    "Pouncing",
    "Precipitating",
    "Prestidigitating",
    "Processing",
    "Proofing",
    "Propagating",
    "Puttering",
    "Puzzling",
    "Quantumizing",
    "Razzle-dazzling",
    "Razzmatazzing",
    "Recombobulating",
    "Reticulating",
    "Roosting",
    "Ruminating",
    "Sautéing",
    "Scampering",
    "Schlepping",
    "Scurrying",
    "Seasoning",
    "Shenaniganing",
    "Shimmying",
    "Simmering",
    "Skedaddling",
    "Sketching",
    "Slithering",
    "Smooshing",
    "Sock-hopping",
    "Spelunking",
    "Spinning",
    "Sprouting",
    "Stewing",
    "Sublimating",
    "Swirling",
    "Swooping",
    "Symbioting",
    "Synthesizing",
    "Tempering",
    "Thinking",
    "Thundering",
    "Tinkering",
    "Tomfoolering",
    "Topsy-turvying",
    "Transfiguring",
    "Transmuting",
    "Twisting",
    "Undulating",
    "Unfurling",
    "Unravelling",
    "Vibing",
    "Waddling",
    "Wandering",
    "Warping",
    "Whatchamacalliting",
    "Whirlpooling",
    "Whirring",
    "Whisking",
    "Wibbling",
    "Working",
    "Wrangling",
    "Zesting",
    "Zigzagging",
];

/// `labels.mjs` `pickVerb(turn)`.
pub(crate) fn pick_verb(turn: u64) -> &'static str {
    SPINNER_VERBS[((turn * 7 + 3) % SPINNER_VERBS.len() as u64) as usize]
}

/// The spinner `runTurn` sets as the turn begins: requesting, nothing received yet.
pub(crate) fn started(turn: u64, started_at: i64) -> Value {
    json!({
        "active": true,
        "verb": pick_verb(turn),
        "startedAt": started_at,
        "responseLength": 0,
        "inputTokens": 0,
        "outputTokens": 0,
        "mode": "requesting",
    })
}

/// How often a flowing stream refreshes `lastStreamDeltaAt` on the spinner.
pub(crate) const STREAM_DELTA_PUBLISH: std::time::Duration = std::time::Duration::from_millis(3_000);

/// The spinner fields of a semantic stream delta: `lastStreamDeltaAt` (the core's clock, which tells a client the value is a new
/// one) and `lastStreamDeltaAgeMs`, how long ago the delta came, so a client counts silence on its own clock from the moment it
/// receives the value and never subtracts its clock from the core's. A read recounts the age ([`project_stream_delta`]).
pub(crate) fn stream_delta_fields(at: i64, age_ms: i64) -> Vec<(&'static str, Value)> {
    vec![("lastStreamDeltaAt", json!(at)), ("lastStreamDeltaAgeMs", json!(age_ms.max(0)))]
}

/// Both stream-delta fields ending, at a boundary where the model's stream starts over or stops being the phase.
pub(crate) fn stream_delta_cleared_fields() -> Vec<(&'static str, Value)> {
    vec![("lastStreamDeltaAt", Value::Null), ("lastStreamDeltaAgeMs", Value::Null)]
}

pub(crate) fn holds_stream_delta(spinner: Option<&Value>) -> bool {
    spinner.and_then(|spinner| spinner.get("lastStreamDeltaAt")).is_some_and(|held| !held.is_null())
}

/// The rate limit of a run's stream-delta stamps: one publication per [`STREAM_DELTA_PUBLISH`], the newest delta inside the
/// window held until it opens. The window and the wait for it run on one monotonic clock; the core's wall clock is only the
/// stamp that is published.
#[derive(Default)]
pub(crate) struct StreamDeltas {
    window_ends: Option<tokio::time::Instant>,
    pending: Option<(i64, tokio::time::Instant)>,
}

impl StreamDeltas {
    /// A semantic delta at `mono` (stamped `wall_ms`): the fields to publish now, else the delta waits as the pending one.
    pub(crate) fn note(&mut self, mono: tokio::time::Instant, wall_ms: i64) -> Option<Vec<(&'static str, Value)>> {
        if self.window_ends.is_some_and(|ends| mono < ends) {
            self.pending = Some((wall_ms, mono));
            return None;
        }
        self.window_ends = Some(mono + STREAM_DELTA_PUBLISH);
        self.pending = None;
        Some(stream_delta_fields(wall_ms, 0))
    }

    /// The pending delta's fields once the window has opened at `mono`.
    pub(crate) fn flush(&mut self, mono: tokio::time::Instant) -> Option<Vec<(&'static str, Value)>> {
        let (at, noted) = self.pending?;
        if self.window_ends.is_some_and(|ends| mono < ends) {
            return None;
        }
        self.pending = None;
        self.window_ends = Some(mono + STREAM_DELTA_PUBLISH);
        let age = i64::try_from(mono.saturating_duration_since(noted).as_millis()).unwrap_or(i64::MAX);
        Some(stream_delta_fields(at, age))
    }

    /// When the pending delta may be published; `None` when none is pending.
    pub(crate) fn due(&self) -> Option<tokio::time::Instant> {
        self.pending?;
        Some(self.window_ends.unwrap_or_else(tokio::time::Instant::now))
    }

    /// A boundary: nothing published or pending carries over.
    pub(crate) fn clear(&mut self) {
        *self = Self::default();
    }
}

/// `lastStreamDeltaAgeMs` of a spinner at `now_ms`, from the stamp the state retains: a spinner read long after it was published
/// shows the silence that has passed, not the age it was published with.
pub(crate) fn project_stream_delta(spinner: &mut Value, now_ms: i64) {
    let Some(held) = spinner.as_object_mut() else { return };
    if let Some(at) = held.get("lastStreamDeltaAt").and_then(Value::as_i64).filter(|at| *at > 0) {
        held.insert("lastStreamDeltaAgeMs".to_owned(), json!((now_ms - at).max(0)));
    }
}

/// [`project_stream_delta`] on an encoded frame, as [`project_retry_bytes`] does for the retry wait: the digits of
/// `"lastStreamDeltaAgeMs":<ms>` of the frame's spinner are replaced with the age from its `"lastStreamDeltaAt":<ms>`. `None`
/// when the frame holds no stamp (a null has no digits).
pub(crate) fn project_stream_delta_bytes(frame: &[u8], now_ms: i64) -> Option<Vec<u8>> {
    const SPINNER: &[u8] = b"\"spinner\":{";
    let from = frame.windows(SPINNER.len()).position(|window| window == SPINNER)? + SPINNER.len();
    let body = &frame[from..];
    let (stamp_at, stamp_len) = digits_after(body, b"\"lastStreamDeltaAt\":")?;
    let at: i64 = std::str::from_utf8(&body[stamp_at..stamp_at + stamp_len]).ok()?.parse().ok()?;
    let (age_at, age_len) = digits_after(body, b"\"lastStreamDeltaAgeMs\":")?;
    let (start, end) = (from + age_at, from + age_at + age_len);
    let mut out = Vec::with_capacity(frame.len());
    out.extend_from_slice(&frame[..start]);
    out.extend_from_slice((now_ms - at).max(0).to_string().as_bytes());
    out.extend_from_slice(&frame[end..]);
    Some(out)
}

/// The key of the running turn's spinner for the time its closed waits on the person (an approval, a question it asked) took,
/// which its elapsed time leaves out.
pub(crate) const PAUSED_MS: &str = "pausedMs";
/// The key of the running turn's spinner for when the wait on the person that is open now began (0: none is).
pub(crate) const PAUSED_SINCE: &str = "pausedSince";

/// A run's waits on the person: the closed ones' total, and when the open one began.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Paused {
    pub total: i64,
    pub since: Option<i64>,
}

impl Paused {
    /// The open wait closes at `at`, into the total.
    pub(crate) fn close(&mut self, at: i64) {
        self.total += self.since.take().map_or(0, |since| (at - since).max(0));
    }
}

/// Wall-clock milliseconds on the core's clock, the one `retryAt` is stamped on.
pub(crate) fn core_now_ms() -> i64 {
    super::Clock::now_ms(&super::SystemClock)
}

/// The wait left until `retry_at` (the core's clock), never below 0; 0 when the retry names no deadline.
fn remaining_ms(retry_at: i64, now_ms: i64) -> i64 {
    if retry_at > 0 { (retry_at - now_ms).max(0) } else { 0 }
}

/// Optional structured fields carried by a provider retry stage beside `retryAt` and `retryInMs`.
const RETRY_STAGE_KEYS: [&str; 4] = ["reasonClass", "attempt", "max", "waitMs"];

/// What a run stage sets on the retained spinner (`applyStageChange`, `turn-stream.mjs`), as the fields `patch_spinner` merges: the
/// mode, the verb, the retry's identity (`retryAt`, the core's clock) with the wait left at `now_ms` (`retryInMs`), and the
/// structured retry stage fields (`reasonClass`, `attempt`, `max`, `waitMs`) when present. `None` when no spinner is shown (a stage
/// delivered after the turn ended never brings it back), when the mode is already shown, or for a stage the run's own phases carry
/// (streaming, tool use, approval). A stage ends on the next phase that sets the mode; the retry fields end with `reconnecting`
/// ([`end_retry`]).
pub(crate) fn stage_fields(spinner: Option<&Value>, stage: &str, detail: Option<&Value>, now_ms: i64) -> Option<Vec<(&'static str, Value)>> {
    let spinner = spinner?;
    let mode = match stage {
        "reconnecting" => {
            // A retry the provider's ladder names carries its deadline and structured stage fields; an account switch carries only its text.
            let retry_at = detail.and_then(|detail| detail.get("retryAt")).and_then(Value::as_i64).unwrap_or(0).max(0);
            let message =
                detail.and_then(|detail| detail.get("message")).and_then(Value::as_str).filter(|message| !message.is_empty()).unwrap_or("Reconnecting");
            let mut fields = vec![
                ("mode", json!("reconnecting")),
                ("verb", json!(message)),
                ("retryAt", json!(retry_at)),
                ("retryInMs", json!(remaining_ms(retry_at, now_ms))),
            ];
            let attempt = detail.and_then(|detail| detail.get("attempt")).and_then(Value::as_u64).filter(|n| *n > 0);
            if let Some(attempt) = attempt {
                let reason_class =
                    detail.and_then(|detail| detail.get("reasonClass")).and_then(Value::as_str).filter(|s| !s.is_empty()).map_or(Value::Null, |s| json!(s));
                let max = detail.and_then(|detail| detail.get("max")).and_then(Value::as_u64).filter(|n| *n > 0).map_or(Value::Null, |n| json!(n));
                let wait_ms = detail.and_then(|detail| detail.get("waitMs")).and_then(Value::as_u64).map_or(Value::Null, |n| json!(n));
                fields.push(("reasonClass", reason_class));
                fields.push(("attempt", json!(attempt)));
                fields.push(("max", max));
                fields.push(("waitMs", wait_ms));
            } else {
                for key in RETRY_STAGE_KEYS {
                    if spinner.get(key).is_some_and(|held| !held.is_null()) {
                        fields.push((key, Value::Null));
                    }
                }
            }
            return Some(fields);
        }
        "requesting" => "requesting",
        "model_thinking" => "model-thinking",
        "compacting" => "compacting",
        _ => return None,
    };
    if spinner.get("mode").and_then(Value::as_str) == Some(mode) {
        return None;
    }
    let verb = spinner.get("verb").cloned().unwrap_or(Value::Null);
    let mut fields = vec![("mode", json!(mode)), ("verb", verb), ("retryAt", Value::Null), ("retryInMs", Value::Null)];
    if mode == "compacting" {
        fields.push(("compactingStartedAt", json!(now_ms)));
    }
    Some(fields)
}

/// Mode-scoped spinner fields end when the spinner leaves their mode: retry fields belong to `reconnecting`, and
/// `compactingStartedAt` belongs to `compacting`.
pub(crate) fn end_retry(spinner: &mut serde_json::Map<String, Value>) {
    let is_reconnecting = spinner.get("mode").and_then(Value::as_str) == Some("reconnecting");
    let is_compacting = spinner.get("mode").and_then(Value::as_str) == Some("compacting");
    if !is_reconnecting {
        for key in ["retryAt", "retryInMs", "reasonClass", "attempt", "max", "waitMs"] {
            if spinner.get(key).is_some_and(|held| !held.is_null()) {
                spinner.insert(key.to_owned(), Value::Null);
            }
        }
    }
    if !is_compacting && spinner.get("compactingStartedAt").is_some_and(|held| !held.is_null()) {
        spinner.insert("compactingStartedAt".into(), Value::Null);
    }
}

/// `retryInMs` of a reconnecting spinner at `now_ms`, from the deadline the state retains: a client counts the relative wait down
/// from the moment it receives it and never subtracts its own clock from `retryAt`.
pub(crate) fn project_retry(spinner: &mut Value, now_ms: i64) {
    let Some(held) = spinner.as_object_mut() else { return };
    if held.get("mode").and_then(Value::as_str) != Some("reconnecting") {
        return;
    }
    if let Some(retry_at) = held.get("retryAt").and_then(Value::as_i64).filter(|at| *at > 0) {
        held.insert("retryInMs".to_owned(), json!(remaining_ms(retry_at, now_ms)));
    }
}

/// The digits that follow `key` in `body`: where they start and how many.
fn digits_after(body: &[u8], key: &[u8]) -> Option<(usize, usize)> {
    let start = body.windows(key.len()).position(|window| window == key)? + key.len();
    let count = body[start..].iter().take_while(|byte| byte.is_ascii_digit()).count();
    (count > 0).then_some((start, count))
}

/// [`project_retry`] on an encoded frame, without encoding it again: the digits of `"retryInMs":<ms>` of the frame's spinner are
/// replaced with the wait left from its `"retryAt":<ms>`, wherever the two sit among the spinner's keys (the section keeps its
/// own key order, which is not this function's to assume). `None` when the frame holds no retrying spinner (a null deadline has no
/// digits). The copy is the frame's size; it is made only for a snapshot of a thread that is retrying.
pub(crate) fn project_retry_bytes(frame: &[u8], now_ms: i64) -> Option<Vec<u8>> {
    const SPINNER: &[u8] = b"\"spinner\":{";
    let from = frame.windows(SPINNER.len()).position(|window| window == SPINNER)? + SPINNER.len();
    let body = &frame[from..];
    let (deadline_at, deadline_len) = digits_after(body, b"\"retryAt\":")?;
    let retry_at: i64 = std::str::from_utf8(&body[deadline_at..deadline_at + deadline_len]).ok()?.parse().ok()?;
    let (left_at, left_len) = digits_after(body, b"\"retryInMs\":")?;
    let (start, end) = (from + left_at, from + left_at + left_len);
    let mut out = Vec::with_capacity(frame.len());
    out.extend_from_slice(&frame[..start]);
    out.extend_from_slice(remaining_ms(retry_at, now_ms).to_string().as_bytes());
    out.extend_from_slice(&frame[end..]);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spinner(mode: &str) -> Value {
        json!({ "mode": mode, "verb": "Architecting", "startedAt": 1 })
    }

    fn merged(held: &Value, fields: Vec<(&'static str, Value)>) -> serde_json::Map<String, Value> {
        let mut map = held.as_object().expect("a spinner").clone();
        map.extend(fields.into_iter().map(|(key, value)| (key.to_owned(), value)));
        end_retry(&mut map);
        map
    }

    fn after(base: tokio::time::Instant, ms: u64) -> tokio::time::Instant {
        base + std::time::Duration::from_millis(ms)
    }

    #[test]
    fn stream_delta_stamps_are_rate_limited_and_the_last_delta_of_a_window_is_flushed() {
        let t0 = tokio::time::Instant::now();
        let mut gate = StreamDeltas::default();
        let first = gate.note(t0, 1_000).expect("the first delta publishes");
        assert_eq!(first, vec![("lastStreamDeltaAt", json!(1_000)), ("lastStreamDeltaAgeMs", json!(0))]);
        assert_eq!(gate.due(), None, "nothing pending");
        assert!(gate.note(after(t0, 1_000), 2_000).is_none());
        assert!(gate.note(after(t0, 2_900), 3_900).is_none(), "the newest delta inside the window replaces the pending one");
        assert_eq!(gate.due(), Some(after(t0, 3_000)));
        assert!(gate.flush(after(t0, 2_999)).is_none(), "the window is still shut");
        let flushed = gate.flush(after(t0, 3_000)).expect("the pending delta publishes when the window opens");
        assert_eq!(flushed, vec![("lastStreamDeltaAt", json!(3_900)), ("lastStreamDeltaAgeMs", json!(100))]);
        assert_eq!(gate.due(), None);
        assert!(gate.flush(after(t0, 9_000)).is_none(), "a flushed delta does not publish twice");
        assert!(gate.note(after(t0, 5_999), 6_999).is_none(), "the flush opened a new window");
        assert!(gate.note(after(t0, 6_000), 7_000).is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn a_pending_delta_flushes_on_the_monotonic_deadline_while_the_wall_clock_stands_still() {
        let mut gate = StreamDeltas::default();
        gate.note(tokio::time::Instant::now(), 1_000).expect("the first delta publishes");
        tokio::time::advance(std::time::Duration::from_millis(500)).await;
        assert!(gate.note(tokio::time::Instant::now(), 1_500).is_none());
        let due = gate.due().expect("a delta is pending");
        tokio::time::sleep_until(due).await;
        let flushed = gate.flush(tokio::time::Instant::now()).expect("the deadline is the window's end whatever the wall clock reads");
        assert_eq!(flushed, vec![("lastStreamDeltaAt", json!(1_500)), ("lastStreamDeltaAgeMs", json!(2_500))]);
        assert_eq!(gate.due(), None, "nothing is armed again");
    }

    #[test]
    fn a_boundary_drops_the_stamp_and_the_pending_delta_of_the_attempt_before() {
        let t0 = tokio::time::Instant::now();
        let mut gate = StreamDeltas::default();
        assert!(gate.note(t0, 1_000).is_some());
        assert!(gate.note(after(t0, 500), 1_500).is_none());
        let mut held = merged(&spinner("responding"), stream_delta_fields(1_000, 0));
        assert!(holds_stream_delta(Some(&Value::Object(held.clone()))));
        // A reconnect, then the new request, then a compaction, each ends what the attempt before streamed.
        for stage in ["reconnecting", "requesting", "compacting"] {
            gate.clear();
            assert_eq!(gate.due(), None, "{stage}: no pending delta survives");
            held.extend(stream_delta_cleared_fields().into_iter().map(|(key, value)| (key.to_owned(), value)));
            let held_val = Value::Object(held.clone());
            assert!(!holds_stream_delta(Some(&held_val)), "{stage}: nothing to end twice");
            assert!(held["lastStreamDeltaAt"].is_null() && held["lastStreamDeltaAgeMs"].is_null());
            let fields = stage_fields(Some(&held_val), stage, Some(&json!({ "message": "x" })), 5_000).expect(stage);
            held.extend(fields.into_iter().map(|(key, value)| (key.to_owned(), value)));
            let again = gate.note(after(t0, 10_000), 10_000).expect("the first delta of the new attempt publishes");
            held.extend(again.into_iter().map(|(key, value)| (key.to_owned(), value)));
            assert!(holds_stream_delta(Some(&Value::Object(held.clone()))));
        }
        assert!(!holds_stream_delta(None));
    }

    #[test]
    fn a_read_long_after_the_publication_shows_the_silence_that_has_passed() {
        let mut shown = Value::Object(merged(&spinner("thinking"), stream_delta_fields(1_000_000, 0)));
        project_stream_delta(&mut shown, 1_060_000);
        assert_eq!(shown["lastStreamDeltaAgeMs"], 60_000);
        project_stream_delta(&mut shown, 999_000);
        assert_eq!(shown["lastStreamDeltaAgeMs"], 0, "a read never shows a negative age");
        let mut cleared = Value::Object(merged(&spinner("thinking"), stream_delta_cleared_fields()));
        project_stream_delta(&mut cleared, 1_060_000);
        assert!(cleared["lastStreamDeltaAgeMs"].is_null());
    }

    #[test]
    fn an_encoded_frame_gets_the_age_at_delivery_wherever_the_keys_sit() {
        let frame = br#"{"params":{"state":{"runtime":{"spinner":{"mode":"thinking","lastStreamDeltaAt":1000000,"lastStreamDeltaAgeMs":0,"verb":"x"}}}}}"#;
        let projected = String::from_utf8(project_stream_delta_bytes(frame, 1_060_000).expect("a stamped spinner")).unwrap();
        assert!(projected.contains("\"lastStreamDeltaAgeMs\":60000,") && projected.contains("\"lastStreamDeltaAt\":1000000,"), "{projected}");
        let reordered =
            br#"{"state":{"runtime":{"spinner":{"lastStreamDeltaAgeMs":2900,"quiet":{"quietMs":1},"lastStreamDeltaAt":1000000,"mode":"thinking"}}}}"#;
        let projected = String::from_utf8(project_stream_delta_bytes(reordered, 1_090_000).expect("a stamped spinner")).unwrap();
        assert!(projected.contains("\"lastStreamDeltaAgeMs\":90000,"), "{projected}");
        assert!(project_stream_delta_bytes(br#"{"spinner":{"mode":"requesting","lastStreamDeltaAt":null,"lastStreamDeltaAgeMs":null}}"#, 1).is_none());
    }
}
