//! Harness presets: the preset file's schema, the ids of presets and rule blocks, how a preset's blocks resolve over
//! the shipped rules (`<plugin_root>/rules`), and the revisions the prompt overlay and the instructions editor share.
//!
//! Layout: shipped presets under `<plugin_root>/harness/presets/<id>/`, user presets under
//! `<data>/harness/presets/<id>/`, the active choice in `<data>/harness/active.json`, the last copies that validated
//! under `<data>/harness/lkg/`, and archived states under `<data>/harness/archive/`.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::LazyLock;

use mixdog_core_api::domain::harness_knobs;
use mixdog_core_api::domain::harness_knobs::HarnessKnobs;

use crate::config::agent_routes::agent_editor_id;
use crate::config::harness::SHARED_RULE_RENAMES;
use crate::config::harness::backup_path;
use mixdog_js::JsRegex;
use mixdog_js::js_trim;
use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;
use serde_json::Map;
use serde_json::Value;
use sha2::Digest as _;
use sha2::Sha256;

pub const MIXDOG: &str = harness_knobs::MIXDOG_PRESET;
pub const FREEDOG: &str = "freedog";
pub const SHIPPED_PRESETS: [&str; 2] = [MIXDOG, FREEDOG];
/// Ids a user preset cannot take.
pub const RESERVED_IDS: [&str; 5] = ["active", MIXDOG, FREEDOG, "archive", "lkg"];
/// The editor's id of the active choice.
pub const ACTIVE_ID: &str = "active";
pub const MIXDOG_LABEL: &str = "Mixdog 기본";
/// The rule directories a preset may provide, in the order the prompt reads them.
pub const RULE_DIRS: [&str; 3] = ["shared", "routes", "lead"];
pub const LEAD_BLOCK: &str = "lead/LEAD";
/// The Lead identity's own block (upstream `rules/lead/identity.md`).
pub const LEAD_IDENTITY_BLOCK: &str = "lead/identity";
/// Blocks `rules.disabled` may not name: the security contract and the Lead identity.
pub const PROTECTED_BLOCKS: [&str; 2] = ["shared/10-boundaries", LEAD_BLOCK];
/// The v1 keys, dotted, that are validated but take no effect yet. Every other key is live: `tools.eager`, `offload.*`,
/// `delivery.shellChars`, `compaction.idleAutoClear`, `compaction.summaryMode`, `loopGuard.repeatFailLimit`, `guards.*`
/// and `meter.*`, frozen into a pinned conversation as [`HarnessKnobs`].
pub const INERT_KEYS: [&str; 4] = ["skills", "compaction.auto", NULLABLE_INERT_KEY, "compaction.timeoutMs"];
/// The one inert key whose `null` is a value (no limit) rather than absence.
pub const NULLABLE_INERT_KEY: &str = "compaction.autoCompactTokenLimit";
/// The largest `loopGuard.repeatFailLimit`: the loop guard remembers 25 failures and a cycle of up to 5 calls must repeat
/// `limit` times within them to be caught.
pub const REPEAT_FAIL_LIMIT_MAX: u32 = 5;
/// The logical tool names an eager list may hold: the Lead's default tools less `load_tool`, which the core manages.
pub const EAGER_TOOL_NAMES: [&str; 17] = [
    "explore",
    "find",
    "glob",
    "list",
    "grep",
    "code_graph",
    "read",
    "edit",
    "apply_patch",
    "shell",
    "task",
    "agent",
    "ask_user",
    "react",
    "web_search",
    "todo",
    "Skill",
];
/// The Lead's role id.
pub const LEAD_ROLE: &str = "lead";
/// In `appliesTo.roles`: any delegated or custom role that was explicitly given the preset through a role override.
pub const ASSIGNED_ROLE: &str = "@assigned";
/// Roles of the engine itself, which no preset steers and no role override may name.
const INTERNAL_ROLES: [&str; 2] = ["maintainer", "explore"];
pub const SKILL_LISTINGS: [&str; 2] = ["trigger", "description"];
pub const METER_FIELDS: [&str; 4] = ["context", "tokens", "cache", "elapsed"];

/// The thread header key naming the preset a conversation was created with; absent means `mixdog`.
pub const HEADER_PRESET: &str = harness_knobs::HEADER_PRESET;
/// The preset's knobs frozen when the conversation was created ([`HarnessKnobs`]); never rewritten.
pub const HEADER_KNOBS: &str = harness_knobs::HEADER_KNOBS;
/// The preset's content revision when the conversation was created; never rewritten.
pub const HEADER_REVISION: &str = "harnessRevision";
/// The preset's content revision the conversation's prompt was last composed from.
pub const HEADER_APPLIED_REVISION: &str = "harnessAppliedRevision";
/// The `provider\0model` route the conversation's pinned harness was last settled for before its first turn.
pub const HEADER_APPLIED_ROUTE: &str = "harnessAppliedRoute";

pub const TOOL_MARKER_PATTERN: &str = r"^[ \t]*<!--[ \t]*tools:[ \t]*([^>]*?)[ \t]*-->[ \t]*$";
pub const LEAD_IDENTITY_PATTERN: &str = r"^- (You are Mixdog, a coding agent\.)\n";
pub const LEAD_IDENTITY_TEXT: &str = "- You are Mixdog, a coding agent.";

static TOOL_MARKER: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(TOOL_MARKER_PATTERN, ""));
static LEAD_IDENTITY: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(LEAD_IDENTITY_PATTERN, "m"));

const HARNESS_DIR: &str = "harness";
const PRESETS_DIR: &str = "presets";
const LKG_DIR: &str = "lkg";
const ARCHIVE_DIR: &str = "archive";
pub const ACTIVE_FILE: &str = "active.json";
pub const PRESET_FILE: &str = "preset.json";
pub const RULES_DIR: &str = "rules";
const LABEL_MAX_CHARS: usize = 64;
const MODEL_PATTERN_MAX_CHARS: usize = 128;
const BLOCK_STEM_MAX_CHARS: usize = 64;

/// `<data>/harness`.
pub fn harness_root(data_dir: &Path) -> PathBuf {
    data_dir.join(HARNESS_DIR)
}

/// `<data>/harness/presets`: the user presets, one folder each.
pub fn user_presets_dir(data_dir: &Path) -> PathBuf {
    harness_root(data_dir).join(PRESETS_DIR)
}

/// `<data>/harness/active.json`.
pub fn active_file(data_dir: &Path) -> PathBuf {
    harness_root(data_dir).join(ACTIVE_FILE)
}

/// `<data>/harness/lkg`: the last copy of each file that validated.
pub fn lkg_root(data_dir: &Path) -> PathBuf {
    harness_root(data_dir).join(LKG_DIR)
}

/// `<data>/harness/archive`.
pub fn archive_root(data_dir: &Path) -> PathBuf {
    harness_root(data_dir).join(ARCHIVE_DIR)
}

/// The user files one official reset or delete takes away, moved (never deleted) into
/// `<data>/harness/archive/<UTC time>-<kind>[-<n>]/files/<path below the data folder>`, with a `meta.json` listing them.
/// The folder is reserved on the first file moved; [`Self::restore`] puts every moved file back, last first.
pub struct UserFileArchive {
    data_dir: PathBuf,
    kind: String,
    folder: Option<PathBuf>,
    moved: Vec<(PathBuf, PathBuf)>,
    /// The folders made below `files/` for the moved files, given up again when every file goes back.
    made: Vec<PathBuf>,
}

#[allow(clippy::disallowed_methods, reason = "body of the durability-io lane jobs that reset or delete a user's instruction files")]
impl UserFileArchive {
    pub fn new(data_dir: &Path, kind: &str) -> Self {
        Self { data_dir: data_dir.to_owned(), kind: kind.to_owned(), folder: None, moved: Vec::new(), made: Vec::new() }
    }

    fn folder(&mut self) -> Result<PathBuf, String> {
        if let Some(folder) = &self.folder {
            return Ok(folder.clone());
        }
        let root = archive_root(&self.data_dir);
        std::fs::create_dir_all(&root).map_err(|error| format!("creating {}: {error}", root.display()))?;
        let stem = format!("{}-{}", chrono::Utc::now().format(ARCHIVE_STAMP), self.kind);
        for attempt in 0..1000_u32 {
            let candidate = root.join(if attempt == 0 { stem.clone() } else { format!("{stem}-{attempt}") });
            match std::fs::create_dir(&candidate) {
                Ok(()) => {
                    self.folder = Some(candidate.clone());
                    return Ok(candidate);
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(format!("creating {}: {error}", candidate.display())),
            }
        }
        Err(format!("no free archive folder for {stem} in {}", root.display()))
    }

    /// Moves the file `from`, archived as the user file `original` it stands for (its path below the data folder), when it
    /// exists. A folder where the file should be is refused and nothing moves. Whether a file moved.
    pub fn take_as(&mut self, from: &Path, original: &Path) -> Result<bool, String> {
        let meta = match std::fs::symlink_metadata(from) {
            Ok(meta) => meta,
            Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return Ok(false),
            Err(error) => return Err(format!("reading {}: {error}", from.display())),
        };
        if meta.is_dir() {
            return Err(format!("{} is a folder, not a file", from.display()));
        }
        let relative = original.strip_prefix(&self.data_dir).map_err(|_| format!("{} is outside the data folder", original.display()))?.to_owned();
        let target = self.folder()?.join("files").join(&relative);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| format!("creating {}: {error}", parent.display()))?;
            self.made.push(parent.to_owned());
        }
        std::fs::rename(from, &target).map_err(|error| format!("archiving {}: {error}", from.display()))?;
        self.moved.push((from.to_owned(), target));
        Ok(true)
    }

    /// [`Self::take_as`] of the file at `path` itself.
    pub fn take(&mut self, path: &Path) -> Result<bool, String> {
        self.take_as(path, path)
    }

    /// The `.bak` beside `path`, then `path`: a backup that cannot move leaves the file in place, and a file that cannot
    /// move puts its backup back. Whether `path` moved.
    pub fn take_with_backup(&mut self, path: &Path) -> Result<bool, String> {
        let backup = self.take(&backup_path(path))?;
        match self.take(path) {
            Ok(moved) => Ok(moved),
            Err(error) => {
                if backup
                    && let Some((original, target)) = self.moved.pop()
                    && let Err(back) = std::fs::rename(&target, &original)
                {
                    self.moved.push((original, target));
                    return Err(format!("{error}; its backup stays archived ({back})"));
                }
                Err(error)
            }
        }
    }

    /// Whether any file was moved.
    pub fn is_empty(&self) -> bool {
        self.moved.is_empty()
    }

    /// Puts every moved file back where it was, last first. A file that cannot go back stays archived (and listed); the
    /// first such failure is the error.
    pub fn restore(&mut self) -> Result<(), String> {
        let mut first = None;
        let mut kept = Vec::new();
        while let Some((path, target)) = self.moved.pop() {
            if std::fs::symlink_metadata(&path).is_ok() {
                // Something written there since stays: the archived copy is not put over it.
                first.get_or_insert_with(|| format!("restoring {}: a file is there now; the archived copy stays at {}", path.display(), target.display()));
                kept.push((path, target));
                continue;
            }
            if let Err(error) = std::fs::rename(&target, &path) {
                first.get_or_insert_with(|| format!("restoring {} from {}: {error}", path.display(), target.display()));
                kept.push((path, target));
            }
        }
        kept.reverse();
        self.moved = kept;
        first.map_or(Ok(()), Err)
    }

    /// Writes `meta.json` beside the moved files; a folder left with nothing in it (every file restored) is given up, its
    /// emptied subfolders with it.
    pub fn finish(self) -> Result<(), String> {
        let Some(folder) = &self.folder else { return Ok(()) };
        if self.moved.is_empty() {
            for made in &self.made {
                for dir in made.ancestors().take_while(|dir| dir.starts_with(folder)) {
                    if std::fs::remove_dir(dir).is_err() {
                        break;
                    }
                }
            }
            let _ = std::fs::remove_dir(folder.join("files"));
            let _ = std::fs::remove_dir(folder);
            return Ok(());
        }
        let entries: Vec<Value> = self
            .moved
            .iter()
            .filter_map(|(_, target)| target.strip_prefix(folder.join("files")).ok())
            .map(|relative| serde_json::json!({ "path": relative.to_string_lossy().replace('\\', "/"), "action": "moved" }))
            .collect();
        let meta = serde_json::json!({ "kind": self.kind, "at": chrono::Utc::now().to_rfc3339(), "relativeTo": "data", "entries": entries });
        std::fs::write(folder.join("meta.json"), preset_bytes(&meta)).map_err(|error| format!("writing {}: {error}", folder.display()))
    }
}

/// The user file `path` and its `.bak` moved into one archive folder of `kind` ([`UserFileArchive`]), both or neither.
/// Whether `path` moved.
pub fn archive_with_backup(data_dir: &Path, path: &Path, kind: &str) -> Result<bool, String> {
    let mut archive = UserFileArchive::new(data_dir, kind);
    let moved = archive.take_with_backup(path);
    // The listing is a record: the files are archived without it.
    let _ = archive.finish();
    moved
}

/// `<plugin_root>/harness/presets`: the shipped presets.
pub fn shipped_presets_dir(plugin_root: &Path) -> PathBuf {
    plugin_root.join(HARNESS_DIR).join(PRESETS_DIR)
}

/// `^[a-z0-9][a-z0-9-]{0,31}$`.
pub fn valid_preset_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// An id a user preset may take.
pub fn user_preset_id(id: &str) -> bool {
    valid_preset_id(id) && !RESERVED_IDS.contains(&id)
}

/// Whether Windows reads `name`, with or without an extension, as a device and not a file.
pub fn is_device_name(name: &str) -> bool {
    let head = name.split('.').next().unwrap_or(name).to_ascii_lowercase();
    let numbered = |stem: &str| head.strip_prefix(stem).is_some_and(|rest| matches!(rest.as_bytes(), [b'1'..=b'9']));
    matches!(head.as_str(), "con" | "prn" | "aux" | "nul") || numbered("com") || numbered("lpt")
}

pub fn is_shipped(id: &str) -> bool {
    SHIPPED_PRESETS.contains(&id)
}

/// A rule file's name without `.md`: a letter or digit, then letters, digits, `-`, `_` or `.`, no `..`.
pub fn valid_block_stem(stem: &str) -> bool {
    let bytes = stem.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= BLOCK_STEM_MAX_CHARS
        && bytes[0].is_ascii_alphanumeric()
        && !stem.contains("..")
        && !stem.ends_with('.')
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// `<dir>/<stem>` split, the directory one of [`RULE_DIRS`].
pub fn parse_block_id(id: &str) -> Option<(&'static str, &str)> {
    let (dir, stem) = id.split_once('/')?;
    let dir = RULE_DIRS.iter().copied().find(|known| *known == dir)?;
    valid_block_stem(stem).then_some((dir, stem))
}

/// The stem of a rule file name `<stem>.md` whose stem is valid.
pub fn block_stem(name: &str) -> Option<&str> {
    name.strip_suffix(".md").filter(|stem| valid_block_stem(stem))
}

fn hex24(digest: &[u8]) -> String {
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..24].to_owned()
}

/// The first 24 hex digits of the sha256 of `parts` joined with NUL.
pub fn revision(parts: &[&str]) -> String {
    hex24(&Sha256::digest(parts.join("\0").as_bytes()))
}

/// The revision a rule's editor state is checked against.
pub fn rule_revision(preset: &str, block: &str, source: &str, disabled: bool, problem: &str, body: &str) -> String {
    revision(&["rule", preset, block, source, if disabled { "1" } else { "0" }, problem, body])
}

/// The revision of a preset file's state: what `expectedRevision` of a harness write is checked against.
pub fn preset_revision(id: &str, raw: Option<&[u8]>, problem: &str) -> String {
    let text = raw.map(String::from_utf8_lossy).unwrap_or_default();
    revision(&["harness", id, if raw.is_some() { "present" } else { "absent" }, &*text, problem])
}

/// The revision of the active choice's file state.
pub fn active_revision(raw: Option<&[u8]>, problem: &str) -> String {
    let text = raw.map(String::from_utf8_lossy).unwrap_or_default();
    revision(&["active", if raw.is_some() { "present" } else { "absent" }, &*text, problem])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RulesMode {
    /// A directory the preset provides replaces the shipped one; the others are the shipped ones.
    Replace,
    /// The preset's files join the shipped ones, a same-named file taking the shipped one's place.
    #[default]
    Merge,
}

impl RulesMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Replace => "replace",
            Self::Merge => "merge",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppliesTo {
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub models: Vec<String>,
}

impl Default for AppliesTo {
    fn default() -> Self {
        Self { roles: vec!["lead".to_owned()], models: vec!["*".to_owned()] }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RulesSection {
    /// A shipped preset's own; a user preset inherits its base's and may only restate it.
    #[serde(default, deserialize_with = "present")]
    pub mode: Option<RulesMode>,
    #[serde(default)]
    pub disabled: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolsSection {
    #[serde(default, deserialize_with = "present")]
    pub eager: Option<EagerTools>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EagerTools {
    #[serde(default, deserialize_with = "present")]
    pub native: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub bridge: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillsSection {
    pub listing: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OffloadSection {
    #[serde(default, deserialize_with = "present")]
    pub default_chars: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    pub grep_chars: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    pub shell_chars: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    pub preview_chars: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliverySection {
    #[serde(default, deserialize_with = "present")]
    pub shell_chars: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SummaryMode {
    Smart,
    Maintainer,
    #[serde(rename = "self")]
    OwnModel,
}

impl SummaryMode {
    /// The name as the preset writes it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Smart => "smart",
            Self::Maintainer => "maintainer",
            Self::OwnModel => "self",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompactionSection {
    #[serde(default, deserialize_with = "present")]
    pub auto: Option<bool>,
    /// `null` (no limit) is distinct from absent.
    #[serde(default, deserialize_with = "nullable")]
    pub auto_compact_token_limit: Option<Option<u64>>,
    #[serde(default, deserialize_with = "present")]
    pub idle_auto_clear: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub summary_mode: Option<SummaryMode>,
    #[serde(default, deserialize_with = "present")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoopGuardSection {
    #[serde(default, deserialize_with = "present")]
    pub repeat_fail_limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardsSection {
    #[serde(default, deserialize_with = "present")]
    pub todo_nudges: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub shell_file_read_note: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeterSection {
    #[serde(default, deserialize_with = "present")]
    pub enabled: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub fields: Option<Vec<String>>,
}

fn nullable<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Option<u64>>, D::Error> {
    Option::<u64>::deserialize(deserializer).map(Some)
}

/// An optional key that is written must hold a value: `null` is refused as a wrong type, and only absence is `None`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(deserializer: D) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

/// A `preset.json`, schema v1.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preset {
    pub schema_version: u32,
    pub id: String,
    pub label: String,
    pub base: String,
    #[serde(default, deserialize_with = "present")]
    pub applies_to: Option<AppliesTo>,
    #[serde(default, deserialize_with = "present")]
    pub rules: Option<RulesSection>,
    #[serde(default, deserialize_with = "present")]
    pub tools: Option<ToolsSection>,
    #[serde(default, deserialize_with = "present")]
    pub skills: Option<SkillsSection>,
    #[serde(default, deserialize_with = "present")]
    pub offload: Option<OffloadSection>,
    #[serde(default, deserialize_with = "present")]
    pub delivery: Option<DeliverySection>,
    #[serde(default, deserialize_with = "present")]
    pub compaction: Option<CompactionSection>,
    #[serde(default, deserialize_with = "present")]
    pub loop_guard: Option<LoopGuardSection>,
    #[serde(default, deserialize_with = "present")]
    pub guards: Option<GuardsSection>,
    #[serde(default, deserialize_with = "present")]
    pub meter: Option<MeterSection>,
}

/// Why a preset (or the active choice) cannot be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    /// `missing` or `invalid`.
    pub problem: &'static str,
    pub diagnostics: Vec<String>,
}

impl Failure {
    fn missing(message: String) -> Self {
        Self { problem: "missing", diagnostics: vec![message] }
    }

    fn invalid(diagnostics: Vec<String>) -> Self {
        Self { problem: "invalid", diagnostics }
    }
}

fn names_once(list: &[String], what: &str, diagnostics: &mut Vec<String>) {
    let mut seen = BTreeSet::new();
    for name in list {
        if !seen.insert(name.as_str()) {
            diagnostics.push(format!("{what}: \"{name}\" is listed twice"));
        }
    }
}

fn known_names(list: &[String], allowed: &[&str], what: &str, diagnostics: &mut Vec<String>) {
    for name in list {
        if !allowed.contains(&name.as_str()) {
            diagnostics.push(format!("{what}: unknown name \"{name}\""));
        }
    }
    names_once(list, what, diagnostics);
}

/// The checks of a preset beyond its shape; empty when it is valid. `dir_id` is the folder it is read from.
pub fn validate_preset(preset: &Preset, dir_id: &str) -> Vec<String> {
    let mut diagnostics = Vec::new();
    if preset.schema_version != 1 {
        diagnostics.push(format!("schemaVersion must be 1, not {}", preset.schema_version));
    }
    if preset.id != dir_id {
        diagnostics.push(format!("id \"{}\" must equal its folder \"{dir_id}\"", preset.id));
    }
    let label = js_trim(&preset.label);
    if label.is_empty() {
        diagnostics.push("label must not be empty".to_owned());
    } else if label.chars().count() > LABEL_MAX_CHARS {
        diagnostics.push(format!("label is longer than {LABEL_MAX_CHARS} characters"));
    } else if label.chars().any(char::is_control) {
        diagnostics.push("label must be one line of text".to_owned());
    }
    let base_ok = if dir_id == FREEDOG { preset.base == MIXDOG } else { is_shipped(&preset.base) };
    if !base_ok {
        diagnostics.push(format!("base \"{}\" must be one of {}", preset.base, if dir_id == FREEDOG { MIXDOG } else { "mixdog, freedog" }));
    }
    if let Some(applies) = &preset.applies_to {
        for role in &applies.roles {
            if role != ASSIGNED_ROLE && !validate_role_override_key(role) {
                diagnostics.push(format!("appliesTo.roles: unknown name \"{role}\""));
            }
        }
        names_once(&applies.roles, "appliesTo.roles", &mut diagnostics);
        for model in &applies.models {
            if model.is_empty() || model.chars().count() > MODEL_PATTERN_MAX_CHARS || model.chars().any(|c| c.is_whitespace() || c.is_control()) {
                diagnostics.push(format!("appliesTo.models: \"{model}\" is not a model pattern"));
            }
        }
        names_once(&applies.models, "appliesTo.models", &mut diagnostics);
    }
    if let Some(rules) = &preset.rules {
        for id in &rules.disabled {
            if parse_block_id(id).is_none() {
                diagnostics.push(format!("rules.disabled: \"{id}\" is not a block id (<shared|routes|lead>/<file name without .md>)"));
            } else if PROTECTED_BLOCKS.contains(&id.as_str()) {
                diagnostics.push(format!("rules.disabled: \"{id}\" cannot be disabled"));
            }
        }
        names_once(&rules.disabled, "rules.disabled", &mut diagnostics);
    }
    if let Some(eager) = preset.tools.as_ref().and_then(|tools| tools.eager.as_ref()) {
        for (list, what) in [(&eager.native, "tools.eager.native"), (&eager.bridge, "tools.eager.bridge")] {
            if let Some(list) = list {
                known_names(list, &EAGER_TOOL_NAMES, what, &mut diagnostics);
            }
        }
    }
    if let Some(skills) = &preset.skills
        && !SKILL_LISTINGS.contains(&skills.listing.as_str())
    {
        diagnostics.push(format!("skills.listing must be one of {}", SKILL_LISTINGS.join(", ")));
    }
    if let Some(offload) = &preset.offload {
        for (value, what) in [
            (offload.default_chars, "offload.defaultChars"),
            (offload.grep_chars, "offload.grepChars"),
            (offload.shell_chars, "offload.shellChars"),
            (offload.preview_chars, "offload.previewChars"),
        ] {
            if value == Some(0) {
                diagnostics.push(format!("{what} must be a positive whole number"));
            }
        }
    }
    if preset.delivery.as_ref().and_then(|delivery| delivery.shell_chars) == Some(0) {
        diagnostics.push("delivery.shellChars must be a positive whole number".to_owned());
    }
    if let Some(compaction) = &preset.compaction {
        if compaction.auto_compact_token_limit == Some(Some(0)) {
            diagnostics.push("compaction.autoCompactTokenLimit must be null or a positive whole number".to_owned());
        }
        if compaction.timeout_ms == Some(0) {
            diagnostics.push("compaction.timeoutMs must be a positive whole number".to_owned());
        }
    }
    if preset.loop_guard.as_ref().and_then(|guard| guard.repeat_fail_limit).is_some_and(|limit| !(1..=REPEAT_FAIL_LIMIT_MAX).contains(&limit)) {
        diagnostics.push(format!(
            "loopGuard.repeatFailLimit must be a whole number from 1 to {REPEAT_FAIL_LIMIT_MAX}: a larger one lets a repeated 5-call failure cycle outgrow the 25 failures the loop guard remembers"
        ));
    }
    if let Some(fields) = preset.meter.as_ref().and_then(|meter| meter.fields.as_ref()) {
        if fields.is_empty() {
            diagnostics.push("meter.fields must name at least one field".to_owned());
        }
        known_names(fields, &METER_FIELDS, "meter.fields", &mut diagnostics);
    }
    diagnostics
}

/// A JSON document's bytes parsed, a leading byte-order mark ignored.
pub fn decode_document(bytes: &[u8], what: &str) -> Result<Value, Vec<String>> {
    let text = std::str::from_utf8(bytes).map_err(|_| vec![format!("{what} is not UTF-8 text")])?;
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text)).map_err(|error| vec![format!("{what}: {error}")])
}

/// A preset document checked against the schema and [`validate_preset`].
pub fn preset_from_value(value: &Value, dir_id: &str) -> Result<Preset, Vec<String>> {
    let preset: Preset = serde_json::from_value(value.clone()).map_err(|error| vec![format!("{PRESET_FILE}: {error}")])?;
    let diagnostics = validate_preset(&preset, dir_id);
    if diagnostics.is_empty() { Ok(preset) } else { Err(diagnostics) }
}

/// The bytes of a `preset.json` parsed and validated, with the document as written.
pub fn parse_preset(bytes: &[u8], dir_id: &str) -> Result<(Preset, Value), Vec<String>> {
    let value = decode_document(bytes, PRESET_FILE)?;
    let preset = preset_from_value(&value, dir_id)?;
    Ok((preset, value))
}

/// The bytes a preset document is written as.
pub fn preset_bytes(value: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec_pretty(value).unwrap_or_default();
    bytes.push(b'\n');
    bytes
}

/// The keys of [`INERT_KEYS`] the document sets. A `null` counts only for [`NULLABLE_INERT_KEY`], where it means no limit.
pub fn inert_keys(value: &Value) -> Vec<&'static str> {
    INERT_KEYS
        .iter()
        .copied()
        .filter(|key| key.split('.').try_fold(value, |node, part| node.get(part)).is_some_and(|set| !set.is_null() || *key == NULLABLE_INERT_KEY))
        .collect()
}

/// The tools a `<!-- tools: … -->` line names, as written; `None` for any other line.
pub fn marker_tools(line: &str) -> Option<Vec<String>> {
    let caps = TOOL_MARKER.captures(line)?;
    Some(caps.get(1).unwrap_or_default().split(',').map(|name| js_trim(name).to_owned()).filter(|name| !name.is_empty()).collect())
}

/// The tools the markers of `body` name, each once, in order.
pub fn marked_tools(body: &str) -> Vec<String> {
    let mut tools: Vec<String> = Vec::new();
    for line in body.split('\n') {
        for tool in marker_tools(line.strip_suffix('\r').unwrap_or(line)).unwrap_or_default() {
            if !tools.contains(&tool) {
                tools.push(tool);
            }
        }
    }
    tools
}

/// Why `body` cannot serve as block `block_id`; empty when it can. Whether the Lead identity survives is a property of the
/// whole composition ([`resolve`]): it may live in [`LEAD_IDENTITY_BLOCK`] or in [`LEAD_BLOCK`].
pub fn rule_body_problems(block_id: &str, body: &str) -> Vec<String> {
    let mut problems = Vec::new();
    let trimmed = js_trim(body);
    if trimmed.is_empty() {
        problems.push(format!("{block_id} is empty"));
        return problems;
    }
    if body.contains('\0') {
        problems.push(format!("{block_id} is not plain text"));
        return problems;
    }
    for (index, line) in body.split('\n').enumerate() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let opened = js_trim(line).starts_with("<!--") && line.to_lowercase().contains("tools");
        if opened && marker_tools(line).is_none() {
            problems.push(format!("{block_id} line {}: a tool marker must read `<!-- tools: name, … -->` on one line", index + 1));
        }
    }
    problems
}

/// The Lead identity sentence a Freedog-contract `lead/LEAD` body carries on its `- You are Mixdog, a coding agent.` line
/// (followed by more text), without the bullet; `None` when it carries none.
pub fn lead_identity_line(body: &str) -> Option<String> {
    let text = js_trim(body).replace("\r\n", "\n");
    LEAD_IDENTITY.captures(&text).and_then(|caps| caps.get(1)).map(str::to_owned)
}

/// `body` without its first Lead identity line, which the identity slot carries instead; `body` itself when it has none. It
/// is read as [`lead_identity_line`] reads it: trimmed, with LF line ends.
pub fn without_lead_identity(body: &str) -> String {
    let text = js_trim(body).replace("\r\n", "\n");
    match LEAD_IDENTITY.find(&text) {
        Some(range) => format!("{}{}", &text[..range.start], &text[range.end..]),
        None => body.to_owned(),
    }
}

/// What the harness reads from the disk: the prompt overlay answers it from the composition's files, the editor
/// from the disk on its lane.
pub trait HarnessFiles {
    /// The file's bytes; `None` when it cannot be read.
    fn read(&self, path: &Path) -> Option<Vec<u8>>;
    /// The entry names of `dir`: `Ok(None)` when there is no such directory, an error when it is there but cannot be
    /// listed, so that a folder read in part is never taken for a whole one.
    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String>;
    /// The entry names of `dir` that may be folders, as [`Self::names`]; entries known to be plain files are left out.
    fn dirs(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        self.names(dir)
    }
}

/// `base` as it would read after a write: `files` written, `hidden` moved away. A change is resolved over it and
/// validated before anything reaches the disk.
pub struct Staged<'a> {
    pub base: &'a dyn HarnessFiles,
    pub files: BTreeMap<PathBuf, Vec<u8>>,
    pub hidden: BTreeSet<PathBuf>,
}

impl<'a> Staged<'a> {
    pub fn over(base: &'a dyn HarnessFiles) -> Self {
        Self { base, files: BTreeMap::new(), hidden: BTreeSet::new() }
    }

    fn hides(&self, path: &Path) -> bool {
        self.hidden.iter().any(|hidden| path.starts_with(hidden))
    }
}

impl HarnessFiles for Staged<'_> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        if let Some(bytes) = self.files.get(path) {
            return Some(bytes.clone());
        }
        if self.hides(path) { None } else { self.base.read(path) }
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        let listed = if self.hides(dir) { None } else { self.base.names(dir)? };
        let mut found = listed.is_some();
        let mut names: Vec<String> = listed.unwrap_or_default().into_iter().filter(|name| !self.hides(&dir.join(name))).collect();
        for path in self.files.keys() {
            if let Some(first) = path.strip_prefix(dir).ok().and_then(|rest| rest.components().next()) {
                found = true;
                let name = first.as_os_str().to_string_lossy().into_owned();
                if !names.contains(&name) {
                    names.push(name);
                }
            }
        }
        Ok(found.then_some(names))
    }
}

/// Where the shipped rules and presets and the data folder are.
#[derive(Debug, Clone, Copy)]
pub struct Layout<'a> {
    /// `<plugin_root>/rules`.
    pub upstream_rules: &'a Path,
    /// `<plugin_root>/harness/presets`.
    pub shipped_presets: &'a Path,
    pub data_dir: &'a Path,
}

/// One preset of a chain: its folder, its document, and the rule files it holds per directory (sorted).
#[derive(Debug, Clone)]
pub struct Layer {
    pub id: String,
    pub dir: PathBuf,
    pub shipped: bool,
    pub preset: Preset,
    pub raw: Value,
    /// The `preset.json` bytes the document was read from.
    pub bytes: Vec<u8>,
    pub files: BTreeMap<&'static str, Vec<String>>,
}

impl Layer {
    pub fn rule_path(&self, dir: &str, name: &str) -> PathBuf {
        self.dir.join(RULES_DIR).join(dir).join(name)
    }
}

/// A rule block of a resolved preset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Block {
    /// `<dir>/<stem>`.
    pub id: String,
    pub dir: &'static str,
    /// `<stem>.md`.
    pub name: String,
    /// The file it is read from.
    pub path: PathBuf,
    /// The chain layer it comes from; `None` for the shipped rules.
    pub layer: Option<usize>,
    pub disabled: bool,
}

/// A preset resolved over the shipped rules.
#[derive(Debug, Clone)]
pub struct Loaded {
    pub id: String,
    /// Base first, the preset itself last; empty for `mixdog`.
    pub chain: Vec<Layer>,
    /// `None` for `mixdog`, which lays nothing over the shipped rules.
    pub mode: Option<RulesMode>,
    pub disabled: BTreeSet<String>,
    /// Every block, disabled ones included, by directory then name.
    pub blocks: Vec<Block>,
    /// `<plugin_root>/rules`.
    pub upstream_rules: PathBuf,
    /// The shipped rule files per directory, `None` where the directory cannot be listed.
    pub upstream: BTreeMap<&'static str, Option<Vec<String>>>,
    /// The directories whose shipped rules take part (not replaced by the base).
    pub upstream_dirs: BTreeSet<&'static str>,
    /// The bodies of the enabled blocks and of every block a preset holds, all validated.
    pub bodies: BTreeMap<String, Vec<u8>>,
    pub content_revision: String,
    /// Set when the preset was read from its last-known-good copy: why its own files could not serve.
    pub fallback: Option<Failure>,
    /// The ids in `rules.disabled` that name no block of the composition: a rule an update took away stays off if it returns.
    pub unknown_disabled: Vec<String>,
}

impl Loaded {
    pub fn mode_name(&self) -> &'static str {
        self.mode.map_or("none", RulesMode::as_str)
    }

    pub fn top(&self) -> Option<&Layer> {
        self.chain.last()
    }

    /// The `appliesTo` of the nearest layer that sets one.
    pub fn applies_to(&self) -> AppliesTo {
        self.chain.iter().rev().find_map(|layer| layer.preset.applies_to.clone()).unwrap_or_default()
    }

    /// The runtime knobs: each field from the nearest layer that sets it (a user preset over its `freedog` base),
    /// `None` where no layer does. `mixdog` has no layers and so no knobs.
    pub fn knobs(&self) -> HarnessKnobs {
        let eager = |preset: &Preset| preset.tools.as_ref().and_then(|tools| tools.eager.as_ref()).cloned();
        HarnessKnobs {
            eager_native: self.nearest(|preset| eager(preset).and_then(|eager| eager.native)),
            eager_bridge: self.nearest(|preset| eager(preset).and_then(|eager| eager.bridge)),
            offload_default_chars: self.nearest(|preset| preset.offload.as_ref().and_then(|offload| offload.default_chars)),
            offload_grep_chars: self.nearest(|preset| preset.offload.as_ref().and_then(|offload| offload.grep_chars)),
            offload_shell_chars: self.nearest(|preset| preset.offload.as_ref().and_then(|offload| offload.shell_chars)),
            offload_preview_chars: self.nearest(|preset| preset.offload.as_ref().and_then(|offload| offload.preview_chars)),
            delivery_shell_chars: self.nearest(|preset| preset.delivery.as_ref().and_then(|delivery| delivery.shell_chars)),
            idle_auto_clear: self.nearest(|preset| preset.compaction.as_ref().and_then(|compaction| compaction.idle_auto_clear)),
            summary_mode: self.nearest(|preset| preset.compaction.as_ref().and_then(|compaction| compaction.summary_mode)).map(|mode| mode.as_str().to_owned()),
            repeat_fail_limit: self.nearest(|preset| preset.loop_guard.as_ref().and_then(|guard| guard.repeat_fail_limit)),
            todo_nudges: self.nearest(|preset| preset.guards.as_ref().and_then(|guards| guards.todo_nudges)),
            shell_file_read_note: self.nearest(|preset| preset.guards.as_ref().and_then(|guards| guards.shell_file_read_note)),
            meter_enabled: self.nearest(|preset| preset.meter.as_ref().and_then(|meter| meter.enabled)),
            meter_fields: self.nearest(|preset| preset.meter.as_ref().and_then(|meter| meter.fields.clone())),
            freedog_wording: self.chain.iter().any(|layer| layer.shipped && layer.id == FREEDOG).then_some(true),
        }
    }

    fn nearest<T>(&self, pick: impl Fn(&Preset) -> Option<T>) -> Option<T> {
        self.chain.iter().rev().find_map(|layer| pick(&layer.preset))
    }

    pub fn block(&self, id: &str) -> Option<&Block> {
        self.blocks.iter().find(|block| block.id == id)
    }

    /// The enabled blocks of `dir`, in reading order.
    pub fn enabled(&self, dir: &str) -> impl Iterator<Item = &Block> {
        self.blocks.iter().filter(move |block| block.dir == dir && !block.disabled)
    }

    /// The Lead identity laid into its own slot: when the enabled [`LEAD_BLOCK`] carries the Freedog-contract identity line,
    /// that block's text without the line, with the sentence [`LEAD_IDENTITY_BLOCK`] is to carry when no enabled block of
    /// that id does (`None` when one does, which then carries it alone). `None` when the Lead block carries no such line.
    pub fn lead_identity_split(&self) -> Option<(Option<String>, String)> {
        let enabled = |id: &str| self.block(id).filter(|block| !block.disabled).and_then(|block| self.bodies.get(&block.id));
        let lead = String::from_utf8_lossy(enabled(LEAD_BLOCK)?).into_owned();
        let identity = lead_identity_line(&lead)?;
        let carried = enabled(LEAD_IDENTITY_BLOCK).is_some_and(|body| !js_trim(&String::from_utf8_lossy(body)).is_empty());
        Some(((!carried).then_some(identity), without_lead_identity(&lead)))
    }

    /// The file a block's text falls back to when the layer it comes from drops it: the next layer down that holds
    /// the same name, else the shipped rule of that name.
    pub fn below(&self, block: &Block) -> Option<PathBuf> {
        let layer = block.layer?;
        for lower in (0..layer).rev() {
            if self.chain[lower].files.get(block.dir).is_some_and(|names| names.contains(&block.name)) {
                return Some(self.chain[lower].rule_path(block.dir, &block.name));
            }
        }
        let shipped = self.upstream_dirs.contains(block.dir)
            && self.upstream.get(block.dir).and_then(Option::as_ref).is_some_and(|names| names.contains(&block.name));
        shipped.then(|| self.upstream_rules.join(block.dir).join(&block.name))
    }
}

fn utf16_sorted(mut names: Vec<String>) -> Vec<String> {
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

fn stem_of(name: &str) -> &str {
    name.strip_suffix(".md").unwrap_or(name)
}

fn markdown(names: Vec<String>) -> Vec<String> {
    utf16_sorted(names.into_iter().filter(|name| name.ends_with(".md")).collect())
}

/// A preset folder's document and rule files. `raw` stands in for its `preset.json` when given.
pub fn read_layer(files: &dyn HarnessFiles, dir: &Path, id: &str, shipped: bool, raw: Option<&Value>) -> Result<Layer, Failure> {
    let (preset, raw, bytes) = match raw {
        Some(value) => (preset_from_value(value, id).map_err(Failure::invalid)?, value.clone(), preset_bytes(value)),
        None => {
            let bytes = files.read(&dir.join(PRESET_FILE)).ok_or_else(|| Failure::missing(format!("{id}: {PRESET_FILE} is missing")))?;
            let (preset, raw) = parse_preset(&bytes, id).map_err(Failure::invalid)?;
            (preset, raw, bytes)
        }
    };
    let rules = dir.join(RULES_DIR);
    let mut rule_files = BTreeMap::new();
    for rule_dir in RULE_DIRS {
        let names = files.names(&rules.join(rule_dir)).map_err(|error| Failure::invalid(vec![format!("{id}: {error}")]))?.unwrap_or_default();
        rule_files.insert(rule_dir, utf16_sorted(names.into_iter().filter(|name| block_stem(name).is_some()).collect()));
    }
    Ok(Layer { id: id.to_owned(), dir: dir.to_owned(), shipped, preset, raw, bytes, files: rule_files })
}

fn listed(files: &dyn HarnessFiles, parent: &Path, name: &str) -> bool {
    files.names(parent).ok().flatten().is_some_and(|names| names.iter().any(|listed| listed == name))
}

/// The shipped `freedog` preset's layer.
pub fn shipped_layer(files: &dyn HarnessFiles, layout: &Layout) -> Result<Layer, Failure> {
    if !listed(files, layout.shipped_presets, FREEDOG) {
        return Err(Failure::missing(format!("the shipped preset {FREEDOG} is not installed at {}", layout.shipped_presets.display())));
    }
    read_layer(files, &layout.shipped_presets.join(FREEDOG), FREEDOG, true, None)
}

/// The folder of user preset `id` when the presets folder lists it.
pub fn user_preset_dir(files: &dyn HarnessFiles, data_dir: &Path, id: &str) -> Option<PathBuf> {
    let parent = user_presets_dir(data_dir);
    (user_preset_id(id) && listed(files, &parent, id)).then(|| parent.join(id))
}

/// The last-known-good folder of user preset `id` when the copy exists.
pub fn lkg_preset_dir(files: &dyn HarnessFiles, data_dir: &Path, id: &str) -> Option<PathBuf> {
    let parent = lkg_root(data_dir);
    (user_preset_id(id) && listed(files, &parent, id)).then(|| parent.join(id))
}

/// The user presets the presets folder lists, sorted.
pub fn user_preset_ids(files: &dyn HarnessFiles, data_dir: &Path) -> Vec<String> {
    let mut ids: Vec<String> = files.names(&user_presets_dir(data_dir)).ok().flatten().unwrap_or_default().into_iter().filter(|id| user_preset_id(id)).collect();
    ids.sort();
    ids
}

/// Resolves preset `id`: `mixdog` is the shipped rules; `freedog` its shipped folder over them; a user preset its own
/// folder over its base, falling back to its last-known-good copy when its own files cannot serve.
pub fn load(files: &dyn HarnessFiles, layout: &Layout, id: &str) -> Result<Loaded, Failure> {
    if !valid_preset_id(id) {
        return Err(Failure::invalid(vec![format!("\"{id}\" is not a preset id")]));
    }
    if id == MIXDOG {
        return resolve(files, layout, MIXDOG, Vec::new());
    }
    if id == FREEDOG {
        return resolve(files, layout, FREEDOG, vec![shipped_layer(files, layout)?]);
    }
    if !user_preset_id(id) {
        return Err(Failure::invalid(vec![format!("\"{id}\" is not a preset id")]));
    }
    let Some(dir) = user_preset_dir(files, layout.data_dir, id) else {
        return Err(Failure::missing(format!("preset {id} does not exist")));
    };
    match load_user(files, layout, id, &dir, None) {
        Ok(loaded) => Ok(loaded),
        Err(primary) => match lkg_preset_dir(files, layout.data_dir, id).map(|lkg| load_user(files, layout, id, &lkg, None)) {
            Some(Ok(mut loaded)) => {
                loaded.fallback = Some(primary);
                Ok(loaded)
            }
            _ => Err(primary),
        },
    }
}

/// How the name of an archive folder starts: the time of its operation, UTC.
pub const ARCHIVE_STAMP: &str = "%Y%m%dT%H%M%S%3fZ";
/// Preset ids moved whole by an import archive, written before commit so a missing `meta.json` never masks them.
pub const ARCHIVE_MOVED_FILE: &str = "presets-moved.json";

/// A state of a user preset under the archive: whole, or a single replaced file ([`archived_whole`]).
pub struct ArchivedPreset {
    pub id: String,
    /// The operation's folder.
    pub folder: PathBuf,
    /// Where the operation kept the harness files: `<base>/presets/<id>`.
    pub base: PathBuf,
}

/// The states of user presets under the archive, newest first.
pub fn archived_presets(files: &dyn HarnessFiles, data_dir: &Path) -> Result<Vec<ArchivedPreset>, String> {
    let root = archive_root(data_dir);
    let mut folders = files.dirs(&root)?.unwrap_or_default();
    folders.sort();
    let mut found = Vec::new();
    for folder in folders.into_iter().rev().map(|name| root.join(name)) {
        let Some(top) = files.dirs(&folder)? else { continue };
        let mut bases = Vec::new();
        if top.iter().any(|name| name == "files") {
            let import_base = folder.join("files").join(HARNESS_DIR);
            if files.dirs(&import_base)?.is_some_and(|names| names.iter().any(|name| name == PRESETS_DIR)) {
                bases.push(import_base);
            }
        }
        if top.iter().any(|name| name == PRESETS_DIR) {
            bases.push(folder.clone());
        }
        for base in bases {
            let Some(ids) = files.dirs(&base.join(PRESETS_DIR))? else { continue };
            found.extend(ids.into_iter().filter(|id| user_preset_id(id)).map(|id| ArchivedPreset { id, folder: folder.clone(), base: base.clone() }));
        }
    }
    Ok(found)
}

/// Whether the operation of archive folder `folder` moved preset `id` whole, as its `meta.json` or `presets-moved.json` lists it.
fn archived_whole(files: &dyn HarnessFiles, folder: &Path, id: &str) -> bool {
    if let Some(meta) = files.read(&folder.join("meta.json")).and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) {
        let moved = format!("{PRESETS_DIR}/{id}");
        return meta["entries"].as_array().is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry["action"] == "moved" && entry["path"].as_str().is_some_and(|path| path.strip_prefix("harness/").unwrap_or(path) == moved)
            })
        });
    }
    files
        .read(&folder.join(ARCHIVE_MOVED_FILE))
        .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok())
        .is_some_and(|ids| ids.iter().any(|moved| moved == id))
}

/// The preset a conversation is pinned to, with what its header holds to tell the presets that had the id apart.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PresetPin {
    pub preset: String,
    /// The content the prompt was last composed from, else the content the conversation was created with.
    pub revision: Option<String>,
    /// When the conversation was created, in epoch milliseconds.
    pub created_at: Option<i64>,
}

impl PresetPin {
    pub fn new(preset: &str) -> Self {
        Self { preset: preset.to_owned(), ..Self::default() }
    }

    /// The pin `header` holds; `None` for a conversation pinned to no preset.
    pub fn of(header: &Map<String, Value>) -> Option<Self> {
        let text = |key: &str| header.get(key).and_then(Value::as_str).filter(|text| !text.is_empty());
        Some(Self {
            preset: text(HEADER_PRESET)?.to_owned(),
            revision: text(HEADER_APPLIED_REVISION).or_else(|| text(HEADER_REVISION)).map(str::to_owned),
            created_at: header.get("createdAt").and_then(Value::as_f64).filter(|at| *at > 0.0).map(|at| at as i64),
        })
    }

    /// The pin as the id of a `harness` item: the preset as this conversation has it.
    pub fn to_id(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// The pin [`Self::to_id`] wrote; `None` for a plain preset id.
    pub fn from_id(id: &str) -> Option<Self> {
        id.starts_with('{').then(|| serde_json::from_str(id).ok()).flatten()
    }
}

/// The time an archive folder's name starts with ([`ARCHIVE_STAMP`]), `None` for a name that starts with none.
fn archive_stamp(folder: &Path) -> Option<&str> {
    let stamp = folder.file_name()?.to_str()?.get(..19)?;
    (stamp.as_bytes()[8] == b'T' && stamp.ends_with('Z')).then_some(stamp)
}

/// Preset `id` as the archive state under `base` holds it, its last good copy standing in. A state that cannot serve is
/// `missing`: no other preset is this one.
fn load_archived(files: &dyn HarnessFiles, layout: &Layout, id: &str, base: &Path) -> Result<Loaded, Failure> {
    load_user(files, layout, id, &base.join(PRESETS_DIR).join(id), None).or_else(|primary| {
        match load_user(files, layout, id, &base.join(LKG_DIR).join(id), None) {
            Ok(loaded) => Ok(Loaded { fallback: Some(primary), ..loaded }),
            Err(_) => Err(Failure { problem: "missing", diagnostics: primary.diagnostics }),
        }
    })
}

/// [`load`] for a conversation: the preset it was created on, read from the archive when that is where it went, so an id
/// given twice or imported again brings it no other preset's rules. The preset in place when the conversation was created
/// is the one archived first after that; with none archived since, it is the one in place now, whose edits reach the
/// conversation. `missing` when the preset cannot be read any more.
pub fn load_pinned(files: &dyn HarnessFiles, layout: &Layout, pin: &PresetPin) -> Result<Loaded, Failure> {
    let id = pin.preset.as_str();
    let live = load(files, layout, id);
    let gone = matches!(&live, Err(failure) if failure.problem == "missing");
    if !user_preset_id(id) || (pin.revision.is_none() && pin.created_at.is_none() && !gone) {
        return live;
    }
    let mut states = archived_presets(files, layout.data_dir).map_err(Failure::missing)?;
    states.retain(|state| state.id == id && archived_whole(files, &state.folder, id));
    let created = pin.created_at.and_then(chrono::DateTime::from_timestamp_millis).map(|at| at.format(ARCHIVE_STAMP).to_string());
    if let Some(created) = &created
        && let Some(own) = states.iter().rev().find(|state| archive_stamp(&state.folder).is_some_and(|stamp| stamp >= created.as_str()))
    {
        return load_archived(files, layout, id, &own.base);
    }
    let holds = |loaded: &Loaded| pin.revision.as_deref() == Some(loaded.content_revision.as_str());
    if (gone || created.is_none())
        && !live.as_ref().is_ok_and(holds)
        && let Some(own) = states.iter().filter_map(|state| load_archived(files, layout, id, &state.base).ok()).find(holds)
    {
        return Ok(own);
    }
    live
}

/// User preset `id` read from `dir`, its document replaced by `raw` when given, over its base.
pub fn load_user(files: &dyn HarnessFiles, layout: &Layout, id: &str, dir: &Path, raw: Option<&Value>) -> Result<Loaded, Failure> {
    let own = read_layer(files, dir, id, false, raw)?;
    let mut chain = Vec::new();
    if own.preset.base == FREEDOG {
        let base = shipped_layer(files, layout).map_err(|failure| Failure {
            problem: failure.problem,
            diagnostics: failure.diagnostics.into_iter().map(|line| format!("base {FREEDOG}: {line}")).collect(),
        })?;
        chain.push(base);
    }
    chain.push(own);
    resolve(files, layout, id, chain)
}

/// `rules.disabled` with each legacy shared-rule id (one [`SHARED_RULE_RENAMES`] renumbered) read as the id it was renamed
/// to, in memory only: the preset files keep what they say. An id that still names a block of the composition (a preset's
/// own file of that name, or a shipped one) is that block and stays.
pub fn normalize_disabled(disabled: BTreeSet<String>, known: &BTreeSet<String>) -> BTreeSet<String> {
    disabled
        .into_iter()
        .map(|id| {
            if known.contains(&id) {
                return id;
            }
            id.strip_prefix("shared/")
                .and_then(|stem| SHARED_RULE_RENAMES.iter().find(|(old, _)| *old == stem))
                .map_or(id.clone(), |(_, new)| format!("shared/{new}"))
        })
        .collect()
}

/// Whether the Lead identity takes part in the composition: an enabled [`LEAD_IDENTITY_BLOCK`] with text, or the
/// [`LEAD_IDENTITY_TEXT`] line in an enabled [`LEAD_BLOCK`].
fn composes_lead_identity(blocks: &[Block], bodies: &BTreeMap<String, Vec<u8>>) -> bool {
    let enabled_body = |id: &str| {
        blocks
            .iter()
            .find(|block| block.id == id && !block.disabled)
            .and_then(|block| bodies.get(&block.id))
            .map(|bytes| String::from_utf8_lossy(bytes).replace("\r\n", "\n"))
    };
    enabled_body(LEAD_IDENTITY_BLOCK).is_some_and(|body| !js_trim(&body).is_empty())
        || enabled_body(LEAD_BLOCK).is_some_and(|body| lead_identity_line(&body).is_some())
}

fn resolve(files: &dyn HarnessFiles, layout: &Layout, id: &str, chain: Vec<Layer>) -> Result<Loaded, Failure> {
    let builtin = chain.is_empty();
    let shipped_layer = chain.iter().position(|layer| layer.shipped);
    let user_layer = chain.iter().position(|layer| !layer.shipped);
    let declared = |index: Option<usize>| index.and_then(|index| chain[index].preset.rules.as_ref()).and_then(|rules| rules.mode);
    let mode = (!builtin).then(|| declared(shipped_layer).unwrap_or_default());
    let mut diagnostics: Vec<String> = Vec::new();
    if let (Some(mode), Some(own)) = (mode, declared(user_layer))
        && own != mode
    {
        let base = user_layer.map_or("", |index| chain[index].preset.base.as_str());
        diagnostics.push(format!("rules.mode must be {} (or absent): a preset based on {base} keeps its base's mode", mode.as_str()));
    }
    let upstream: BTreeMap<&'static str, Option<Vec<String>>> =
        RULE_DIRS.iter().map(|dir| (*dir, files.names(&layout.upstream_rules.join(dir)).ok().flatten().map(markdown))).collect();
    let layer_files = |index: Option<usize>, dir: &str| index.and_then(|index| chain[index].files.get(dir).cloned()).unwrap_or_default();
    let mut known: BTreeSet<String> = BTreeSet::new();
    for dir in RULE_DIRS {
        let shipped = upstream.get(dir).cloned().flatten().unwrap_or_default();
        let (base_files, own_files) = (layer_files(shipped_layer, dir), layer_files(user_layer, dir));
        known.extend(shipped.iter().chain(&base_files).chain(&own_files).map(|name| format!("{dir}/{}", stem_of(name))));
    }
    let disabled = normalize_disabled(
        chain.iter().filter_map(|layer| layer.preset.rules.as_ref()).flat_map(|rules| rules.disabled.iter().cloned()).collect(),
        &known,
    );
    let mut upstream_dirs = BTreeSet::new();
    let mut blocks = Vec::new();
    for dir in RULE_DIRS {
        let shipped = upstream.get(dir).cloned().flatten().unwrap_or_default();
        let (base_files, own_files) = (layer_files(shipped_layer, dir), layer_files(user_layer, dir));
        let mut picked: BTreeMap<String, Option<usize>> = BTreeMap::new();
        if !(mode == Some(RulesMode::Replace) && !base_files.is_empty()) {
            upstream_dirs.insert(dir);
            picked.extend(shipped.iter().map(|name| (name.clone(), None)));
        }
        picked.extend(base_files.iter().map(|name| (name.clone(), shipped_layer)));
        picked.extend(own_files.iter().map(|name| (name.clone(), user_layer)));
        for name in utf16_sorted(picked.keys().cloned().collect()) {
            let layer = picked[&name];
            let block_id = format!("{dir}/{}", stem_of(&name));
            let path = match layer {
                Some(index) => chain[index].rule_path(dir, &name),
                None => layout.upstream_rules.join(dir).join(&name),
            };
            blocks.push(Block { disabled: disabled.contains(&block_id), id: block_id, dir, name, path, layer });
        }
    }
    let unknown_disabled: Vec<String> = disabled.iter().filter(|id| !known.contains(*id)).cloned().collect();
    let mut bodies = BTreeMap::new();
    for block in blocks.iter().filter(|block| !block.disabled || block.layer.is_some()) {
        match files.read(&block.path) {
            Some(bytes) => {
                if !builtin {
                    match std::str::from_utf8(&bytes) {
                        Ok(text) => diagnostics.extend(rule_body_problems(&block.id, text)),
                        Err(_) => diagnostics.push(format!("{} is not UTF-8 text", block.id)),
                    }
                }
                bodies.insert(block.id.clone(), bytes);
            }
            None if builtin => {}
            None => diagnostics.push(format!("{} cannot be read", block.id)),
        }
    }
    if !builtin {
        let required: &[&str] = if shipped_layer.is_some() { &PROTECTED_BLOCKS } else { &[LEAD_BLOCK] };
        for protected in required {
            if !blocks.iter().any(|block| block.id == *protected && !block.disabled) {
                diagnostics.push(format!("{protected} is missing"));
            }
        }
        if !composes_lead_identity(&blocks, &bodies) {
            diagnostics.push(format!("{LEAD_BLOCK} must keep the line `{LEAD_IDENTITY_TEXT}` followed by more text, unless {LEAD_IDENTITY_BLOCK} carries the identity"));
        }
    }
    if !diagnostics.is_empty() {
        return Err(Failure::invalid(diagnostics));
    }
    let applies = chain.iter().rev().find_map(|layer| layer.preset.applies_to.as_ref());
    let content_revision = content_revision_with_applies(mode.map_or("none", RulesMode::as_str), &blocks, &bodies, applies);
    Ok(Loaded {
        id: id.to_owned(),
        chain,
        mode,
        disabled,
        blocks,
        upstream_rules: layout.upstream_rules.to_owned(),
        upstream,
        upstream_dirs,
        bodies,
        content_revision,
        fallback: None,
        unknown_disabled,
    })
}

/// The revision of what a preset composes: its mode, and each block with its state and enabled text.
pub fn content_revision(mode: &str, blocks: &[Block], bodies: &BTreeMap<String, Vec<u8>>) -> String {
    content_revision_with_applies(mode, blocks, bodies, None)
}

fn content_revision_with_applies(mode: &str, blocks: &[Block], bodies: &BTreeMap<String, Vec<u8>>, applies: Option<&AppliesTo>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"harness\0");
    hasher.update(mode.as_bytes());
    if let Some(applies) = applies {
        hasher.update(b"\0applies");
        for role in &applies.roles {
            hasher.update(format!("\0r{}\0", role.len()).as_bytes());
            hasher.update(role.as_bytes());
        }
        for model in &applies.models {
            hasher.update(format!("\0m{}\0", model.len()).as_bytes());
            hasher.update(model.as_bytes());
        }
    }
    for block in blocks {
        hasher.update(b"\0");
        hasher.update(block.id.as_bytes());
        hasher.update(if block.disabled { b"\x001" } else { b"\x000" });
        if let Some(body) = bodies.get(&block.id).filter(|_| !block.disabled) {
            hasher.update(format!("\0{}\0", body.len()).as_bytes());
            hasher.update(body);
        }
    }
    hex24(&hasher.finalize())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ActiveFile {
    preset_id: String,
    #[serde(default)]
    role_overrides: BTreeMap<String, String>,
}

fn preset_id_ok(id: &str) -> bool {
    is_shipped(id) || user_preset_id(id)
}

/// Whether `role` is a canonical agent id a role override may name: `lead` or an agent id that equals its own editor id
/// (no case, space, underscore or alias folding), never a traversal or an internal-only role.
pub fn validate_role_override_key(role: &str) -> bool {
    !role.is_empty() && !role.contains("..") && !INTERNAL_ROLES.contains(&role) && agent_editor_id(role) == role
}

/// The preset and role overrides an `active.json` names; every named preset id and role key must be valid.
pub fn parse_active_selection(bytes: &[u8]) -> Result<(String, BTreeMap<String, String>), Vec<String>> {
    let value = decode_document(bytes, ACTIVE_FILE)?;
    let active: ActiveFile = serde_json::from_value(value).map_err(|error| vec![format!("{ACTIVE_FILE}: {error}")])?;
    let mut problems = Vec::new();
    if !preset_id_ok(&active.preset_id) {
        problems.push(format!("{ACTIVE_FILE}: \"{}\" is not a preset id", active.preset_id));
    }
    for (role, target) in &active.role_overrides {
        if !validate_role_override_key(role) {
            problems.push(format!("{ACTIVE_FILE}: roleOverrides: \"{role}\" is not a role id"));
        }
        if !preset_id_ok(target) {
            problems.push(format!("{ACTIVE_FILE}: roleOverrides.{role}: \"{target}\" is not a preset id"));
        }
    }
    if problems.is_empty() { Ok((active.preset_id, active.role_overrides)) } else { Err(problems) }
}

/// The bytes of an `active.json` naming `preset_id` and, when there are any, the presets `role_overrides` give single roles.
pub fn active_selection_bytes(preset_id: &str, role_overrides: &BTreeMap<String, String>) -> Vec<u8> {
    let mut document = serde_json::json!({ "presetId": preset_id });
    if !role_overrides.is_empty() {
        document["roleOverrides"] = serde_json::json!(role_overrides);
    }
    preset_bytes(&document)
}

/// The bytes of an `active.json` naming `preset_id` alone.
pub fn active_bytes(preset_id: &str) -> Vec<u8> {
    active_selection_bytes(preset_id, &BTreeMap::new())
}

/// The active choice: the preset new conversations are created with when its `appliesTo` matches, and the presets
/// single roles take instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Active {
    pub preset_id: String,
    /// Role id to preset id; empty when every role follows `preset_id`.
    pub role_overrides: BTreeMap<String, String>,
    /// The bytes of `active.json`, `None` when there is none.
    pub raw: Option<Vec<u8>>,
    /// Set when `active.json` is malformed: the last-known-good choice (else `mixdog`) stands in.
    pub failure: Option<Failure>,
}

impl Active {
    pub fn revision(&self) -> String {
        active_revision(self.raw.as_deref(), self.failure.as_ref().map_or("", |failure| failure.problem))
    }

    /// The preset `role` takes, and whether `role_overrides` names it (an explicit choice) rather than `preset_id`.
    pub fn preset_for_role(&self, role: &str) -> (&str, bool) {
        match self.role_overrides.get(role) {
            Some(preset) => (preset.as_str(), true),
            None => (self.preset_id.as_str(), false),
        }
    }

    /// `preset_id` and every preset a role override names.
    pub fn referenced_presets(&self) -> BTreeSet<&str> {
        std::iter::once(self.preset_id.as_str()).chain(self.role_overrides.values().map(String::as_str)).collect()
    }
}

/// Whether a preset's `appliesTo.roles` takes `role`: it lists it, or `role` is a delegated role that was explicitly given
/// the preset and the list holds [`ASSIGNED_ROLE`]. A default (not overridden) preset therefore stays Lead-only.
pub fn role_matches(applies: &AppliesTo, role: &str, explicit_override: bool) -> bool {
    applies.roles.iter().any(|listed| listed == role) || (explicit_override && role != LEAD_ROLE && applies.roles.iter().any(|listed| listed == ASSIGNED_ROLE))
}

/// `active.json`, its last-known-good copy (preset and role overrides together) when it is malformed, else `mixdog`.
pub fn read_active(files: &dyn HarnessFiles, data_dir: &Path) -> Active {
    match files.read(&active_file(data_dir)) {
        Some(raw) => active_from(files, data_dir, raw),
        None => no_active(),
    }
}

/// The choice when there is no `active.json`: `mixdog`, with no role overrides.
pub fn no_active() -> Active {
    Active { preset_id: MIXDOG.to_owned(), role_overrides: BTreeMap::new(), raw: None, failure: None }
}

/// [`read_active`] of `active.json` bytes already read.
pub fn active_from(files: &dyn HarnessFiles, data_dir: &Path, raw: Vec<u8>) -> Active {
    match parse_active_selection(&raw) {
        Ok((preset_id, role_overrides)) => Active { preset_id, role_overrides, raw: Some(raw), failure: None },
        Err(diagnostics) => {
            let (preset_id, role_overrides) = files
                .read(&lkg_root(data_dir).join(ACTIVE_FILE))
                .and_then(|bytes| parse_active_selection(&bytes).ok())
                .unwrap_or_else(|| (MIXDOG.to_owned(), BTreeMap::new()));
            Active { preset_id, role_overrides, raw: Some(raw), failure: Some(Failure::invalid(diagnostics)) }
        }
    }
}

#[cfg(test)]
mod tests;
