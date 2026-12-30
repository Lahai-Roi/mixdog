//! The per-message token meter: the text projection of a message priced by
//! the text estimator, plus an allowance for each image and document it
//! carries, plus 4 per message.
//!
//! Media is priced by the host that owns the attachment store
//! ([`MediaMeter`]): a document's text form and page count come from bytes
//! this crate never reads.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

use async_trait::async_trait;
use mixdog_core_api::domain::provider::Content;
use mixdog_core_api::domain::provider::ContentPart;
use mixdog_core_api::domain::provider::Role;
use mixdog_js::JsRegex;
use mixdog_protocol::ProviderId;
use serde_json::Value as JsonValue;
use serde_json::json;

use crate::message::AgentMessage;
use mixdog_js::token_estimate::estimate_tokens;
use mixdog_js::token_estimate::estimate_tokens_with_chars_per_token;

/// Measured plain-text density (hundredths of chars/token) for `acp-antigravity` (Gemini 4 Neon):
/// session measurements gave 2.86 chars/tok on handoffs (R²=0.97) and 3.28-3.33 chars/tok on tool
/// results (R²=0.83), matching the harness's 3.0 chars/tok text counter.
pub const ACP_ANTIGRAVITY_CHARS_PER_TOKEN_X100: u16 = 300;

/// Plain-text chars/token density override for a provider whose tokenizer is denser than the
/// default 4.0 floor; `None` leaves Mixdog's own loop providers on the default estimator.
pub fn provider_chars_per_token(provider: &str) -> Option<f64> {
    (provider == "acp-antigravity").then_some(f64::from(ACP_ANTIGRAVITY_CHARS_PER_TOKEN_X100) / 100.0)
}

/// Vision models downscale past this, so no image bills above it; also the
/// flat allowance of an image whose size was never learned.
pub const IMAGE_TOKEN_ALLOWANCE: u64 = 1_568;

const OPAQUE_BYTES_PER_TOKEN: f64 = 3.43;
const OPAQUE_WORD: &str = "opaque ";
pub(crate) const PER_MESSAGE_TOKENS: u64 = 4;

/// What one content part costs in a request.
pub struct PartMeter {
    /// The part's text projection (empty when it has none).
    pub text: String,
    /// Allowance for the media the part carries.
    pub tokens: u64,
}

/// Prices the non-text parts a message carries (images, files, documents);
/// implemented by the owner of the attachment store.
///
/// The meter is synchronous, so what it needs from the store is read first: [`Self::prepare`] is
/// awaited with the messages that are about to be measured.
#[async_trait]
pub trait MediaMeter: Send + Sync {
    fn part(&self, part: &ContentPart) -> PartMeter;

    /// How many tokens [`Self::part`] overstates a PDF part for a provider that takes PDFs as text (its native-document
    /// allowance less the extracted-text allowance); 0 for every other part.
    fn text_pdf_discount(&self, part: &ContentPart) -> u64 {
        let _ = part;
        0
    }

    /// Reads from the store what pricing `messages` needs (the facts of the stored attachments
    /// they carry, the text of the stored text attachments). A meter with nothing to read has
    /// nothing to do. `Err` is a read that failed for now; a blob that is gone for good is priced as gone.
    async fn prepare(&self, messages: &[AgentMessage]) -> Result<(), String> {
        let _ = messages;
        Ok(())
    }
}

/// Pixel size and detail of one image inside a provider-native JSON block.
#[derive(Clone, Debug, PartialEq)]
pub struct JsonImage {
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub detail: String,
}

impl JsonImage {
    fn allowance(&self) -> u64 {
        match (self.width, self.height) {
            (Some(w), Some(h)) => IMAGE_TOKEN_ALLOWANCE.min((w * h / 750.0).ceil() as u64),
            _ => IMAGE_TOKEN_ALLOWANCE,
        }
    }
}

fn number_of(value: Option<&JsonValue>) -> Option<f64> {
    let number = match value? {
        JsonValue::Number(n) => n.as_f64()?,
        JsonValue::String(s) => mixdog_js::string_to_number(s),
        _ => return None,
    };
    (number.is_finite() && number > 0.0).then_some(number)
}

fn first_dimension(values: &[Option<&JsonValue>]) -> Option<f64> {
    values.iter().find_map(|value| number_of(*value))
}

fn string_field<'a>(block: &'a JsonValue, key: &str) -> Option<&'a str> {
    block.get(key).and_then(JsonValue::as_str)
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty())
}

/// Whether a provider-native block is an image (inline, URL, file id or file
/// URI), the way the media normalizer reads one.
fn block_is_image(block: &JsonValue) -> bool {
    let kind = string_field(block, "type");
    let source = block.get("source").filter(|s| s.is_object());
    let inline = block.get("inlineData").or_else(|| block.get("inline_data"));
    if kind == Some("image") {
        if non_empty(string_field(block, "data")).is_some() {
            return true;
        }
        if let Some(source) = source {
            let type_ = string_field(source, "type");
            if type_ == Some("base64") && non_empty(string_field(source, "data")).is_some() {
                return true;
            }
            if type_ == Some("url") && string_field(source, "url").is_some() {
                return true;
            }
            if type_ == Some("file") && non_empty(string_field(source, "file_id")).is_some() {
                return true;
            }
        }
        if non_empty(string_field(block, "uri")).is_some() {
            return true;
        }
    }
    if matches!(kind, Some("image_url" | "input_image")) {
        match block.get("image_url") {
            Some(JsonValue::String(_)) => return true,
            Some(value) if value.get("url").is_some_and(JsonValue::is_string) => return true,
            _ => {}
        }
    }
    if kind == Some("input_image") && non_empty(string_field(block, "file_id")).is_some() {
        return true;
    }
    if inline.is_some_and(|i| non_empty(string_field(i, "data")).is_some()) {
        return true;
    }
    let file_data = block.get("fileData").or_else(|| block.get("file_data"));
    file_data.is_some_and(|f| non_empty(string_field(f, "fileUri")).is_some() || non_empty(string_field(f, "file_uri")).is_some())
}

fn image_of(block: &JsonValue) -> Option<JsonImage> {
    if !block.is_object() || !block_is_image(block) {
        return None;
    }
    let image_url = block.get("image_url").filter(|v| v.is_object());
    let source = block.get("source").filter(|v| v.is_object());
    let inline = block.get("inlineData").or_else(|| block.get("inline_data"));
    let dimensions = block.get("dimensions").filter(|v| v.is_object());
    let dimension = |key: &str| {
        first_dimension(&[
            block.get(key),
            dimensions.and_then(|d| d.get(key)),
            image_url.and_then(|d| d.get(key)),
            source.and_then(|d| d.get(key)),
            inline.and_then(|d| d.get(key)),
        ])
    };
    let detail = [Some(block), image_url, source, inline]
        .into_iter()
        .flatten()
        .find_map(|v| v.get("detail").filter(|d| !d.is_null()))
        .map(|d| match d {
            JsonValue::String(s) => s.to_lowercase(),
            other => mixdog_js::value_to_string(other).to_lowercase(),
        })
        .unwrap_or_else(|| "auto".to_owned());
    Some(JsonImage { width: dimension("width"), height: dimension("height"), detail })
}

/// The images of one provider-native block (or an array/`content` list of
/// blocks).
fn block_images(block: &JsonValue) -> Vec<JsonImage> {
    if let Some(list) = block.as_array() {
        return list.iter().filter_map(image_of).collect();
    }
    if let Some(list) = block.get("content").and_then(JsonValue::as_array) {
        return list.iter().filter_map(image_of).collect();
    }
    image_of(block).into_iter().collect()
}

static OPAQUE_KEY: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static("signature|encrypted|redacted|^data$|^blob$", "i"));
static OPAQUE_VALUE: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static("^[A-Za-z0-9+/_=-]{64,}$", ""));

/// An opaque replay blob priced as the base64 it is: plain words that
/// estimate at exactly chars/4.
fn opaque_projection(length: usize) -> String {
    let tokens = (length as f64 / OPAQUE_BYTES_PER_TOKEN).ceil() as usize;
    let chars = tokens * 4;
    let mut text = OPAQUE_WORD.repeat(chars.div_ceil(OPAQUE_WORD.len()));
    text.truncate(chars);
    text
}

fn strip_opaque_payloads(value: &JsonValue, depth: usize, key_hint: &str) -> JsonValue {
    match value {
        JsonValue::String(s) => {
            if s.len() >= 64 && OPAQUE_KEY.is_match(key_hint) && OPAQUE_VALUE.is_match(s) {
                JsonValue::String(opaque_projection(s.len()))
            } else {
                value.clone()
            }
        }
        JsonValue::Array(items) if depth < 8 => JsonValue::Array(items.iter().map(|v| strip_opaque_payloads(v, depth + 1, key_hint)).collect()),
        JsonValue::Object(map) if depth < 8 => JsonValue::Object(map.iter().map(|(k, v)| (k.clone(), strip_opaque_payloads(v, depth + 1, k))).collect()),
        _ => value.clone(),
    }
}

fn image_stub_text(images: &[JsonImage]) -> String {
    let rows: Vec<JsonValue> = images
        .iter()
        .map(|i| json!({"type": "image", "width": i.width.and_then(serde_json::Number::from_f64), "height": i.height.and_then(serde_json::Number::from_f64), "detail": i.detail}))
        .collect();
    mixdog_js::json_stringify(&JsonValue::Array(rows))
}

/// Provider-native blocks as estimate text: an image as its size stub, any
/// other block as JSON with opaque payloads projected at their measured cost.
pub(crate) fn native_blocks_text(value: &JsonValue) -> String {
    let list = value.as_array().map_or(std::slice::from_ref(value), Vec::as_slice);
    let mut out = String::new();
    for (i, block) in list.iter().enumerate() {
        let images = block_images(block);
        let piece = if images.is_empty() { mixdog_js::json_stringify(&strip_opaque_payloads(block, 0, "")) } else { image_stub_text(&images) };
        if i == 0 {
            out = piece;
        } else {
            out.push('\n');
            out.push_str(&piece);
        }
    }
    out
}

/// isReasoningBlock.
pub(crate) fn is_reasoning_block(block: &JsonValue) -> bool {
    matches!(block.get("type").and_then(JsonValue::as_str), Some("thinking" | "redacted_thinking" | "reasoning"))
        || block.get("thought") == Some(&JsonValue::Bool(true))
}

fn non_empty_array(value: &JsonValue) -> Option<&Vec<JsonValue>> {
    value.as_array().filter(|a| !a.is_empty())
}

/// Prices messages. `replay_owner` is the provider whose replay envelopes the
/// session sends; another provider's envelope is never replayed.
pub struct MessageMeter<'a> {
    pub media: &'a dyn MediaMeter,
    pub replay_owner: &'a ProviderId,
}

/// Only self-contained wire text is reusable across a rebuild. Changes to a tool id change the projection too.
fn text_key(message: &AgentMessage) -> Option<(&str, Option<&str>)> {
    let m = &message.message;
    let Content::Text(text) = &m.content else { return None };
    if m.native_tool_search.is_some()
        || (m.role == Role::Assistant
            && (!m.tool_calls.is_empty() || m.thinking_blocks.is_some() || m.assistant_blocks.is_some() || !m.provider_replay().is_empty()))
    {
        return None;
    }
    let id = if m.role == Role::Tool { m.tool_call_id.as_deref() } else { None };
    Some((text.as_str(), id))
}

#[cfg(test)]
pub(super) struct MeasuredHistory<'a> {
    pub tokens: u64,
    meter: &'a MessageMeter<'a>,
    costs: HashMap<(&'a str, Option<&'a str>), u64>,
}

#[cfg(test)]
impl<'a> MeasuredHistory<'a> {
    pub fn new(meter: &'a MessageMeter<'a>, messages: &'a [AgentMessage]) -> Self {
        let mut costs = HashMap::new();
        let tokens = messages
            .iter()
            .map(|m| match text_key(m) {
                Some(key) => *costs.entry(key).or_insert_with(|| meter.compact_message(m)),
                None => meter.compact_message(m),
            })
            .sum();
        Self { tokens, meter, costs }
    }

    pub fn cost(&self, messages: &[AgentMessage]) -> u64 {
        messages.iter().map(|m| text_key(m).and_then(|key| self.costs.get(&key)).copied().unwrap_or_else(|| self.meter.compact_message(m))).sum()
    }
}

/// Demand-driven per-pass token cost memo: never measures all of `messages` up front.
/// Lower-bounds unmeasured entries by `PER_MESSAGE_TOKENS` and expands from the end only
/// as far as threshold or cap queries require. Media-bearing (`Content::Parts`) entries are
/// refreshed before base-sum queries so a mutating [`MediaMeter`] can never produce stale totals.
pub(super) struct LazyCostMemo<'a> {
    pub messages: &'a [AgentMessage],
    meter: &'a MessageMeter<'a>,
    costs: HashMap<(&'a str, Option<&'a str>), u64>,
    base_measured: HashMap<usize, u64>,
    media_measured: Vec<usize>,
    cursor_rev: usize,
    measured_sum: u64,
}

impl<'a> LazyCostMemo<'a> {
    pub fn new(meter: &'a MessageMeter<'a>, messages: &'a [AgentMessage]) -> Self {
        Self { messages, meter, costs: HashMap::new(), base_measured: HashMap::new(), media_measured: Vec::new(), cursor_rev: messages.len(), measured_sum: 0 }
    }

    pub fn refresh_media(&mut self) {
        for &idx in &self.media_measured {
            let fresh = self.meter.compact_message(&self.messages[idx]);
            if let Some(slot) = self.base_measured.get_mut(&idx) {
                self.measured_sum = self.measured_sum.saturating_sub(*slot).saturating_add(fresh);
                *slot = fresh;
            }
        }
    }

    pub fn base_cost(&mut self, index: usize) -> u64 {
        let m = &self.messages[index];
        let is_media = matches!(m.message.content, Content::Parts(_));
        if let Some(&prev) = self.base_measured.get(&index) {
            if !is_media {
                return prev;
            }
            let fresh = self.meter.compact_message(m);
            self.measured_sum = self.measured_sum.saturating_sub(prev).saturating_add(fresh);
            self.base_measured.insert(index, fresh);
            return fresh;
        }
        let cost = match text_key(m) {
            Some(key) => *self.costs.entry(key).or_insert_with(|| self.meter.compact_message(m)),
            None => self.meter.compact_message(m),
        };
        if is_media {
            self.media_measured.push(index);
        }
        self.base_measured.insert(index, cost);
        self.measured_sum = self.measured_sum.saturating_add(cost);
        cost
    }

    pub fn message_cost(&self, m: &AgentMessage) -> u64 {
        text_key(m).and_then(|key| self.costs.get(&key)).copied().unwrap_or_else(|| self.meter.compact_message(m))
    }

    pub fn cost(&self, messages: &[AgentMessage]) -> u64 {
        messages.iter().map(|m| self.message_cost(m)).sum()
    }

    fn lower_bound(&self) -> u64 {
        let unmeasured = self.messages.len().saturating_sub(self.base_measured.len());
        self.measured_sum.saturating_add((unmeasured as u64).saturating_mul(PER_MESSAGE_TOKENS))
    }

    /// Exact answer to `meter.compact_messages(self.messages) > threshold`.
    pub fn base_tokens_exceed(&mut self, threshold: u64) -> bool {
        self.refresh_media();
        while self.lower_bound() <= threshold && self.cursor_rev > 0 {
            self.cursor_rev -= 1;
            let idx = self.cursor_rev;
            if !self.base_measured.contains_key(&idx) {
                self.base_cost(idx);
            }
        }
        self.lower_bound() > threshold
    }

    /// Exact answer to `meter.compact_messages(self.messages).min(cap)`.
    pub fn base_tokens_capped(&mut self, cap: u64) -> u64 {
        self.refresh_media();
        while self.lower_bound() < cap && self.cursor_rev > 0 {
            self.cursor_rev -= 1;
            let idx = self.cursor_rev;
            if !self.base_measured.contains_key(&idx) {
                self.base_cost(idx);
            }
        }
        self.lower_bound().min(cap)
    }
}

/// Exact answer to `meter.compact_messages(messages) > threshold` without measuring messages
/// once the partial sum plus the `PER_MESSAGE_TOKENS` floor of remaining messages exceeds `threshold`.
pub(super) fn tokens_exceed(meter: &MessageMeter<'_>, messages: &[AgentMessage], threshold: u64) -> bool {
    let mut sum = 0u64;
    let mut remaining = messages.len();
    if (remaining as u64).saturating_mul(PER_MESSAGE_TOKENS) > threshold {
        return true;
    }
    for m in messages.iter().rev() {
        remaining -= 1;
        sum = sum.saturating_add(meter.compact_message(m));
        if sum.saturating_add((remaining as u64).saturating_mul(PER_MESSAGE_TOKENS)) > threshold {
            return true;
        }
    }
    sum > threshold
}

struct Projection<'a> {
    text: Cow<'a, str>,
    replay: Option<String>,
    media_tokens: u64,
}

impl MessageMeter<'_> {
    fn replay_items<'a>(&'a self, m: &'a mixdog_core_api::domain::provider::Message) -> Option<&'a JsonValue> {
        if m.role != Role::Assistant {
            return None;
        }
        m.replay_for(self.replay_owner).map(|r| &r.items).find(|items| non_empty_array(items).is_some())
    }

    fn projection<'a>(&self, m: &'a mixdog_core_api::domain::provider::Message) -> Projection<'a> {
        let assistant = m.role == Role::Assistant;
        let assistant_blocks = m.assistant_blocks.as_ref().filter(|_| assistant);
        self.projection_with(m, self.replay_items(m), m.thinking_blocks.as_ref(), assistant_blocks)
    }

    /// The projection with the replay items and native block lists given instead of the
    /// message's own (the reasoning split prices the message without its reasoning blocks).
    fn projection_with<'a>(
        &self,
        m: &'a mixdog_core_api::domain::provider::Message,
        replay_items: Option<&JsonValue>,
        thinking_blocks: Option<&JsonValue>,
        assistant_blocks: Option<&JsonValue>,
    ) -> Projection<'a> {
        let mut media_tokens = 0;
        let mut text: Cow<'a, str> = match &m.content {
            Content::Text(text) => Cow::Borrowed(text.as_str()),
            Content::Parts(parts) => {
                let mut joined: Cow<'a, str> = Cow::Borrowed("");
                for part in parts {
                    let piece = match part {
                        ContentPart::Text(text, _) if text.is_empty() => Cow::Borrowed(r#"{"type":"text","text":""}"#),
                        ContentPart::Text(text, _) => Cow::Borrowed(text.as_str()),
                        other => {
                            let meter = self.media.part(other);
                            media_tokens += meter.tokens;
                            Cow::Owned(meter.text)
                        }
                    };
                    if joined.is_empty() {
                        joined = piece;
                    } else if !piece.is_empty() {
                        joined.to_mut().push('\n');
                        joined.to_mut().push_str(&piece);
                    }
                }
                joined
            }
        };
        let assistant = m.role == Role::Assistant;
        if assistant && !m.tool_calls.is_empty() {
            let text = text.to_mut();
            text.push_str("\n[");
            for (i, call) in m.tool_calls.iter().enumerate() {
                if i > 0 {
                    text.push(',');
                }
                text.push_str("{\"id\":");
                mixdog_js::json_quote(&call.id, text);
                text.push_str(",\"name\":");
                mixdog_js::json_quote(&call.name, text);
                text.push_str(",\"arguments\":");
                text.push_str(&mixdog_js::json_stringify(&call.arguments));
                text.push('}');
            }
            text.push(']');
        }
        // Images in the native block lists bill as media whichever form
        // supplies the text.
        for blocks in [assistant_blocks, replay_items].into_iter().flatten() {
            media_tokens += block_images(blocks).iter().map(JsonImage::allowance).sum::<u64>();
        }
        let replay = replay_items.map(native_blocks_text);
        if replay.is_none() && assistant {
            for blocks in [thinking_blocks, assistant_blocks].into_iter().flatten() {
                if non_empty_array(blocks).is_some() {
                    let text = text.to_mut();
                    text.push('\n');
                    text.push_str(&native_blocks_text(blocks));
                }
            }
        }
        if m.role == Role::Tool
            && let Some(id) = m.tool_call_id.as_deref().filter(|id| !id.is_empty())
        {
            let text = text.to_mut();
            text.push('\n');
            text.push_str(id);
        }
        Projection { text, replay, media_tokens }
    }

    pub(crate) fn text_tokens_of(&self, text: &str) -> u64 {
        match provider_chars_per_token(self.replay_owner.as_str()) {
            Some(cpt) => estimate_tokens_with_chars_per_token(text, cpt),
            None => estimate_tokens(text),
        }
    }

    fn text_tokens(&self, projection: &Projection<'_>) -> u64 {
        let base = self.text_tokens_of(&projection.text);
        projection.replay.as_deref().map_or(base, |replay| base.max(self.text_tokens_of(replay)))
    }

    /// `messageEstimateText`: the text projection the meter prices (and transcript signatures hash).
    pub fn estimate_text(&self, m: &AgentMessage) -> String {
        let projection = self.projection(&m.message);
        let mut text = projection.text.into_owned();
        if let Some(replay) = projection.replay {
            text.push('\n');
            text.push_str(&replay);
        }
        text
    }

    /// messageReasoningBreakdown(m).tokens: what the message's reasoning blocks cost inside its
    /// estimate, capped by the whole-minus-visible difference.
    pub fn reasoning_tokens(&self, m: &AgentMessage) -> u64 {
        if m.role() != Role::Assistant {
            return 0;
        }
        fn visible(items: &JsonValue) -> Cow<'_, JsonValue> {
            match items.as_array() {
                Some(list) if list.iter().any(is_reasoning_block) => {
                    Cow::Owned(JsonValue::Array(list.iter().filter(|b| !is_reasoning_block(b)).cloned().collect()))
                }
                _ => Cow::Borrowed(items),
            }
        }
        let message = &m.message;
        let replay = self.replay_items(message);
        let thinking = message.thinking_blocks.as_ref();
        let assistant = message.assistant_blocks.as_ref();
        let lists = if replay.is_some() || message.replay_for(self.replay_owner).any(|r| r.items.is_array()) { [replay, None] } else { [thinking, assistant] };
        let mut sent = lists.into_iter().flatten().filter_map(JsonValue::as_array).flatten().filter(|b| is_reasoning_block(b)).peekable();
        if sent.peek().is_none() {
            return 0;
        }
        let priced: u64 = sent.map(|b| self.text_tokens_of(&native_blocks_text(b))).sum();
        let whole = self.text_tokens(&self.projection(message)) as i64;
        let without = if let Some(items) = replay {
            let remaining = visible(items);
            let replay = Some(remaining.as_ref()).filter(|items| non_empty_array(items).is_some());
            self.projection_with(message, replay, thinking, assistant)
        } else {
            self.projection_with(message, None, thinking.map(visible).as_deref(), assistant.map(visible).as_deref())
        };
        priced.min((whole - self.text_tokens(&without) as i64).max(0) as u64)
    }

    /// Prices one wire message without wrapping it in an [`AgentMessage`].
    pub fn wire_message(&self, m: &mixdog_core_api::domain::provider::Message) -> u64 {
        let projection = self.projection(m);
        self.text_tokens(&projection) + projection.media_tokens + PER_MESSAGE_TOKENS
    }

    /// Prices wire messages without cloning them into [`AgentMessage`]s.
    pub fn wire_messages(&self, messages: &[mixdog_core_api::domain::provider::Message]) -> u64 {
        messages.iter().map(|m| self.wire_message(m)).sum()
    }

    /// The one per-message meter.
    pub fn message(&self, m: &AgentMessage) -> u64 {
        self.wire_message(&m.message)
    }

    pub fn messages(&self, messages: &[AgentMessage]) -> u64 {
        messages.iter().map(|m| self.message(m)).sum()
    }

    /// Native search results can put schemas on the wire even when their text is just a stub.
    /// These are loaded schemas in a result, not deferred definitions in the request reserve.
    pub(super) fn compact_message(&self, message: &AgentMessage) -> u64 {
        let schemas =
            message.message.native_tool_search.as_ref().and_then(|payload| payload.get("openaiTools")).filter(|tools| non_empty_array(tools).is_some());
        self.message(message) + schemas.map_or(0, |tools| self.text_tokens_of(&mixdog_js::json_stringify(tools)))
    }

    pub(super) fn compact_messages(&self, messages: &[AgentMessage]) -> u64 {
        messages.iter().map(|message| self.compact_message(message)).sum()
    }

    /// `textPdfAllowanceDiscount`: how far the native-PDF meter overstates `messages` for a provider that takes PDFs as text.
    pub fn text_pdf_discount(&self, messages: &[AgentMessage]) -> u64 {
        messages
            .iter()
            .filter_map(|m| match &m.message.content {
                Content::Parts(parts) => Some(parts.iter().map(|part| self.media.text_pdf_discount(part)).sum::<u64>()),
                Content::Text(_) => None,
            })
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mixdog_core_api::domain::provider::ProviderReplay;

    struct TextOnly;
    impl MediaMeter for TextOnly {
        fn part(&self, _: &ContentPart) -> PartMeter {
            unreachable!()
        }
    }

    #[test]
    fn replay_keeps_the_shared_base_borrowed_and_prices_the_larger_half() {
        let owner = ProviderId::from("acp-antigravity");
        let meter = MessageMeter { media: &TextOnly, replay_owner: &owner };
        let mut message = AgentMessage::assistant("one two three", Vec::new());
        message.message.thinking_blocks = Some(json!([{"type": "thinking"}]));
        message.message.push_replay(ProviderReplay { owner: owner.clone(), items: json!([]) });
        assert_eq!(meter.reasoning_tokens(&message), 0);
        message.message.push_replay(ProviderReplay { owner: owner.clone(), items: json!([1, 2]) });
        assert!(matches!(meter.projection(&message.message).text, Cow::Borrowed("one two three")));
        assert_eq!(meter.estimate_text(&message), "one two three\n1\n2");
        assert_eq!(meter.message(&message), 9);
        let mut parts = AgentMessage::user("");
        parts.message.content = Content::Parts(vec![ContentPart::Text(String::new(), None), ContentPart::Text("끝".into(), None)]);
        assert_eq!(meter.estimate_text(&parts), "{\"type\":\"text\",\"text\":\"\"}\n끝");
    }

    #[test]
    fn assistant_projection_keeps_js_call_order_and_quotes() {
        use mixdog_core_api::domain::provider::ToolCall;

        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &TextOnly, replay_owner: &owner };
        let calls = vec![
            ToolCall { id: "a\"".into(), name: "r\n".into(), arguments: json!({"z":true, "1":2}), native_type: Some("custom".into()) },
            ToolCall { id: "b".into(), name: "w".into(), arguments: json!(null), native_type: None },
        ];
        let expected = r#"[{"id":"a\"","name":"r\n","arguments":{"1":2,"z":true}},{"id":"b","name":"w","arguments":null}]"#;
        assert_eq!(meter.estimate_text(&AgentMessage::assistant("", calls)), format!("\n{expected}"));
    }

    #[test]
    fn history_costs_do_not_alias_an_edit_a_tool_id_or_new_native_payload() {
        use crate::message::ToolKind;

        let owner = ProviderId::from("acp-antigravity");
        let meter = MessageMeter { media: &TextOnly, replay_owner: &owner };
        let mut rows = vec![AgentMessage::user("abc"); 500];
        rows.push(AgentMessage::tool_text("a", "abc", ToolKind::Normal));
        let history = MeasuredHistory::new(&meter, &rows);
        assert_eq!(history.tokens, meter.compact_messages(&rows));
        assert_eq!(history.costs.len(), 2);
        let mut next = rows.clone();
        next[0].message.content = Content::Text("now different".into());
        next[1].message.native_tool_search = Some(json!({"openaiTools":[{"name":"new"}]}));
        next[2] = AgentMessage::assistant("abc", Vec::new());
        next[2].message.push_replay(ProviderReplay { owner: owner.clone(), items: json!(["long replay body"]) });
        next[500].message.tool_call_id = Some("changed_identifier".into());
        assert_eq!(history.cost(&next), meter.compact_messages(&next));
        assert!(history.cost(&next) > history.tokens);
    }

    #[test]
    fn lazy_cost_memo_matches_exact_boundaries_and_stops_early() {
        let owner = ProviderId::from("openai");
        let meter = MessageMeter { media: &TextOnly, replay_owner: &owner };
        let rows: Vec<AgentMessage> = (0..120).map(|i| AgentMessage::user(format!("message {i}: {}", "payload ".repeat(20)))).collect();
        let exact = MeasuredHistory::new(&meter, &rows).tokens;

        let mut fast = LazyCostMemo::new(&meter, &rows);
        assert!(fast.base_tokens_exceed(1_000));
        assert!(fast.base_measured.len() < rows.len(), "threshold met from suffix without measuring entire history");

        for threshold in [exact - 1, exact, exact + 1] {
            let mut memo = LazyCostMemo::new(&meter, &rows);
            assert_eq!(memo.base_tokens_exceed(threshold), exact > threshold);
            assert_eq!(tokens_exceed(&meter, &rows, threshold), exact > threshold);
        }
        for cap in [1_000, exact - 1, exact, exact + 500] {
            let mut memo = LazyCostMemo::new(&meter, &rows);
            assert_eq!(memo.base_tokens_capped(cap), exact.min(cap));
        }
    }

    #[test]
    fn measured_history_reuses_replay_cost_on_redacted_calls_and_refreshes_mutating_media() {
        use mixdog_core_api::domain::provider::{ImageSource, ToolCall};
        use std::sync::atomic::{AtomicU64, Ordering};

        struct MutableMedia {
            tokens: AtomicU64,
        }
        impl MediaMeter for MutableMedia {
            fn part(&self, _: &ContentPart) -> PartMeter {
                PartMeter { text: String::new(), tokens: self.tokens.load(Ordering::Relaxed) }
            }
        }

        let owner = ProviderId::from("openai");
        let media = MutableMedia { tokens: AtomicU64::new(100) };
        let meter = MessageMeter { media: &media, replay_owner: &owner };
        let mut assistant = AgentMessage::assistant(
            "checking",
            vec![ToolCall { id: "c1".into(), name: "shell".into(), arguments: json!({"api_token": "secret1234567890"}), native_type: None }],
        );
        assistant.message_id = Some("m-asst".into());
        assistant.message.assistant_blocks = Some(json!([{"type": "thinking", "thinking": "step", "signature": "A".repeat(80)}]));
        assistant
            .message
            .push_replay(ProviderReplay { owner: owner.clone(), items: json!([{"type": "thinking", "thinking": "step", "signature": "A".repeat(80)}]) });
        let mut img_user = AgentMessage::user_content(Content::Parts(vec![
            ContentPart::Text("see".into(), None),
            ContentPart::Image(ImageSource::Url("https://example.com/a.png".into())),
        ]));
        img_user.message_id = Some("m-img".into());

        let base = vec![assistant.clone(), img_user.clone()];
        let mut memo = LazyCostMemo::new(&meter, &base);
        let initial_exact = meter.compact_messages(&base);
        assert_eq!(memo.base_tokens_capped(u64::MAX), initial_exact);
        assert_eq!(memo.cost(&base), initial_exact);

        let mut redacted = assistant.clone();
        redacted.message.tool_calls[0].arguments = json!({"api_token": "[redacted]"});
        assert_eq!(memo.message_cost(&redacted), meter.compact_message(&redacted));

        // Mutating MediaMeter upward must be observed immediately by LazyCostMemo without stale base sums.
        media.tokens.store(900, Ordering::Relaxed);
        let raised_exact = meter.compact_messages(&base);
        assert!(raised_exact > initial_exact);
        assert_eq!(memo.base_tokens_capped(u64::MAX), raised_exact);
        assert!(memo.base_tokens_exceed(raised_exact - 1));
        assert!(!memo.base_tokens_exceed(raised_exact));
        assert_eq!(memo.message_cost(&img_user), meter.compact_message(&img_user));
        assert_eq!(memo.base_cost(1), meter.compact_message(&img_user));

        // Mutating MediaMeter downward must also refresh accurately.
        media.tokens.store(50, Ordering::Relaxed);
        let lowered_exact = meter.compact_messages(&base);
        assert!(lowered_exact < initial_exact);
        assert_eq!(memo.base_tokens_capped(u64::MAX), lowered_exact);
        assert!(memo.base_tokens_exceed(lowered_exact - 1));
        assert!(!memo.base_tokens_exceed(lowered_exact));
    }
}
