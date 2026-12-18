//! The `settings` group: the export and import of the settings bundle (`getInstructionFile` / `saveInstructionFile` of
//! `{ group: "settings", id: "bundle" }`, no method of its own).
//!
//! The config keys a bundle carries are `mixdog_core_config::config::bundle`'s allowlist; this module adds the files a
//! section also holds (instruction overrides, workflow packs, harness presets) under a path allowlist of its own, the
//! archive that precedes every import and the order of the writes: archive, inert files, one atomic config update, the
//! active harness preset last. Nothing is deleted: a replaced file or preset folder moves (or is copied) into
//! `<data>/harness/archive/<UTC>-import-<op>/files/`, beside `settings-bundle.json`, the secret-free export of the state
//! the import replaced.

use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;

use mixdog_core_api::CoreError;
use mixdog_core_api::CoreRequest;
use mixdog_core_base::support::coded;
use mixdog_core_base::support::failed;
use mixdog_core_base::support::on_lane;
use mixdog_core_base::support::write_atomic;
use mixdog_core_config::config::Config;
use mixdog_core_config::config::bundle as cfg;
use mixdog_core_config::harness;
use mixdog_core_config::harness::HarnessFiles;
use mixdog_core_config::harness::Layout;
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
use super::bad_argument;
use super::decode_file;
use super::locked;
use super::op_tag;
use super::style_id_of;
use super::style_slug;

const BUNDLE_ID: &str = "bundle";
/// The code of a bundle (or a section of it) this call may not import.
const REFUSED: &str = "SETTINGS_BUNDLE_REFUSED";
const APP_NAME: &str = "Freedog";
/// The renderer's own section, which the core never looks at.
const CLIENT_SECTION: &str = "client";
const MAX_FILES: usize = 2_000;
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
type Doc = Map<String, Value>;

// the disk

struct Disk<'a, P>(&'a P);

impl<P: ReadProof> HarnessFiles for Disk<'_, P> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        mixdog_fsio::read(self.0, path).ok()
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        let unlistable = |error: std::io::Error| format!("{} cannot be listed: {error}", dir.display());
        let entries = match mixdog_fsio::read_dir(self.0, dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(unlistable(error)),
        };
        let mut names = Vec::new();
        for entry in entries {
            if let Ok(name) = entry.map_err(unlistable)?.file_name().into_string() {
                names.push(name);
            }
        }
        Ok(Some(names))
    }
}

fn layout(paths: &InstructionPaths) -> Layout<'_> {
    Layout { upstream_rules: &paths.shipped_rules, shipped_presets: &paths.shipped_harness, data_dir: &paths.data_dir }
}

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

fn style_stem(stem: &str) -> bool {
    stem.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && style_slug(stem) == stem
}

fn workflow_name(id: &str) -> bool {
    id != "solo" && workflow_id(id).as_deref() == Some(id)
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
                let base = format!("harness/presets/{id}");
                let mut found = Files::new();
                let preset_file = format!("{base}/{PRESET_FILE}");
                let mut complete = take(lane, data, &preset_file, &mut found, warnings, |text| harness::parse_preset(text.as_bytes(), &id).is_ok());
                complete &= found.contains_key(&preset_file);
                for rule_dir in RULE_DIRS {
                    for name in listed(lane, &data.join(&base).join(RULES_DIR).join(rule_dir)) {
                        let Some(stem) = harness::block_stem(&name) else { continue };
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
            if !harness::user_preset_id(id) {
                return Err(format!("files.{rel}: \"{id}\" is a shipped or reserved preset id"));
            }
            match rest {
                [name] if *name == PRESET_FILE => Ok(File::Preset((*id).to_owned())),
                [dir, rule_dir, name] if *dir == RULES_DIR && RULE_DIRS.contains(rule_dir) => {
                    let stem = harness::block_stem(name).ok_or_else(refuse)?;
                    Ok(File::Rule((*id).to_owned(), format!("{rule_dir}/{stem}")))
                }
                _ => Err(refuse()),
            }
        }
        _ => Err(refuse()),
    }
}

fn active_target(text: &str) -> Result<String, String> {
    let value = harness::decode_document(text.as_bytes(), "active.json").map_err(|diagnostics| diagnostics.join("; "))?;
    let id = value
        .as_object()
        .filter(|object| object.len() == 1)
        .and_then(|object| object.get("presetId"))
        .and_then(Value::as_str)
        .ok_or_else(|| "active.json must hold only presetId".to_owned())?;
    if harness::is_shipped(id) || harness::user_preset_id(id) { Ok(id.to_owned()) } else { Err(format!("\"{id}\" is not a preset id")) }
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
            active_target(text).map_err(at)?;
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
fn file_items(id: &str, section: &Map<String, Value>) -> Result<Vec<Item>, String> {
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
    /// The preset `active.json` is to name.
    active: Option<String>,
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
    let mut active: Option<String> = None;
    for item in items {
        match &item.file {
            File::Active => active = Some(active_target(&item.text)?),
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
    if let Some(target) = active {
        if !activatable(lane, paths, &target, &presets) {
            return Err(format!("harness/active.json: preset \"{target}\" cannot be activated"));
        }
        let current = harness::read_active(&disk, data);
        if current.failure.is_some() || current.raw.is_none() || current.preset_id != target {
            plan.changes.push(cfg::Change {
                key: "harness/active.json".into(),
                before: current.raw.is_some().then(|| json!(current.preset_id)),
                after: Some(json!(target)),
            });
            plan.active = Some(target);
        }
    }
    Ok(())
}

fn plan_one<P: ReadProof>(lane: &P, paths: &InstructionPaths, doc: &Doc, parsed: &Parsed, id: &'static str, relay: bool) -> Plan {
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
    let items = match file_items(id, section) {
        Ok(items) => items,
        Err(reason) => return plan.invalid(reason),
    };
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
    cfg::SECTION_IDS.iter().map(|id| plan_one(lane, paths, doc, parsed, *id, relay)).collect()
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

fn exclusive<T>(paths: &InstructionPaths, job: impl FnOnce() -> T) -> T {
    locked(&harness::harness_root(&paths.data_dir), job)
}

fn put(lane: &InLane<DurabilityIo>, path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        mixdog_fsio::create_dir_all(lane, parent).map_err(|error| format!("creating {}: {error}", parent.display()))?;
    }
    write_atomic(lane, path, bytes, false).map_err(|failure| format!("writing {}: {}", path.display(), failure.error))
}

/// A new folder `<parent>/<stem>`, or `<stem>-<n>` when that name is taken, for the caller alone.
fn reserve(lane: &InLane<DurabilityIo>, parent: &Path, stem: &str) -> Result<PathBuf, String> {
    mixdog_fsio::create_dir_all(lane, parent).map_err(|error| format!("creating {}: {error}", parent.display()))?;
    for attempt in 0..1000_u32 {
        let candidate = parent.join(if attempt == 0 { stem.to_owned() } else { format!("{stem}-{attempt}") });
        match mixdog_fsio::create_dir(lane, &candidate) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(format!("creating {}: {error}", candidate.display())),
        }
    }
    Err(format!("no free folder for {stem} in {}", parent.display()))
}

/// The operation's folder in `<data>/harness/archive`, made before anything is written.
struct Archive<'l> {
    lane: &'l InLane<DurabilityIo>,
    data: PathBuf,
    folder: PathBuf,
    op: String,
    entries: Vec<Value>,
}

impl<'l> Archive<'l> {
    fn create(lane: &'l InLane<DurabilityIo>, data: &Path, op: &str) -> Result<Self, String> {
        let stem = format!("{}-import-{op}", chrono::Utc::now().format("%Y%m%dT%H%M%S%3fZ"));
        let folder = reserve(lane, &harness::archive_root(data), &stem)?;
        Ok(Self { lane, data: data.to_owned(), folder, op: op.to_owned(), entries: Vec::new() })
    }

    /// The folder's path below the data folder.
    fn relative(&self) -> String {
        format!("harness/archive/{}", self.folder.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default())
    }

    fn undo(&self, bytes: &[u8]) -> Result<(), String> {
        put(self.lane, &self.folder.join("settings-bundle.json"), bytes)
    }

    fn target(&self, path: &Path) -> Result<(PathBuf, String), String> {
        let rel = path.strip_prefix(&self.data).map_err(|_| format!("{} is outside the data folder", path.display()))?;
        Ok((self.folder.join("files").join(rel), rel.to_string_lossy().replace('\\', "/")))
    }

    /// Copies the file at `path` here when there is one; it stays until it is replaced.
    fn keep(&mut self, path: &Path) -> Result<(), String> {
        let bytes = match mixdog_fsio::read(self.lane, path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(format!("reading {}: {error}", path.display())),
        };
        let (target, name) = self.target(path)?;
        put(self.lane, &target, &bytes)?;
        self.entries.push(json!({ "path": name, "action": "copied" }));
        Ok(())
    }

    /// Moves the file or folder at `path` here when it exists; where it went.
    fn take(&mut self, path: &Path) -> Result<Option<PathBuf>, String> {
        if !mixdog_fsio::exists(self.lane, path).unwrap_or(false) {
            return Ok(None);
        }
        let (target, name) = self.target(path)?;
        if let Some(parent) = target.parent() {
            mixdog_fsio::create_dir_all(self.lane, parent).map_err(|error| format!("creating {}: {error}", parent.display()))?;
        }
        mixdog_fsio::rename(self.lane, path, &target).map_err(|error| format!("archiving {}: {error}", path.display()))?;
        self.entries.push(json!({ "path": name, "action": "moved" }));
        Ok(Some(target))
    }

    fn finish(self) -> Result<(), String> {
        let meta = json!({ "kind": "settings-import", "opId": self.op, "at": chrono::Utc::now().to_rfc3339(), "entries": self.entries });
        put(self.lane, &self.folder.join("meta.json"), &harness::preset_bytes(&meta))
    }
}

/// A preset written whole to a staging folder and published by renaming it over the preset's folder, which moves to the
/// archive first; a failed publish puts the old folder back.
fn publish_preset(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, archive: &mut Archive, preset: &PresetWrite, op: &str) -> Result<(), String> {
    let presets_dir = harness::user_presets_dir(&paths.data_dir);
    let dir = presets_dir.join(&preset.id);
    let staging = reserve(lane, &presets_dir, &format!(".staging-{}-{op}", preset.id))?;
    for (sub, bytes) in &preset.files {
        put(lane, &staging.join(sub), bytes)?;
    }
    let moved = archive.take(&dir)?;
    if let Err(error) = mixdog_fsio::rename(lane, &staging, &dir) {
        if let Some(old) = moved {
            let _ = mixdog_fsio::rename(lane, &old, &dir);
        }
        return Err(format!("publishing {}: {error}", dir.display()));
    }
    Ok(())
}

fn write_files(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, archive: &mut Archive, plan: &Plan, op: &str) -> Result<(), String> {
    let data = &paths.data_dir;
    for file in &plan.files {
        let target = data.join(&file.rel);
        archive.keep(&target)?;
        put(lane, &target, &file.bytes)?;
    }
    if plan.active.is_some() {
        archive.keep(&harness::active_file(data))?;
        archive.keep(&harness::lkg_root(data).join(harness::ACTIVE_FILE))?;
    }
    for preset in &plan.presets {
        publish_preset(lane, paths, archive, preset, op)?;
    }
    Ok(())
}

fn write_active(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, target: &str) -> Result<(), String> {
    let bytes = harness::active_bytes(target);
    put(lane, &harness::active_file(&paths.data_dir), &bytes)?;
    put(lane, &harness::lkg_root(&paths.data_dir).join(harness::ACTIVE_FILE), &bytes)
}

#[derive(Clone)]
struct FilesOutcome {
    archive: String,
    /// The sections whose files are all written, in order.
    ready: Vec<&'static str>,
    stopped: Option<(String, String)>,
}

/// The archive, then each section's inert files until one fails.
fn apply_files(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, op: &str, work: &[Plan], undo: &[u8]) -> Result<FilesOutcome, CoreError> {
    let mut archive = Archive::create(lane, &paths.data_dir, op).map_err(|message| failed(DOMAIN, message))?;
    archive.undo(undo).map_err(|message| failed(DOMAIN, message))?;
    let mut ready = Vec::new();
    let mut stopped = None;
    for plan in work {
        match write_files(lane, paths, &mut archive, plan, op) {
            Ok(()) => ready.push(plan.id),
            Err(message) => {
                stopped = Some((plan.id.to_owned(), message));
                break;
            }
        }
    }
    let name = archive.relative();
    let _ = archive.finish();
    Ok(FilesOutcome { archive: name, ready, stopped })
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
}

impl Job {
    async fn revision(&self) -> Result<String, CoreError> {
        let (paths, doc, version) = (self.paths.clone(), self.config.full(), self.version.clone());
        on_lane(self.interactive, &self.cancel, move |lane| current(lane, &paths, &doc, &version)).await
    }

    async fn run(self) -> Result<Value, CoreError> {
        let (paths, doc, version, bundle, relay) = (self.paths.clone(), self.config.full(), self.version.clone(), self.bundle.clone(), self.relay);
        let (plans, revision, undo) = on_lane(self.interactive, &self.cancel, move |lane| -> Result<(Vec<Plan>, String, Vec<u8>), CoreError> {
            let parsed = parse_bundle(&bundle)?;
            let plans = plan_all(lane, &paths, &doc, &parsed, relay);
            let (before, revision, _) = build_bundle(lane, &paths, &doc, &version);
            Ok((plans, revision, serde_json::to_vec_pretty(&before).unwrap_or_default()))
        })
        .await??;
        InstructionsService::assert_current(self.expected.as_ref(), &json!({ "revision": revision }), STATE_ID)?;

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
            return Ok(json!({ "group": "settings", "id": BUNDLE_ID, "applied": wanted, "archive": "", "revision": revision }));
        }

        let outcome = {
            let (paths, op, work) = (self.paths.clone(), self.op.clone(), work.clone());
            on_lane(self.durability, &self.cancel, move |lane| exclusive(&paths, || apply_files(lane, &paths, &op, &work, &undo))).await??
        };
        let mut stopped = outcome.stopped.clone();
        let ready: Vec<&Plan> = work.iter().filter(|plan| outcome.ready.contains(&plan.id)).collect();
        let writing: Vec<&Plan> = ready.iter().copied().filter(|plan| plan.config.writes_config()).collect();
        let mut config_failed: Vec<&'static str> = Vec::new();
        if !writing.is_empty()
            && let Err(error) = self.config.apply_bundle(writing.iter().map(|plan| plan.config.clone()).collect()).await
        {
            config_failed = writing.iter().map(|plan| plan.id).collect();
            if stopped.is_none() {
                stopped = Some((config_failed[0].to_owned(), error.node_message()));
            }
        }
        let mut active_pending = false;
        if let Some(target) = ready.iter().find(|plan| plan.id == "harness").and_then(|plan| plan.active.clone()) {
            active_pending = true;
            if stopped.is_none() {
                let paths = self.paths.clone();
                match on_lane(self.durability, &self.cancel, move |lane| exclusive(&paths, || write_active(lane, &paths, &target))).await? {
                    Ok(()) => active_pending = false,
                    Err(message) => stopped = Some(("harness".to_owned(), message)),
                }
            }
        }
        let applied: Vec<&'static str> = wanted
            .iter()
            .copied()
            .filter(|id| {
                let planned = work.iter().any(|plan| plan.id == *id);
                !planned || (outcome.ready.contains(id) && !config_failed.contains(id) && !(*id == "harness" && active_pending))
            })
            .collect();
        if !outcome.ready.is_empty() {
            self.changed.changed().await;
        }
        let mut result = json!({
            "group": "settings",
            "id": BUNDLE_ID,
            "applied": applied,
            "archive": outcome.archive,
            "revision": self.revision().await?,
        });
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
