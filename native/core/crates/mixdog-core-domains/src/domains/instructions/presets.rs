//! The `harness` and `rule` groups: harness presets (`mixdog_core_config::harness`) listed, read, saved and reset on the
//! domain's lanes. A file is found in a listing, never by joining an id the caller sent to a folder, and nothing is
//! deleted: a replaced or reset file moves under `<data>/harness/archive/<time>-<op>/`.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;

use mixdog_core_api::CoreError;
use mixdog_core_base::support::coded;
use mixdog_core_base::support::failed;
use mixdog_core_base::support::io_failure;
use mixdog_core_base::support::is_js_space;
use mixdog_core_base::support::js_trim;
use mixdog_core_base::support::write_atomic;
use mixdog_core_config::config::harness::normalize_rule_text as normalize_text;
use mixdog_core_config::harness;
use mixdog_core_config::harness::ACTIVE_ID;
use mixdog_core_config::harness::Failure;
use mixdog_core_config::harness::HarnessFiles;
use mixdog_core_config::harness::Layout;
use mixdog_core_config::harness::Loaded;
use mixdog_core_config::harness::MIXDOG;
use mixdog_core_config::harness::PRESET_FILE;
use mixdog_core_config::harness::PresetPin;
use mixdog_core_config::harness::RULE_DIRS;
use mixdog_core_config::harness::RULES_DIR;
use mixdog_core_config::harness::Staged;
use mixdog_fsio::ReadProof;
use mixdog_rt::DurabilityIo;
use mixdog_rt::InLane;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

use super::CONFLICT;
use super::DOMAIN;
use super::FILE_MAX_BYTES;
use super::InstructionPaths;
use super::InstructionsService;
use super::bad_argument;
use super::decode_file;
use super::js_string;
use super::locked;

/// A write to a shipped preset, which is read-only.
pub(super) const READONLY: &str = "HARNESS_PRESET_READONLY";
/// A reset of the preset new conversations are created with.
pub(super) const ACTIVE: &str = "HARNESS_PRESET_ACTIVE";
/// A write that would break a preset's schema or a rule's invariants.
pub(super) const INVARIANT: &str = "HARNESS_INVARIANT";
const PATCHABLE: [&str; 3] = ["label", "appliesTo", "rules"];

/// The groups this module answers.
pub(super) fn owns(group: &str) -> bool {
    matches!(group, "rule" | "harness")
}

fn refused(code: &str, message: String) -> CoreError {
    coded(DOMAIN, code, format!("{code}: {message}"))
}

fn unusable(preset: &str, failure: &Failure) -> CoreError {
    let detail = failure.diagnostics.join("; ");
    if failure.problem == "missing" {
        bad_argument(format!("preset \"{preset}\" does not exist ({detail})"))
    } else {
        refused(INVARIANT, format!("preset \"{preset}\" cannot be used: {detail}"))
    }
}

/// The disk, through a lane's proof.
pub(super) struct Disk<'a, P>(pub(super) &'a P);

impl<P: ReadProof> HarnessFiles for Disk<'_, P> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        mixdog_fsio::read(self.0, path).ok()
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        self.list_entries(dir, false)
    }

    fn dirs(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        self.list_entries(dir, true)
    }
}

impl<P: ReadProof> Disk<'_, P> {
    fn list_entries(&self, dir: &Path, skip_files: bool) -> Result<Option<Vec<String>>, String> {
        let unlistable = |error: std::io::Error| format!("{} cannot be listed: {error}", dir.display());
        let entries = match mixdog_fsio::read_dir(self.0, dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(unlistable(error)),
        };
        let mut names = Vec::new();
        for entry in entries {
            let entry = entry.map_err(unlistable)?;
            if skip_files && entry.file_type(self.0).map_err(unlistable)?.is_file() {
                continue;
            }
            if let Ok(name) = entry.file_name().into_string() {
                names.push(name);
            }
        }
        Ok(Some(names))
    }
}

pub(super) fn layout(paths: &InstructionPaths) -> Layout<'_> {
    Layout { upstream_rules: &paths.shipped_rules, shipped_presets: &paths.shipped_harness, data_dir: &paths.data_dir }
}

/// A rule file's text as the editor shows it, or why it has none.
fn text_of(bytes: Option<Vec<u8>>) -> Result<String, &'static str> {
    let bytes = bytes.ok_or("unreadable")?;
    decode_file(&bytes).map(|text| text.replace("\r\n", "\n").trim_end_matches(is_js_space).to_owned())
}

/// `<preset>/<dir>/<stem>` split into the preset and the block id.
fn parse_rule_id(id: &str) -> Result<(&str, &str), CoreError> {
    id.split_once('/')
        .filter(|(preset, block)| harness::valid_preset_id(preset) && harness::parse_block_id(block).is_some())
        .ok_or_else(|| bad_argument(format!("rule id \"{id}\" must be <preset>/<shared|routes|lead>/<file name without .md>")))
}

/// The folder a preset's own `preset.json` is in; `None` for `mixdog`, which has none.
fn primary_dir(files: &dyn HarnessFiles, paths: &InstructionPaths, id: &str) -> Option<PathBuf> {
    match id {
        MIXDOG => None,
        harness::FREEDOG => Some(paths.shipped_harness.join(harness::FREEDOG)),
        _ => harness::user_preset_dir(files, &paths.data_dir, id),
    }
}

fn own_override(loaded: &Loaded, block: &harness::Block) -> bool {
    !harness::is_shipped(&loaded.id) && block.layer.is_some_and(|layer| layer + 1 == loaded.chain.len())
}

/// The text a block falls back to without the user's copy; its own text when it is no user copy.
fn default_body(files: &dyn HarnessFiles, loaded: &Loaded, block: &harness::Block, body: &str) -> String {
    if own_override(loaded, block) {
        loaded.below(block).and_then(|path| text_of(files.read(&path)).ok()).unwrap_or_default()
    } else {
        body.to_owned()
    }
}

fn active_item(files: &dyn HarnessFiles, paths: &InstructionPaths) -> Value {
    active_item_of(&harness::read_active(files, &paths.data_dir))
}

fn active_item_of(active: &harness::Active) -> Value {
    let mut item = Map::new();
    item.insert("group".into(), json!("harness"));
    item.insert("id".into(), json!(ACTIVE_ID));
    item.insert("presetId".into(), json!(active.preset_id));
    item.insert("roleOverrides".into(), json!(active.role_overrides));
    item.insert("revision".into(), json!(active.revision()));
    if let Some(failure) = &active.failure {
        item.insert("problem".into(), json!(failure.problem));
        item.insert("diagnostics".into(), json!(failure.diagnostics));
    }
    Value::Object(item)
}

fn blocks_of(files: &dyn HarnessFiles, loaded: &Loaded) -> Vec<Value> {
    loaded
        .blocks
        .iter()
        .map(|block| {
            let raw = files.read(&block.path);
            let bytes = raw.as_ref().map_or(0, Vec::len);
            let body = text_of(raw).unwrap_or_default();
            let user_override = own_override(loaded, block);
            let modified = user_override && normalize_text(&body) != normalize_text(&default_body(files, loaded, block, &body));
            json!({
                "id": block.id,
                "dir": block.dir,
                "source": if block.layer.is_some() { "preset" } else { "base" },
                "disabled": block.disabled,
                "modified": modified,
                "userOverride": user_override,
                "locked": harness::PROTECTED_BLOCKS.contains(&block.id.as_str()),
                "bytes": bytes,
                "tools": harness::marked_tools(&body),
            })
        })
        .collect()
}

/// A preset's item: what `list` shows, with its blocks for `get`.
fn preset_item(files: &dyn HarnessFiles, paths: &InstructionPaths, active: &harness::Active, id: &str, with_blocks: bool) -> Value {
    let shipped = harness::is_shipped(id);
    let raw = primary_dir(files, paths, id).and_then(|dir| files.read(&dir.join(PRESET_FILE)));
    let mut item = Map::new();
    item.insert("group".into(), json!("harness"));
    item.insert("id".into(), json!(id));
    let loaded = harness::load(files, &layout(paths), id);
    let label = match (&loaded, id) {
        (_, MIXDOG) => harness::MIXDOG_LABEL.to_owned(),
        (Ok(loaded), _) => loaded.top().map(|top| top.preset.label.clone()).unwrap_or_default(),
        (Err(_), _) => raw
            .as_deref()
            .and_then(|bytes| harness::decode_document(bytes, PRESET_FILE).ok())
            .and_then(|doc| doc.get("label").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| id.to_owned()),
    };
    item.insert("label".into(), json!(label));
    item.insert("shipped".into(), json!(shipped));
    item.insert("readOnly".into(), json!(shipped));
    item.insert("active".into(), json!(active.preset_id == id));
    let active_roles: Vec<&str> = active.role_overrides.iter().filter(|(_, preset)| preset.as_str() == id).map(|(role, _)| role.as_str()).collect();
    item.insert("activeRoles".into(), json!(active_roles));
    let failure = match &loaded {
        Ok(loaded) => loaded.fallback.clone(),
        Err(failure) => Some(failure.clone()),
    };
    let problem = failure.as_ref().map_or("", |failure| failure.problem);
    match &loaded {
        Ok(loaded) => {
            let top = loaded.top();
            item.insert("base".into(), top.map_or(Value::Null, |top| json!(top.preset.base)));
            item.insert("mode".into(), json!(loaded.mode_name()));
            item.insert("disabled".into(), json!(loaded.disabled.iter().collect::<Vec<_>>()));
            let applies = top.map(|_| loaded.applies_to());
            item.insert("appliesTo".into(), applies.map_or(Value::Null, |applies| json!({ "roles": applies.roles, "models": applies.models })));
            item.insert("inertKeys".into(), json!(top.map(|top| harness::inert_keys(&top.raw)).unwrap_or_default()));
            item.insert("revision".into(), json!(harness::preset_revision(id, raw.as_deref(), problem)));
            item.insert("contentRevision".into(), json!(loaded.content_revision));
            if !loaded.unknown_disabled.is_empty() {
                item.insert("unknownDisabled".into(), json!(loaded.unknown_disabled));
            }
        }
        Err(_) => {
            item.insert("base".into(), Value::Null);
            item.insert("mode".into(), Value::Null);
            item.insert("disabled".into(), json!([]));
            item.insert("appliesTo".into(), Value::Null);
            item.insert("inertKeys".into(), json!([]));
            item.insert("revision".into(), json!(harness::preset_revision(id, raw.as_deref(), problem)));
            item.insert("contentRevision".into(), json!(""));
        }
    }
    if let Some(failure) = &failure {
        item.insert("problem".into(), json!(failure.problem));
        item.insert("diagnostics".into(), json!(failure.diagnostics));
    }
    if with_blocks {
        let blocks = loaded.as_ref().map(|loaded| blocks_of(files, loaded)).unwrap_or_default();
        item.insert("blocks".into(), Value::Array(blocks));
    }
    Value::Object(item)
}

fn harness_state(files: &dyn HarnessFiles, paths: &InstructionPaths, id: &str) -> Result<Value, CoreError> {
    if id == ACTIVE_ID {
        return Ok(active_item(files, paths));
    }
    let known = harness::is_shipped(id) || harness::user_preset_dir(files, &paths.data_dir, id).is_some();
    if !harness::valid_preset_id(id) || !known {
        return Err(bad_argument(format!("harness preset \"{id}\" does not exist")));
    }
    let active = harness::read_active(files, &paths.data_dir);
    Ok(preset_item(files, paths, &active, id, true))
}

fn rule_state(files: &dyn HarnessFiles, paths: &InstructionPaths, rule_id: &str) -> Result<Value, CoreError> {
    let (preset, block_id) = parse_rule_id(rule_id)?;
    let loaded = harness::load(files, &layout(paths), preset).map_err(|failure| unusable(preset, &failure))?;
    let block = loaded.block(block_id).ok_or_else(|| bad_argument(format!("preset \"{preset}\" has no block {block_id}")))?;
    let user_override = own_override(&loaded, block);
    let (body, problem) = match text_of(files.read(&block.path)) {
        Ok(body) => (body, loaded.fallback.as_ref().map(|failure| failure.problem)),
        Err(problem) => (String::new(), Some(problem)),
    };
    let default_body = default_body(files, &loaded, block, &body);
    let source = if block.layer.is_some() { "preset" } else { "base" };
    let mut state = Map::new();
    state.insert("group".into(), json!("rule"));
    state.insert("id".into(), json!(rule_id));
    state.insert("presetId".into(), json!(preset));
    state.insert("blockId".into(), json!(block_id));
    state.insert("label".into(), json!(block_id));
    state.insert("body".into(), json!(body));
    state.insert("defaultBody".into(), json!(default_body));
    state.insert("userOverride".into(), json!(user_override));
    state.insert("modified".into(), json!(user_override && normalize_text(&body) != normalize_text(&default_body)));
    state.insert("disabled".into(), json!(block.disabled));
    state.insert("readOnly".into(), json!(harness::is_shipped(preset) || loaded.fallback.is_some()));
    if user_override {
        state.insert("path".into(), json!(block.path.to_string_lossy()));
    }
    if let Some(problem) = problem {
        state.insert("problem".into(), json!(problem));
    }
    state.insert("revision".into(), json!(harness::rule_revision(preset, block_id, source, block.disabled, problem.unwrap_or(""), &body)));
    Ok(Value::Object(state))
}

/// The preset of `pin` as its conversation has it, in place or in the archive: its blocks with their texts, or the
/// `problem` that leaves it none.
pub(super) fn pinned_item(files: &dyn HarnessFiles, paths: &InstructionPaths, pin: &PresetPin) -> Value {
    let loaded = match harness::load_pinned(files, &layout(paths), pin) {
        Ok(loaded) => loaded,
        Err(failure) => return json!({ "group": "harness", "id": pin.preset, "problem": failure.problem, "diagnostics": failure.diagnostics, "blocks": [] }),
    };
    let mut blocks = blocks_of(files, &loaded);
    for (item, block) in blocks.iter_mut().zip(&loaded.blocks) {
        item["body"] = json!(text_of(files.read(&block.path)).unwrap_or_default());
    }
    json!({
        "group": "harness",
        "id": pin.preset,
        "label": loaded.top().map_or(pin.preset.as_str(), |top| top.preset.label.as_str()),
        "readOnly": harness::is_shipped(&pin.preset),
        "archived": loaded.top().is_some_and(|top| top.dir.starts_with(harness::archive_root(&paths.data_dir))),
        "blocks": blocks,
    })
}

/// `getInstructionFile` of a `harness` or `rule` id, and of a conversation's pin ([`PresetPin::to_id`]) as a `harness` one.
pub(super) fn get<P: ReadProof>(lane: &P, paths: &InstructionPaths, group: &str, id: &str) -> Result<Value, CoreError> {
    let files = Disk(lane);
    if group == "rule" {
        return rule_state(&files, paths, id);
    }
    match PresetPin::from_id(id) {
        Some(pin) => Ok(pinned_item(&files, paths, &pin)),
        None => harness_state(&files, paths, id),
    }
}

/// The `harness` items of `listInstructionFiles`: the active choice with the archived ids no new preset may take, the
/// shipped presets, then the user's by id.
pub(super) fn list<P: ReadProof>(lane: &P, paths: &InstructionPaths) -> Vec<Value> {
    let files = Disk(lane);
    let active = harness::read_active(&files, &paths.data_dir);
    let mut choice = active_item_of(&active);
    choice["archivedIds"] = json!(archived_ids(&files, paths).unwrap_or_default());
    let mut items = vec![choice];
    for id in harness::SHIPPED_PRESETS.iter().map(|id| (*id).to_owned()).chain(harness::user_preset_ids(&files, &paths.data_dir)) {
        items.push(preset_item(&files, paths, &active, &id, false));
    }
    items
}

/// The ids of archived presets: conversations still run on them, so none is given to another preset.
fn archived_ids(files: &dyn HarnessFiles, paths: &InstructionPaths) -> Result<BTreeSet<String>, String> {
    Ok(harness::archived_presets(files, &paths.data_dir)?.into_iter().map(|state| state.id).collect())
}

/// What `resetInstructionFile` answers: a whole user preset is in the archive then, so it is answered as archived and
/// not read back; anything else is read again.
pub(super) fn after_reset<P: ReadProof>(lane: &P, paths: &InstructionPaths, group: &str, id: &str) -> Result<Value, CoreError> {
    if group == "harness" && id != ACTIVE_ID {
        return Ok(json!({ "group": "harness", "id": id, "archived": true }));
    }
    if group == "rule" {
        // A user-only block has no inherited counterpart to read back once its copy is archived.
        let (preset, block_id) = parse_rule_id(id)?;
        if harness::load(&Disk(lane), &layout(paths), preset).is_ok_and(|loaded| loaded.block(block_id).is_none()) {
            return Ok(json!({ "group": "rule", "id": id, "archived": true }));
        }
    }
    get(lane, paths, group, id)
}

/// Runs `job` holding the one lock of the harness folder: every write to presets, rules and the active choice is
/// serialized under it.
pub(super) fn exclusive<T>(paths: &InstructionPaths, job: impl FnOnce() -> T) -> T {
    locked(&paths.data_dir, || locked(&harness::harness_root(&paths.data_dir), job))
}

fn io_error(what: &str, path: &Path, error: &std::io::Error) -> CoreError {
    failed(DOMAIN, format!("{what} {}: {error}", path.display()))
}

pub(super) fn put(lane: &InLane<DurabilityIo>, path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    write_atomic(lane, path, bytes, false).map_err(|error| io_failure(DOMAIN, &error))
}

/// A new folder `<parent>/<stem>`, or `<stem>-<n>` when that name is taken, created for the caller alone.
pub(super) fn reserve(lane: &InLane<DurabilityIo>, parent: &Path, stem: &str) -> Result<PathBuf, CoreError> {
    mixdog_fsio::create_dir_all(lane, parent).map_err(|error| io_error("creating", parent, &error))?;
    for attempt in 0..1000_u32 {
        let candidate = parent.join(if attempt == 0 { stem.to_owned() } else { format!("{stem}-{attempt}") });
        match mixdog_fsio::create_dir(lane, &candidate) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(io_error("creating", &candidate, &error)),
        }
    }
    Err(failed(DOMAIN, format!("no free folder for {stem} in {}", parent.display())))
}

#[derive(Clone)]
pub(super) struct PendingArchive {
    root: PathBuf,
    folder: Option<PathBuf>,
    op: String,
    kind: &'static str,
    entries: Vec<Value>,
}

fn forget_moved(root: &Path, entries: &mut Vec<Value>, path: &Path) {
    if let Ok(rel) = path.strip_prefix(root) {
        let rel = rel.to_string_lossy().replace('\\', "/");
        if let Some(pos) = entries.iter().rposition(|entry| {
            entry.get("path").and_then(Value::as_str) == Some(rel.as_str()) && entry.get("action").and_then(Value::as_str) == Some("moved")
        }) {
            entries.remove(pos);
            return;
        }
    }
    entries.pop();
}

impl PendingArchive {
    /// The archive of the settings import `op` in `folder`, holding `entries`.
    pub(super) fn of_import(data_dir: &Path, folder: &Path, op: &str, entries: Vec<Value>) -> Self {
        Self { root: data_dir.to_owned(), folder: Some(folder.to_owned()), op: op.to_owned(), kind: "settings-import", entries }
    }

    pub(super) fn untake(&mut self, lane: &InLane<DurabilityIo>, moved: &Path, path: &Path) -> Result<(), CoreError> {
        mixdog_fsio::rename(lane, moved, path).map_err(|error| io_error("restoring", path, &error))?;
        forget_moved(&self.root, &mut self.entries, path);
        Ok(())
    }
}

/// One operation's folder `<data>/harness/archive/<UTC time>-<op>[-<n>]/`, reserved for it alone. A file moved or copied
/// there keeps its path below `<data>/harness`; `meta.json` lists them.
pub(super) struct Archive<'l> {
    lane: &'l InLane<DurabilityIo>,
    /// `<data>/harness`, which the archived paths are kept relative to.
    root: PathBuf,
    archive: PathBuf,
    folder: Option<PathBuf>,
    op: String,
    /// What follows the time in the folder's name.
    label: String,
    kind: &'static str,
    /// The folder below the operation's one that archived paths go into; empty for the path itself.
    inside: &'static str,
    entries: Vec<Value>,
}

impl<'l> Archive<'l> {
    fn new(lane: &'l InLane<DurabilityIo>, data_dir: &Path, op: &str, kind: &'static str) -> Self {
        Self {
            lane,
            root: harness::harness_root(data_dir),
            archive: harness::archive_root(data_dir),
            folder: None,
            op: op.to_owned(),
            label: op.to_owned(),
            kind,
            inside: "",
            entries: Vec::new(),
        }
    }

    /// The archive of a settings import: paths are kept relative to the data folder, below `files/`.
    pub(super) fn for_import(lane: &'l InLane<DurabilityIo>, data_dir: &Path, op: &str) -> Self {
        Self {
            root: data_dir.to_owned(),
            label: format!("import-{op}"),
            kind: "settings-import",
            inside: "files",
            ..Self::new(lane, data_dir, op, "settings-import")
        }
    }

    /// The operation's folder, reserved on first use.
    pub(super) fn folder(&mut self) -> Result<PathBuf, CoreError> {
        if let Some(folder) = &self.folder {
            return Ok(folder.clone());
        }
        let stem = format!("{}-{}", chrono::Utc::now().format(harness::ARCHIVE_STAMP), self.label);
        let folder = reserve(self.lane, &self.archive, &stem)?;
        self.folder = Some(folder.clone());
        Ok(folder)
    }

    /// The folder as reported to a caller: its path below the data folder.
    pub(super) fn reported(&self) -> String {
        let name = self.folder.as_ref().and_then(|folder| folder.file_name()).map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        format!("harness/archive/{name}")
    }

    /// Writes `bytes` as `name` in the operation's folder itself.
    pub(super) fn record(&mut self, name: &str, bytes: &[u8]) -> Result<(), CoreError> {
        let folder = self.folder()?;
        put(self.lane, &folder.join(name), bytes)
    }

    /// Where `path` goes in the operation's folder (reserved on first use), its parent created, and its path below
    /// `<data>/harness`.
    fn target(&mut self, path: &Path) -> Result<(PathBuf, String), CoreError> {
        let relative = path.strip_prefix(&self.root).map_err(|_| failed(DOMAIN, format!("{} is outside the harness folder", path.display())))?.to_owned();
        let folder = self.folder()?;
        let target = if self.inside.is_empty() { folder.join(&relative) } else { folder.join(self.inside).join(&relative) };
        if let Some(parent) = target.parent() {
            mixdog_fsio::create_dir_all(self.lane, parent).map_err(|error| io_error("creating", parent, &error))?;
        }
        Ok((target, relative.to_string_lossy().replace('\\', "/")))
    }

    /// Where `take_to` moves `path`.
    pub(super) fn place_of(&mut self, path: &Path) -> Result<PathBuf, CoreError> {
        self.target(path).map(|(target, _)| target)
    }

    /// Moves `path` here when it exists.
    fn take(&mut self, path: &Path) -> Result<(), CoreError> {
        self.take_to(path).map(|_| ())
    }

    /// `take`, and where `path` went.
    pub(super) fn take_to(&mut self, path: &Path) -> Result<Option<PathBuf>, CoreError> {
        if !mixdog_fsio::exists(self.lane, path).unwrap_or(false) {
            return Ok(None);
        }
        let (target, relative) = self.target(path)?;
        mixdog_fsio::rename(self.lane, path, &target).map_err(|error| io_error("archiving", path, &error))?;
        self.entries.push(json!({ "path": relative, "action": "moved" }));
        Ok(Some(target))
    }

    /// Copies the file at `path` here when there is one; the file itself stays until it is replaced.
    pub(super) fn keep(&mut self, path: &Path) -> Result<(), CoreError> {
        self.keep_to(path).map(|_| ())
    }

    /// `keep`, and where the copy went when `path` existed.
    pub(super) fn keep_to(&mut self, path: &Path) -> Result<Option<PathBuf>, CoreError> {
        let bytes = match mixdog_fsio::read(self.lane, path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io_error("reading", path, &error)),
        };
        let (target, relative) = self.target(path)?;
        put(self.lane, &target, &bytes)?;
        self.entries.push(json!({ "path": relative, "action": "copied" }));
        Ok(Some(target))
    }

    pub(super) fn into_pending(self) -> PendingArchive {
        PendingArchive { root: self.root, folder: self.folder, op: self.op, kind: self.kind, entries: self.entries }
    }

    pub(super) fn write_meta(lane: &InLane<DurabilityIo>, pending: &PendingArchive) -> Result<(), CoreError> {
        let Some(folder) = &pending.folder else {
            return Ok(());
        };
        let meta = json!({ "kind": pending.kind, "opId": pending.op, "at": chrono::Utc::now().to_rfc3339(), "entries": pending.entries });
        put(lane, &folder.join("meta.json"), &harness::preset_bytes(&meta))
    }

    pub(super) fn finish(self) -> Result<(), CoreError> {
        let lane = self.lane;
        let pending = self.into_pending();
        Self::write_meta(lane, &pending)
    }
}

/// Copies a user preset that validates to its last-known-good folder, from the bytes its validation read; a copy the
/// preset no longer holds is archived.
pub(super) fn sync_lkg(lane: &InLane<DurabilityIo>, files: &dyn HarnessFiles, paths: &InstructionPaths, id: &str, archive: &mut Archive) -> Result<(), CoreError> {
    let Ok(loaded) = harness::load(files, &layout(paths), id) else {
        return Ok(());
    };
    let Some(own) = loaded.chain.len().checked_sub(1).filter(|&own| !loaded.chain[own].shipped && loaded.fallback.is_none()) else {
        return Ok(());
    };
    let mirror = |to: &Path, bytes: &[u8]| if files.read(to).as_deref() == Some(bytes) { Ok(()) } else { put(lane, to, bytes) };
    let lkg = harness::lkg_root(&paths.data_dir).join(id);
    mirror(&lkg.join(PRESET_FILE), &loaded.chain[own].bytes)?;
    for rule_dir in RULE_DIRS {
        let copies = lkg.join(RULES_DIR).join(rule_dir);
        let mut held: Vec<String> = Vec::new();
        for block in loaded.blocks.iter().filter(|block| block.dir == rule_dir && block.layer == Some(own)) {
            if let Some(bytes) = loaded.bodies.get(&block.id) {
                mirror(&copies.join(&block.name), bytes)?;
                held.push(block.name.clone());
            }
        }
        for stale in files.names(&copies).map_err(|error| failed(DOMAIN, error))?.unwrap_or_default().into_iter().filter(|name| !held.contains(name)) {
            archive.take(&copies.join(stale))?;
        }
    }
    Ok(())
}

/// Refuses a change that makes `rules.disabled` name a block the preset does not hold; the ids that named none before
/// (an update took their rules away) stand in no one's way.
fn refuse_new_unknown(before: &[String], after: &Loaded) -> Result<(), CoreError> {
    let lost: Vec<String> =
        after.unknown_disabled.iter().filter(|id| !before.contains(id)).map(|id| format!("rules.disabled: \"{id}\" names no block")).collect();
    if lost.is_empty() { Ok(()) } else { Err(refused(INVARIANT, lost.join("; "))) }
}

fn invariant(failure: &Failure) -> CoreError {
    refused(INVARIANT, failure.diagnostics.join("; "))
}

/// `saveInstructionFile` of a rule of a user preset. The preset as the write leaves it is validated first; the user's
/// copy is then replaced (the old one copied to the archive), or archived when the text equals the one it falls back to.
pub(super) fn save_rule(
    lane: &InLane<DurabilityIo>,
    paths: &InstructionPaths,
    rule_id: &str,
    body: &str,
    expected: Option<&Value>,
    op: &str,
) -> Result<(), CoreError> {
    let (preset, block_id) = parse_rule_id(rule_id)?;
    if harness::is_shipped(preset) {
        return Err(refused(READONLY, format!("preset \"{preset}\" is shipped and read-only; clone it to edit")));
    }
    let problems = harness::rule_body_problems(block_id, body);
    if !problems.is_empty() {
        return Err(refused(INVARIANT, problems.join("; ")));
    }
    let bytes = format!("{body}\n").into_bytes();
    if bytes.len() > FILE_MAX_BYTES {
        return Err(bad_argument("instruction text is larger than 256 KB".into()));
    }
    if let Err(problem) = decode_file(&bytes) {
        return Err(bad_argument(format!("instruction text cannot be saved ({problem})")));
    }
    let files = Disk(lane);
    exclusive(paths, || {
        let Some(dir) = harness::user_preset_dir(&files, &paths.data_dir, preset) else {
            return Err(bad_argument(format!("preset \"{preset}\" does not exist")));
        };
        let loaded = harness::load(&files, &layout(paths), preset).map_err(|failure| unusable(preset, &failure))?;
        if let Some(failure) = &loaded.fallback {
            return Err(refused(INVARIANT, format!("preset \"{preset}\" has invalid files ({}); fix or reset them first", failure.diagnostics.join("; "))));
        }
        let before = rule_state(&files, paths, rule_id)?;
        InstructionsService::assert_current(expected, &before, rule_id)?;
        let (Some(block), Some(own)) = (loaded.block(block_id), loaded.top()) else {
            return Err(bad_argument(format!("preset \"{preset}\" has no block {block_id}")));
        };
        let target = own.rule_path(block.dir, &block.name);
        let user_override = before["userOverride"] == true;
        let to_default = normalize_text(body) == normalize_text(before["defaultBody"].as_str().unwrap_or_default());
        if to_default && !user_override {
            return Ok(());
        }
        let mut staged = Staged::over(&files);
        if to_default {
            staged.hidden.insert(target.clone());
        } else {
            staged.files.insert(target.clone(), bytes.clone());
        }
        harness::load_user(&staged, &layout(paths), preset, &dir, None).map_err(|failure| invariant(&failure))?;
        let mut archive = Archive::new(lane, &paths.data_dir, op, "save-rule");
        if to_default {
            archive.take(&target)?;
        } else {
            if user_override {
                archive.keep(&target)?;
            }
            put(lane, &target, &bytes)?;
        }
        sync_lkg(lane, &files, paths, preset, &mut archive)?;
        archive.finish()
    })
}

/// `saveInstructionFile` of a `harness` id: `active` activates `presetId`; a new id with `cloneFrom` is created from that
/// preset; a user preset with `preset` takes its `label`, and its `appliesTo` and `rules` fields, the others kept.
pub(super) fn save_harness(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, id: &str, input: &Value, op: &str) -> Result<(), CoreError> {
    let files = Disk(lane);
    let expected = input.get("expectedRevision");
    if id == ACTIVE_ID {
        return activate(lane, &files, paths, input, expected);
    }
    if !harness::valid_preset_id(id) {
        return Err(bad_argument(format!("\"{id}\" is not a preset id: lowercase letters, digits and '-', at most 32")));
    }
    if harness::is_shipped(id) {
        return Err(refused(READONLY, format!("preset \"{id}\" is shipped and read-only; clone it to edit")));
    }
    if !harness::user_preset_id(id) {
        return Err(bad_argument(format!("\"{id}\" is reserved")));
    }
    if input.get("cloneFrom").is_some_and(|source| !source.is_null()) {
        return clone_preset(lane, &files, paths, id, input, op);
    }
    match input.get("preset") {
        Some(Value::Object(patch)) => patch_preset(lane, &files, paths, id, patch, expected, op),
        _ => Err(bad_argument("a harness save needs presetId (for active), cloneFrom, or a preset object".into())),
    }
}

fn activate(lane: &InLane<DurabilityIo>, files: &dyn HarnessFiles, paths: &InstructionPaths, input: &Value, expected: Option<&Value>) -> Result<(), CoreError> {
    let target = js_string(&input["presetId"]);
    if !(harness::is_shipped(&target) || harness::user_preset_id(&target)) {
        return Err(bad_argument(format!("\"{target}\" is not a preset id")));
    }
    let requested = requested_overrides(input)?;
    exclusive(paths, || {
        InstructionsService::assert_current(expected, &active_item(files, paths), ACTIVE_ID)?;
        let overrides = match requested {
            Some(overrides) => overrides,
            None => harness::read_active(files, &paths.data_dir).role_overrides,
        };
        let mut targets: BTreeSet<&str> = overrides.values().map(String::as_str).collect();
        targets.insert(target.as_str());
        for preset in targets {
            ensure_usable(files, paths, preset)?;
        }
        let bytes = harness::active_selection_bytes(&target, &overrides);
        put(lane, &harness::active_file(&paths.data_dir), &bytes)?;
        put(lane, &harness::lkg_root(&paths.data_dir).join(harness::ACTIVE_FILE), &bytes)
    })
}

/// The `roleOverrides` an activation names, each role a canonical agent id and each target a preset id; `None` when the
/// request has none, so the stored ones stand. An empty object clears them.
fn requested_overrides(input: &Value) -> Result<Option<BTreeMap<String, String>>, CoreError> {
    let Some(value) = input.get("roleOverrides") else {
        return Ok(None);
    };
    let Some(object) = value.as_object() else {
        return Err(bad_argument("roleOverrides must be an object of role id to preset id".into()));
    };
    let mut overrides = BTreeMap::new();
    for (role, preset) in object {
        if !harness::validate_role_override_key(role) {
            return Err(bad_argument(format!("roleOverrides: \"{role}\" is not a role id")));
        }
        let Some(preset) = preset.as_str() else {
            return Err(bad_argument(format!("roleOverrides.{role} must be a preset id")));
        };
        if !(harness::is_shipped(preset) || harness::user_preset_id(preset)) {
            return Err(bad_argument(format!("roleOverrides.{role}: \"{preset}\" is not a preset id")));
        }
        overrides.insert(role.clone(), preset.to_owned());
    }
    Ok(Some(overrides))
}

/// `target` exists as a preset of its own files that validate: `mixdog` always, any other from its primary files and not
/// from a last-known-good copy.
fn ensure_usable(files: &dyn HarnessFiles, paths: &InstructionPaths, target: &str) -> Result<(), CoreError> {
    if target == MIXDOG {
        return Ok(());
    }
    let loaded = harness::load(files, &layout(paths), target).map_err(|failure| unusable(target, &failure))?;
    match &loaded.fallback {
        Some(failure) => Err(refused(INVARIANT, format!("preset \"{target}\" has invalid files ({}); fix them first", failure.diagnostics.join("; ")))),
        None => Ok(()),
    }
}

/// A new user preset from `cloneFrom`: its files are taken from the source as it validated, the new preset is validated
/// as it will stand, written to a staging folder of its own and published by renaming that folder.
fn clone_preset(lane: &InLane<DurabilityIo>, files: &dyn HarnessFiles, paths: &InstructionPaths, id: &str, input: &Value, op: &str) -> Result<(), CoreError> {
    if harness::is_device_name(id) {
        return Err(bad_argument(format!("\"{id}\" is a name Windows reserves")));
    }
    let source = js_string(&input["cloneFrom"]);
    if !harness::valid_preset_id(&source) {
        return Err(bad_argument(format!("\"{source}\" is not a preset id")));
    }
    let label = js_trim(&js_string(&input["label"])).to_owned();
    let label = if label.is_empty() { id.to_owned() } else { label };
    let presets_dir = harness::user_presets_dir(&paths.data_dir);
    let dir = presets_dir.join(id);
    exclusive(paths, || {
        if harness::user_preset_dir(files, &paths.data_dir, id).is_some() || mixdog_fsio::exists(lane, &dir).unwrap_or(true) {
            return Err(coded(DOMAIN, CONFLICT, format!("{CONFLICT}: preset \"{id}\" already exists")));
        }
        if archived_ids(files, paths).map_err(|error| failed(DOMAIN, error))?.contains(id) {
            return Err(coded(DOMAIN, CONFLICT, format!("{CONFLICT}: preset id \"{id}\" belongs to an archived preset")));
        }
        let loaded = harness::load(files, &layout(paths), &source).map_err(|failure| unusable(&source, &failure))?;
        if let Some(failure) = &loaded.fallback {
            return Err(refused(INVARIANT, format!("preset \"{source}\" has invalid files ({}); fix them first", failure.diagnostics.join("; "))));
        }
        let mut staged = Staged::over(files);
        let raw = match loaded.top() {
            None => json!({
                "schemaVersion": 1,
                "id": id,
                "label": label,
                "base": MIXDOG,
                "appliesTo": { "roles": ["lead"], "models": ["*"] },
                "rules": { "mode": "merge", "disabled": [] },
            }),
            Some(top) => {
                let mut raw = top.raw.clone();
                raw["id"] = json!(id);
                raw["label"] = json!(label);
                if top.shipped {
                    raw["base"] = json!(top.id);
                    if let Some(rules) = raw.get_mut("rules").and_then(Value::as_object_mut) {
                        rules.insert("disabled".into(), json!([]));
                    }
                } else {
                    let own = loaded.chain.len() - 1;
                    for block in loaded.blocks.iter().filter(|block| block.layer == Some(own)) {
                        let bytes = loaded.bodies.get(&block.id).ok_or_else(|| refused(INVARIANT, format!("preset \"{source}\": {} cannot be read", block.id)))?;
                        staged.files.insert(dir.join(RULES_DIR).join(block.dir).join(&block.name), bytes.clone());
                    }
                }
                raw
            }
        };
        staged.files.insert(dir.join(PRESET_FILE), harness::preset_bytes(&raw));
        harness::load_user(&staged, &layout(paths), id, &dir, None).map_err(|failure| invariant(&failure))?;
        let staging = reserve(lane, &presets_dir, &format!(".staging-{id}-{op}"))?;
        for (path, bytes) in &staged.files {
            let relative = path.strip_prefix(&dir).map_err(|_| failed(DOMAIN, format!("{} is outside {}", path.display(), dir.display())))?;
            put(lane, &staging.join(relative), bytes)?;
        }
        mixdog_fsio::rename(lane, &staging, &dir).map_err(|error| io_error("publishing", &dir, &error))?;
        let mut archive = Archive::new(lane, &paths.data_dir, op, "clone-harness");
        sync_lkg(lane, files, paths, id, &mut archive)?;
        archive.finish()
    })
}

/// A user preset's `label` replaced and its `appliesTo` and `rules` fields set, every other key kept. A section the
/// preset does not hold yet starts from what it inherits.
fn patch_preset(
    lane: &InLane<DurabilityIo>,
    files: &dyn HarnessFiles,
    paths: &InstructionPaths,
    id: &str,
    patch: &Map<String, Value>,
    expected: Option<&Value>,
    op: &str,
) -> Result<(), CoreError> {
    if let Some(key) = patch.keys().find(|key| !PATCHABLE.contains(&key.as_str())) {
        return Err(bad_argument(format!("preset.{key} cannot be changed here; only {} can", PATCHABLE.join(", "))));
    }
    exclusive(paths, || {
        let Some(dir) = harness::user_preset_dir(files, &paths.data_dir, id) else {
            return Err(bad_argument(format!("preset \"{id}\" does not exist")));
        };
        let active = harness::read_active(files, &paths.data_dir);
        InstructionsService::assert_current(expected, &preset_item(files, paths, &active, id, false), id)?;
        let file = dir.join(PRESET_FILE);
        let mut raw = files
            .read(&file)
            .and_then(|bytes| harness::decode_document(&bytes, PRESET_FILE).ok())
            .filter(Value::is_object)
            .ok_or_else(|| refused(INVARIANT, format!("preset \"{id}\" has no readable {PRESET_FILE}; reset it")))?;
        let inherited = harness::load(files, &layout(paths), id).ok();
        for (key, value) in patch {
            if key == "label" {
                raw["label"] = value.clone();
                continue;
            }
            let Value::Object(fields) = value else {
                return Err(bad_argument(format!("preset.{key} must be an object")));
            };
            if !raw.get(key.as_str()).is_some_and(Value::is_object) {
                raw[key.as_str()] = match inherited.as_ref().filter(|_| key == "appliesTo") {
                    Some(loaded) => {
                        let applies = loaded.applies_to();
                        json!({ "roles": applies.roles, "models": applies.models })
                    }
                    None => json!({}),
                };
            }
            if let Some(held) = raw[key.as_str()].as_object_mut() {
                for (field, field_value) in fields {
                    held.insert(field.clone(), field_value.clone());
                }
            }
        }
        let bytes = harness::preset_bytes(&raw);
        let mut staged = Staged::over(files);
        staged.files.insert(file.clone(), bytes.clone());
        let next = harness::load_user(&staged, &layout(paths), id, &dir, None).map_err(|failure| invariant(&failure))?;
        refuse_new_unknown(inherited.as_ref().map(|loaded| loaded.unknown_disabled.as_slice()).unwrap_or_default(), &next)?;
        let mut archive = Archive::new(lane, &paths.data_dir, op, "save-harness");
        archive.keep(&file)?;
        put(lane, &file, &bytes)?;
        sync_lkg(lane, files, paths, id, &mut archive)?;
        archive.finish()
    })
}

/// `resetInstructionFile` of a `rule` (the user's copy archived) or `harness` id (`active`: back to `mixdog`; a user
/// preset: its folder and last-known-good copy archived, unless it is the active one).
pub(super) fn reset(lane: &InLane<DurabilityIo>, paths: &InstructionPaths, group: &str, id: &str, expected: Option<&Value>, op: &str) -> Result<(), CoreError> {
    let files = Disk(lane);
    if group == "rule" {
        return reset_rule(lane, &files, paths, id, expected, op);
    }
    if id == ACTIVE_ID {
        let active_path = harness::active_file(&paths.data_dir);
        return exclusive(paths, || {
            InstructionsService::assert_current(expected, &active_item(&files, paths), ACTIVE_ID)?;
            if files.read(&active_path).is_none() {
                return Err(bad_argument("no harness preset is activated; mixdog already stands".into()));
            }
            let mut archive = Archive::new(lane, &paths.data_dir, op, "reset-active");
            archive.take(&active_path)?;
            archive.take(&harness::lkg_root(&paths.data_dir).join(harness::ACTIVE_FILE))?;
            archive.finish()
        });
    }
    if harness::is_shipped(id) {
        return Err(refused(READONLY, format!("preset \"{id}\" is shipped and cannot be reset")));
    }
    exclusive(paths, || {
        let Some(dir) = harness::user_preset_dir(&files, &paths.data_dir, id) else {
            return Err(bad_argument(format!("harness preset \"{id}\" does not exist")));
        };
        let active = read_active_strict(lane, &files, paths)?;
        if active.referenced_presets().contains(id) {
            let why = if active.preset_id == id { "active".to_owned() } else { "named by a role override".to_owned() };
            return Err(refused(ACTIVE, format!("preset \"{id}\" is {why}; activate another preset or clear the override first")));
        }
        InstructionsService::assert_current(expected, &preset_item(&files, paths, &active, id, false), id)?;
        let mut archive = Archive::new(lane, &paths.data_dir, op, "reset-harness");
        archive.take(&dir)?;
        if let Some(lkg) = harness::lkg_preset_dir(&files, &paths.data_dir, id) {
            archive.take(&lkg)?;
        }
        archive.finish()
    })
}

/// `active.json` for a destructive guard: a missing file is `mixdog`, but one that cannot be read or parsed refuses
/// rather than being taken for a selection it may not be.
fn read_active_strict(lane: &InLane<DurabilityIo>, files: &dyn HarnessFiles, paths: &InstructionPaths) -> Result<harness::Active, CoreError> {
    let path = harness::active_file(&paths.data_dir);
    let active = match mixdog_fsio::read(lane, &path) {
        Ok(raw) => harness::active_from(files, &paths.data_dir, raw),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => harness::no_active(),
        Err(error) => return Err(refused(INVARIANT, format!("{} cannot be read: {error}; the active preset is unknown", path.display()))),
    };
    if let Some(failure) = &active.failure {
        return Err(refused(INVARIANT, format!("{} is unreadable ({}); the active preset is unknown", path.display(), failure.diagnostics.join("; "))));
    }
    Ok(active)
}

/// The user's copy of a rule archived. It is a way back to the base, so it is not refused when the preset is invalid.
fn reset_rule(
    lane: &InLane<DurabilityIo>,
    files: &dyn HarnessFiles,
    paths: &InstructionPaths,
    rule_id: &str,
    expected: Option<&Value>,
    op: &str,
) -> Result<(), CoreError> {
    let (preset, block_id) = parse_rule_id(rule_id)?;
    if harness::is_shipped(preset) {
        return Err(refused(READONLY, format!("preset \"{preset}\" is shipped and cannot be reset")));
    }
    let Some((rule_dir, stem)) = harness::parse_block_id(block_id) else {
        return Err(bad_argument(format!("\"{block_id}\" is not a block id")));
    };
    exclusive(paths, || {
        let Some(dir) = harness::user_preset_dir(files, &paths.data_dir, preset) else {
            return Err(bad_argument(format!("preset \"{preset}\" does not exist")));
        };
        let own_rules = dir.join(RULES_DIR).join(rule_dir);
        let listed = files.names(&own_rules).map_err(|error| failed(DOMAIN, error))?.unwrap_or_default();
        let Some(name) = listed.into_iter().find(|name| harness::block_stem(name) == Some(stem)) else {
            return Err(bad_argument(format!("\"{rule_id}\" has no user override to reset")));
        };
        match rule_state(files, paths, rule_id) {
            Ok(state) => InstructionsService::assert_current(expected, &state, rule_id)?,
            Err(_) if expected.is_none() => {}
            Err(_) => return Err(coded(DOMAIN, CONFLICT, format!("{CONFLICT}: \"{rule_id}\" changed since it was loaded"))),
        }
        let target = own_rules.join(&name);
        // A preset that loads clean must still load once the copy is gone (a user-only block may be listed in rules.disabled);
        // an invalid one is the recovery case and is not refused.
        if let Ok(loaded) = harness::load(files, &layout(paths), preset)
            && loaded.fallback.is_none()
        {
            let mut staged = Staged::over(files);
            staged.hidden.insert(target.clone());
            let next = harness::load_user(&staged, &layout(paths), preset, &dir, None).map_err(|failure| invariant(&failure))?;
            refuse_new_unknown(&loaded.unknown_disabled, &next)?;
        }
        let mut archive = Archive::new(lane, &paths.data_dir, op, "reset-rule");
        archive.take(&target)?;
        sync_lkg(lane, files, paths, preset, &mut archive)?;
        archive.finish()
    })
}
