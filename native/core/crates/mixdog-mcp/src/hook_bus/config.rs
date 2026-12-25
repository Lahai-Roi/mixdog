//! The merged hooks configuration for a working directory: every hooks file in scope (user
//! data, project, plugins) parsed once per file-stamp set, standard events merged, legacy rules
//! collected, and the parse problems recorded (Node `config-loader.mjs`).

use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use mixdog_rt::InLane;
use mixdog_rt::MaintenanceIo;
use serde_json::Value;
use sha2::Digest;
use sha2::Sha256;

use super::rules::normalize_rules;
use crate::connector_merges;
use crate::connector_merges::Merges;
use crate::hooks::HookConfigEntry;
use crate::hooks::HookEvents;
use crate::hooks::HookSources;
use crate::hooks::SourceType;
use crate::hooks::config_entries;
use crate::hooks::config_report;
use crate::hooks::merge_events;
use crate::hooks::parse_standard;
use crate::hooks::trusted_projects_of;
use crate::plugins::RegisteredPlugin;
use crate::plugins::parse_registered_plugins;

#[derive(Default)]
pub struct HookConfig {
    /// The file stamps this was parsed from; empty when it must not be reused.
    pub key: String,
    pub standard: bool,
    pub disabled: bool,
    pub events: HookEvents,
    pub legacy_rules: Vec<Value>,
    /// `(file, problem)` in words that quote nothing of the file, reported once when the configuration is (re)parsed: a
    /// status or a `hook:error` shown outside the hook bus never carries the file's text, a credential in it included.
    pub problems: Vec<(PathBuf, FileProblem)>,
    /// The rules the rules file itself holds (its `toolBefore` list), used when no hooks file
    /// supplied legacy rules.
    pub fallback_rules: Vec<Value>,
    /// Why every connector tool call is denied: a hooks file reached through a link is in scope while the connector merge
    /// record does not read, so a rule of it naming a merged-away server cannot be judged.
    pub connectors_denied: Option<String>,
}

/// What became of a hooks file in scope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileProblem {
    /// Nothing of the file was read.
    Unread(String),
    /// The file does not read any more: what it last held stays in force.
    Kept(String),
    /// The file was read and part of it left out.
    Partial(String),
}

/// What each file the configuration is made of held when it was last read: a hooks file its document, the plugin registry the
/// plugins in it. A guard hook must not go off because a file is half written, locked or damaged, so a file that does not read
/// keeps this in force. One table for every load: a folder no conversation was in before and the status see the rules the others
/// run under. The files that trust a project are not in it: trust lets that project's commands run.
static LAST_READ: LazyLock<Mutex<HashMap<PathBuf, Value>>> = LazyLock::new(Mutex::default);

fn last_read() -> std::sync::MutexGuard<'static, HashMap<PathBuf, Value>> {
    LAST_READ.lock().unwrap_or_else(|e| e.into_inner())
}

/// What stays in force of the file `path` while it does not read.
fn kept_document(path: &Path) -> Option<Value> {
    last_read().get(path).cloned()
}

type Problems = Vec<(PathBuf, FileProblem)>;

fn kept_problem(shown: &str) -> FileProblem {
    FileProblem::Kept(format!("{shown}; what it last held stays in force"))
}

fn registry_path(data_dir: &Path) -> PathBuf {
    data_dir.join("plugins").join("registry.json")
}

/// The plugins a registry file of these bytes lists; `None`: it is damaged.
fn plugins_of(bytes: &[u8]) -> Option<Vec<Value>> {
    mixdog_statefile::parse_json_text(bytes).ok()?.get("plugins")?.as_array().cloned()
}

fn installed(plugins: &[RegisteredPlugin]) -> Vec<RegisteredPlugin> {
    plugins.iter().filter(|plugin| path_exists(&plugin.root)).cloned().collect()
}

impl HookConfig {
    fn unread(&mut self, path: &Path, shown: String, kept: bool) {
        let problem = if kept { kept_problem(&shown) } else { FileProblem::Unread(shown) };
        self.problems.push((path.to_path_buf(), problem));
    }

    fn partial(&mut self, path: &Path, shown: String) {
        self.problems.push((path.to_path_buf(), FileProblem::Partial(shown)));
    }

    /// The `hook:error` payload of each problem, in the problem's own words.
    pub fn problem_errors(&self) -> Vec<Value> {
        self.problems
            .iter()
            .map(|(file, problem)| {
                let (FileProblem::Unread(shown) | FileProblem::Kept(shown) | FileProblem::Partial(shown)) = problem;
                serde_json::json!({ "error": format!("failed to parse hooks file {}: {shown}", file.display()) })
            })
            .collect()
    }
}

pub struct Loaded {
    pub config: Arc<HookConfig>,
    /// The working directory exists (otherwise commands run in the process directory).
    pub project_exists: bool,
    /// Parsed now rather than served from the previous load.
    pub fresh: bool,
}

/// Files modified within this window of `SystemTime::now()` (or with a missing/future mtime)
/// include a SHA-256 content digest in their stamp so rapid or coarse-mtime same-length edits
/// cannot collide with a cached `(len, mtime)` pair.
const RACY_WINDOW: Duration = Duration::from_secs(2);

fn is_racy(modified: Option<SystemTime>, now: SystemTime) -> bool {
    match modified.and_then(|mtime| now.duration_since(mtime).ok()) {
        Some(age) => age <= RACY_WINDOW,
        None => true,
    }
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn hex_digest(digest: &[u8; 32]) -> String {
    mixdog_js::hex_encode(digest)
}

/// A file's size and mtime (plus content digest inside the racy-clean window), `None` without a
/// file; `Err` when it cannot be stat'ed.
pub(crate) fn stamp(path: &Path) -> Result<Option<String>, ()> {
    match read_file_stamp_and_bytes(path).0 {
        FileStamp::Present { len, modified_nanos, digest: Some(digest) } => Ok(Some(format!("{len}:{modified_nanos}:{}", hex_digest(&digest)))),
        FileStamp::Present { len, modified_nanos, digest: None } => Ok(Some(format!("{len}:{modified_nanos}"))),
        FileStamp::Missing => Ok(None),
        FileStamp::Error => Err(()),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum FileStamp {
    Missing,
    Present { len: u64, modified_nanos: u128, digest: Option<[u8; 32]> },
    Error,
}

impl FileStamp {
    fn matches(self, other: Self) -> bool {
        !matches!(self, Self::Error) && self == other
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ContentStamp {
    Missing,
    Present([u8; 32]),
    Error,
}

impl ContentStamp {
    fn matches(self, other: Self) -> bool {
        !matches!(self, Self::Error) && self == other
    }
}

fn read_content_stamp(path: &Path) -> (ContentStamp, Option<Vec<u8>>) {
    match mixdog_statefile::read_content(path) {
        Ok(Some(bytes)) => (ContentStamp::Present(sha256_bytes(&bytes)), Some(bytes)),
        Ok(None) => (ContentStamp::Missing, None),
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => (ContentStamp::Missing, None),
        Err(_) => (ContentStamp::Error, None),
    }
}

#[allow(clippy::disallowed_methods, reason = "runs on the dedicated hooks I/O pool or maintenance lane")]
fn read_file_stamp_and_bytes(path: &Path) -> (FileStamp, Option<Vec<u8>>) {
    match std::fs::metadata(path) {
        Ok(meta) => {
            let modified = meta.modified().ok();
            let modified_nanos = modified.and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
            if is_racy(modified, SystemTime::now()) {
                match mixdog_statefile::read_content(path) {
                    Ok(Some(bytes)) => {
                        let digest = sha256_bytes(&bytes);
                        (FileStamp::Present { len: bytes.len() as u64, modified_nanos, digest: Some(digest) }, Some(bytes))
                    }
                    Ok(None) => (FileStamp::Missing, None),
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => (FileStamp::Missing, None),
                    Err(_) => (FileStamp::Error, None),
                }
            } else {
                (FileStamp::Present { len: meta.len(), modified_nanos, digest: None }, None)
            }
        }
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => (FileStamp::Missing, None),
        Err(_) => (FileStamp::Error, None),
    }
}

#[allow(clippy::disallowed_methods, reason = "runs on the dedicated hooks I/O pool or maintenance lane")]
fn file_present_or_error(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(_) => true,
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => false,
        Err(_) => true,
    }
}

#[allow(clippy::disallowed_methods, reason = "runs on the dedicated hooks I/O pool or maintenance lane")]
fn path_exists(path: &Path) -> bool {
    path.exists()
}

#[allow(clippy::disallowed_methods, reason = "runs on the dedicated hooks I/O pool")]
fn link_below_fast(base: &Path, path: &Path) -> Option<PathBuf> {
    let mut at = base.to_path_buf();
    for part in path.strip_prefix(base).ok()?.components() {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => return Some(at),
            Ok(_) => {}
            Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return None,
            Err(_) => return Some(at),
        }
    }
    None
}

fn read_merges_fast(path: &Path) -> Merges {
    match mixdog_statefile::read_content(path) {
        Ok(None) => Merges::Groups(Vec::new()),
        Ok(Some(bytes)) => {
            if mixdog_statefile::holds_no_data(&bytes) {
                return Merges::Unreadable;
            }
            match mixdog_statefile::parse_json_text(&bytes) {
                Ok(document) => connector_merges::groups_of(&document).map_or(Merges::Unreadable, Merges::Groups),
                Err(_) => Merges::Unreadable,
            }
        }
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Merges::Groups(Vec::new()),
        Err(_) => Merges::Unreadable,
    }
}

/// Signals that the damaged rules file at this path needs atomic `.bak` quarantine/recovery on the maintenance lane.
#[derive(Debug)]
pub(crate) struct NeedsRecovery(PathBuf);

struct CachedTrusted {
    config_stamp: ContentStamp,
    settings_stamp: ContentStamp,
    projects: Arc<HashSet<String>>,
    problems: Problems,
}

struct CachedRegistry {
    stamp: FileStamp,
    entries: Arc<Vec<RegisteredPlugin>>,
}

/// Content-hashed cache for security-sensitive `config.json` / `settings.json` and racy-safe
/// metadata-fingerprinted cache for `plugins/registry.json` so unchanged files skip JSON parsing.
#[derive(Default)]
pub(crate) struct SourceCache {
    trusted: Option<CachedTrusted>,
    registry: Option<CachedRegistry>,
    #[cfg(test)]
    pub(crate) source_parses: usize,
}

impl SourceCache {
    fn trusted_projects(&mut self, data_dir: &Path, problems: &mut Problems) -> Arc<HashSet<String>> {
        let (config, settings) = (data_dir.join("config.json"), data_dir.join("settings.json"));
        let (config_stamp, config_bytes) = read_content_stamp(&config);
        let (settings_stamp, settings_bytes) = read_content_stamp(&settings);
        if let Some(cached) = &self.trusted
            && cached.config_stamp.matches(config_stamp)
            && cached.settings_stamp.matches(settings_stamp)
        {
            problems.extend(cached.problems.iter().cloned());
            return Arc::clone(&cached.projects);
        }
        #[cfg(test)]
        {
            self.source_parses += 1;
        }
        let mut projects = HashSet::new();
        let mut found = Problems::new();
        for (path, stamp, bytes) in [(config, config_stamp, config_bytes), (settings, settings_stamp, settings_bytes)] {
            let shown = match bytes.as_deref().map(trusted_projects_of) {
                Some(Some(trusted)) => {
                    projects.extend(trusted);
                    continue;
                }
                None if matches!(stamp, ContentStamp::Missing) => continue,
                Some(None) => "not valid JSON",
                None => "could not be read",
            };
            found.push((path, FileProblem::Partial(format!("{shown}; no project counts as trusted by it, so their own hooks do not run"))));
        }
        let projects = Arc::new(projects);
        problems.extend(found.iter().cloned());
        if !matches!(config_stamp, ContentStamp::Error) && !matches!(settings_stamp, ContentStamp::Error) {
            self.trusted = Some(CachedTrusted { config_stamp, settings_stamp, projects: Arc::clone(&projects), problems: found });
        } else {
            self.trusted = None;
        }
        projects
    }

    /// The registered plugins that are installed. The registry is only read here, the plugin store repairs it: while it does not
    /// read, the plugins it last listed count, or those its last good copy lists when it was never read.
    fn plugins(&mut self, data_dir: &Path, problems: &mut Problems) -> Vec<RegisteredPlugin> {
        let path = registry_path(data_dir);
        let (stamp, prefetched) = read_file_stamp_and_bytes(&path);
        if let Some(cached) = &self.registry
            && cached.stamp.matches(stamp)
        {
            return installed(&cached.entries);
        }
        #[cfg(test)]
        {
            self.source_parses += 1;
        }
        self.registry = None;
        let read = match prefetched {
            Some(bytes) => Ok(Some(bytes)),
            None if matches!(stamp, FileStamp::Missing) => Ok(None),
            None => mixdog_statefile::read_content(&path),
        };
        let listed = match read {
            Ok(Some(bytes)) => plugins_of(&bytes).ok_or_else(|| "not a valid plugin registry".to_owned()),
            Ok(None) => {
                last_read().remove(&path);
                self.registry = Some(CachedRegistry { stamp, entries: Arc::default() });
                return Vec::new();
            }
            Err(error) => Err(format!("could not be read: {error}")),
        };
        let shown = match listed {
            Ok(list) => {
                let entries = Arc::new(parse_registered_plugins(&list));
                last_read().insert(path, Value::Array(list));
                self.registry = Some(CachedRegistry { stamp, entries: Arc::clone(&entries) });
                return installed(&entries);
            }
            Err(shown) => shown,
        };
        let kept = kept_document(&path).and_then(|kept| kept.as_array().cloned());
        let (list, problem) = match kept {
            Some(list) => (list, kept_problem(&shown)),
            None => match mixdog_statefile::read_content(&backup_path(&path)).ok().flatten().and_then(|bytes| plugins_of(&bytes)) {
                Some(list) => (list, FileProblem::Partial(format!("{shown}; its backup is read, so the hooks of plugins added since are missing"))),
                None => (Vec::new(), FileProblem::Partial(format!("{shown}; the hooks of the plugins are not loaded"))),
            },
        };
        problems.push((path, problem));
        installed(&parse_registered_plugins(&list))
    }
}

pub(crate) enum FastLoad {
    Ready(Loaded),
    /// The damaged rules file a load must restore from its `.bak` first.
    NeedsRecovery(PathBuf),
}

fn cache_key(entries: &[HookConfigEntry]) -> (String, bool) {
    let mut cacheable = true;
    let parts: Vec<String> = entries
        .iter()
        .map(|e| {
            let stamp = stamp(&e.path).unwrap_or_else(|()| {
                cacheable = false;
                Some("error".to_owned())
            });
            format!("{}|{}|{:?}|{:?}|{:?}|{}", e.path.display(), stamp.unwrap_or_default(), e.source_type, e.plugin_root, e.plugin_data, e.untrusted)
        })
        .collect();
    (parts.join("\n"), cacheable)
}

/// Why a hooks file gave no document of its own.
enum Unreadable {
    /// Damaged (NUL-filled or not JSON): holds no hooks.
    Damaged(Damage),
    /// Nothing in it: its hooks were taken out, or an editor is writing it right now.
    Empty,
    /// A damaged rules file never read before, read from its last good copy `<file>.bak` instead.
    Recovered { document: Value, damage: Damage },
    /// A real I/O error: the load is not cached, so it is retried.
    Io(String),
}

/// A damaged hooks file, in words that quote none of its text.
struct Damage {
    shown: String,
}

fn parse_document_bytes(content: &[u8]) -> Result<Value, Damage> {
    if mixdog_statefile::holds_no_data(content) {
        Err(Damage { shown: "the file holds no data (NUL-filled)".to_owned() })
    } else {
        mixdog_statefile::parse_json_text(content).map_err(|_| Damage {
            shown: mixdog_statefile::json_text_damage(content).map_or_else(|| "not valid JSON".to_owned(), |damage| format!("not valid JSON: {damage}")),
        })
    }
}

/// A hooks file's document (`readHookDocument`): `Ok(None)` when it is missing. The file is never moved or locked.
fn read_document(path: &Path) -> Result<Option<Value>, Unreadable> {
    let content = match mixdog_statefile::read_content(path) {
        Ok(Some(content)) => content,
        Ok(None) => return Ok(None),
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotADirectory) => return Ok(None),
        Err(e) => return Err(Unreadable::Io(e.to_string())),
    };
    if content.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&content).trim_ascii().is_empty() {
        return Err(Unreadable::Empty);
    }
    parse_document_bytes(&content).map(Some).map_err(Unreadable::Damaged)
}

fn backup_path(path: &Path) -> PathBuf {
    let mut backup = path.as_os_str().to_owned();
    backup.push(".bak");
    PathBuf::from(backup)
}

/// The rules file's document. What a damaged one last held is newer than its last good copy `<file>.bak`, which counts only
/// when the file was never read: it is restored (`readJsonStateSync` with `keepWithoutBackup`: the damaged bytes kept aside as
/// `<file>.corrupt-<ts>`, the file left in place without a valid copy), or, for a file reached through a link, read where it is,
/// so nothing there is renamed or written (`crate::permissions` reads a linked policy so).
fn read_rules<R: LoadReads>(reads: &R, path: &Path, linked: bool) -> Result<Result<Option<Value>, Unreadable>, R::Stop> {
    let damage = match read_document(path) {
        Err(Unreadable::Damaged(damage)) => damage,
        read => return Ok(read),
    };
    if kept_document(path).is_some() {
        return Ok(Err(Unreadable::Damaged(damage)));
    }
    let good = if linked { Ok(read_document(&backup_path(path)).ok().flatten()) } else { reads.restore(path)? };
    Ok(Err(match good {
        Ok(Some(document)) => Unreadable::Recovered { document, damage },
        Ok(None) => Unreadable::Damaged(damage),
        Err(error) => Unreadable::Io(error),
    }))
}

/// Whether `path` changed within [`RACY_WINDOW`].
#[allow(clippy::disallowed_methods, reason = "runs on the dedicated hooks I/O pool or maintenance lane")]
fn changed_just_now(path: &Path) -> bool {
    is_racy(std::fs::metadata(path).and_then(|meta| meta.modified()).ok(), SystemTime::now())
}

/// What counts for the hooks file `path` that gave no document of its own: its backup where that was restored, else what it last
/// held. An editor empties a file before it writes it, so one emptied just now still counts as what it held; one left empty
/// holds no hooks.
fn stand_in(path: &Path, unreadable: &Unreadable) -> Option<Value> {
    match unreadable {
        Unreadable::Recovered { document, .. } => Some(document.clone()),
        Unreadable::Empty if !changed_just_now(path) => None,
        Unreadable::Damaged(_) | Unreadable::Empty | Unreadable::Io(_) => kept_document(path),
    }
}

/// The document a load goes by for the hooks file `path`, its own or what stands in for it, read without writing anything.
pub fn document_in_force(path: &Path) -> Option<Value> {
    read_document(path).unwrap_or_else(|unreadable| stand_in(path, &unreadable))
}

/// [`document_in_force`] of the rules file `path` for an edit of its rules: a damaged one that was never read is restored from
/// its last good copy first, and one the system refuses to read is an error.
pub fn rules_in_force(lane: &InLane<MaintenanceIo>, path: &Path) -> Result<Option<Value>, String> {
    match read_rules(&LaneReads(lane), path, false) {
        Ok(Ok(document)) => Ok(document),
        Ok(Err(Unreadable::Io(error))) => Err(error),
        Ok(Err(unreadable)) => Ok(stand_in(path, &unreadable)),
        Err(never) => match never {},
    }
}

fn fold_document(config: &mut HookConfig, entry: &HookConfigEntry, parsed: &Value) {
    if parsed.get("disableAllHooks").is_some() {
        config.disabled = parsed.get("disableAllHooks") == Some(&Value::Bool(true));
    }
    let report = config_report(parsed);
    if report.standard {
        if !report.invalid_events.is_empty() {
            config.partial(&entry.path, format!("{} malformed hook event(s) ignored", report.invalid_events.len()));
        }
        merge_events(&mut config.events, parse_standard(parsed, &entry.path, entry));
    } else {
        let rules = normalize_rules(parsed);
        if rules.is_empty() && !report.invalid_events.is_empty() {
            config.partial(&entry.path, format!("no usable hooks: {} malformed event(s) under \"hooks\"", report.invalid_events.len()));
        }
        config.legacy_rules.extend(rules);
    }
}

/// How a load reads its files: on the hooks I/O pool without writing anything, where a damaged rules file a `.bak` could
/// restore stops the load ([`NeedsRecovery`]), or on a maintenance lane, which restores it in place.
trait LoadReads {
    /// What stops a load before it ends.
    type Stop;
    fn linked(&self, data_dir: &Path, path: &Path) -> bool;
    fn merges(&self, path: &Path) -> Merges;
    /// Restores the damaged rules file from its `.bak`: the document put back, or `None` without a good copy.
    fn restore(&self, path: &Path) -> Result<Result<Option<Value>, String>, Self::Stop>;
}

struct PoolReads;

impl LoadReads for PoolReads {
    type Stop = NeedsRecovery;

    fn linked(&self, data_dir: &Path, path: &Path) -> bool {
        link_below_fast(data_dir, path).is_some()
    }

    fn merges(&self, path: &Path) -> Merges {
        read_merges_fast(path)
    }

    fn restore(&self, path: &Path) -> Result<Result<Option<Value>, String>, NeedsRecovery> {
        if file_present_or_error(&backup_path(path)) { Err(NeedsRecovery(path.to_path_buf())) } else { Ok(Ok(None)) }
    }
}

struct LaneReads<'l>(&'l InLane<MaintenanceIo>);

impl LoadReads for LaneReads<'_> {
    type Stop = std::convert::Infallible;

    fn linked(&self, data_dir: &Path, path: &Path) -> bool {
        mixdog_statefile::link_below(self.0, data_dir, path).is_some()
    }

    fn merges(&self, path: &Path) -> Merges {
        connector_merges::read_merges(self.0, path)
    }

    fn restore(&self, path: &Path) -> Result<Result<Option<Value>, String>, Self::Stop> {
        let opts = mixdog_statefile::Opts { keep_without_backup: true, ..mixdog_statefile::Opts::default() };
        Ok(mixdog_statefile::read_json(self.0, path, None, &opts).map_err(|error| error.to_string()))
    }
}

/// The configuration `entries` make, reusing `previous` while no file changed (see [`load_config`]). `problems`: those of the
/// files that name `entries`.
fn load_entries<R: LoadReads>(
    reads: &R,
    entries: &[HookConfigEntry],
    problems: Problems,
    data_dir: &Path,
    env_file: Option<&Path>,
    project_exists: bool,
    previous: Option<Arc<HookConfig>>,
) -> Result<Loaded, R::Stop> {
    let linked: Vec<bool> = entries.iter().map(|entry| entry.source_type == SourceType::Data && reads.linked(data_dir, &entry.path)).collect();
    let merges = linked.contains(&true).then(|| data_dir.join(connector_merges::PENDING_FILE));
    let held = previous.as_ref().is_some_and(|previous| previous.connectors_denied.is_some());
    let (mut key, mut cacheable) = cache_key(entries);
    if let Some(merges) = &merges {
        match stamp(merges) {
            Ok(found) => key.push_str(&format!("\n{}|{}", merges.display(), found.unwrap_or_default())),
            Err(()) => cacheable = false,
        }
    }
    for (path, problem) in &problems {
        key.push_str(&format!("\n{}|{problem:?}", path.display()));
    }
    if cacheable && let Some(previous) = previous.filter(|p| p.key == key) {
        // A record that did not read is read again each time, until it does.
        let unread = |merges: &PathBuf| reads.merges(merges) == Merges::Unreadable;
        if previous.connectors_denied.is_none() || merges.as_ref().is_some_and(unread) {
            return Ok(Loaded { config: previous, project_exists, fresh: false });
        }
    }
    let mut config = HookConfig { problems, ..HookConfig::default() };
    let renames = match merges.as_ref().map(|merges| (merges, reads.merges(merges))) {
        None => Vec::new(),
        Some((_, Merges::Groups(groups))) => connector_merges::renames(&groups),
        Some((merges, Merges::Unreadable)) => {
            let file = entries.iter().zip(&linked).find(|(_, linked)| **linked).map(|(entry, _)| entry.path.display().to_string()).unwrap_or_default();
            config.connectors_denied = Some(format!(
                "connector tools are unavailable: {} does not read, so the hooks in {file}, kept through a link, may name a connector merged since and cannot be judged; repair that record",
                merges.display()
            ));
            if !held {
                config.partial(merges, "the connector merge record does not read: connector tool calls are denied until it does".to_owned());
            }
            Vec::new()
        }
    };
    let rules_path = env_file.map_or_else(|| data_dir.join("hooks.json"), Path::to_path_buf);
    let rules_linked = reads.linked(data_dir, &rules_path);
    let rules_path = std::path::absolute(&rules_path).unwrap_or(rules_path);
    let mut rules_visited = false;
    let mut rules_fallback: Option<Vec<Value>> = None;
    for (entry, linked) in entries.iter().zip(&linked) {
        let is_rules = entry.path == rules_path;
        rules_visited |= is_rules;
        let read = if is_rules { read_rules(reads, &entry.path, rules_linked)? } else { read_document(&entry.path) };
        let document = match read {
            Ok(document) => document,
            Err(unreadable) => {
                let counts = stand_in(&entry.path, &unreadable);
                match unreadable {
                    Unreadable::Recovered { damage, .. } => {
                        config.partial(&entry.path, format!("{}; its backup is used, so what was changed since is missing", damage.shown));
                    }
                    Unreadable::Empty if counts.is_none() => config.partial(&entry.path, "the file is empty: it holds no hooks".to_owned()),
                    Unreadable::Empty => config.unread(&entry.path, "the file is empty".to_owned(), true),
                    Unreadable::Damaged(damage) => config.unread(&entry.path, damage.shown, counts.is_some()),
                    Unreadable::Io(error) => {
                        cacheable = false;
                        config.unread(&entry.path, format!("could not be read: {error}"), counts.is_some());
                    }
                }
                counts
            }
        };
        let Some(mut parsed) = document else {
            last_read().remove(&entry.path);
            continue;
        };
        last_read().insert(entry.path.clone(), parsed.clone());
        if *linked {
            connector_merges::rename_in_hooks(&mut parsed, &renames);
        }
        if is_rules {
            rules_fallback = Some(normalize_rules(&parsed));
        }
        fold_document(&mut config, entry, &parsed);
    }
    let fallback = if rules_visited {
        rules_fallback
    } else {
        let document = read_rules(reads, &rules_path, rules_linked)?.unwrap_or_else(|unreadable| stand_in(&rules_path, &unreadable));
        document.map(|mut document| {
            if env_file.is_none() && rules_linked {
                connector_merges::rename_in_hooks(&mut document, &renames);
            }
            normalize_rules(&document)
        })
    };
    config.fallback_rules = fallback.unwrap_or_default();
    config.standard = !config.events.is_empty();
    config.key = if cacheable { key } else { String::new() };
    Ok(Loaded { config: Arc::new(config), project_exists, fresh: true })
}

/// Fast, read-only configuration loader for the dedicated hooks I/O pool. Caches `config.json` and
/// `settings.json` by content hash and `plugins/registry.json` by racy-safe metadata fingerprint,
/// returning [`FastLoad::NeedsRecovery`] only when the damaged rules file actually needs `.bak`
/// restoration on the maintenance lane.
pub(crate) fn load_config_fast(
    sources: &Mutex<SourceCache>,
    data_dir: &Path,
    cwd: &Path,
    env_file: Option<&Path>,
    previous: Option<Arc<HookConfig>>,
) -> FastLoad {
    let mut problems = Problems::new();
    let (trusted, plugins) = if env_file.is_some() {
        (Arc::new(HashSet::new()), Vec::new())
    } else {
        let mut cache = sources.lock().unwrap_or_else(|e| e.into_inner());
        (cache.trusted_projects(data_dir, &mut problems), cache.plugins(data_dir, &mut problems))
    };
    let entries = config_entries(&HookSources { env_file, data_dir, project_dir: cwd, trusted_projects: &trusted, plugins: &plugins });
    let project_exists = path_exists(cwd);
    match load_entries(&PoolReads, &entries, problems, data_dir, env_file, project_exists, previous) {
        Ok(loaded) => FastLoad::Ready(loaded),
        Err(NeedsRecovery(path)) => FastLoad::NeedsRecovery(path),
    }
}

/// What a load at `cwd` finds, read without writing anything: the hooks files in scope, and the configuration they make, or
/// the damaged file a load would first restore from its `.bak` (the hook bus does that on its next load), left as it is.
pub struct Inspection {
    pub entries: Vec<HookConfigEntry>,
    pub loaded: Result<Loaded, PathBuf>,
}

/// [`Inspection`] of the files at `cwd`, reusing `previous` while no file changed.
pub fn inspect_config(data_dir: &Path, cwd: &Path, env_file: Option<&Path>, previous: Option<Arc<HookConfig>>) -> Inspection {
    let sources = Mutex::new(SourceCache::default());
    let loaded = match load_config_fast(&sources, data_dir, cwd, env_file, previous) {
        FastLoad::Ready(loaded) => Ok(loaded),
        FastLoad::NeedsRecovery(path) => Err(path),
    };
    let (trusted, plugins) = if env_file.is_some() {
        (Arc::new(HashSet::new()), Vec::new())
    } else {
        let mut cache = sources.into_inner().unwrap_or_else(|e| e.into_inner());
        let told = &mut Problems::new();
        (cache.trusted_projects(data_dir, told), cache.plugins(data_dir, told))
    };
    let entries = config_entries(&HookSources { env_file, data_dir, project_dir: cwd, trusted_projects: &trusted, plugins: &plugins });
    Inspection { entries, loaded }
}

/// Loads the configuration that applies at `cwd`, reusing `previous` while no file changed. A data-dir hooks file reached
/// through a link is read through the connector merges recorded for it (`crate::connector_merges`), and every connector
/// tool call is denied while that record does not read ([`HookConfig::connectors_denied`]); the other files were rewritten
/// by the migration and the record is not read for them. The rules file is repaired only when it is not reached through a
/// link ([`read_rules`]).
pub fn load_config(lane: &InLane<MaintenanceIo>, data_dir: &Path, cwd: &Path, env_file: Option<&Path>, previous: Option<Arc<HookConfig>>) -> Loaded {
    let mut problems = Problems::new();
    let (trusted, plugins) = if env_file.is_some() {
        (Arc::new(HashSet::new()), Vec::new())
    } else {
        let mut cache = SourceCache::default();
        (cache.trusted_projects(data_dir, &mut problems), cache.plugins(data_dir, &mut problems))
    };
    let entries = config_entries(&HookSources { env_file, data_dir, project_dir: cwd, trusted_projects: &trusted, plugins: &plugins });
    #[allow(clippy::disallowed_methods, reason = "runs as a maintenance-lane job (InLane proof)")]
    let project_exists = cwd.exists();
    match load_entries(&LaneReads(lane), &entries, problems, data_dir, env_file, project_exists, previous) {
        Ok(loaded) => loaded,
        Err(never) => match never {},
    }
}
