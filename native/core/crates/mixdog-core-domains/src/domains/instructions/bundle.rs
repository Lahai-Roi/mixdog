//! The `settings` group: the export and import of the settings bundle (`getInstructionFile` / `saveInstructionFile` of
//! `{ group: "settings", id: "bundle" }`, no method of its own).
//!
//! The config keys a bundle carries are `mixdog_core_config::config::bundle`'s allowlist; this module adds the files a
//! section also holds (instruction overrides, workflow packs, harness presets) under a path allowlist of its own, the
//! archive that precedes every import and the order of the writes: archive, inert files and active harness preset, then
//! one atomic config update (rolling files back on config failure). Nothing is deleted: a replaced file or preset folder moves (or is copied) into
//! `<data>/harness/archive/<UTC>-import-<op>/files/`, beside `settings-bundle.json`, the secret-free export of the state
//! the import replaced.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;
use mixdog_core_api::CoreError;
use mixdog_core_api::CoreRequest;
use mixdog_core_base::support::coded;
use mixdog_core_base::support::failed;
use mixdog_core_base::support::on_lane;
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
use super::op_tag;
use super::presets::Archive;
use super::presets::Disk;
use super::presets::PendingArchive;
use super::presets::exclusive;
use super::presets::layout;
use super::presets::put;
use super::presets::reserve;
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
}

type Files = BTreeMap<String, String>;
type Selection = (String, BTreeMap<String, String>);
type Doc = Map<String, Value>;

// the disk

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
    let head = name.split('.').next().unwrap_or(name).to_ascii_lowercase();
    !matches!(
        head.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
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
            for id in harness::user_preset_ids(&disk, data).into_iter().filter(|id| safe_segment(id)) {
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

// reading a bundle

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

// planning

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

// writing

fn text_of(error: &CoreError) -> String {
    match error {
        CoreError::DomainError { message: Some(message), .. } => message.to_string(),
        other => format!("{other:?}"),
    }
}

#[derive(Clone)]
enum UndoStep {
    RestoreFile { target: PathBuf, archived: PathBuf, expected: [u8; 32] },
    RemoveFile { target: PathBuf, stop_dir: PathBuf, expected: [u8; 32] },
    RestorePreset { dir: PathBuf, archived: PathBuf, expected: BTreeMap<String, [u8; 32]>, lkg_dir: PathBuf, lkg_backup: Option<PathBuf> },
    RemovePreset { preset_id: String, dir: PathBuf, expected: BTreeMap<String, [u8; 32]>, lkg_dir: PathBuf, lkg_backup: Option<PathBuf> },
}

#[derive(Default)]
struct WriteState {
    journal: Vec<UndoStep>,
    staging_dirs: Vec<PathBuf>,
    lkg_backups: Vec<PathBuf>,
}

fn bytes_digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn free_path(lane: &InLane<DurabilityIo>, parent: &Path, stem: &str) -> Result<PathBuf, CoreError> {
    for attempt in 0..1000_u32 {
        let candidate = parent.join(if attempt == 0 { stem.to_owned() } else { format!("{stem}-{attempt}") });
        match mixdog_fsio::exists(lane, &candidate) {
            Ok(false) => return Ok(candidate),
            Ok(true) => {}
            Err(error) => return Err(failed(DOMAIN, format!("checking {}: {error}", candidate.display()))),
        }
    }
    Err(failed(DOMAIN, format!("no free path for {stem} in {}", parent.display())))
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
    match mixdog_fsio::exists(lane, dir) {
        Ok(false) => return Ok(false),
        Ok(true) => {}
        Err(error) => return Err(failed(DOMAIN, format!("checking {}: {error}", dir.display()))),
    }
    let mut actual = BTreeMap::new();
    dir_digests_inner(lane, dir, dir, &mut actual)?;
    Ok(&actual == expected)
}

/// A preset written whole to a staging folder and published by renaming it over the preset's folder, which moves to the
/// archive first; a failed publish puts the old folder back, and the archive no longer lists it as moved.
fn publish_preset(
    lane: &InLane<DurabilityIo>,
    paths: &InstructionPaths,
    archive: &mut Archive,
    preset: &PresetWrite,
    op: &str,
    staging_dirs: &mut Vec<PathBuf>,
) -> Result<Option<PathBuf>, CoreError> {
    let presets_dir = harness::user_presets_dir(&paths.data_dir);
    let dir = presets_dir.join(&preset.id);
    let staging = reserve(lane, &presets_dir, &format!(".staging-{}-{op}", preset.id))?;
    staging_dirs.push(staging.clone());
    for (sub, bytes) in &preset.files {
        if let Err(error) = put(lane, &staging.join(sub), bytes) {
            let _ = mixdog_fsio::remove_dir_all(lane, &staging);
            return Err(error);
        }
    }
    let moved = match archive.take_to(&dir) {
        Ok(moved) => moved,
        Err(error) => {
            let _ = mixdog_fsio::remove_dir_all(lane, &staging);
            return Err(error);
        }
    };
    if let Err(error) = mixdog_fsio::rename(lane, &staging, &dir) {
        let mut message = format!("publishing {}: {error}", dir.display());
        if let Some(old) = moved
            && let Err(restore) = archive.untake(&old, &dir)
        {
            message.push_str(&format!("; {}", text_of(&restore)));
        }
        let _ = mixdog_fsio::remove_dir_all(lane, &staging);
        return Err(failed(DOMAIN, message));
    }
    staging_dirs.retain(|path| path != &staging);
    Ok(moved)
}

fn write_files(
    lane: &InLane<DurabilityIo>,
    paths: &InstructionPaths,
    archive: &mut Archive,
    plan: &Plan,
    op: &str,
    state: &mut WriteState,
) -> Result<(), CoreError> {
    let data = &paths.data_dir;
    for file in &plan.files {
        let target = data.join(&file.rel);
        let archived = archive.keep_to(&target)?;
        put(lane, &target, &file.bytes)?;
        let expected = bytes_digest(&file.bytes);
        let step = match archived {
            Some(archived) => UndoStep::RestoreFile { target, archived, expected },
            None => UndoStep::RemoveFile { target, stop_dir: data.clone(), expected },
        };
        state.journal.push(step);
    }
    let presets_dir = harness::user_presets_dir(data);
    let lkg_root = harness::lkg_root(data);
    for preset in &plan.presets {
        let dir = presets_dir.join(&preset.id);
        let lkg_dir = lkg_root.join(&preset.id);
        let lkg_backup = match mixdog_fsio::exists(lane, &lkg_dir) {
            Ok(true) => {
                let backup = free_path(lane, &lkg_root, &format!(".lkg-bak-{}-{op}", preset.id))?;
                mixdog_fsio::rename(lane, &lkg_dir, &backup).map_err(|error| failed(DOMAIN, format!("backing up {}: {error}", lkg_dir.display())))?;
                state.lkg_backups.push(backup.clone());
                Some(backup)
            }
            Ok(false) => None,
            Err(error) => return Err(failed(DOMAIN, format!("checking {}: {error}", lkg_dir.display()))),
        };
        let moved = match publish_preset(lane, paths, archive, preset, op, &mut state.staging_dirs) {
            Ok(moved) => moved,
            Err(error) => {
                if let Some(backup) = lkg_backup {
                    match mixdog_fsio::rename(lane, &backup, &lkg_dir) {
                        Ok(()) => state.lkg_backups.retain(|path| path != &backup),
                        Err(restore_error) => {
                            return Err(failed(
                                DOMAIN,
                                format!("{}; failed to restore LKG backup {}: {restore_error}", text_of(&error), backup.display()),
                            ));
                        }
                    }
                }
                return Err(error);
            }
        };
        let expected: BTreeMap<String, [u8; 32]> = preset.files.iter().map(|(sub, bytes)| (sub.clone(), bytes_digest(bytes))).collect();
        let step = match moved {
            Some(archived) => UndoStep::RestorePreset { dir, archived, expected, lkg_dir, lkg_backup },
            None => UndoStep::RemovePreset { preset_id: preset.id.clone(), dir, expected, lkg_dir, lkg_backup },
        };
        state.journal.push(step);
        sync_lkg(lane, &Disk(lane), paths, &preset.id, archive)?;
    }
    if let Some((target, overrides)) = &plan.active {
        let bytes = harness::active_selection_bytes(target, overrides);
        let expected = bytes_digest(&bytes);
        for active_path in [harness::active_file(data), lkg_root.join(harness::ACTIVE_FILE)] {
            let archived = archive.keep_to(&active_path)?;
            put(lane, &active_path, &bytes)?;
            let step = match archived {
                Some(archived) => UndoStep::RestoreFile { target: active_path, archived, expected },
                None => UndoStep::RemoveFile { target: active_path, stop_dir: data.clone(), expected },
            };
            state.journal.push(step);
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

fn restore_lkg(lane: &InLane<DurabilityIo>, lkg_dir: &Path, lkg_backup: Option<&Path>, warnings: &mut Vec<String>) {
    if mixdog_fsio::exists(lane, lkg_dir).unwrap_or(false)
        && let Err(error) = mixdog_fsio::remove_dir_all(lane, lkg_dir)
    {
        warnings.push(format!("rollback {}: {error}", lkg_dir.display()));
        return;
    }
    if let Some(backup) = lkg_backup
        && mixdog_fsio::exists(lane, backup).unwrap_or(false)
        && let Err(error) = mixdog_fsio::rename(lane, backup, lkg_dir)
    {
        warnings.push(format!("rollback {}: {error}", lkg_dir.display()));
    }
}

fn cleanup_paths(lane: &InLane<DurabilityIo>, paths: &[PathBuf], label: &str, warnings: &mut Vec<String>) {
    for path in paths {
        if mixdog_fsio::exists(lane, path).unwrap_or(false)
            && let Err(error) = mixdog_fsio::remove_dir_all(lane, path)
        {
            warnings.push(format!("{label} {}: {error}", path.display()));
        }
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

fn rollback_steps(
    lane: &InLane<DurabilityIo>,
    data_dir: &Path,
    check_concurrent_activation: bool,
    pending: &mut PendingArchive,
    steps: Vec<UndoStep>,
    staging_dirs: &[PathBuf],
    warnings: &mut Vec<String>,
) {
    for step in steps.into_iter().rev() {
        match step {
            UndoStep::RestoreFile { target, archived, expected } => match mixdog_fsio::read(lane, &target) {
                Ok(current) if bytes_digest(&current) != expected => {
                    warnings.push(format!("rollback {}: modified concurrently, kept newer file", target.display()));
                }
                Ok(_) => match mixdog_fsio::read(lane, &archived) {
                    Ok(bytes) => {
                        if let Err(error) = put(lane, &target, &bytes) {
                            warnings.push(format!("rollback {}: {}", target.display(), text_of(&error)));
                        }
                    }
                    Err(error) => warnings.push(format!("rollback {}: {error}", target.display())),
                },
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    warnings.push(format!("rollback {}: removed concurrently, kept", target.display()));
                }
                Err(error) => warnings.push(format!("rollback {}: {error}", target.display())),
            },
            UndoStep::RemoveFile { target, stop_dir, expected } => match mixdog_fsio::read(lane, &target) {
                Ok(current) if bytes_digest(&current) != expected => {
                    warnings.push(format!("rollback {}: modified concurrently, kept newer file", target.display()));
                }
                Ok(_) => {
                    match mixdog_fsio::remove_file(lane, &target) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => warnings.push(format!("rollback {}: {error}", target.display())),
                    }
                    prune_empty_parents(lane, target.parent(), &stop_dir);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    prune_empty_parents(lane, target.parent(), &stop_dir);
                }
                Err(error) => warnings.push(format!("rollback {}: {error}", target.display())),
            },
            UndoStep::RestorePreset { dir, archived, expected, lkg_dir, lkg_backup } => match preset_matches(lane, &dir, &expected) {
                Ok(true) => {
                    if let Err(error) = mixdog_fsio::remove_dir_all(lane, &dir) {
                        warnings.push(format!("rollback {}: {error}", dir.display()));
                        continue;
                    }
                    if let Err(error) = pending.untake(lane, &archived, &dir) {
                        warnings.push(format!("rollback {}: {}", dir.display(), text_of(&error)));
                    } else {
                        restore_lkg(lane, &lkg_dir, lkg_backup.as_deref(), warnings);
                    }
                }
                Ok(false) => {
                    warnings.push(format!("rollback {}: modified concurrently, kept newer preset", dir.display()));
                    if let Some(backup) = lkg_backup {
                        cleanup_paths(lane, &[backup], "cleanup", warnings);
                    }
                }
                Err(error) => warnings.push(format!("rollback {}: {}", dir.display(), text_of(&error))),
            },
            UndoStep::RemovePreset { preset_id, dir, expected, lkg_dir, lkg_backup } => match if check_concurrent_activation {
                preset_is_selected(lane, data_dir, &preset_id)
            } else {
                Ok(false)
            } {
                Ok(true) => {
                    warnings.push(format!("rollback {}: activated concurrently, kept active preset", dir.display()));
                    if let Some(backup) = lkg_backup {
                        cleanup_paths(lane, &[backup], "cleanup", warnings);
                    }
                }
                Err(error) => {
                    warnings.push(format!("rollback {}: could not verify active preset ({error}), kept preset", dir.display()));
                    if let Some(backup) = lkg_backup {
                        cleanup_paths(lane, &[backup], "cleanup", warnings);
                    }
                }
                Ok(false) => match preset_matches(lane, &dir, &expected) {
                    Ok(true) => {
                        if let Err(error) = mixdog_fsio::remove_dir_all(lane, &dir) {
                            warnings.push(format!("rollback {}: {error}", dir.display()));
                        } else {
                            restore_lkg(lane, &lkg_dir, lkg_backup.as_deref(), warnings);
                        }
                    }
                    Ok(false) => {
                        warnings.push(format!("rollback {}: modified concurrently, kept newer preset", dir.display()));
                        if let Some(backup) = lkg_backup {
                            cleanup_paths(lane, &[backup], "cleanup", warnings);
                        }
                    }
                    Err(error) => warnings.push(format!("rollback {}: {}", dir.display(), text_of(&error))),
                },
            },
        }
    }
    cleanup_paths(lane, staging_dirs, "cleanup", warnings);
}

fn finalize_commit(lane: &InLane<DurabilityIo>, archive_name: &str, pending: &PendingArchive, lkg_backups: &[PathBuf]) -> Vec<String> {
    let mut warnings = Vec::new();
    cleanup_paths(lane, lkg_backups, "cleanup", &mut warnings);
    if let Err(error) = Archive::write_meta(lane, pending) {
        warnings.push(format!("{archive_name}/meta.json: not written ({})", text_of(&error)));
    }
    warnings
}

fn finalize_rollback(
    lane: &InLane<DurabilityIo>,
    data_dir: &Path,
    archive_name: &str,
    mut pending: PendingArchive,
    steps: Vec<UndoStep>,
    staging_dirs: &[PathBuf],
) -> Vec<String> {
    let mut warnings = Vec::new();
    rollback_steps(lane, data_dir, true, &mut pending, steps, staging_dirs, &mut warnings);
    if let Err(error) = Archive::write_meta(lane, &pending) {
        warnings.push(format!("{archive_name}/meta.json: not written ({})", text_of(&error)));
    }
    warnings
}

#[derive(Clone)]
struct FilesOutcome {
    archive: String,
    ready_all: bool,
    stopped: Option<(String, String)>,
    warnings: Vec<String>,
    journal: Vec<UndoStep>,
    pending: Option<PendingArchive>,
    staging_dirs: Vec<PathBuf>,
    lkg_backups: Vec<PathBuf>,
}

/// The archive, then each section's inert files until one fails; on any failure, rolls back all files and presets written so far.
fn apply_files(
    lane: &InLane<DurabilityIo>,
    paths: &InstructionPaths,
    op: &str,
    work: &[Plan],
    undo: &[u8],
    mut warnings: Vec<String>,
    defer_commit: bool,
) -> Result<FilesOutcome, CoreError> {
    let mut archive = Archive::for_import(lane, &paths.data_dir, op);
    archive.record("settings-bundle.json", undo)?;
    let mut state = WriteState::default();
    let mut stopped = None;
    for plan in work {
        if let Err(error) = write_files(lane, paths, &mut archive, plan, op, &mut state) {
            stopped = Some((plan.id.to_owned(), text_of(&error)));
            break;
        }
    }
    let name = archive.reported();
    let mut pending = archive.into_pending();
    if stopped.is_some() {
        rollback_steps(lane, &paths.data_dir, false, &mut pending, state.journal, &state.staging_dirs, &mut warnings);
        if let Err(error) = Archive::write_meta(lane, &pending) {
            warnings.push(format!("{name}/meta.json: not written ({})", text_of(&error)));
        }
        return Ok(FilesOutcome {
            archive: name,
            ready_all: false,
            stopped,
            warnings,
            journal: Vec::new(),
            pending: None,
            staging_dirs: Vec::new(),
            lkg_backups: Vec::new(),
        });
    }
    if !defer_commit {
        warnings.extend(finalize_commit(lane, &name, &pending, &state.lkg_backups));
        return Ok(FilesOutcome {
            archive: name,
            ready_all: true,
            stopped: None,
            warnings,
            journal: Vec::new(),
            pending: None,
            staging_dirs: Vec::new(),
            lkg_backups: Vec::new(),
        });
    }
    Ok(FilesOutcome {
        archive: name,
        ready_all: true,
        stopped: None,
        warnings,
        journal: state.journal,
        pending: Some(pending),
        staging_dirs: state.staging_dirs,
        lkg_backups: state.lkg_backups,
    })
}

// the service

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
}

impl Job {
    async fn revision(&self) -> Result<String, CoreError> {
        let (paths, doc, version) = (self.paths.clone(), self.config.full(), self.version.clone());
        on_lane(self.interactive, &self.cancel, move |lane| current(lane, &paths, &doc, &version)).await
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
        let defer_commit = !writing.is_empty();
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
                    let (before, fresh_revision, export_warnings) = build_bundle(lane, &paths, &doc, &version);
                    InstructionsService::assert_current(expected.as_ref(), &json!({ "revision": fresh_revision }), STATE_ID)?;
                    if fresh_revision != expected_plan {
                        return Err(coded(DOMAIN, super::CONFLICT, format!("{}: \"{STATE_ID}\" changed since it was loaded", super::CONFLICT)));
                    }
                    let undo = serde_json::to_vec_pretty(&before).unwrap_or_default();
                    apply_files(lane, &paths, &op, &work, &undo, export_warnings, defer_commit)
                })
            })
            .await??
        };
        let mut stopped = outcome.stopped;
        let mut warnings = outcome.warnings;
        let mut config_failed = false;
        if outcome.ready_all
            && let Some(pending) = outcome.pending
        {
            let archive_name = outcome.archive.clone();
            match self.config.apply_bundle_section(writing.iter().map(|plan| plan.config.clone()).collect()).await {
                Ok(_) => {
                    if writing.iter().any(|plan| plan.config.touches_published()) {
                        self.mode.settings_imported().await;
                    }
                    let paths = self.paths.clone();
                    let lkg_backups = outcome.lkg_backups;
                    match on_lane(self.durability, &tokio_util::sync::CancellationToken::new(), move |lane| {
                        exclusive(&paths, || finalize_commit(lane, &archive_name, &pending, &lkg_backups))
                    })
                    .await
                    {
                        Ok(extra) => warnings.extend(extra),
                        Err(error) => warnings.push(format!("{}: commit cleanup skipped ({})", outcome.archive, text_of(&error))),
                    }
                }
                Err((failing_section, error)) => {
                    config_failed = true;
                    let section = failing_section.unwrap_or(writing[0].id).to_owned();
                    let message = match &error {
                        ConfigError::Rejected(core) => text_of(core),
                        other => other.node_message(),
                    };
                    stopped = Some((section, message));
                    let paths = self.paths.clone();
                    let steps = outcome.journal;
                    let staging_dirs = outcome.staging_dirs;
                    match on_lane(self.durability, &tokio_util::sync::CancellationToken::new(), move |lane| {
                        exclusive(&paths, || finalize_rollback(lane, &paths.data_dir, &archive_name, pending, steps, &staging_dirs))
                    })
                    .await
                    {
                        Ok(extra) => warnings.extend(extra),
                        Err(error) => warnings.push(format!("rollback failed to run: {}", text_of(&error))),
                    }
                }
            }
        }
        let rolled_back = !outcome.ready_all || config_failed;
        // A section is applied once everything its plan holds has landed: its files, its config keys, its active preset.
        let applied: Vec<&'static str> = if rolled_back { Vec::new() } else { wanted };
        let files_committed = !rolled_back && work.iter().any(|plan| !plan.files.is_empty() || !plan.presets.is_empty() || plan.active.is_some());
        if files_committed {
            self.changed.changed().await;
        }
        let mut result = json!({
            "group": "settings",
            "id": BUNDLE_ID,
            "applied": applied,
            "archive": outcome.archive,
            "revision": self.revision().await?,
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
        let _ = self.bundle.set(Host { config, app_version: app_version.into() });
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
        let bundle = args.get("bundle").cloned().unwrap_or(Value::Null);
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
