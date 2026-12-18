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
//! An import replaces what a section's keys hold with what the bundle holds: a key the bundle lacks goes back to its
//! default, so the restored settings equal the exported ones. The writes of every selected section are one
//! [`Config::apply_bundle`] update.

use std::collections::BTreeSet;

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

/// The `defaultsVersion` this build writes; a bundle written against a newer one cannot carry routes or workflow.
pub fn defaults_version() -> i64 {
    separation::DEFAULTS_VERSION_INT
}

// the allowlist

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

const MODEL_PARAMETERS: Shape = Shape::Map(&Shape::Scalar);
const AGENT_ROUTE: Shape = Shape::Obj(&[("provider", Shape::Text(64)), ("model", Shape::Text(MAX_NAME_CHARS)), ("effort", Shape::Text(32))]);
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
    entry("style", "ui.theme", Shape::Text(32), Relay::Open),
    // general
    entry("general", "agent.autoClear.enabled", Shape::Bool, Relay::Setting),
    entry("general", "agent.autoClear.idleMs", Shape::Int(0, 1 << 40), Relay::Desk),
    entry("general", "agent.autoClear.minContextPercent", Shape::Int(0, 100), Relay::Desk),
    entry("general", "agent.compaction.auto", Shape::Bool, Relay::Setting),
    entry("general", "agent.compaction.onModelChange", Shape::Bool, Relay::Desk),
    entry("general", "agent.compaction.useMaintainer", Shape::Bool, Relay::Desk),
    entry("general", "agent.compaction.summaryMode", Shape::Text(32), Relay::Desk),
    entry("general", "agent.compaction.summaryModel", Shape::Text(MAX_NAME_CHARS), Relay::Desk),
    entry("general", "agent.compaction.timeoutMs", Shape::Int(0, 1 << 40), Relay::Desk),
    entry("general", "agent.compaction.memoryTimeoutMs", Shape::Int(0, 1 << 40), Relay::Desk),
    entry("general", "agent.recap.enabled", Shape::Bool, Relay::Open),
    entry("general", "agent.lineEdit.enabled", Shape::Bool, Relay::Desk),
    entry("general", "agent.heartbeat", Shape::Bool, Relay::Open),
    entry("general", "agent.heartbeatIntervalMinutes", Shape::Choice(&[30, 60, 120, 240]), Relay::Open),
    entry("general", "agent.reactions", Shape::Bool, Relay::Open),
    entry("general", "agent.aiSessionTitles", Shape::Bool, Relay::Open),
    entry("general", "agent.promptCacheWarming", Shape::Bool, Relay::Open),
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

// validation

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
            if strict {
                if let Some(key) = map.keys().find(|key| !matches!(key.as_str(), "title" | "language" | "experienceLevel")) {
                    return Err(format!("{at}.{key}: not a key a bundle can carry"));
                }
                if let Some(title) = profile_text(map, "title", at)?
                    && !text_ok(title, 64)
                {
                    return Err(format!("{at}.title: expected at most 64 characters that are no path"));
                }
                if let Some(language) = profile_text(map, "language", at)?
                    && !PROFILE_LANGUAGES.iter().any(|(id, ..)| *id == language)
                {
                    return Err(format!("{at}.language: not a known language"));
                }
                if let Some(level) = profile_text(map, "experienceLevel", at)?
                    && !level.is_empty()
                    && !PROFILE_EXPERIENCE_LEVELS.iter().any(|(id, _)| *id == level)
                {
                    return Err(format!("{at}.experienceLevel: not a known level"));
                }
            }
            Ok(Some(Value::Object(normalize_profile(Some(value)))))
        }
        Shape::Pins => match schema::normalize_pins(value) {
            Some(pins) => Ok(Some(Value::from(pins))),
            None => refuse("expected a list of activity-rail destinations"),
        },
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

// projection

/// The entry as the stored document holds it, projected (an invalid or unlisted part dropped).
fn stored_clean(doc: &Doc, entry: &Entry) -> Option<Value> {
    let found = if matches!(entry.shape, Shape::Pins) { get_in(doc, &["desktop", "activityRailPins", "pins"]) } else { get_in(doc, &parts_of(entry.path)) };
    let stored = found?;
    if stored.is_null() {
        return None;
    }
    walk(entry.shape, stored, false, entry.path).ok().flatten()
}

/// The config sections of `doc` for an export: each of [`CONFIG_SECTIONS`], holding what the allowlist projects.
pub fn export_sections(doc: &Doc) -> Map<String, Value> {
    let mut sections: Map<String, Value> = CONFIG_SECTIONS.iter().map(|id| ((*id).to_owned(), Value::Object(Map::new()))).collect();
    for entry in ENTRIES {
        let Some(value) = stored_clean(doc, entry) else { continue };
        if let Some(Value::Object(section)) = sections.get_mut(entry.section) {
            set_in(section, &parts_of(entry.path), value);
        }
    }
    sections
}

// planning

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
    path: &'static str,
    value: Option<Value>,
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
}

impl SectionPlan {
    /// Whether applying the plan writes the config document.
    pub fn writes_config(&self) -> bool {
        !self.writes.is_empty()
    }

    fn of(status: Status, reason: Option<String>) -> Self {
        Self { status, reason, changes: Vec::new(), warnings: Vec::new(), blocked: false, writes: Vec::new() }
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
        let after = match get_in(section, &parts_of(entry.path)).filter(|value| !value.is_null()) {
            None => None,
            Some(value) => match walk(entry.shape, value, true, entry.path) {
                Ok(clean) => clean,
                Err(reason) => return invalid(reason),
            },
        };
        let before = stored_clean(doc, entry);
        if before == after {
            continue;
        }
        if relay && !relay_allows(entry) {
            plan.blocked = true;
            plan.warnings.push(format!("{}: {DESKTOP_ONLY}, not applied from this device", entry.path));
            continue;
        }
        diff(entry.path, before.as_ref(), after.as_ref(), &mut plan.changes);
        plan.writes.push(Write { path: entry.path, value: after });
    }
    if !plan.changes.is_empty() {
        plan.status = Status::Change;
    }
    plan
}

// applying

/// The entries whose members outside the allowlist (an `account`, say) stay with the entry this machine already holds.
const OVERLAID: [&str; 2] = ["agent.agents", "agent.presets"];

/// `incoming` laid over `existing`: an object entry keeps every member of the existing one outside the shape's
/// members and takes the shape's members from `incoming` alone; a list entry is matched to the existing one by `id`.
fn overlay(shape: Shape, existing: Option<&Value>, incoming: &Value) -> Value {
    match (shape, incoming) {
        (Shape::Map(inner), Value::Object(entries)) => Value::Object(
            entries.iter().map(|(name, value)| (name.clone(), overlay(*inner, existing.and_then(|held| held.get(name.as_str())), value))).collect(),
        ),
        (Shape::List(inner, _), Value::Array(items)) => Value::Array(
            items
                .iter()
                .map(|item| {
                    let id = item.get("id").and_then(Value::as_str);
                    let held = id.and_then(|id| existing?.as_array()?.iter().find(|held| held.get("id").and_then(Value::as_str) == Some(id)));
                    overlay(*inner, held, item)
                })
                .collect(),
        ),
        (Shape::Obj(fields), Value::Object(set)) => match existing {
            Some(Value::Object(held)) => {
                let mut merged = held.clone();
                for (name, _) in fields.iter() {
                    match set.get(*name) {
                        Some(value) => {
                            merged.insert((*name).to_owned(), value.clone());
                        }
                        None => {
                            merged.shift_remove(*name);
                        }
                    }
                }
                Value::Object(merged)
            }
            _ => incoming.clone(),
        },
        _ => incoming.clone(),
    }
}

fn apply_write(shared: &Shared, doc: &mut Doc, write: &Write) -> Result<(), ConfigError> {
    let parts = parts_of(write.path);
    if let Some(incoming) = &write.value
        && OVERLAID.contains(&write.path)
        && let Some(entry) = ENTRIES.iter().find(|entry| entry.path == write.path)
    {
        let merged = overlay(entry.shape, get_in(doc, &parts), incoming);
        set_in(doc, &parts, merged);
        return Ok(());
    }
    let Some(key) = schema::lookup(&shared.keys, write.path) else {
        match &write.value {
            Some(value) => set_in(doc, &parts, value.clone()),
            None => remove_in(doc, &parts),
        }
        return Ok(());
    };
    let edit = |value: Value| ConfigEdit { path: write.path.to_owned(), value, mode: ConfigWriteMode::Replace };
    match &write.value {
        Some(value) => shared.apply_edit(doc, &edit(value.clone())),
        None => match key.kind {
            schema::Kind::Pins => {
                if get_in(doc, &parts).is_some() { shared.apply_edit(doc, &edit(json!(schema::DEFAULT_ACTIVITY_RAIL_PINS))) } else { Ok(()) }
            }
            schema::Kind::MarkdownView => {
                remove_in(doc, &parts);
                Ok(())
            }
            _ => shared.apply_edit(doc, &edit(key.default.clone().unwrap_or(Value::Null))),
        },
    }
}

impl Config {
    /// The writes of every plan, as one update of the document under the writer lock: all of them land or none does. A
    /// key goes through the writer `config/value/write` uses where the schema registers it.
    pub async fn apply_bundle(&self, plans: Vec<SectionPlan>) -> Result<super::Applied, ConfigError> {
        let shared = self.shared.clone();
        self.update(move |doc| {
            for write in plans.iter().flat_map(|plan| plan.writes.iter()) {
                apply_write(&shared, doc, write)?;
            }
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "test setup")]
mod tests;
