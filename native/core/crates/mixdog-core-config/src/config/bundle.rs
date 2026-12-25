//! The config half of the settings bundle (Settings → System → Export / Import settings).
//!
//! A bundle carries only what a typed allowlist ([`ENTRIES`]) names, never a copy of a subtree: the same table projects the
//! stored document on export and validates what an import brings. A key the table does not name (provider credentials,
//! MCP servers, the proxy, channels, voice, memory, remote access, notification devices, shell and terminal profiles,
//! the worktree settings, capability switches, absolute paths) cannot leave through [`export_sections`] and makes the
//! section that carries it invalid on [`plan_section`].
//!
//! A section object mirrors the config document (`{ "agent": { "default": … } }`); its `files` member belongs to the
//! instructions domain, which owns the files a section also carries.
//!
//! An export names the value in force of every scalar key (the stored one, else the code default), and `null` for a key
//! that is unset and has no default to name ([`clearable`]). An import changes only the keys the bundle names, and unsets a
//! `null` one: a key it lacks (a file of an older version names no unset key) is never reset. A route
//! entry laid over a local one keeps the local members outside the allowlist while its provider is
//! unchanged. The writes of every selected section are one
//! [`Config::apply_bundle`] update, which refuses to write over an entry that changed since it was planned.

use std::collections::BTreeSet;

use mixdog_core_api::CoreError;
use mixdog_protocol::ConfigWriteMode;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

use super::Config;
use super::ConfigEdit;
use super::ConfigError;
use super::Doc;
use super::PROFILE_EXPERIENCE_LEVELS;
use super::PROFILE_LANGUAGES;
use super::Shared;
use super::get_in;
use super::normalize_profile;
use super::on_lane;
use super::parts_of;
use super::remove_in;
use super::schema;
use super::separation;
use super::set_in;

pub const FORMAT: &str = "freedog-settings-bundle";
pub const SCHEMA_VERSION: i64 = 1;
pub const SECTION_IDS: [&str; 5] = ["routes", "workflow", "style", "harness", "general"];
/// The sections whose settings live in `mixdog-config.json`.
pub const CONFIG_SECTIONS: [&str; 4] = ["routes", "workflow", "style", "general"];
/// The member of a section object that carries files; the instructions domain validates it.
pub const FILES_KEY: &str = "files";
/// The reason of a section a phone may not import.
pub const DESKTOP_ONLY: &str = "desktopOnly";

const MAX_ENTRIES: usize = 500;
const MAX_NAME_CHARS: usize = 200;
const MAX_ID_CHARS: usize = 128;
const MAX_PARAMETERS: usize = 64;

/// The `defaultsVersion` this build writes; a bundle written against a newer one cannot carry routes or workflow.
pub fn defaults_version() -> i64 {
    separation::DEFAULTS_VERSION_INT
}

#[derive(Clone, Copy)]
enum Shape {
    Bool,
    Int(i64, i64),
    Choice(&'static [i64]),
    Text(usize),
    OneOf(&'static [&'static str]),
    /// A text (at most 200 characters), a number or a boolean.
    Scalar,
    /// A list of unique short texts.
    Ids,
    /// A closed object: only these members.
    Obj(&'static [(&'static str, Shape)]),
    /// An object of any names holding one shape.
    Map(&'static Shape),
    List(&'static Shape, usize),
    Profile,
    Pins,
    /// The model parameters of a route: scalars under names that do not look like a secret.
    Params,
    /// A theme id the registry knows.
    Theme,
}

/// Names a model parameter may not carry: they look like a secret. A name ending in `tokens` counts tokens
/// (`max_output_tokens`) and stays.
fn secret_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["key", "secret", "password", "auth", "cookie", "credential"].iter().any(|word| lower.contains(word)) || (lower.contains("token") && !lower.ends_with("tokens"))
}

/// Who may import a key from a paired phone. A phone never widens what its own setters could change.
#[derive(Clone, Copy)]
enum Relay {
    /// Desktop only: the phone has no setter of it, or its setter is not confirmed open.
    Desk,
    /// The `config/value/write` keys a phone may write (`relay_setting_allowed`).
    Setting,
    /// A setter a phone calls with no narrowing in the handler.
    Open,
}

struct Entry {
    section: &'static str,
    path: &'static str,
    shape: Shape,
    relay: Relay,
}

const fn entry(section: &'static str, path: &'static str, shape: Shape, relay: Relay) -> Entry {
    Entry { section, path, shape, relay }
}

const MODEL_PARAMETERS: Shape = Shape::Params;
const AGENT_ROUTE: Shape = Shape::Obj(&[
    ("provider", Shape::Text(64)),
    ("model", Shape::Text(MAX_NAME_CHARS)),
    ("effort", Shape::Text(32)),
    ("fast", Shape::Bool),
    ("effortAuto", Shape::Bool),
    ("modelParameters", MODEL_PARAMETERS),
    ("fallbacks", Shape::List(&LEAF_ROUTE, 8)),
]);
const MAINTENANCE_ROUTE: Shape = Shape::Obj(&[
    ("provider", Shape::Text(64)),
    ("model", Shape::Text(MAX_NAME_CHARS)),
    ("effort", Shape::Text(32)),
    ("fast", Shape::Bool),
    ("effortAuto", Shape::Bool),
]);
const LEAF_ROUTE: Shape = Shape::Obj(&[
    ("provider", Shape::Text(64)),
    ("model", Shape::Text(MAX_NAME_CHARS)),
    ("effort", Shape::Text(32)),
    ("fast", Shape::Bool),
    ("effortAuto", Shape::Bool),
    ("modelParameters", MODEL_PARAMETERS),
    ("toolType", Shape::Text(64)),
]);
const PRESET: Shape = Shape::Obj(&[
    ("id", Shape::Text(MAX_ID_CHARS)),
    ("name", Shape::Text(MAX_ID_CHARS)),
    ("type", Shape::OneOf(&["agent"])),
    ("provider", Shape::Text(64)),
    ("model", Shape::Text(MAX_NAME_CHARS)),
    ("effort", Shape::Text(32)),
    ("fast", Shape::Bool),
    ("effortAuto", Shape::Bool),
    ("modelParameters", MODEL_PARAMETERS),
    ("tools", Shape::OneOf(&["full", "readonly", "mcp"])),
    ("fallbacks", Shape::List(&LEAF_ROUTE, 8)),
]);
const WEB_SEARCH_ROUTE: Shape = Shape::Obj(&[
    ("provider", Shape::Text(64)),
    ("model", Shape::Text(MAX_NAME_CHARS)),
    ("effort", Shape::Text(32)),
    ("fast", Shape::Bool),
    ("modelParameters", MODEL_PARAMETERS),
    ("toolType", Shape::Text(64)),
    ("fallbacks", Shape::List(&LEAF_ROUTE, 8)),
]);
const MODEL_SETTING: Shape = Shape::Obj(&[
    ("effort", Shape::Text(32)),
    ("fast", Shape::Bool),
    ("effortAuto", Shape::Bool),
    ("modelParameters", MODEL_PARAMETERS),
    ("contextTokens", Shape::Int(1, 1 << 40)),
    ("contextPercent", Shape::Int(0, 100)),
    ("favorite", Shape::Bool),
    ("hidden", Shape::Bool),
]);

const ENTRIES: &[Entry] = &[
    // routes: which model answers which role
    entry("routes", "agent.agents", Shape::Map(&AGENT_ROUTE), Relay::Desk),
    entry("routes", "agent.presets", Shape::List(&PRESET, 64), Relay::Desk),
    entry("routes", "agent.default", Shape::Text(MAX_ID_CHARS), Relay::Desk),
    entry("routes", "agent.maintenance", Shape::Map(&MAINTENANCE_ROUTE), Relay::Desk),
    entry("routes", "agent.webSearchRoute", WEB_SEARCH_ROUTE, Relay::Desk),
    entry("routes", "agent.modelSettings", Shape::Map(&MODEL_SETTING), Relay::Desk),
    entry("routes", "agent.autoEffortBase", Shape::OneOf(&["low", "medium", "high"]), Relay::Desk),
    entry("routes", "agent.disabledAgents", Shape::Ids, Relay::Desk),
    entry("routes", "agent.enabledAgents", Shape::Ids, Relay::Desk),
    // workflow: how work is split (the packs are files)
    entry("workflow", "agent.workflow", Shape::Obj(&[("active", Shape::Text(MAX_ID_CHARS))]), Relay::Desk),
    entry("workflow", "agent.orchestrationMode", Shape::OneOf(&["none", "focused", "balanced", "swarm"]), Relay::Desk),
    // style: how the answers read (the overrides are files)
    entry("style", "outputStyle", Shape::Text(64), Relay::Desk),
    entry("style", "agent.profile", Shape::Profile, Relay::Open),
    entry("style", "ui.theme", Shape::Theme, Relay::Open),
    // general
    entry("general", "agent.autoClear.enabled", Shape::Bool, Relay::Setting),
    entry("general", "agent.autoClear.idleMs", Shape::Int(0, 1 << 40), Relay::Desk),
    entry("general", "agent.autoClear.minContextPercent", Shape::Int(0, 100), Relay::Desk),
    entry("general", "agent.compaction.auto", Shape::Bool, Relay::Setting),
    entry("general", "agent.compaction.onModelChange", Shape::Bool, Relay::Desk),
    entry("general", "agent.compaction.useMaintainer", Shape::Bool, Relay::Desk),
    entry("general", "agent.compaction.summaryMode", Shape::OneOf(&["smart", "maintainer", "self", "custom"]), Relay::Desk),
    entry(
        "general",
        "agent.compaction.summaryRoute",
        Shape::Obj(&[("provider", Shape::Text(MAX_NAME_CHARS)), ("model", Shape::Text(MAX_NAME_CHARS)), ("effort", Shape::Text(MAX_NAME_CHARS))]),
        Relay::Desk,
    ),
    entry("general", "agent.compaction.summaryModel", Shape::Text(MAX_NAME_CHARS), Relay::Desk),
    entry("general", "agent.compaction.timeoutMs", Shape::Int(1, 3_600_000), Relay::Desk),
    entry("general", "agent.compaction.memoryTimeoutMs", Shape::Int(0, 1 << 40), Relay::Desk),
    // Unset is a state of its own: the lead writes ahead, delegated agents do not.
    entry("general", "agent.compaction.precompute", Shape::Bool, Relay::Desk),
    entry("general", "agent.compaction.idlePrecompute", Shape::Bool, Relay::Desk),
    entry("general", "agent.promptCacheWarming", Shape::Bool, Relay::Desk),
    entry("general", "agent.instructionFiles", Shape::OneOf(&crate::tool_modules::INSTRUCTION_FILES_MODES), Relay::Desk),
    entry("general", "agent.recap.enabled", Shape::Bool, Relay::Open),
    entry("general", "agent.lineEdit.enabled", Shape::Bool, Relay::Desk),
    entry("general", "agent.heartbeat", Shape::Bool, Relay::Open),
    entry("general", "agent.heartbeatIntervalMinutes", Shape::Choice(&[30, 60, 120, 240]), Relay::Open),
    entry("general", "agent.reactions", Shape::Bool, Relay::Open),
    entry("general", "agent.aiSessionTitles", Shape::Bool, Relay::Open),
    entry("general", "quotaAutoResume", Shape::Bool, Relay::Open),
    entry("general", "desktop.keepAwake", Shape::Bool, Relay::Setting),
    entry("general", "desktop.runInBackground", Shape::Bool, Relay::Setting),
    entry("general", "desktop.usagePinned", Shape::Bool, Relay::Setting),
    entry("general", "desktop.usageRailShortLong", Shape::Bool, Relay::Setting),
    entry("general", "desktop.usageAccountsExpanded", Shape::Bool, Relay::Setting),
    entry("general", "desktop.usageRailPercent", Shape::Bool, Relay::Setting),
    entry("general", "desktop.usageRailSlotsThree", Shape::Bool, Relay::Setting),
    entry("general", "desktop.usageRailSlotsAll", Shape::Bool, Relay::Setting),
    entry("general", "desktop.autoCleanupFinished", Shape::Bool, Relay::Setting),
    entry("general", "desktop.notificationVolume", Shape::Int(0, schema::NOTIFICATION_VOLUME_MAX), Relay::Desk),
    entry("general", "desktop.botHandoffLimit", Shape::Int(schema::BOT_HANDOFF_LIMIT_MIN, schema::BOT_HANDOFF_LIMIT_MAX), Relay::Desk),
    entry("general", "desktop.sessionAutoArchiveDays", Shape::Choice(schema::SESSION_AUTO_ARCHIVE_DAY_CHOICES), Relay::Desk),
    entry("general", "desktop.sessionAutoDeleteDays", Shape::Choice(schema::SESSION_AUTO_DELETE_DAY_CHOICES), Relay::Desk),
    entry("general", "desktop.activityRailPins", Shape::Pins, Relay::Open),
    entry("general", "desktop.editor.markdownDefaultView", Shape::OneOf(&["preview", "rich", "source"]), Relay::Desk),
];

fn relay_allows(entry: &Entry) -> bool {
    match entry.relay {
        Relay::Open => true,
        Relay::Setting => super::service::relay_setting_allowed(entry.path),
        Relay::Desk => false,
    }
}

/// A text that names a place on this machine.
fn looks_like_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    text.starts_with(['/', '\\', '~']) || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
}

fn text_ok(text: &str, max: usize) -> bool {
    text.chars().count() <= max && !text.contains('\0') && !looks_like_path(text)
}

fn int_of(value: &Value) -> Option<i64> {
    let Value::Number(number) = value else { return None };
    number.as_i64().or_else(|| number.as_f64().filter(|f| f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0).map(|f| f as i64))
}

fn profile_text<'a>(map: &'a Map<String, Value>, key: &str, at: &str) -> Result<Option<&'a str>, String> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(found) => found.as_str().map(Some).ok_or_else(|| format!("{at}.{key}: expected a text")),
    }
}

/// `value` as `shape` allows it. `strict` (an import) refuses what does not fit; the lenient form (an export) drops it.
fn walk(shape: Shape, value: &Value, strict: bool, at: &str) -> Result<Option<Value>, String> {
    let refuse = |why: &str| if strict { Err(format!("{at}: {why}")) } else { Ok(None) };
    match shape {
        Shape::Bool => {
            if value.is_boolean() {
                Ok(Some(value.clone()))
            } else {
                refuse("expected a boolean")
            }
        }
        Shape::Int(lo, hi) => match int_of(value).filter(|n| (lo..=hi).contains(n)) {
            Some(n) => Ok(Some(Value::from(n))),
            None => refuse(&format!("expected an integer {lo}..={hi}")),
        },
        Shape::Choice(choices) => match int_of(value).filter(|n| choices.contains(n)) {
            Some(n) => Ok(Some(Value::from(n))),
            None => refuse(&format!("expected one of {choices:?}")),
        },
        Shape::Text(max) => match value.as_str() {
            Some(text) if text_ok(text, max) => Ok(Some(value.clone())),
            _ => refuse(&format!("expected a text of at most {max} characters that is no path")),
        },
        Shape::OneOf(choices) => match value.as_str() {
            Some(text) if choices.contains(&text) => Ok(Some(value.clone())),
            _ => refuse(&format!("expected one of {}", choices.join(", "))),
        },
        Shape::Scalar => match value {
            Value::Bool(_) | Value::Number(_) => Ok(Some(value.clone())),
            Value::String(text) if text_ok(text, MAX_NAME_CHARS) => Ok(Some(value.clone())),
            _ => refuse("expected a text, a number or a boolean"),
        },
        Shape::Ids => {
            let Some(items) = value.as_array() else { return refuse("expected a list") };
            if items.len() > MAX_ENTRIES {
                return refuse("too many entries");
            }
            let mut seen = BTreeSet::new();
            let mut out = Vec::new();
            for item in items {
                match item.as_str().filter(|id| !id.is_empty() && text_ok(id, MAX_ID_CHARS)) {
                    Some(id) => {
                        if seen.insert(id) {
                            out.push(item.clone());
                        }
                    }
                    None if strict => return Err(format!("{at}: expected short texts that are no path")),
                    None => {}
                }
            }
            Ok(Some(Value::Array(out)))
        }
        Shape::Obj(fields) => {
            let Some(map) = value.as_object() else { return refuse("expected an object") };
            if strict && let Some(key) = map.keys().find(|key| !fields.iter().any(|(name, _)| *name == key.as_str())) {
                return Err(format!("{at}.{key}: not a key a bundle can carry"));
            }
            let mut out = Map::new();
            for (name, inner) in fields.iter() {
                match map.get(*name) {
                    None | Some(Value::Null) => {}
                    Some(found) => {
                        if let Some(clean) = walk(*inner, found, strict, &format!("{at}.{name}"))? {
                            out.insert((*name).to_owned(), clean);
                        }
                    }
                }
            }
            Ok(Some(Value::Object(out)))
        }
        Shape::Map(inner) => {
            let Some(map) = value.as_object() else { return refuse("expected an object") };
            if map.len() > MAX_ENTRIES {
                return refuse("too many entries");
            }
            let mut names: Vec<&String> = map.keys().collect();
            names.sort();
            let mut out = Map::new();
            for name in names {
                if name.is_empty() || !text_ok(name, MAX_NAME_CHARS) {
                    if strict {
                        return Err(format!("{at}: \"{name}\" is not a name a bundle can carry"));
                    }
                    continue;
                }
                match map.get(name) {
                    None | Some(Value::Null) => {}
                    Some(found) => {
                        if let Some(clean) = walk(*inner, found, strict, &format!("{at}.{name}"))? {
                            out.insert(name.clone(), clean);
                        }
                    }
                }
            }
            Ok(Some(Value::Object(out)))
        }
        Shape::List(inner, max) => {
            let Some(items) = value.as_array() else { return refuse("expected a list") };
            if items.len() > max {
                return refuse("too many entries");
            }
            let mut out = Vec::new();
            for (index, item) in items.iter().enumerate() {
                if let Some(clean) = walk(*inner, item, strict, &format!("{at}[{index}]"))? {
                    out.push(clean);
                }
            }
            Ok(Some(Value::Array(out)))
        }
        Shape::Profile => {
            let Some(map) = value.as_object() else { return refuse("expected an object") };
            if !strict {
                return Ok(Some(Value::Object(normalize_profile(Some(value)))));
            }
            if let Some(key) = map.keys().find(|key| !matches!(key.as_str(), "title" | "language" | "experienceLevel")) {
                return Err(format!("{at}.{key}: not a key a bundle can carry"));
            }
            let mut out = Map::new();
            if let Some(title) = profile_text(map, "title", at)? {
                if !text_ok(title, 64) {
                    return Err(format!("{at}.title: expected at most 64 characters that are no path"));
                }
                out.insert("title".into(), Value::String(title.to_owned()));
            }
            if let Some(language) = profile_text(map, "language", at)? {
                if !PROFILE_LANGUAGES.iter().any(|(id, ..)| *id == language) {
                    return Err(format!("{at}.language: not a known language"));
                }
                out.insert("language".into(), Value::String(language.to_owned()));
            }
            if let Some(level) = profile_text(map, "experienceLevel", at)? {
                if !level.is_empty() && !PROFILE_EXPERIENCE_LEVELS.iter().any(|(id, _)| *id == level) {
                    return Err(format!("{at}.experienceLevel: not a known level"));
                }
                out.insert("experienceLevel".into(), Value::String(level.to_owned()));
            }
            Ok(Some(Value::Object(out)))
        }
        Shape::Pins => match schema::normalize_pins(value) {
            Some(pins) => Ok(Some(Value::from(pins))),
            None => refuse("expected a list of activity-rail destinations"),
        },
        Shape::Params => {
            let Some(map) = value.as_object() else { return refuse("expected an object") };
            if map.len() > MAX_PARAMETERS {
                return refuse("too many parameters");
            }
            let mut names: Vec<&String> = map.keys().collect();
            names.sort();
            let mut out = Map::new();
            for name in names {
                if secret_name(name) || !text_ok(name, 64) {
                    if strict {
                        return Err(format!("{at}.{name}: not a parameter name a bundle can carry"));
                    }
                    continue;
                }
                if let Some(found) = map.get(name).filter(|found| !found.is_null())
                    && let Some(clean) = walk(Shape::Scalar, found, strict, &format!("{at}.{name}"))?
                {
                    out.insert(name.clone(), clean);
                }
            }
            Ok(Some(Value::Object(out)))
        }
        Shape::Theme => {
            let id = super::settings::resolve_theme(Some(value)).0;
            if strict && value.as_str() != Some(id) {
                return Err(format!("{at}: not a known theme"));
            }
            Ok(Some(Value::from(id)))
        }
    }
}

/// The first key of `node` (below `prefix`) that no entry names, or a value of the wrong kind where a subtree stands.
fn unknown_key(node: &Map<String, Value>, prefix: &str, entries: &[&Entry]) -> Option<String> {
    for (key, value) in node {
        if prefix.is_empty() && key == FILES_KEY {
            continue;
        }
        let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
        if entries.iter().any(|entry| entry.path == path) {
            continue;
        }
        let below = format!("{path}.");
        if !entries.iter().any(|entry| entry.path.starts_with(&below)) {
            return Some(path);
        }
        match value {
            Value::Object(child) => {
                if let Some(found) = unknown_key(child, &path, entries) {
                    return Some(found);
                }
            }
            Value::Null => {}
            _ => return Some(path),
        }
    }
    None
}

/// The entry as the stored document holds it, projected (an invalid or unlisted part dropped).
fn stored_clean(doc: &Doc, entry: &Entry) -> Option<Value> {
    let found = if matches!(entry.shape, Shape::Pins) { get_in(doc, &["desktop", "activityRailPins", "pins"]) } else { get_in(doc, &parts_of(entry.path)) };
    let stored = found?;
    if stored.is_null() {
        return None;
    }
    walk(entry.shape, stored, false, entry.path).ok().flatten()
}

/// The code defaults of the registered keys.
fn registry() -> &'static [schema::Key] {
    static KEYS: std::sync::OnceLock<Vec<schema::Key>> = std::sync::OnceLock::new();
    KEYS.get_or_init(schema::registry)
}

/// The entry as this install runs it: what the document stores, else the default the code applies. Scalars always have
/// one, so an export names the value in force, not an absence; an object entry has none and is exported when stored.
fn effective(doc: &Doc, entry: &Entry) -> Option<Value> {
    match entry.path {
        "quotaAutoResume" => return Some(Value::Bool(super::quota::auto_resume_enabled_in(doc))),
        "ui.theme" => return Some(Value::from(super::settings::resolve_theme(get_in(doc, &["ui", "theme"])).0)),
        _ => {}
    }
    if let Some(stored) = stored_clean(doc, entry) {
        return Some(stored);
    }
    let default = match entry.path {
        "desktop.activityRailPins" => json!(schema::DEFAULT_ACTIVITY_RAIL_PINS),
        "desktop.editor.markdownDefaultView" => json!("preview"),
        "outputStyle" => json!("simple"),
        "agent.autoClear.minContextPercent" => json!(10),
        "agent.recap.enabled" | "agent.reactions" | "agent.aiSessionTitles" => json!(true),
        "agent.heartbeat" | "agent.promptCacheWarming" | "agent.compaction.idlePrecompute" => json!(false),
        "agent.instructionFiles" => json!(crate::tool_modules::value::normalize_instruction_files(None)),
        "agent.heartbeatIntervalMinutes" => json!(60),
        path => schema::lookup(registry(), path)?.default.clone()?,
    };
    Some(default)
}

/// Whether an unset entry has no value to name, so that a bundle carries it as `null`. A map or list is laid over the
/// local one and is never cleared.
fn clearable(entry: &Entry) -> bool {
    !matches!(entry.shape, Shape::Map(_) | Shape::List(..)) && effective(&Doc::new(), entry).is_none()
}

/// The config sections of `doc` for an export: each of [`CONFIG_SECTIONS`], holding what the allowlist projects.
pub fn export_sections(doc: &Doc) -> Map<String, Value> {
    let mut sections: Map<String, Value> = CONFIG_SECTIONS.iter().map(|id| ((*id).to_owned(), Value::Object(Map::new()))).collect();
    for entry in ENTRIES {
        let Some(value) = effective(doc, entry) else { continue };
        if let Some(Value::Object(section)) = sections.get_mut(entry.section) {
            set_in(section, &parts_of(entry.path), value);
        }
    }
    // Never export a half-stripped summaryRoute (or a custom mode whose route was dropped by path/length filters).
    if let Some(Value::Object(general)) = sections.get_mut("general") {
        let complete = get_in(general, &["agent", "compaction", "summaryRoute"]).is_some_and(|route| {
            ["provider", "model"]
                .iter()
                .all(|key| route.get(*key).and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty()))
        });
        if get_in(general, &["agent", "compaction", "summaryRoute"]).is_some() && !complete {
            remove_in(general, &["agent", "compaction", "summaryRoute"]);
        }
        if !complete && get_in(general, &["agent", "compaction", "summaryMode"]).and_then(Value::as_str) == Some("custom") {
            remove_in(general, &["agent", "compaction", "summaryMode"]);
        }
    }
    for entry in ENTRIES.iter().filter(|entry| clearable(entry) && get_in(doc, &parts_of(entry.path)).is_none_or(Value::is_null)) {
        if let Some(Value::Object(section)) = sections.get_mut(entry.section) {
            set_in(section, &parts_of(entry.path), Value::Null);
        }
    }
    sections
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Change,
    Same,
    Refused,
    Invalid,
    Absent,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Change => "change",
            Status::Same => "same",
            Status::Refused => "refused",
            Status::Invalid => "invalid",
            Status::Absent => "absent",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub key: String,
    pub before: Option<Value>,
    pub after: Option<Value>,
}

#[derive(Clone, Debug)]
struct Write {
    /// The index of the entry in [`ENTRIES`].
    entry: usize,
    /// What the bundle carries for the entry; `null` unsets it.
    incoming: Value,
    /// The entry's effective value when planned; the update refuses to write over any other.
    before: Option<Value>,
}

/// What importing one section's config keys would do.
#[derive(Clone, Debug)]
pub struct SectionPlan {
    pub status: Status,
    pub reason: Option<String>,
    pub changes: Vec<Change>,
    pub warnings: Vec<String>,
    /// A phone's import left keys unchanged that only the desktop may change.
    pub blocked: bool,
    writes: Vec<Write>,
    /// Unwritten `summaryRoute` value a `custom` summaryMode write relied on during preview.
    summary_route_guard: Option<Option<Value>>,
}

impl SectionPlan {
    /// Whether applying the plan writes the config document.
    pub fn writes_config(&self) -> bool {
        !self.writes.is_empty()
    }

    /// Whether applying the plan writes a key whose setter also refreshes what the tool modules publish (the recap switch,
    /// the auto reasoning base, the instruction files), which the caller must do after the write.
    pub fn touches_published(&self) -> bool {
        self.writes.iter().any(|write| matches!(ENTRIES[write.entry].path, "agent.recap.enabled" | "agent.autoEffortBase" | "agent.instructionFiles"))
    }

    fn of(status: Status, reason: Option<String>) -> Self {
        Self { status, reason, changes: Vec::new(), warnings: Vec::new(), blocked: false, writes: Vec::new(), summary_route_guard: None }
    }
}

fn diff(path: &str, before: Option<&Value>, after: Option<&Value>, out: &mut Vec<Change>) {
    if before == after {
        return;
    }
    if let (Some(Value::Object(was)), Some(Value::Object(now))) = (before, after) {
        let keys: BTreeSet<&String> = was.keys().chain(now.keys()).collect();
        for key in keys {
            diff(&format!("{path}.{key}"), was.get(key), now.get(key), out);
        }
        return;
    }
    out.push(Change { key: path.to_owned(), before: before.cloned(), after: after.cloned() });
}

/// What importing section `id` would change in `doc`. `incoming` is the bundle's section; `bundle_defaults` its
/// `app.defaultsVersion`; `relay` is a paired phone's call.
pub fn plan_section(id: &str, doc: &Doc, incoming: Option<&Value>, relay: bool, bundle_defaults: Option<i64>) -> SectionPlan {
    let Some(incoming) = incoming.filter(|value| !value.is_null()) else {
        return SectionPlan::of(Status::Absent, None);
    };
    let Value::Object(section) = incoming else {
        return SectionPlan::of(Status::Invalid, Some("the section must be an object".into()));
    };
    let invalid = |reason: String| SectionPlan::of(Status::Invalid, Some(reason));
    let defaults_bound = matches!(id, "routes" | "workflow");
    if relay && defaults_bound {
        return SectionPlan::of(Status::Refused, Some(DESKTOP_ONLY.into()));
    }
    if let Some(newer) = bundle_defaults.filter(|version| defaults_bound && *version > defaults_version()) {
        return invalid(format!("the bundle was written against defaults version {newer}, newer than this app's {}", defaults_version()));
    }
    let entries: Vec<&Entry> = ENTRIES.iter().filter(|entry| entry.section == id).collect();
    if let Some(path) = unknown_key(section, "", &entries) {
        return invalid(format!("{path} is not a setting a bundle can carry"));
    }
    let mut plan = SectionPlan::of(Status::Same, None);
    for entry in entries {
        // A key the bundle lacks stays as it is here.
        let Some(value) = get_in(section, &parts_of(entry.path)).filter(|value| !value.is_null() || clearable(entry)) else { continue };
        let before = effective(doc, entry);
        let (incoming, after) = if value.is_null() {
            let left = cleared(entry, get_in(doc, &parts_of(entry.path)));
            (Value::Null, left.and_then(|left| walk(entry.shape, &left, false, entry.path).ok().flatten()))
        } else {
            let incoming = match walk(entry.shape, value, true, entry.path) {
                Ok(Some(clean)) => clean,
                Ok(None) => continue,
                Err(reason) => return invalid(reason),
            };
            let Some(after) = after_value(doc, entry, &incoming) else {
                return invalid(format!("{}: too many entries", entry.path));
            };
            (incoming, Some(after))
        };
        if before == after {
            continue;
        }
        if relay && !relay_allows(entry) {
            plan.blocked = true;
            plan.warnings.push(format!("{}: {DESKTOP_ONLY}, not applied from this device", entry.path));
            continue;
        }
        diff(entry.path, before.as_ref(), after.as_ref(), &mut plan.changes);
        let index = ENTRIES.iter().position(|known| known.path == entry.path).unwrap_or_default();
        plan.writes.push(Write { entry: index, incoming, before });
    }
    if id == "general" {
        if let Err(reason) = check_summary_route(doc, section) {
            return invalid(reason);
        }
        let writes_custom_mode = plan.writes.iter().any(|write| ENTRIES[write.entry].path == "agent.compaction.summaryMode" && write.incoming.as_str() == Some("custom"));
        let writes_route = plan.writes.iter().any(|write| ENTRIES[write.entry].path == "agent.compaction.summaryRoute");
        if writes_custom_mode && !writes_route && let Some(route_entry) = ENTRIES.iter().find(|entry| entry.path == "agent.compaction.summaryRoute") {
            plan.summary_route_guard = Some(effective(doc, route_entry));
        }
    }
    if !plan.changes.is_empty() {
        plan.status = Status::Change;
    }
    plan
}

/// A summary route names its provider and model, and the `custom` summary mode has one, from the bundle or held here.
fn check_summary_route(doc: &Doc, section: &Doc) -> Result<(), String> {
    let complete = |route: &Value| ["provider", "model"].iter().all(|key| route.get(*key).and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty()));
    let present = |from: &Doc, path: &str| get_in(from, &parts_of(path)).filter(|value| !value.is_null()).cloned();
    let incoming_route = present(section, "agent.compaction.summaryRoute");
    if incoming_route.as_ref().is_some_and(|route| !complete(route)) {
        return Err("agent.compaction.summaryRoute: provider and model are required".into());
    }
    let held = |path: &str| if get_in(section, &parts_of(path)).is_some_and(Value::is_null) { None } else { present(doc, path) };
    let mode = present(section, "agent.compaction.summaryMode").or_else(|| held("agent.compaction.summaryMode"));
    let route = incoming_route.or_else(|| held("agent.compaction.summaryRoute"));
    if mode.as_ref().and_then(Value::as_str) == Some("custom") && !route.as_ref().is_some_and(complete) {
        return Err("agent.compaction.summaryMode: custom needs a summaryRoute with a provider and a model".into());
    }
    Ok(())
}

/// The entries whose members outside the allowlist (an `account`, say) stay with the entry this machine already holds, and
/// whose entries the bundle does not name stay too.
const OVERLAID: [&str; 7] = ["agent.agents", "agent.presets", "agent.maintenance", "agent.webSearchRoute", "agent.modelSettings", "agent.workflow", "agent.compaction.summaryRoute"];

/// `incoming` laid over `existing`. An object entry keeps the members of the existing one outside the shape and takes the
/// shape's members from `incoming` alone, unless its provider changes: a pin or extra of the old provider means nothing to
/// the new one, so only `incoming` stands. At `top`, the entries (or list items, matched by `id`) the bundle does not name
/// stay; below it a map or list is the bundle's alone, a list matched by position.
fn overlay(shape: Shape, existing: Option<&Value>, incoming: &Value, top: bool) -> Value {
    match (shape, incoming) {
        (Shape::Map(inner), Value::Object(entries)) => {
            let mut out = if top { existing.and_then(Value::as_object).cloned().unwrap_or_default() } else { Map::new() };
            for (name, value) in entries {
                let merged = overlay(*inner, existing.and_then(|held| held.get(name.as_str())), value, false);
                out.insert(name.clone(), merged);
            }
            Value::Object(out)
        }
        (Shape::List(inner, _), Value::Array(items)) => {
            let held = existing.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let mut used = vec![false; held.len()];
            let mut out: Vec<Value> = Vec::new();
            for (index, item) in items.iter().enumerate() {
                let position = match item.get("id").and_then(Value::as_str) {
                    Some(id) => held.iter().position(|known| known.get("id").and_then(Value::as_str) == Some(id)),
                    None => (index < held.len()).then_some(index),
                };
                if let Some(position) = position {
                    used[position] = true;
                }
                out.push(overlay(*inner, position.map(|position| &held[position]), item, false));
            }
            if top {
                out.extend(held.iter().zip(&used).filter(|(_, used)| !**used).map(|(known, _)| known.clone()));
            }
            Value::Array(out)
        }
        (Shape::Obj(fields), Value::Object(set)) => {
            let Some(Value::Object(held)) = existing else { return incoming.clone() };
            if fields.iter().any(|(name, _)| *name == "provider") && held.get("provider") != set.get("provider") {
                return incoming.clone();
            }
            let mut merged = held.clone();
            for (name, inner) in fields.iter() {
                match set.get(*name) {
                    Some(value) => {
                        merged.insert((*name).to_owned(), overlay(*inner, held.get(*name), value, false));
                    }
                    None => {
                        merged.shift_remove(*name);
                    }
                }
            }
            Value::Object(merged)
        }
        _ => incoming.clone(),
    }
}

/// What stays of `existing` once a bundle's `null` unsets the entry: the members outside an object's shape, except beside a
/// provider, whose pins and extras mean nothing without it. `None` when nothing does.
fn cleared(entry: &Entry, existing: Option<&Value>) -> Option<Value> {
    let Shape::Obj(fields) = entry.shape else { return None };
    if fields.iter().any(|(name, _)| *name == "provider") {
        return None;
    }
    let mut kept = existing?.as_object()?.clone();
    kept.retain(|name, _| !fields.iter().any(|(field, _)| field == name));
    (!kept.is_empty()).then_some(Value::Object(kept))
}

fn merge_profile(existing: Option<&Value>, incoming: &Value) -> Value {
    let mut merged = normalize_profile(existing);
    if let Some(fields) = incoming.as_object() {
        for (key, value) in fields {
            merged.insert(key.clone(), value.clone());
        }
    }
    Value::Object(normalize_profile(Some(&Value::Object(merged))))
}

/// What the entry holds once `incoming` is imported, as an export would show it; `None` when that is more than it may hold.
fn after_value(doc: &Doc, entry: &Entry, incoming: &Value) -> Option<Value> {
    if matches!(entry.shape, Shape::Profile) {
        return Some(merge_profile(get_in(doc, &parts_of(entry.path)), incoming));
    }
    if !OVERLAID.contains(&entry.path) {
        return Some(incoming.clone());
    }
    let merged = overlay(entry.shape, get_in(doc, &parts_of(entry.path)), incoming, true);
    walk(entry.shape, &merged, false, entry.path).ok().flatten()
}

fn conflict(path: &str) -> ConfigError {
    ConfigError::Rejected(CoreError::DomainError {
        domain: "instructions".into(),
        code: Some("INSTRUCTION_FILE_CONFLICT".into()),
        message: Some(format!("INSTRUCTION_FILE_CONFLICT: {path} changed since the bundle was previewed").into()),
        detail: None,
    })
}

/// `doc`'s agent section edited by `change`.
fn with_agent(doc: &mut Doc, change: impl FnOnce(&mut Doc)) {
    let mut agent = doc.get("agent").and_then(Value::as_object).cloned().unwrap_or_default();
    change(&mut agent);
    doc.insert("agent".into(), Value::Object(agent));
}

/// A setter's own write where it does more than set the key; the writer `config/value/write` uses where the schema registers
/// the key; else the key is set.
fn apply_write(shared: &Shared, doc: &mut Doc, write: &Write) -> Result<(), ConfigError> {
    let entry = &ENTRIES[write.entry];
    let parts = parts_of(entry.path);
    let value = &write.incoming;
    if value.is_null() {
        match cleared(entry, get_in(doc, &parts)) {
            Some(left) => set_in(doc, &parts, left),
            None => remove_in(doc, &parts),
        };
        return Ok(());
    }
    if matches!(entry.shape, Shape::Profile) {
        let merged = merge_profile(get_in(doc, &parts), value);
        set_in(doc, &parts, merged);
        return Ok(());
    }
    if OVERLAID.contains(&entry.path) {
        let merged = overlay(entry.shape, get_in(doc, &parts), value, true);
        set_in(doc, &parts, merged);
        return Ok(());
    }
    match entry.path {
        // `setRecapEnabled`: also drops the legacy `modules.memory` flag that carried the disabled state.
        "agent.recap.enabled" => {
            with_agent(doc, |agent| crate::tool_modules::edit::set_recap_enabled(agent, value.as_bool().unwrap_or(true)));
            return Ok(());
        }
        // `setOutputStyle`: the default style is an absent key.
        "outputStyle" if value.as_str() == Some("simple") => {
            remove_in(doc, &parts);
            return Ok(());
        }
        _ => {}
    }
    if schema::lookup(&shared.keys, entry.path).is_some() {
        return shared.apply_edit(doc, &ConfigEdit { path: entry.path.to_owned(), value: value.clone(), mode: ConfigWriteMode::Replace });
    }
    set_in(doc, &parts, value.clone());
    Ok(())
}

/// `saveConfigAndAdopt`'s seed: the first write into an agent section without `builtins` stores the adopted one, so a fresh
/// profile stays fresh and a grandfathered one keeps what it had.
fn builtins_seed(doc: &Doc, origin: crate::tool_modules::Origin) -> Option<Value> {
    let agent = doc.get("agent").and_then(Value::as_object).cloned().unwrap_or_default();
    if agent.contains_key("builtins") {
        return None;
    }
    crate::tool_modules::adopt(&agent, origin).swap_remove("builtins")
}

impl Config {
    /// The writes of every plan, as one update of the document under the writer lock: all of them land or none does. Each
    /// write is checked against the document the update starts from, and an entry that changed since it was planned is a
    /// conflict. The update announces `desktop` settings as `config/value/write` does.
    pub async fn apply_bundle(&self, plans: Vec<SectionPlan>) -> Result<super::Applied, ConfigError> {
        self.apply_bundle_section(plans).await.map_err(|(_, error)| error)
    }

    pub async fn apply_bundle_section(&self, plans: Vec<SectionPlan>) -> Result<super::Applied, (Option<&'static str>, ConfigError)> {
        let shared = self.shared.clone();
        let applying = self.shared.clone();
        let origin = self.origin;
        let touches = |prefix: &str| plans.iter().flat_map(|plan| plan.writes.iter()).any(|write| ENTRIES[write.entry].path.starts_with(prefix));
        let announced: Vec<&'static str> = if touches("desktop.") { vec!["desktop"] } else { Vec::new() };
        let agent_write = touches("agent.");
        let checks_summary_route = plans.iter().flat_map(|plan| plan.writes.iter()).any(|write| matches!(ENTRIES[write.entry].path, "agent.compaction.summaryMode" | "agent.compaction.summaryRoute"));
        let failed_section = std::sync::Arc::new(std::sync::Mutex::new(None::<&'static str>));
        let failed_in_lane = failed_section.clone();
        let outcome = on_lane(self.lanes.write, move |lane| {
            shared.update_viewed(
                lane,
                &announced,
                false,
                move |doc| {
                    let fresh = super::canonical::canonicalize(doc.clone());
                    for plan in &plans {
                        for write in &plan.writes {
                            if effective(&fresh, &ENTRIES[write.entry]) != write.before {
                                *failed_in_lane.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(ENTRIES[write.entry].section);
                                return Err(conflict(ENTRIES[write.entry].path));
                            }
                        }
                        if let Some(expected_route) = &plan.summary_route_guard
                            && let Some(route_entry) = ENTRIES.iter().find(|entry| entry.path == "agent.compaction.summaryRoute")
                            && effective(&fresh, route_entry) != *expected_route
                        {
                            *failed_in_lane.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some("general");
                            return Err(conflict("agent.compaction.summaryRoute"));
                        }
                    }
                    let seed = if agent_write { builtins_seed(doc, origin) } else { None };
                    for write in plans.iter().flat_map(|plan| plan.writes.iter()) {
                        if let Err(error) = apply_write(&applying, doc, write) {
                            *failed_in_lane.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(ENTRIES[write.entry].section);
                            return Err(error);
                        }
                    }
                    if checks_summary_route
                        && check_summary_route(doc, &Doc::new()).is_err()
                    {
                        *failed_in_lane.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some("general");
                        return Err(conflict("agent.compaction.summaryRoute"));
                    }
                    if let Some(seed) = seed {
                        set_in(doc, &["agent", "builtins"], seed);
                    }
                    Ok(())
                },
                |_| (),
            )
        })
        .await;
        let inner = match outcome {
            Ok(Ok((applied, ()))) => Ok(applied),
            Ok(Err(error)) => Err(error),
            Err(error) => Err(error),
        };
        inner.map_err(|error| {
            let section = *failed_section.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            (section, error)
        })
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "test setup")]
mod tests;
