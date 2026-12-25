//! The setup tool's harness text actions (`list_harness_texts`, `read_harness_text`, `save_harness_text`): the texts
//! Settings → Harness configuration edits, read and saved through this service's own methods, so the write, its
//! revision check and its announcement are the settings surface's. A save must name the revision it was made against;
//! one made against a text that has moved on is refused (`INSTRUCTION_FILE_CONFLICT`) and nothing is written.
//!
//! These are the global texts. A conversation pinned to a harness preset composes the preset's blocks in place of some of
//! them, so what is listed, read as its own and saved is decided by the asking conversation's pin.

use async_trait::async_trait;
use mixdog_core_api::CoreError;
use mixdog_core_config::config::harness::is_custom_system_rule_id;
use mixdog_core_config::harness;
use mixdog_core_config::harness::PresetPin;
use mixdog_core_ports::ports::setup_actions::SetupActions;
use mixdog_core_ports::ports::setup_actions::SetupCall;
use mixdog_fsio::ReadProof;
use mixdog_protocol::ThreadId;
use mixdog_tools::orch::util::PortError;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

use super::BUILTIN_AGENT_FILES;
use super::GROUPS;
use super::InstructionPaths;
use super::bad_argument;
use super::presets;

pub const ACTIONS: &[&str] = &["list_harness_texts", "read_harness_text", "save_harness_text"];
/// What a listed text shows; its body is read with `read_harness_text`.
const ROW_KEYS: [&str; 7] = ["group", "id", "label", "modified", "custom", "problem", "revision"];
const PRESET_EDITOR: &str = "Settings → Harness configuration → Freedog presets";

/// One `instructions/*` method, as a caller outside the service makes it (a mutation is an operation of its own).
#[async_trait]
pub trait InstructionCalls: Send + Sync {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value, CoreError>;
}

/// The harness preset a conversation is pinned to.
#[async_trait]
pub trait PresetPins: Send + Sync {
    /// `None` for a conversation pinned to none; an error when its record cannot be read.
    async fn pinned_preset(&self, thread: &ThreadId) -> Result<Option<PresetPin>, String>;
}

pub struct HarnessTextSetup<C, P> {
    instructions: C,
    pins: P,
}

/// What the asking conversation composes in place of the global texts.
enum Pin {
    Nothing,
    /// The pinned preset as the conversation has it ([`presets::pinned_item`]), with its blocks.
    Preset(Value),
    /// The pinned preset, by id, cannot be read any more: the conversation keeps the prompt it has.
    Kept(String),
    /// The pin could not be read, and why.
    Unseen(String),
}

const LEAD_PERSONA: &str = "lead-persona";

/// The preset block that takes the place of a global text; `None` for a text no preset lays over.
fn preset_block(group: &str, id: &str) -> Option<String> {
    match (group, id) {
        ("shared", _) => Some(format!("shared/{id}")),
        ("role", "lead") => Some(harness::LEAD_BLOCK.to_owned()),
        ("role", "lead-identity") => Some(harness::LEAD_IDENTITY_BLOCK.to_owned()),
        ("role", LEAD_PERSONA) => Some("lead/PERSONA".to_owned()),
        _ => None,
    }
}

impl Pin {
    /// The pin whose preset [`presets::pinned_item`] answered as `item`: one that cannot be used has no blocks and lays
    /// nothing over the texts.
    fn of(pin: &PresetPin, item: Value) -> Self {
        if item["blocks"].as_array().is_some_and(|blocks| !blocks.is_empty()) {
            Self::Preset(item)
        } else if item["problem"].is_string() && pin.revision.is_some() {
            Self::Kept(pin.preset.clone())
        } else {
            Self::Nothing
        }
    }

    /// The enabled block of the preset itself or of its base that stands for the text.
    fn own_block(&self, group: &str, id: &str) -> Option<&Value> {
        let (Self::Preset(preset), Some(block)) = (self, preset_block(group, id)) else { return None };
        preset["blocks"].as_array()?.iter().find(|held| held["id"] == block.as_str() && held["disabled"] != true)
    }

    /// Whether the conversation does not read the global text, or may not.
    fn replaces(&self, group: &str, id: &str) -> bool {
        if preset_block(group, id).is_none() {
            return false;
        }
        match self {
            Self::Nothing => false,
            Self::Unseen(_) => true,
            Self::Kept(_) => !(group == "shared" && is_custom_system_rule_id(id)),
            Self::Preset(_) => match self.own_block(group, id) {
                Some(block) => block["source"] == "preset",
                // The prompt reads the persona and the user's own rules from the global files whether or not the preset lists them.
                None => !(group == "role" && id == LEAD_PERSONA || group == "shared" && is_custom_system_rule_id(id)),
            },
        }
    }

    /// Why the global `what` cannot be changed for this conversation, and where to change it.
    fn boundary(&self, what: &str) -> String {
        match self {
            Self::Nothing => String::new(),
            Self::Kept(preset) => {
                format!(
                    "This conversation keeps the rules it has: its harness preset \"{preset}\" can no longer be read, so the global {what} does not reach it. A new conversation runs on the preset in use."
                )
            }
            Self::Unseen(why) => {
                format!(
                    "The harness preset this conversation runs on could not be read ({why}), so whether it uses {what} is unknown. Try again, or see {PRESET_EDITOR}."
                )
            }
            Self::Preset(preset) => {
                let label = preset["label"].as_str().unwrap_or_default();
                let id = preset["id"].as_str().unwrap_or_default();
                let place = if preset["archived"] == true {
                    return format!(
                        "This conversation keeps the rules of the archived harness preset \"{label}\" ({id}), which do not use the global {what}. A new conversation runs on the preset in use."
                    );
                } else if preset["readOnly"] == true {
                    format!("\"{label}\" is shipped and read-only: clone it in {PRESET_EDITOR}, edit the clone and activate it for new conversations.")
                } else {
                    format!("Change the preset itself in {PRESET_EDITOR}.")
                };
                format!("This conversation runs on the harness preset \"{label}\" ({id}), which does not use the global {what}. {place}")
            }
        }
    }

    fn refusal(&self, group: &str, id: &str) -> String {
        format!("Nothing was saved. {}", self.boundary(&format!("{group}/{id}")))
    }
}

/// Refuses the global text `group`/`id` for a conversation of `pin` ([`PresetPin::to_id`]) when its preset, as it is on the
/// disk now, takes the text's place.
pub(super) fn assert_global<P: ReadProof>(lane: &P, paths: &InstructionPaths, pin: &str, group: &str, id: &str) -> Result<(), CoreError> {
    let pin = PresetPin::from_id(pin).unwrap_or_else(|| PresetPin::new(pin));
    let pin = Pin::of(&pin, presets::pinned_item(&presets::Disk(lane), paths, &pin));
    if pin.replaces(group, id) { Err(bad_argument(pin.refusal(group, id))) } else { Ok(()) }
}

fn failed(message: impl Into<String>) -> PortError {
    PortError::Failed { capability: "setup".into(), message: message.into() }
}

fn refused(error: CoreError) -> PortError {
    match error {
        CoreError::DomainError { message: Some(message), .. } => failed(message.to_string()),
        other => failed(other.to_string()),
    }
}

/// `harnessText.<key>` as trimmed text; `None` when absent, not text or blank.
fn field<'a>(text: &'a Value, key: &str) -> Option<&'a str> {
    text.get(key).and_then(Value::as_str).map(mixdog_js::js_trim).filter(|value| !value.is_empty())
}

fn required<'a>(text: &'a Value, key: &str) -> Result<&'a str, PortError> {
    field(text, key).ok_or_else(|| failed(format!("harnessText.{key} is required")))
}

fn row(state: &Value) -> Value {
    let picked: Map<String, Value> = ROW_KEYS.iter().filter_map(|key| state.get(*key).map(|value| ((*key).to_owned(), value.clone()))).collect();
    Value::Object(picked)
}

impl<C: InstructionCalls, P: PresetPins> HarnessTextSetup<C, P> {
    pub fn new(instructions: C, pins: P) -> Self {
        Self { instructions, pins }
    }

    async fn call(&self, method: &'static str, params: Value) -> Result<Value, PortError> {
        self.instructions.call(method, params).await.map_err(refused)
    }

    /// The preset `thread` is pinned to, `None` for none and for `mixdog`.
    async fn pinned(&self, thread: &ThreadId) -> Result<Option<PresetPin>, String> {
        Ok(self.pins.pinned_preset(thread).await?.filter(|pin| pin.preset != harness::MIXDOG))
    }

    /// The preset laid over the global texts for `thread`, resolved as the prompt composition resolves it. One that cannot
    /// be used lays nothing over them.
    async fn pin(&self, thread: &ThreadId) -> Pin {
        let pin = match self.pinned(thread).await {
            Ok(Some(pin)) => pin,
            Ok(None) => return Pin::Nothing,
            Err(why) => return Pin::Unseen(why),
        };
        match self.instructions.call("instructions/getInstructionFile", json!({ "group": "harness", "id": pin.to_id() })).await {
            Ok(item) => Pin::of(&pin, item),
            Err(error) => Pin::Unseen(format!("preset \"{}\": {error}", pin.preset)),
        }
    }

    /// Every listed text the conversation can read and save, and in `role` the built-in agents' own files the list leaves out
    /// (Mixy's `MIXY.md` among them). The texts its preset takes the place of are named in `note`.
    async fn list(&self, text: &Value, thread: &ThreadId) -> Result<Value, PortError> {
        let group = field(text, "group");
        let params = group.map_or_else(|| json!({}), |group| json!({ "group": group }));
        let listed = self.call("instructions/listInstructionFiles", params).await?;
        let mut rows: Vec<Value> = listed.as_array().map(|states| states.iter().map(row).collect()).unwrap_or_default();
        rows.retain(|row| row["group"].as_str().is_some_and(|group| GROUPS.contains(&group)));
        if group.is_none_or(|group| group == "role") {
            for (id, _, _) in BUILTIN_AGENT_FILES {
                rows.push(row(&self.call("instructions/getInstructionFile", json!({ "group": "role", "id": id })).await?));
            }
        }
        let pin = self.pin(thread).await;
        let mut replaced = Vec::new();
        rows.retain(|row| {
            let (group, id) = (row["group"].as_str().unwrap_or_default(), row["id"].as_str().unwrap_or_default());
            let gone = pin.replaces(group, id);
            if gone {
                replaced.push(format!("{group}/{id}"));
            }
            !gone
        });
        let mut out = json!({ "texts": rows });
        if !replaced.is_empty() {
            out["note"] = json!(pin.boundary(&replaced.join(", ")));
        }
        Ok(out)
    }

    /// A global text. Where the conversation's preset takes its place, the preset's own text with a `note`; where the pin
    /// cannot be read, the global text with a `note`. Neither has a revision to save against.
    async fn read(&self, text: &Value, thread: &ThreadId) -> Result<Value, PortError> {
        let (group, id) = (required(text, "group")?, required(text, "id")?);
        let mut state = self.call("instructions/getInstructionFile", json!({ "group": group, "id": id })).await?;
        if preset_block(group, id).is_none() {
            return Ok(state);
        }
        let pin = self.pin(thread).await;
        if !pin.replaces(group, id) {
            return Ok(state);
        }
        let note = json!(pin.boundary(&format!("{group}/{id}")));
        let Pin::Preset(preset) = &pin else {
            if let Some(fields) = state.as_object_mut() {
                fields.shift_remove("revision");
                fields.insert("note".into(), note);
            }
            return Ok(state);
        };
        let mut own = json!({ "group": group, "id": id, "label": state["label"], "presetId": preset["id"], "note": note });
        if let Some(block) = pin.own_block(group, id) {
            own["body"] = block["body"].clone();
        }
        Ok(own)
    }

    async fn save(&self, text: &Value, thread: &ThreadId) -> Result<Value, PortError> {
        let (group, id) = (required(text, "group")?, required(text, "id")?);
        let expected = field(text, "expectedRevision")
            .ok_or_else(|| failed("harnessText.expectedRevision is required: read the text with read_harness_text and save against its revision"))?;
        let body = text.get("body").and_then(Value::as_str).ok_or_else(|| failed("harnessText.body is required"))?;
        let mut input = json!({ "group": group, "id": id, "body": body, "expectedRevision": expected });
        if preset_block(group, id).is_some() {
            match self.pinned(thread).await {
                Ok(None) => {}
                Ok(Some(pin)) => input["pinnedPreset"] = json!(pin.to_id()),
                Err(why) => return Err(failed(Pin::Unseen(why).refusal(group, id))),
            }
        }
        let saved = self.call("instructions/saveInstructionFile", json!({ "input": input })).await?;
        Ok(row(&saved))
    }
}

#[async_trait]
impl<C: InstructionCalls, P: PresetPins> SetupActions for HarnessTextSetup<C, P> {
    fn actions(&self) -> &'static [&'static str] {
        ACTIONS
    }

    async fn run(&self, call: &SetupCall<'_>) -> Result<Value, PortError> {
        let text = call.args.get("harnessText").cloned().unwrap_or_else(|| json!({}));
        match call.action {
            "list_harness_texts" => self.list(&text, call.thread).await,
            "read_harness_text" => self.read(&text, call.thread).await,
            "save_harness_text" => self.save(&text, call.thread).await,
            other => Err(PortError::Unavailable { capability: format!("setup.{other}"), message: format!("setup {other} is not a harness text action") }),
        }
    }
}
