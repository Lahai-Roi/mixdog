//! The runtime knobs of a pinned harness preset (Phase 2b, Freedog). They are resolved once from the preset when a Lead
//! conversation is pinned and frozen into its thread header under [`HEADER_KNOBS`], so an open conversation never changes
//! shape when a preset is edited, switched or broken (new conversations only).
//!
//! Every field is optional and `Default` is upstream Mixdog: a reader treats an absent header key, an unparseable value
//! and a `None` field alike as "keep the shipped behaviour". A `mixdog` (or absent) pin never writes the key.

use serde::Deserialize;
use serde::Serialize;
use serde_json::Map;
use serde_json::Value;

/// The thread header key naming the preset a conversation was created with; absent means `mixdog`.
pub const HEADER_PRESET: &str = "harnessPresetId";
/// The preset that is upstream Mixdog: a conversation pinned to it carries no knobs.
pub const MIXDOG_PRESET: &str = "mixdog";
/// The thread header key the frozen knobs live under; written only alongside a non-`mixdog` `harnessPresetId`.
pub const HEADER_KNOBS: &str = "harnessKnobs";

/// A pinned preset's knobs as frozen into the thread header.
#[derive(Clone, PartialEq, Eq, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HarnessKnobs {
    /// `tools.eager.native`: the Lead's default eager tools on a native-exposure route (`load_tool` is the core's).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eager_native: Option<Vec<String>>,
    /// `tools.eager.bridge`: the same on a bridge-exposure route.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eager_bridge: Option<Vec<String>>,
    /// `offload.defaultChars`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offload_default_chars: Option<u64>,
    /// `offload.grepChars`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offload_grep_chars: Option<u64>,
    /// `offload.shellChars` (`bash_session` / `terminal`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offload_shell_chars: Option<u64>,
    /// `offload.previewChars`: head-only preview of a non-view offload.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offload_preview_chars: Option<u64>,
    /// `delivery.shellChars`: the `shell`/`task` delivery cap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_shell_chars: Option<u64>,
    /// `compaction.idleAutoClear`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_auto_clear: Option<bool>,
    /// `compaction.summaryMode`: `smart`, `maintainer` or `self`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_mode: Option<String>,
    /// `loopGuard.repeatFailLimit`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat_fail_limit: Option<u32>,
    /// `guards.todoNudges`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub todo_nudges: Option<bool>,
    /// `guards.shellFileReadNote`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell_file_read_note: Option<bool>,
    /// `meter.enabled`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meter_enabled: Option<bool>,
    /// `meter.fields`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meter_fields: Option<Vec<String>>,
    /// `Some(true)` when the preset's chain holds the shipped `freedog` layer: its neutral `shell`/`task` wording and
    /// relaxed active-turn continuation apply. A preset on `mixdog` keeps the upstream texts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub freedog_wording: Option<bool>,
}

impl HarnessKnobs {
    /// The knobs frozen into `header`; `None` when the header holds none (every unpinned and `mixdog` conversation, and
    /// a conversation pinned before knobs were frozen) or they cannot be read. Knobs count only beside a non-`mixdog`
    /// [`HEADER_PRESET`]: a stray key on an unpinned or `mixdog` header is upstream behaviour.
    pub fn from_header(header: &Map<String, Value>) -> Option<Self> {
        header.get(HEADER_PRESET).and_then(Value::as_str).filter(|preset| *preset != MIXDOG_PRESET)?;
        let value = header.get(HEADER_KNOBS)?;
        if !value.is_object() {
            return None;
        }
        serde_json::from_value(value.clone()).ok()
    }

    /// [`Self::from_header`] of a session value that is a header object.
    pub fn from_session(session: &Value) -> Option<Self> {
        session.as_object().and_then(Self::from_header)
    }

    /// The value written under [`HEADER_KNOBS`].
    pub fn to_header_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or_else(|_| Value::Object(Map::new()))
    }

    /// The Freedog texts apply: the neutral `shell`/`task` descriptions and the relaxed active-turn continuation.
    pub fn neutral_wording(&self) -> bool {
        self.freedog_wording == Some(true)
    }

    /// The per-call subset the tools read.
    pub fn tool_knobs(&self) -> ToolKnobs {
        ToolKnobs {
            grep_chars: self.offload_grep_chars,
            delivery_shell_chars: self.delivery_shell_chars,
            suppress_shell_file_read_note: self.shell_file_read_note == Some(false),
        }
    }
}

/// The knobs a tool call reads ([`super::tool::CallOptions::harness`]); `Default` is upstream behaviour.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct ToolKnobs {
    /// `grep`'s inline limit in UTF-16 units (upstream `GREP_INLINE_MAX`), never above what the route's offload lets through.
    pub grep_chars: Option<u64>,
    /// The `shell`/`task` delivery cap in characters (upstream 6,000 or `MIXDOG_SHELL_DELIVERY_MAX_CHARS`).
    pub delivery_shell_chars: Option<u64>,
    /// Leave out `shell`'s note that a dedicated tool covers a file read.
    pub suppress_shell_file_read_note: bool,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn pinned(knobs: Value) -> Map<String, Value> {
        let mut header = Map::new();
        header.insert(HEADER_PRESET.into(), json!("freedog"));
        header.insert(HEADER_KNOBS.into(), knobs);
        header
    }

    #[test]
    fn absent_or_malformed_knobs_read_as_none_and_default_is_upstream() {
        let mut header = Map::new();
        assert_eq!(HarnessKnobs::from_header(&header), None);
        header.insert(HEADER_KNOBS.into(), json!("x"));
        assert_eq!(HarnessKnobs::from_header(&header), None);
        assert_eq!(HarnessKnobs::from_header(&pinned(json!("x"))), None);
        assert_eq!(HarnessKnobs::from_header(&pinned(json!({ "deliveryShellChars": "many" }))), None);
        assert_eq!(HarnessKnobs::default().tool_knobs(), ToolKnobs::default());
        assert_eq!(HarnessKnobs::default().to_header_value(), json!({}));
    }

    /// Knobs beside no pin or a `mixdog` pin are ignored.
    #[test]
    fn knobs_count_only_beside_a_non_mixdog_pin() {
        let mut header = pinned(json!({ "deliveryShellChars": 24000 }));
        assert!(HarnessKnobs::from_header(&header).is_some());
        header.insert(HEADER_PRESET.into(), json!(MIXDOG_PRESET));
        assert_eq!(HarnessKnobs::from_header(&header), None);
        header.remove(HEADER_PRESET);
        assert_eq!(HarnessKnobs::from_header(&header), None);
        header.insert(HEADER_PRESET.into(), json!(1));
        assert_eq!(HarnessKnobs::from_header(&header), None);
    }

    #[test]
    fn frozen_knobs_round_trip_through_the_header() {
        let knobs = HarnessKnobs {
            eager_native: Some(vec!["shell".into(), "read".into()]),
            offload_grep_chars: Some(50_000),
            delivery_shell_chars: Some(24_000),
            idle_auto_clear: Some(false),
            summary_mode: Some("self".into()),
            shell_file_read_note: Some(false),
            ..HarnessKnobs::default()
        };
        let header = pinned(knobs.to_header_value());
        assert_eq!(HarnessKnobs::from_header(&header), Some(knobs.clone()));
        assert_eq!(
            knobs.tool_knobs(),
            ToolKnobs { grep_chars: Some(50_000), delivery_shell_chars: Some(24_000), suppress_shell_file_read_note: true }
        );
    }
}
