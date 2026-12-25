//! The `settings` group: the export and import of the settings bundle (`getInstructionFile` / `saveInstructionFile` of
//! `{ group: "settings", id: "bundle" }`, no method of its own).
//!
//! The config keys a bundle carries are `mixdog_core_config::config::bundle`'s allowlist; this module adds the files a
//! section also holds (instruction overrides, workflow packs, harness presets) under a path allowlist of its own, the
//! archive that precedes every import and the order of the writes: archive, inert files and active harness preset, then
//! one atomic config update (rolling files back on config failure). A journal of the changes stands beside the presets while
//! they are made, so that an import a crash cut short is finished or undone at the next start. Nothing is deleted: a replaced file or preset folder moves (or is copied) into
//! `<data>/harness/archive/<UTC>-import-<op>/files/`, beside `settings-bundle.json`, the secret-free export of the state
//! the import replaced.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use mixdog_core_api::CoreError;
use mixdog_core_api::CoreRequest;
use mixdog_core_base::support::coded;
use mixdog_core_base::support::failed;
use mixdog_core_base::support::on_lane;
use mixdog_core_base::support::on_lane_wait;
use mixdog_core_config::config::Config;
use mixdog_core_config::config::ConfigError;
use mixdog_core_config::config::bundle as cfg;
use mixdog_core_config::harness;
use mixdog_core_config::harness::HarnessFiles;
use mixdog_core_config::harness::PRESET_FILE;
use mixdog_core_config::harness::RULE_DIRS;
use mixdog_core_config::harness::RULES_DIR;
use mixdog_core_config::harness::Staged;
use mixdog_core_config::workflow::ids::workflow_id;
use mixdog_core_config::workflow::pack::read_document;
use mixdog_fsio::ReadProof;
use mixdog_rt::DurabilityIo;
use mixdog_rt::InLane;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;

use super::DOMAIN;
use super::FILE_MAX_BYTES;
use super::InstructionPaths;
use super::InstructionsService;
use super::MODES;
use super::STYLES;
use super::bad_argument;
use super::decode_file;
use super::locked;
use super::op_tag;
use super::presets::Archive;
use super::presets::Disk;
use super::presets::PendingArchive;
use super::presets::exclusive;
use super::presets::layout;
use super::presets::put;
use super::presets::sync_lkg;
use super::style_id_of;
use super::style_slug;

const BUNDLE_ID: &str = "bundle";
/// The code of a bundle (or a section of it) this call may not import.
const REFUSED: &str = "SETTINGS_BUNDLE_REFUSED";
const APP_NAME: &str = "Freedog";
/// The renderer's own section, which the core never looks at.
const CLIENT_SECTION: &str = "client";
const MAX_FILES: usize = 2_000;
const BUNDLE_MAX_BYTES: usize = 8 * 1024 * 1024;
const STATE_ID: &str = "settings/bundle";
/// The groups this module answers.
pub(super) fn owns(group: &str) -> bool {
    group == "settings"
}

/// What the composition binds: the config the bundle's keys live in, and the app version an export names.
pub(super) struct Host {
    config: Config,
    app_version: String,
    /// Held while an import writes: the journal another call finds is then one that a stopped run left.
    importing: Arc<tokio::sync::Mutex<()>>,
}

type Files = BTreeMap<String, String>;
type Selection = (String, BTreeMap<String, String>);
type Doc = Map<String, Value>;

/// `None` when there is no file, else its text or why it cannot serve.
fn read_text<P: ReadProof>(lane: &P, path: &Path) -> Option<Result<String, &'static str>> {
    match mixdog_fsio::read(lane, path) {
        Ok(bytes) => Some(decode_file(&bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => Some(Err("unreadable")),
    }
}

fn listed<P: ReadProof>(lane: &P, dir: &Path) -> Vec<String> {
    let mut names = Disk(lane).names(dir).ok().flatten().unwrap_or_default();
    names.sort();
    names
}

/// Reads `<data>/<rel>` into `files` when it is there and `accepts` its text; `false` when it is there and unusable.
fn take<P: ReadProof>(lane: &P, data: &Path, rel: &str, files: &mut Files, warnings: &mut Vec<String>, accepts: impl Fn(&str) -> bool) -> bool {
    match read_text(lane, &data.join(rel)) {
        None => true,
        Some(Ok(text)) if accepts(&text) => {
            files.insert(rel.to_owned(), text);
            true
        }
        Some(Ok(_)) => {
            warnings.push(format!("{rel}: not accepted as a setting file, left out"));
            false
        }
        Some(Err(problem)) => {
            warnings.push(format!("{rel}: {problem}, left out"));
            false
        }
    }
}

fn safe_segment(name: &str) -> bool {
    if name.is_empty() || name.len() > 128 || name.ends_with('.') || name.contains("..") {
        return false;
    }
    !harness::is_device_name(name)
}

fn style_stem(stem: &str) -> bool {
    safe_segment(stem) && stem.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && style_slug(stem) == stem
}

fn workflow_name(id: &str) -> bool {
    safe_segment(id) && id != "solo" && workflow_id(id).as_deref() == Some(id)
}
/// The files of `section` this install holds, by path below the data folder.
fn local_files<P: ReadProof>(lane: &P, paths: &InstructionPaths, section: &str, warnings: &mut Vec<String>) -> Files {
    let data = &paths.data_dir;
    let mut files = Files::new();
    match section {
        "style" => {
            for mode in MODES {
                take(lane, data, &format!("orchestration/{mode}.md"), &mut files, warnings, |_| true);
            }
            for name in listed(lane, &data.join("output-styles")) {
                let Some(stem) = name.strip_suffix(".md").filter(|stem| style_stem(stem)) else { continue };
                take(lane, data, &format!("output-styles/{name}"), &mut files, warnings, |text| style_id_of(text, stem).as_deref() == Some(stem));
            }
        }
        "workflow" => {
            for name in listed(lane, &data.join("workflows")).into_iter().filter(|name| workflow_name(name)) {
                take(lane, data, &format!("workflows/{name}/WORKFLOW.md"), &mut files, warnings, |text| !read_document(text).1.is_empty());
            }
        }
        "harness" => {
            let disk = Disk(lane);
            let active = harness::read_active(&disk, data);
            if active.failure.is_none()
                && let Some(text) = active.raw.as_deref().and_then(|raw| std::str::from_utf8(raw).ok())
            {
                files.insert("harness/active.json".into(), text.to_owned());
            }
            for id in harness::user_preset_ids(&disk, data) {
                if !safe_segment(&id) {
                    warnings.push(format!("preset {id}: Windows reserves this name, left out"));
                    continue;
                }
                let base = format!("harness/presets/{id}");
                let mut found = Files::new();
                let preset_file = format!("{base}/{PRESET_FILE}");
                let mut complete = take(lane, data, &preset_file, &mut found, warnings, |text| harness::parse_preset(text.as_bytes(), &id).is_ok());
                complete &= found.contains_key(&preset_file);
                for rule_dir in RULE_DIRS {
                    for name in listed(lane, &data.join(&base).join(RULES_DIR).join(rule_dir)) {
                        let Some(stem) = harness::block_stem(&name).filter(|stem| safe_segment(stem)) else { continue };
                        let block = format!("{rule_dir}/{stem}");
                        complete &= take(lane, data, &format!("{base}/{RULES_DIR}/{rule_dir}/{name}"), &mut found, warnings, |text| {
                            harness::rule_body_problems(&block, text).is_empty()
                        });
                    }
                }
                if complete {
                    files.extend(found);
                } else {
                    warnings.push(format!("preset {id}: left out"));
                }
            }
        }
        _ => {}
    }
    files
}

fn revision_of(sections: &Value) -> String {
    let digest = Sha256::digest(serde_json::to_string(sections).unwrap_or_default().as_bytes());
    digest.iter().take(12).map(|byte| format!("{byte:02x}")).collect()
}

/// The bundle of the settings this install holds, its revision and what it left out.
fn build_bundle<P: ReadProof>(lane: &P, paths: &InstructionPaths, doc: &Doc, app_version: &str) -> (Value, String, Vec<String>) {
    let mut warnings = Vec::new();
    let mut sections = cfg::export_sections(doc);
    for id in ["workflow", "style", "harness"] {
        let files = local_files(lane, paths, id, &mut warnings);
        let section = sections.entry(id).or_insert_with(|| Value::Object(Map::new()));
        if !files.is_empty() {
            section[cfg::FILES_KEY] = json!(files);
        }
    }
    let mut ordered = Map::new();
    for id in cfg::SECTION_IDS {
        if let Some(section) = sections.get(id) {
            ordered.insert(id.to_owned(), section.clone());
        }
    }
    let sections = Value::Object(ordered);
    let revision = revision_of(&sections);
    let bundle = json!({
        "format": cfg::FORMAT,
        "schemaVersion": cfg::SCHEMA_VERSION,
        "exportedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "app": { "name": APP_NAME, "version": app_version, "defaultsVersion": cfg::defaults_version() },
        "sections": sections,
    });
    (bundle, revision, warnings)
}

fn refused(why: impl std::fmt::Display) -> CoreError {
    coded(DOMAIN, REFUSED, format!("{REFUSED}: {why}"))
}

struct Parsed<'a> {
    sections: &'a Map<String, Value>,
    defaults: Option<i64>,
}

/// The bundle's envelope; anything but a bundle of this format and version is refused whole.
fn parse_bundle(bundle: &Value) -> Result<Parsed<'_>, CoreError> {
    let Some(object) = bundle.as_object() else { return Err(refused("the bundle must be an object")) };
    if object.get("format").and_then(Value::as_str) != Some(cfg::FORMAT) {
        return Err(refused(format!("format must be \"{}\"", cfg::FORMAT)));
    }
    if object.get("schemaVersion").and_then(Value::as_i64) != Some(cfg::SCHEMA_VERSION) {
        return Err(refused(format!("schemaVersion must be {}", cfg::SCHEMA_VERSION)));
    }
    let Some(sections) = object.get("sections").and_then(Value::as_object) else { return Err(refused("sections must be an object")) };
    let defaults = object.get("app").and_then(|app| app.get("defaultsVersion")).and_then(Value::as_i64);
    Ok(Parsed { sections, defaults })
}

/// The first of the member names a section's files may have, by what they are.
enum File {
    Orchestration,
    OutputStyle(String),
    Workflow,
    Active,
    Preset(String),
    Rule(String, String),
}

impl File {
    fn preset(&self) -> Option<&str> {
        match self {
            File::Preset(id) | File::Rule(id, _) => Some(id),
            _ => None,
        }
    }
}

fn classify(section: &str, rel: &str) -> Result<File, String> {
    let parts: Vec<&str> = rel.split('/').collect();
    let refuse = || format!("files.{rel}: not a file the {section} section can carry");
    match (section, parts.as_slice()) {
        ("style", ["orchestration", name]) => name.strip_suffix(".md").filter(|mode| MODES.contains(mode)).map(|_| File::Orchestration).ok_or_else(refuse),
        ("style", ["output-styles", name]) => {
            name.strip_suffix(".md").filter(|stem| style_stem(stem)).map(|stem| File::OutputStyle(stem.to_owned())).ok_or_else(refuse)
        }
        ("workflow", ["workflows", id, "WORKFLOW.md"]) if workflow_name(id) => Ok(File::Workflow),
        ("harness", ["harness", "active.json"]) => Ok(File::Active),
        ("harness", ["harness", "presets", id, rest @ ..]) => {
            if !harness::user_preset_id(id) || !safe_segment(id) {
                return Err(format!("files.{rel}: \"{id}\" is a shipped or reserved preset id"));
            }
            match rest {
                [name] if *name == PRESET_FILE => Ok(File::Preset((*id).to_owned())),
                [dir, rule_dir, name] if *dir == RULES_DIR && RULE_DIRS.contains(rule_dir) => {
                    let stem = harness::block_stem(name).filter(|stem| safe_segment(stem)).ok_or_else(refuse)?;
                    Ok(File::Rule((*id).to_owned(), format!("{rule_dir}/{stem}")))
                }
                _ => Err(refuse()),
            }
        }
        _ => Err(refuse()),
    }
}

/// The preset `active.json` names and the presets it gives single roles: a bundle's `active.json` is one whole selection,
/// `{ "presetId": ... }` alone being one with no role overrides.
fn active_selection(text: &str) -> Result<Selection, String> {
    let (preset, overrides) = harness::parse_active_selection(text.as_bytes()).map_err(|diagnostics| diagnostics.join("; "))?;
    for id in std::iter::once(&preset).chain(overrides.values()) {
        if !harness::is_shipped(id) && !safe_segment(id) {
            return Err(format!("\"{id}\" is not a preset id"));
        }
    }
    Ok((preset, overrides))
}

/// A selection as a change shows it: the preset id alone when no role has an override.
fn selection_json(selection: &Selection) -> Value {
    if selection.1.is_empty() { json!(selection.0) } else { json!({ "presetId": selection.0, "roleOverrides": selection.1 }) }
}

fn validate(rel: &str, text: &str, file: &File) -> Result<(), String> {
    let at = |why: String| format!("files.{rel}: {why}");
    if text.len() > FILE_MAX_BYTES {
        return Err(at("larger than 256 KB".into()));
    }
    decode_file(text.as_bytes()).map_err(|problem| at(problem.to_owned()))?;
    match file {
        File::Orchestration => {}
        File::OutputStyle(id) => {
            if style_id_of(text, id).as_deref() != Some(id.as_str()) {
                return Err(at(format!("not accepted as the output style {id}")));
            }
        }
        File::Workflow => {
            if read_document(text).1.is_empty() {
                return Err(at("the workflow has no body".into()));
            }
        }
        File::Active => {
            active_selection(text).map_err(at)?;
        }
        File::Preset(id) => {
            harness::parse_preset(text.as_bytes(), id).map_err(|diagnostics| at(diagnostics.join("; ")))?;
        }
        File::Rule(_, block) => {
            let problems = harness::rule_body_problems(block, text);
            if !problems.is_empty() {
                return Err(at(problems.join("; ")));
            }
        }
    }
    Ok(())
}

struct Item {
    rel: String,
    text: String,
    file: File,
}

/// The files a section object carries, each of an allowed path and valid; the first that is not is the reason.
fn file_items(id: &str, section: &Map<String, Value>, total_bytes: &mut usize) -> Result<Vec<Item>, String> {
    let Some(files) = section.get(cfg::FILES_KEY).filter(|value| !value.is_null()) else { return Ok(Vec::new()) };
    let Some(files) = files.as_object() else { return Err("files must be an object".into()) };
    if files.len() > MAX_FILES {
        return Err(format!("files holds more than {MAX_FILES} entries"));
    }
    let mut rels: Vec<&String> = files.keys().collect();
    rels.sort();
    let mut items = Vec::new();
    for rel in rels {
        let Some(text) = files[rel.as_str()].as_str() else { return Err(format!("files.{rel}: must be a text")) };
        if text.len() > FILE_MAX_BYTES {
            return Err(format!("files.{rel}: larger than 256 KB"));
        }
        *total_bytes = total_bytes.saturating_add(text.len());
        if *total_bytes > BUNDLE_MAX_BYTES {
            return Err(format!("files.{rel}: bundle files exceed 8 MB total"));
        }
        let file = classify(id, rel)?;
        validate(rel, text, &file)?;
        items.push(Item { rel: rel.clone(), text: text.to_owned(), file });
    }
    Ok(items)
}

#[derive(Clone)]
struct FileWrite {
    rel: String,
    bytes: Vec<u8>,
}

#[derive(Clone)]
struct PresetWrite {
    id: String,
    /// Each file by path below the preset folder.
    files: Vec<(String, Vec<u8>)>,
}

#[derive(Clone)]
struct Plan {
    id: &'static str,
    status: cfg::Status,
    reason: Option<String>,
    changes: Vec<cfg::Change>,
    warnings: Vec<String>,
    config: cfg::SectionPlan,
    files: Vec<FileWrite>,
    presets: Vec<PresetWrite>,
    /// The selection `active.json` is to hold.
    active: Option<Selection>,
}

impl Plan {
    fn invalid(mut self, reason: String) -> Plan {
        self.status = cfg::Status::Invalid;
        self.reason = Some(reason);
        self.changes.clear();
        self.files.clear();
        self.presets.clear();
        self.active = None;
        self
    }

    fn settle(mut self) -> Plan {
        self.status = if !self.changes.is_empty() {
            cfg::Status::Change
        } else if self.config.blocked {
            self.reason = Some(cfg::DESKTOP_ONLY.into());
            cfg::Status::Refused
        } else {
            cfg::Status::Same
        };
        self
    }
}

fn size_text(text: &str) -> Value {
    json!(format!("{} bytes", text.len()))
}

fn file_change(rel: &str, before: Option<&String>, after: Option<&String>) -> cfg::Change {
    cfg::Change { key: rel.to_owned(), before: before.map(|text| size_text(text)), after: after.map(|text| size_text(text)) }
}

/// Whether preset `target` can be the one new conversations start with once the bundle's presets stand.
fn activatable<P: ReadProof>(lane: &P, paths: &InstructionPaths, target: &str, bundled: &BTreeMap<String, Files>) -> bool {
    if target == harness::MIXDOG || bundled.contains_key(target) {
        return true;
    }
    matches!(harness::load(&Disk(lane), &layout(paths), target), Ok(loaded) if loaded.fallback.is_none())
}

fn plan_harness<P: ReadProof>(lane: &P, paths: &InstructionPaths, plan: &mut Plan, items: Vec<Item>, local: &Files) -> Result<(), String> {
    let data = &paths.data_dir;
    let mut presets: BTreeMap<String, Files> = BTreeMap::new();
    let mut active: Option<Selection> = None;
    for item in items {
        match &item.file {
            File::Active => active = Some(active_selection(&item.text)?),
            file => {
                let id = file.preset().unwrap_or_default().to_owned();
                let sub = item.rel.strip_prefix(&format!("harness/presets/{id}/")).unwrap_or_default().to_owned();
                presets.entry(id).or_default().insert(sub, item.text);
            }
        }
    }
    let disk = Disk(lane);
    for (id, files) in &presets {
        if !files.contains_key(PRESET_FILE) {
            return Err(format!("preset {id}: {PRESET_FILE} is missing"));
        }
        let dir = harness::user_presets_dir(data).join(id);
        let mut staged = Staged::over(&disk);
        staged.hidden.insert(dir.clone());
        for (sub, text) in files {
            staged.files.insert(dir.join(sub), text.clone().into_bytes());
        }
        harness::load_user(&staged, &layout(paths), id, &dir, None).map_err(|failure| format!("preset {id}: {}", failure.diagnostics.join("; ")))?;
        let prefix = format!("harness/presets/{id}/");
        let held: BTreeMap<&str, &String> = local.iter().filter_map(|(rel, text)| rel.strip_prefix(&prefix).map(|sub| (sub, text))).collect();
        let same = held.len() == files.len() && files.iter().all(|(sub, text)| held.get(sub.as_str()) == Some(&text));
        if same {
            continue;
        }
        let mut subs: Vec<&str> = held.keys().copied().chain(files.keys().map(String::as_str)).collect();
        subs.sort_unstable();
        subs.dedup();
        for sub in subs {
            let (before, after) = (held.get(sub).copied(), files.get(sub));
            if before != after {
                plan.changes.push(file_change(&format!("{prefix}{sub}"), before, after));
                if after.is_none() {
                    plan.warnings.push(format!("{prefix}{sub}: held only here, archived with the replaced preset"));
                }
            }
        }
        plan.presets.push(PresetWrite { id: id.clone(), files: files.iter().map(|(sub, text)| (sub.clone(), text.clone().into_bytes())).collect() });
    }
    if let Some(selection) = active {
        let referenced: BTreeSet<&str> = std::iter::once(selection.0.as_str()).chain(selection.1.values().map(String::as_str)).collect();
        for target in referenced {
            if !activatable(lane, paths, target, &presets) {
                return Err(format!("harness/active.json: preset \"{target}\" cannot be activated"));
            }
        }
        let current = harness::read_active(&disk, data);
        if current.failure.is_some() || current.raw.is_none() || current.preset_id != selection.0 || current.role_overrides != selection.1 {
            plan.changes.push(cfg::Change {
                key: "harness/active.json".into(),
                before: current.raw.is_some().then(|| selection_json(&(current.preset_id.clone(), current.role_overrides.clone()))),
                after: Some(selection_json(&selection)),
            });
            plan.active = Some(selection);
        }
    }
    Ok(())
}

fn plan_one<P: ReadProof>(lane: &P, paths: &InstructionPaths, doc: &Doc, parsed: &Parsed, id: &'static str, relay: bool, total_bytes: &mut usize) -> Plan {
    let incoming = parsed.sections.get(id);
    let config = cfg::plan_section(id, doc, incoming, relay, parsed.defaults);
    let mut plan = Plan {
        id,
        status: config.status,
        reason: config.reason.clone(),
        changes: config.changes.clone(),
        warnings: config.warnings.clone(),
        config,
        files: Vec::new(),
        presets: Vec::new(),
        active: None,
    };
    if !matches!(plan.status, cfg::Status::Same | cfg::Status::Change) {
        return plan;
    }
    let Some(section) = incoming.and_then(Value::as_object) else { return plan };
    let mut items = match file_items(id, section, total_bytes) {
        Ok(items) => items,
        Err(reason) => return plan.invalid(reason),
    };
    if relay {
        // A phone's own setter writes the shipped output styles only.
        let (kept, shut): (Vec<Item>, Vec<Item>) =
            items.into_iter().partition(|item| !matches!(&item.file, File::OutputStyle(stem) if !STYLES.iter().any(|(style, _)| *style == stem.as_str())));
        for item in shut {
            plan.warnings.push(format!("{}: {}, not applied from this device", item.rel, cfg::DESKTOP_ONLY));
            plan.config.blocked = true;
        }
        items = kept;
    }
    if items.is_empty() {
        return plan.settle();
    }
    let local = local_files(lane, paths, id, &mut Vec::new());
    if id == "harness" {
        if let Err(reason) = plan_harness(lane, paths, &mut plan, items, &local) {
            return plan.invalid(reason);
        }
    } else {
        for item in items {
            if local.get(&item.rel) != Some(&item.text) {
                plan.changes.push(file_change(&item.rel, local.get(&item.rel), Some(&item.text)));
                plan.files.push(FileWrite { rel: item.rel, bytes: item.text.into_bytes() });
            }
        }
    }
    plan.settle()
}

fn plan_all<P: ReadProof>(lane: &P, paths: &InstructionPaths, doc: &Doc, parsed: &Parsed, relay: bool) -> Vec<Plan> {
    let mut total_bytes = 0usize;
    cfg::SECTION_IDS.iter().map(|id| plan_one(lane, paths, doc, parsed, *id, relay, &mut total_bytes)).collect()
}
fn change_json(change: &cfg::Change) -> Value {
    let mut out = Map::new();
    out.insert("key".into(), json!(change.key));
    if let Some(before) = &change.before {
        out.insert("before".into(), before.clone());
    }
    if let Some(after) = &change.after {
        out.insert("after".into(), after.clone());
    }
    Value::Object(out)
}

fn preview_json(plans: &[Plan], parsed: &Parsed) -> Value {
    let mut warnings: Vec<String> = Vec::new();
    let sections: Vec<Value> = plans
        .iter()
        .map(|plan| {
            let mut out = Map::new();
            out.insert("id".into(), json!(plan.id));
            out.insert("status".into(), json!(plan.status.as_str()));
            if let Some(reason) = &plan.reason {
                out.insert("reason".into(), json!(reason));
            }
            out.insert("changes".into(), Value::Array(plan.changes.iter().map(change_json).collect()));
            warnings.extend(plan.warnings.iter().map(|warning| format!("{}: {warning}", plan.id)));
            Value::Object(out)
        })
        .collect();
    let skipped: Vec<&String> = parsed.sections.keys().filter(|key| !cfg::SECTION_IDS.contains(&key.as_str()) && key.as_str() != CLIENT_SECTION).collect();
    json!({ "sections": sections, "skipped": skipped, "warnings": warnings })
}

fn text_of(error: &CoreError) -> String {
    match error {
        CoreError::DomainError { message: Some(message), .. } => message.to_string(),
        other => format!("{other:?}"),
    }
}

/// The journal of an import under way, in the harness folder: gone once the import is whole or undone.
const JOURNAL_FILE: &str = "import-journal.json";

/// A change of the import, listed before it is made: undoing one that was never made, or that was undone already, does nothing.
#[derive(Clone, Serialize, Deserialize)]
enum UndoStep {
    /// `archived`: the copy of the file that was there.
    File { target: PathBuf, archived: Option<PathBuf>, expected: [u8; 32] },
    /// `archived`: where the folder that was there moves to; `lkg_backup`: where its last-known-good copy moves to.
    Preset { id: String, archived: Option<PathBuf>, staging: PathBuf, lkg_backup: Option<PathBuf>, expected: BTreeMap<String, [u8; 32]> },
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Stage {
    /// The files are being written.
    Files,
    /// Every file is written; the config update, the last write, may have landed.
    Config,
    /// Everything is written.
    Done,
}

/// The config keys an import writes, as the bundle carries them.
#[derive(Clone, Default, Serialize, Deserialize)]
struct ConfigPart {
    sections: Map<String, Value>,
    relay: bool,
    defaults: Option<i64>,
}

impl ConfigPart {
    /// Whether `doc` holds what the update writes; the update lands whole or not at all.
    fn landed(&self, doc: &Doc) -> bool {
        self.sections.iter().all(|(id, section)| {
            let plan = cfg::plan_section(id, doc, Some(section), self.relay, self.defaults);
            plan.status == cfg::Status::Same && !plan.writes_config()
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Journal {
    op: String,
    /// The import's folder in the archive.
    archive: PathBuf,
    stage: Stage,
    config: ConfigPart,
    steps: Vec<UndoStep>,
}

impl Journal {
    fn file(data_dir: &Path) -> PathBuf {
        harness::harness_root(data_dir).join(JOURNAL_FILE)
    }

    /// Whether the import has ended, whole or undone, whatever was written since. The archive's `meta.json` says so when the journal
    /// itself could be neither rewritten nor removed.
    fn ended(&self, lane: &InLane<DurabilityIo>) -> Result<bool, CoreError> {
        Ok(self.stage == Stage::Done || there(lane, &self.archive.join("meta.json"))?)
    }

    fn write(&self, lane: &InLane<DurabilityIo>, data_dir: &Path) -> Result<(), CoreError> {
        let bytes = serde_json::to_vec(self).map_err(|error| failed(DOMAIN, format!("the import journal: {error}")))?;
        put(lane, &Self::file(data_dir), &bytes)
    }

    /// The archive as it stands, for its `meta.json`.
    fn pending(&self, lane: &InLane<DurabilityIo>, data_dir: &Path) -> PendingArchive {
        let entry = |path: &Path, action: &str| {
            let relative = path.strip_prefix(data_dir).unwrap_or(path).to_string_lossy().replace('\\', "/");
            json!({ "path": relative, "action": action })
        };
        let entries = self
            .steps
            .iter()
            .filter_map(|step| match step {
                UndoStep::File { target, archived: Some(_), .. } => Some(entry(target, "copied")),
                UndoStep::Preset { id, archived: Some(archived), .. } if mixdog_fsio::exists(lane, archived).unwrap_or(false) => {
                    Some(entry(&harness::user_presets_dir(data_dir).join(id), "moved"))
                }
                _ => None,
            })
            .collect();
        PendingArchive::of_import(data_dir, &self.archive, &self.op, entries)
    }
}

fn bytes_digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn at(path: &Path, error: &std::io::Error) -> CoreError {
    failed(DOMAIN, format!("{}: {error}", path.display()))
}

fn there(lane: &InLane<DurabilityIo>, path: &Path) -> Result<bool, CoreError> {
    mixdog_fsio::exists(lane, path).map_err(|error| at(path, &error))
}

fn free_path(lane: &InLane<DurabilityIo>, parent: &Path, stem: &str) -> Result<PathBuf, CoreError> {
    for attempt in 0..1000_u32 {
        let candidate = parent.join(if attempt == 0 { stem.to_owned() } else { format!("{stem}-{attempt}") });
        if !there(lane, &candidate)? {
            return Ok(candidate);
        }
    }
    Err(failed(DOMAIN, format!("no free path for {stem} in {}", parent.display())))
}

fn move_to(lane: &InLane<DurabilityIo>, from: &Path, to: &Path) -> Result<(), CoreError> {
    mixdog_fsio::rename(lane, from, to).map_err(|error| failed(DOMAIN, format!("moving {} to {}: {error}", from.display(), to.display())))
}

fn remove_tree(lane: &InLane<DurabilityIo>, dir: &Path) -> Result<(), CoreError> {
    match mixdog_fsio::remove_dir_all(lane, dir) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(at(dir, &error)),
        _ => Ok(()),
    }
}

fn dir_digests_inner(lane: &InLane<DurabilityIo>, root: &Path, dir: &Path, out: &mut BTreeMap<String, [u8; 32]>) -> Result<(), CoreError> {
    let entries = match mixdog_fsio::read_dir(lane, dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(failed(DOMAIN, format!("reading {}: {error}", dir.display()))),
    };
    for entry in entries {
        let entry = entry.map_err(|error| failed(DOMAIN, format!("reading {}: {error}", dir.display())))?;
        let path = entry.path();
        let file_type = entry.file_type(lane).map_err(|error| failed(DOMAIN, format!("reading {}: {error}", path.display())))?;
        if file_type.is_dir() {
            dir_digests_inner(lane, root, &path, out)?;
        } else if file_type.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| failed(DOMAIN, format!("{} is outside {}", path.display(), root.display())))?
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = mixdog_fsio::read(lane, &path).map_err(|error| failed(DOMAIN, format!("reading {}: {error}", path.display())))?;
            out.insert(rel, bytes_digest(&bytes));
        }
    }
    Ok(())
}

fn preset_matches(lane: &InLane<DurabilityIo>, dir: &Path, expected: &BTreeMap<String, [u8; 32]>) -> Result<bool, CoreError> {
    let mut actual = BTreeMap::new();
    dir_digests_inner(lane, dir, dir, &mut actual)?;
    Ok(&actual == expected)
}

fn active_paths(data_dir: &Path) -> [PathBuf; 2] {
    [harness::active_file(data_dir), harness::lkg_root(data_dir).join(harness::ACTIVE_FILE)]
}

/// Copies the files `plan` replaces to the archive and lists each change it makes, in the order it makes them.
fn prepare(lane: &InLane<DurabilityIo>, data_dir: &Path, archive: &mut Archive, plan: &Plan, op: &str, steps: &mut Vec<UndoStep>) -> Result<(), CoreError> {
    for file in &plan.files {
        let target = data_dir.join(&file.rel);
        let archived = archive.keep_to(&target)?;
        steps.push(UndoStep::File { target, archived, expected: bytes_digest(&file.bytes) });
    }
    let presets_dir = harness::user_presets_dir(data_dir);
    let lkg_root = harness::lkg_root(data_dir);
    for preset in &plan.presets {
        let dir = presets_dir.join(&preset.id);
        let archived = if there(lane, &dir)? { Some(archive.place_of(&dir)?) } else { None };
        let lkg_backup =
            if there(lane, &lkg_root.join(&preset.id))? { Some(free_path(lane, &lkg_root, &format!(".lkg-bak-{}-{op}", preset.id))?) } else { None };
        steps.push(UndoStep::Preset {
            id: preset.id.clone(),
            archived,
            staging: free_path(lane, &presets_dir, &format!(".staging-{}-{op}", preset.id))?,
            lkg_backup,
            expected: preset.files.iter().map(|(sub, bytes)| (sub.clone(), bytes_digest(bytes))).collect(),
        });
    }
    if let Some((target, overrides)) = &plan.active {
        let expected = bytes_digest(&harness::active_selection_bytes(target, overrides));
        for target in active_paths(data_dir) {
            let archived = archive.keep_to(&target)?;
            steps.push(UndoStep::File { target, archived, expected });
        }
    }
    Ok(())
}

/// A preset written whole to its staging folder and published by renaming it over the preset's folder, which moves to the
/// archive first.
fn publish_preset(
    lane: &InLane<DurabilityIo>,
    paths: &InstructionPaths,
    archive: &mut Archive,
    preset: &PresetWrite,
    staging: &Path,
    lkg_backup: Option<&Path>,
) -> Result<(), CoreError> {
    for (sub, bytes) in &preset.files {
        put(lane, &staging.join(sub), bytes)?;
    }
    if let Some(backup) = lkg_backup {
        move_to(lane, &harness::lkg_root(&paths.data_dir).join(&preset.id), backup)?;
    }
    let dir = harness::user_presets_dir(&paths.data_dir).join(&preset.id);
    archive.take_to(&dir)?;
    move_to(lane, staging, &dir)?;
    sync_lkg(lane, &Disk(lane), paths, &preset.id, archive)
}

/// Makes the changes `prepare` listed for `plan` in `steps`.
fn write_files(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, archive: &mut Archive, plan: &Plan, steps: &[UndoStep]) -> Result<(), CoreError> {
    for file in &plan.files {
        put(lane, &paths.data_dir.join(&file.rel), &file.bytes)?;
    }
    for preset in &plan.presets {
        let (staging, lkg_backup) = steps
            .iter()
            .find_map(|step| match step {
                UndoStep::Preset { id, staging, lkg_backup, .. } if *id == preset.id => Some((staging, lkg_backup.as_deref())),
                _ => None,
            })
            .expect("a prepared preset");
        publish_preset(lane, paths, archive, preset, staging, lkg_backup)?;
    }
    if let Some((target, overrides)) = &plan.active {
        let bytes = harness::active_selection_bytes(target, overrides);
        for path in active_paths(&paths.data_dir) {
            put(lane, &path, &bytes)?;
        }
    }
    Ok(())
}

fn prune_empty_parents(lane: &InLane<DurabilityIo>, start: Option<&Path>, stop_dir: &Path) {
    let mut current = start;
    while let Some(dir) = current {
        if dir == stop_dir || !dir.starts_with(stop_dir) {
            break;
        }
        if mixdog_fsio::remove_dir(lane, dir).is_err() {
            break;
        }
        current = dir.parent();
    }
}

/// Whether the selection runtime reads from `active.json` (its last-known-good copy when it is malformed) names
/// `preset_id`, as the default or for any role. A file that exists but cannot be read cannot be verified: that is an error.
fn preset_is_selected(lane: &InLane<DurabilityIo>, data_dir: &Path, preset_id: &str) -> Result<bool, String> {
    match mixdog_fsio::read(lane, &harness::active_file(data_dir)) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    }
    let active = harness::read_active(&Disk(lane), data_dir);
    let selected = active.referenced_presets().contains(preset_id);
    Ok(selected)
}

/// The file at `path`; `None` when there is none, one of its parents being a file included.
fn held(lane: &InLane<DurabilityIo>, path: &Path) -> Result<Option<Vec<u8>>, CoreError> {
    match mixdog_fsio::read(lane, path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
        Err(error) => Err(at(path, &error)),
    }
}

/// Puts the file at `target` back; one that is neither the import's nor the one it replaced is newer and stays.
fn undo_file(
    lane: &InLane<DurabilityIo>,
    data_dir: &Path,
    target: &Path,
    archived: Option<&Path>,
    expected: &[u8; 32],
    warnings: &mut Vec<String>,
) -> Result<(), CoreError> {
    let current = held(lane, target)?;
    let Some(archived) = archived else {
        match current {
            Some(current) if bytes_digest(&current) != *expected => {
                warnings.push(format!("rollback {}: modified concurrently, kept newer file", target.display()));
                return Ok(());
            }
            Some(_) => match mixdog_fsio::remove_file(lane, target) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(at(target, &error)),
                _ => {}
            },
            None => {}
        }
        prune_empty_parents(lane, target.parent(), data_dir);
        return Ok(());
    };
    let Some(before) = held(lane, archived)? else {
        warnings.push(format!("rollback {}: its archived copy is gone, kept", target.display()));
        return Ok(());
    };
    match current {
        Some(current) if bytes_digest(&current) == *expected => put(lane, target, &before)?,
        Some(current) if current == before => {}
        Some(_) => warnings.push(format!("rollback {}: modified concurrently, kept newer file", target.display())),
        None => warnings.push(format!("rollback {}: removed concurrently, kept", target.display())),
    }
    Ok(())
}

/// Puts preset `id`'s folder and its last-known-good copy back as they were; one that is no longer the import's stays.
#[allow(clippy::too_many_arguments, reason = "the fields of one step")]
fn undo_preset(
    lane: &InLane<DurabilityIo>,
    data_dir: &Path,
    check_concurrent_activation: bool,
    pending: &mut PendingArchive,
    id: &str,
    archived: Option<&Path>,
    staging: &Path,
    lkg_backup: Option<&Path>,
    expected: &BTreeMap<String, [u8; 32]>,
    warnings: &mut Vec<String>,
) -> Result<(), CoreError> {
    remove_tree(lane, staging)?;
    let dir = harness::user_presets_dir(data_dir).join(id);
    let lkg_dir = harness::lkg_root(data_dir).join(id);
    let moved = match archived {
        Some(archived) if there(lane, archived)? => Some(archived),
        _ => None,
    };
    if there(lane, &dir)? && (moved.is_some() || archived.is_none()) {
        let selected = if check_concurrent_activation && archived.is_none() { preset_is_selected(lane, data_dir, id) } else { Ok(false) };
        let kept = match selected {
            Ok(true) => Some("activated concurrently, kept active preset".to_owned()),
            Err(error) => Some(format!("could not verify active preset ({error}), kept preset")),
            Ok(false) if !preset_matches(lane, &dir, expected)? => Some("modified concurrently, kept newer preset".to_owned()),
            Ok(false) => None,
        };
        if let Some(why) = kept {
            warnings.push(format!("rollback {}: {why}", dir.display()));
            return lkg_backup.map_or(Ok(()), |backup| remove_tree(lane, backup));
        }
        remove_tree(lane, &lkg_dir)?;
        // A folder removed in place could be found half there, and then taken for a newer one.
        move_to(lane, &dir, staging)?;
    }
    if let Some(backup) = lkg_backup
        && there(lane, backup)?
    {
        remove_tree(lane, &lkg_dir)?;
        move_to(lane, backup, &lkg_dir)?;
    }
    if let Some(moved) = moved {
        pending.untake(lane, moved, &dir)?;
    }
    remove_tree(lane, staging)
}

/// Undoes `steps`, last first; `false` when one could not be and is to be tried again.
fn rollback_steps(
    lane: &InLane<DurabilityIo>,
    data_dir: &Path,
    check_concurrent_activation: bool,
    pending: &mut PendingArchive,
    steps: &[UndoStep],
    warnings: &mut Vec<String>,
) -> bool {
    let mut undone = true;
    for step in steps.iter().rev() {
        let result = match step {
            UndoStep::File { target, archived, expected } => undo_file(lane, data_dir, target, archived.as_deref(), expected, warnings),
            UndoStep::Preset { id, archived, staging, lkg_backup, expected } => {
                undo_preset(lane, data_dir, check_concurrent_activation, pending, id, archived.as_deref(), staging, lkg_backup.as_deref(), expected, warnings)
            }
        };
        if let Err(error) = result {
            warnings.push(format!("rollback {}", text_of(&error)));
            undone = false;
        }
    }
    undone
}

/// Writes the archive's `meta.json`, by which the import has ended, whole or undone, and lets go of the journal.
fn close(lane: &InLane<DurabilityIo>, data_dir: &Path, pending: &PendingArchive, warnings: &mut Vec<String>) {
    if let Err(error) = Archive::write_meta(lane, pending) {
        warnings.push(format!("meta.json: not written ({})", text_of(&error)));
    }
    let journal = Journal::file(data_dir);
    match mixdog_fsio::remove_file(lane, &journal) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => warnings.push(text_of(&at(&journal, &error))),
        _ => {}
    }
}

/// Ends an import whose last write has landed. The journal says so first: what it would be judged by later, the settings, can change.
fn finalize_commit(lane: &InLane<DurabilityIo>, data_dir: &Path, journal: &mut Journal) -> Vec<String> {
    let mut warnings = Vec::new();
    if journal.stage != Stage::Done {
        journal.stage = Stage::Done;
        if let Err(error) = journal.write(lane, data_dir) {
            warnings.push(text_of(&error));
        }
    }
    for step in &journal.steps {
        if let UndoStep::Preset { lkg_backup: Some(backup), .. } = step
            && let Err(error) = remove_tree(lane, backup)
        {
            warnings.push(format!("cleanup {}", text_of(&error)));
        }
    }
    close(lane, data_dir, &journal.pending(lane, data_dir), &mut warnings);
    warnings
}

/// Undoes the import. A step that could not be undone leaves the journal, which the next start or import goes by.
fn finalize_rollback(lane: &InLane<DurabilityIo>, data_dir: &Path, check_concurrent_activation: bool, journal: &Journal) -> Vec<String> {
    let mut warnings = Vec::new();
    let mut pending = journal.pending(lane, data_dir);
    if rollback_steps(lane, data_dir, check_concurrent_activation, &mut pending, &journal.steps, &mut warnings) {
        close(lane, data_dir, &pending, &mut warnings);
    }
    warnings
}

/// Finishes the import a crash cut short when its last write had landed, else undoes it; what it could not put back as it
/// was. Runs under the harness lock while no import runs.
fn recover(lane: &InLane<DurabilityIo>, data_dir: &Path, doc: &Doc) -> Result<Vec<String>, CoreError> {
    let file = Journal::file(data_dir);
    let Some(bytes) = held(lane, &file)? else { return Ok(Vec::new()) };
    let mut journal: Journal = serde_json::from_slice(&bytes).map_err(|error| failed(DOMAIN, format!("{}: {error}", file.display())))?;
    if journal.ended(lane)? || (journal.stage == Stage::Config && journal.config.landed(doc)) {
        return Ok(finalize_commit(lane, data_dir, &mut journal));
    }
    let warnings = finalize_rollback(lane, data_dir, true, &journal);
    if there(lane, &file)? && !journal.ended(lane)? {
        return Err(failed(DOMAIN, format!("an interrupted settings import could not be undone: {}", warnings.join("; "))));
    }
    Ok(warnings)
}

/// At start, before anything reads what an import writes: ends a settings import the last run left unfinished.
pub async fn recover_settings_import(data_dir: PathBuf, config: &Config, tokens: &mixdog_rt::LaneTokens) -> Result<Vec<String>, CoreError> {
    let doc = config.full();
    on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
        locked(&data_dir, || locked(&harness::harness_root(&data_dir), || recover(lane, &data_dir, &doc)))
    })
    .await?
}

struct FilesOutcome {
    archive: String,
    stopped: Option<(String, String)>,
    warnings: Vec<String>,
    /// The import still open, for its config update to land.
    journal: Option<Journal>,
}

/// The archive, the journal, then each section's files until one fails; on any failure every change made so far is undone.
/// With `config` the journal stays open: that update is the import's last write.
fn apply_files(
    lane: &InLane<DurabilityIo>,
    paths: &InstructionPaths,
    op: &str,
    work: &[Plan],
    undo: &[u8],
    mut warnings: Vec<String>,
    config: Option<ConfigPart>,
) -> Result<FilesOutcome, CoreError> {
    let data_dir = &paths.data_dir;
    let mut archive = Archive::for_import(lane, data_dir, op);
    archive.record("settings-bundle.json", undo)?;
    let name = archive.reported();
    let defer_commit = config.is_some();
    let mut journal = Journal { op: op.to_owned(), archive: archive.folder()?, stage: Stage::Files, config: config.unwrap_or_default(), steps: Vec::new() };
    let mut stopped = None;
    for plan in work {
        if let Err(error) = prepare(lane, data_dir, &mut archive, plan, op, &mut journal.steps) {
            stopped = Some((plan.id.to_owned(), text_of(&error)));
            break;
        }
    }
    if stopped.is_none() {
        journal.write(lane, data_dir)?;
        for plan in work {
            if let Err(error) = write_files(lane, paths, &mut archive, plan, &journal.steps) {
                stopped = Some((plan.id.to_owned(), text_of(&error)));
                break;
            }
        }
    }
    if stopped.is_none() {
        let moved: Vec<&str> = journal
            .steps
            .iter()
            .filter_map(|step| match step {
                UndoStep::Preset { id, archived: Some(archived), .. } if mixdog_fsio::exists(lane, archived).unwrap_or(false) => Some(id.as_str()),
                _ => None,
            })
            .collect();
        if !moved.is_empty()
            && let Err(error) = put(lane, &journal.archive.join(harness::ARCHIVE_MOVED_FILE), &harness::preset_bytes(&json!(moved)))
        {
            stopped = Some((work.last().map_or("", |plan| plan.id).to_owned(), text_of(&error)));
        }
    }
    if stopped.is_none() {
        journal.stage = if defer_commit { Stage::Config } else { Stage::Done };
        if let Err(error) = journal.write(lane, data_dir) {
            stopped = Some((work.last().map_or("", |plan| plan.id).to_owned(), text_of(&error)));
        }
    }
    if stopped.is_some() {
        warnings.extend(finalize_rollback(lane, data_dir, false, &journal));
        return Ok(FilesOutcome { archive: name, stopped, warnings, journal: None });
    }
    if !defer_commit {
        warnings.extend(finalize_commit(lane, data_dir, &mut journal));
        return Ok(FilesOutcome { archive: name, stopped: None, warnings, journal: None });
    }
    Ok(FilesOutcome { archive: name, stopped: None, warnings, journal: Some(journal) })
}

fn arguments(input: &Value) -> &Value {
    if input.get("bundle").is_some() { input } else { input.get("input").filter(|nested| nested.is_object()).unwrap_or(input) }
}

fn current<P: ReadProof>(lane: &P, paths: &InstructionPaths, doc: &Doc, version: &str) -> String {
    build_bundle(lane, paths, doc, version).1
}

struct Job {
    paths: InstructionPaths,
    config: Config,
    version: String,
    bundle: Value,
    selected: Option<Vec<String>>,
    expected: Option<Value>,
    relay: bool,
    op: String,
    interactive: mixdog_rt::InteractiveIo,
    durability: DurabilityIo,
    cancel: tokio_util::sync::CancellationToken,
    changed: std::sync::Arc<dyn super::InstructionsChanged>,
    mode: std::sync::Arc<dyn super::InstructionFilesMode>,
    importing: Arc<tokio::sync::Mutex<()>>,
}

impl Job {
    /// The revision after the import, which no cancelled call takes away.
    async fn revision(&self) -> Result<String, CoreError> {
        let (paths, doc, version) = (self.paths.clone(), self.config.full(), self.version.clone());
        on_lane_wait(self.interactive, &tokio_util::sync::CancellationToken::new(), move |lane| current(lane, &paths, &doc, &version)).await
    }

    async fn run(self) -> Result<Value, CoreError> {
        let (paths, doc, version, bundle, relay) = (self.paths.clone(), self.config.full(), self.version.clone(), self.bundle.clone(), self.relay);
        let (plans, planned_revision, export_warnings) = on_lane(self.interactive, &self.cancel, move |lane| -> Result<(Vec<Plan>, String, Vec<String>), CoreError> {
            let parsed = parse_bundle(&bundle)?;
            let plans = plan_all(lane, &paths, &doc, &parsed, relay);
            let (_, revision, warnings) = build_bundle(lane, &paths, &doc, &version);
            Ok((plans, revision, warnings))
        })
        .await??;
        InstructionsService::assert_current(self.expected.as_ref(), &json!({ "revision": planned_revision }), STATE_ID)?;

        let mut wanted: Vec<&'static str> = Vec::new();
        match &self.selected {
            None => wanted.extend(plans.iter().filter(|plan| plan.status == cfg::Status::Change).map(|plan| plan.id)),
            Some(list) => {
                for requested in list {
                    let Some(plan) = plans.iter().find(|plan| plan.id == requested.as_str()) else {
                        return Err(bad_argument(format!("\"{requested}\" is not a settings section")));
                    };
                    if !wanted.contains(&plan.id) {
                        wanted.push(plan.id);
                    }
                }
                wanted.sort_by_key(|id| cfg::SECTION_IDS.iter().position(|known| known == id));
            }
        }
        for id in &wanted {
            let plan = plans.iter().find(|plan| plan.id == *id).expect("a planned section");
            if !matches!(plan.status, cfg::Status::Change | cfg::Status::Same) {
                let why = plan.reason.clone().unwrap_or_default();
                return Err(refused(format!("section {id} cannot be imported ({}{}{why})", plan.status.as_str(), if why.is_empty() { "" } else { ": " })));
            }
        }
        let work: Vec<Plan> = plans.iter().filter(|plan| wanted.contains(&plan.id) && plan.status == cfg::Status::Change).cloned().collect();
        if work.is_empty() {
            let mut result = json!({ "group": "settings", "id": BUNDLE_ID, "applied": wanted, "archive": "", "revision": planned_revision });
            if !export_warnings.is_empty() {
                result["warnings"] = json!(export_warnings);
            }
            return Ok(result);
        }

        let writing: Vec<&Plan> = work.iter().filter(|plan| plan.config.writes_config()).collect();
        let config_part = (!writing.is_empty()).then(|| ConfigPart {
            sections: writing
                .iter()
                .filter_map(|plan| {
                    let mut section = self.bundle["sections"][plan.id].as_object()?.clone();
                    section.shift_remove(cfg::FILES_KEY);
                    Some((plan.id.to_owned(), Value::Object(section)))
                })
                .collect(),
            relay: self.relay,
            defaults: self.bundle["app"]["defaultsVersion"].as_i64(),
        });
        let importing = self.importing.clone().lock_owned().await;
        let outcome = {
            let (paths, config_for_files, version, expected, expected_plan, op, work) = (
                self.paths.clone(),
                self.config.clone(),
                self.version.clone(),
                self.expected.clone(),
                planned_revision,
                self.op.clone(),
                work.clone(),
            );
            on_lane(self.durability, &self.cancel, move |lane| {
                exclusive(&paths, || {
                    let doc = config_for_files.full();
                    recover(lane, &paths.data_dir, &doc)?;
                    let (before, fresh_revision, export_warnings) = build_bundle(lane, &paths, &doc, &version);
                    InstructionsService::assert_current(expected.as_ref(), &json!({ "revision": fresh_revision }), STATE_ID)?;
                    if fresh_revision != expected_plan {
                        return Err(coded(DOMAIN, super::CONFLICT, format!("{}: \"{STATE_ID}\" changed since it was loaded", super::CONFLICT)));
                    }
                    let undo = serde_json::to_vec_pretty(&before).unwrap_or_default();
                    apply_files(lane, &paths, &op, &work, &undo, export_warnings, config_part)
                })
            })
            .await??
        };
        let mut stopped = outcome.stopped;
        let mut warnings = outcome.warnings;
        if let Some(mut journal) = outcome.journal {
            let data_dir = self.paths.data_dir.clone();
            let paths = self.paths.clone();
            match self.config.apply_bundle_section(writing.iter().map(|plan| plan.config.clone()).collect()).await {
                Ok(_) => {
                    if writing.iter().any(|plan| plan.config.touches_published()) {
                        self.mode.settings_imported().await;
                    }
                    match on_lane(self.durability, &tokio_util::sync::CancellationToken::new(), move |lane| {
                        exclusive(&paths, || finalize_commit(lane, &data_dir, &mut journal))
                    })
                    .await
                    {
                        Ok(extra) => warnings.extend(extra),
                        Err(error) => warnings.push(format!("{}: commit cleanup skipped ({})", outcome.archive, text_of(&error))),
                    }
                }
                Err((failing_section, error)) => {
                    let section = failing_section.unwrap_or(writing[0].id).to_owned();
                    let message = match &error {
                        ConfigError::Rejected(core) => text_of(core),
                        other => other.node_message(),
                    };
                    stopped = Some((section, message));
                    match on_lane(self.durability, &tokio_util::sync::CancellationToken::new(), move |lane| {
                        exclusive(&paths, || finalize_rollback(lane, &data_dir, true, &journal))
                    })
                    .await
                    {
                        Ok(extra) => warnings.extend(extra),
                        Err(error) => warnings.push(format!("rollback failed to run: {}", text_of(&error))),
                    }
                }
            }
        }
        drop(importing);
        let rolled_back = stopped.is_some();
        // A section is applied once everything its plan holds has landed: its files, its config keys, its active preset.
        let applied: Vec<&'static str> = if rolled_back { Vec::new() } else { wanted };
        let files_committed = !rolled_back && work.iter().any(|plan| !plan.files.is_empty() || !plan.presets.is_empty() || plan.active.is_some());
        if files_committed {
            self.changed.changed().await;
        }
        // The import has ended, one way or the other: nothing from here on may answer that it failed.
        let revision = self.revision().await.unwrap_or_else(|error| {
            warnings.push(format!("the new revision could not be read ({})", text_of(&error)));
            String::new()
        });
        let mut result = json!({
            "group": "settings",
            "id": BUNDLE_ID,
            "applied": applied,
            "archive": outcome.archive,
            "revision": revision,
        });
        if !warnings.is_empty() {
            result["warnings"] = json!(warnings);
        }
        if let Some((section, message)) = stopped {
            result["failed"] = json!({ "section": section, "message": message });
        }
        Ok(result)
    }
}

impl InstructionsService {
    /// Binds what the settings bundle reads and writes; until then the group answers that it is unavailable.
    pub fn bind_settings_bundle(&self, config: Config, app_version: impl Into<String>) {
        let _ = self.bundle.set(Host { config, app_version: app_version.into(), importing: Arc::default() });
    }

    fn bundle_host(&self) -> Result<&Host, CoreError> {
        self.bundle.get().ok_or_else(|| failed(DOMAIN, "settings export and import are not available here"))
    }

    fn bundle_item(id: &str) -> Result<(), CoreError> {
        if id == BUNDLE_ID { Ok(()) } else { Err(bad_argument(format!("a settings item must be \"{BUNDLE_ID}\""))) }
    }

    /// `getInstructionFile` of `{ settings, bundle }`: the export.
    pub(super) async fn bundle_get(&self, req: &CoreRequest, id: &str) -> Result<Value, CoreError> {
        Self::bundle_item(id)?;
        let host = self.bundle_host()?;
        let (paths, doc, version) = (self.paths.clone(), host.config.full(), host.app_version.clone());
        on_lane(self.interactive, &req.ctx.cancel, move |lane| {
            let (bundle, revision, warnings) = build_bundle(lane, &paths, &doc, &version);
            json!({ "group": "settings", "id": BUNDLE_ID, "label": "Settings bundle", "bundle": bundle, "revision": revision, "warnings": warnings })
        })
        .await
    }

    /// `saveInstructionFile` of `{ settings, bundle }`: the preview of an import, or the import.
    pub(super) async fn bundle_save(&self, req: &CoreRequest, id: &str) -> Result<Value, CoreError> {
        Self::bundle_item(id)?;
        let host = self.bundle_host()?;
        let args = arguments(&req.params["input"]);
        // As text when it comes from the settings page: a blob reference, which one frame's size needs, stands for a text only.
        let bundle = match args.get("bundle") {
            Some(Value::String(text)) => serde_json::from_str(text).map_err(|error| refused(format!("the bundle is not valid JSON: {error}")))?,
            other => other.cloned().unwrap_or(Value::Null),
        };
        let relay = req.ctx.origin == mixdog_protocol::Origin::Relay;
        let (paths, doc, version) = (self.paths.clone(), host.config.full(), host.app_version.clone());
        if args.get("dryRun") != Some(&Value::Bool(false)) {
            return on_lane(self.interactive, &req.ctx.cancel, move |lane| -> Result<Value, CoreError> {
                let parsed = parse_bundle(&bundle)?;
                let plans = plan_all(lane, &paths, &doc, &parsed, relay);
                let revision = current(lane, &paths, &doc, &version);
                Ok(json!({ "group": "settings", "id": BUNDLE_ID, "preview": preview_json(&plans, &parsed), "revision": revision }))
            })
            .await?;
        }
        let selected = match args.get("sections") {
            None | Some(Value::Null) => None,
            Some(Value::Array(list)) => Some(
                list.iter()
                    .map(|section| section.as_str().map(str::to_owned).ok_or_else(|| bad_argument("sections must be a list of section ids".into())))
                    .collect::<Result<Vec<_>, _>>()?,
            ),
            Some(_) => return Err(bad_argument("sections must be a list of section ids".into())),
        };
        let job = Job {
            paths,
            config: host.config.clone(),
            version,
            bundle,
            selected,
            expected: args.get("expectedRevision").cloned(),
            relay,
            op: op_tag(req),
            interactive: self.interactive,
            durability: self.durability,
            cancel: req.ctx.cancel.clone(),
            changed: self.changed.clone(),
            mode: self.mode.clone(),
            importing: host.importing.clone(),
        };
        let again = (self.paths.clone(), host.config.clone(), host.app_version.clone(), self.interactive, req.ctx.cancel.clone());
        self.ops_run(
            req,
            move || job.run(),
            move || async move {
                let (paths, config, version, interactive, cancel) = again;
                let doc = config.full();
                let revision = on_lane(interactive, &cancel, move |lane| current(lane, &paths, &doc, &version)).await?;
                Ok(json!({ "group": "settings", "id": BUNDLE_ID, "applied": [], "archive": "", "revision": revision }))
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests;
