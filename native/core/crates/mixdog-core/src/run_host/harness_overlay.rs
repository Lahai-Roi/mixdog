//! A harness preset laid over the shipped rules for one composition: the rule builders read
//! `<plugin_root>/rules/{shared,routes,lead}` through [`OverlayFiles`], which answers those directories from the preset's
//! resolved blocks and passes every other question to the files underneath. It reads only through those files, so the
//! read step and the assembly over its snapshot ask the same questions.
//!
//! A Lead block that carries the Freedog-contract identity line gives that line to the Lead identity slot
//! (`lead/identity.md`) and keeps the rest, so the identity is composed once. The mandatory blocks a preset provides (the
//! security contract, the Lead and its identity) and every enabled block a user preset holds itself are the preset's: a
//! user's global override file of the same name (`<data>/rules/...`) does not reach them. A `harness.json` switch reaches
//! all but the mandatory ones.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::path::Path;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::sync::PoisonError;

use mixdog_core_api::domain::harness_knobs::HarnessKnobs;
use mixdog_core_config::config::harness::harness_meta_path;
use mixdog_core_config::config::harness::parse_harness_meta_strict;
use mixdog_core_config::harness;
use mixdog_core_config::harness::AppliesTo;
use mixdog_core_config::harness::Failure;
use mixdog_core_config::harness::HarnessFiles;
use mixdog_core_config::harness::LEAD_BLOCK;
use mixdog_core_config::harness::LEAD_IDENTITY_BLOCK;
use mixdog_core_config::harness::Layout;
use mixdog_core_config::harness::Loaded;
use mixdog_core_config::harness::PROTECTED_BLOCKS;
use mixdog_core_config::harness::PresetPin;
use mixdog_core_config::harness::RULE_DIRS;
use mixdog_core_prompt::prompt::source_files::Entry;
use mixdog_core_prompt::prompt::source_files::EntryKind;
use mixdog_core_prompt::prompt::source_files::InstructionHead;
use mixdog_core_prompt::prompt::source_files::PromptFiles;
use mixdog_core_prompt::prompt::source_files::RepositoryRoot;
use mixdog_js::js_trim;

use super::rules::route_pattern_matches;

/// The diagnostics already logged, so a composition's two passes and each rebuild log one line per state.
static WARNED: LazyLock<Mutex<BTreeSet<String>>> = LazyLock::new(Mutex::default);

fn warn_once(line: String) {
    if WARNED.lock().unwrap_or_else(PoisonError::into_inner).insert(line.clone()) {
        mixdog_rt::node_stderr!("[harness] {line}");
    }
}

fn described(failure: &Failure) -> String {
    format!("{} ({})", failure.problem, failure.diagnostics.join("; "))
}

/// [`HarnessFiles`] over a composition's files.
struct Via<'a>(&'a dyn PromptFiles);

impl HarnessFiles for Via<'_> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        self.0.read(path)
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        match self.0.entries(dir) {
            Some(entries) => Ok(Some(entries.into_iter().filter_map(|entry| entry.name.into_string().ok()).collect())),
            None if self.0.exists(dir) => Err(format!("{} cannot be listed", dir.display())),
            None => Ok(None),
        }
    }

    fn dirs(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        match self.0.entries(dir) {
            Some(entries) => Ok(Some(
                entries.into_iter().filter(|entry| entry.kind.is_none_or(|kind| !kind.file)).filter_map(|entry| entry.name.into_string().ok()).collect(),
            )),
            None if self.0.exists(dir) => Err(format!("{} cannot be listed", dir.display())),
            None => Ok(None),
        }
    }
}

fn load(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, preset: &str) -> Result<Loaded, Failure> {
    let rules = plugin_root.join("rules");
    let shipped = harness::shipped_presets_dir(plugin_root);
    harness::load(&Via(files), &Layout { upstream_rules: &rules, shipped_presets: &shipped, data_dir }, preset)
}

/// [`load`] for a conversation that already runs on the preset ([`harness::load_pinned`]).
fn load_pinned(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, pin: &PresetPin) -> Result<Loaded, Failure> {
    let rules = plugin_root.join("rules");
    let shipped = harness::shipped_presets_dir(plugin_root);
    harness::load_pinned(&Via(files), &Layout { upstream_rules: &rules, shipped_presets: &shipped, data_dir }, pin)
}

/// What an overlaid rule file reads as: a block's file, or a text the overlay composed from one.
enum Source {
    File(PathBuf),
    Text(Vec<u8>),
}

/// One overlaid rule directory: `None` passes its questions through.
struct Dir {
    path: PathBuf,
    blocks: Option<Vec<(String, Source)>>,
}

enum Redirect<'a> {
    Pass,
    To(&'a Path),
    Text(&'a [u8]),
    Absent,
}

/// The `<dir>` and `<stem>.md` of block `id`.
fn block_file(id: &str) -> Option<(&'static str, String)> {
    harness::parse_block_id(id).map(|(dir, stem)| (dir, format!("{stem}.md")))
}

/// The `harness.json` role slot a Lead block fills.
fn role_slot(id: &str) -> Option<&'static str> {
    match id {
        LEAD_BLOCK => Some("role/lead"),
        LEAD_IDENTITY_BLOCK => Some("role/lead-identity"),
        _ => None,
    }
}

/// The composition's files with a preset's rule blocks in place of the shipped ones.
pub(super) struct OverlayFiles<'a> {
    inner: &'a dyn PromptFiles,
    dirs: Vec<Dir>,
    /// The user's global override files of the mandatory blocks and of a user preset's own enabled blocks: never read.
    shadowed: Vec<PathBuf>,
    /// `harness.json`, and the switches in it that would turn a mandatory block the preset provides off.
    meta: PathBuf,
    shielded: Vec<String>,
    revision: String,
}

impl<'a> OverlayFiles<'a> {
    /// The preset of `pin` over `inner`. A preset that cannot be resolved lays nothing over the shipped rules, and says so
    /// once in the log.
    pub(super) fn new(inner: &'a dyn PromptFiles, plugin_root: &Path, data_dir: &Path, pin: &PresetPin) -> Self {
        let preset = &pin.preset;
        let rules = plugin_root.join("rules");
        let meta = harness_meta_path(data_dir);
        match load_pinned(inner, plugin_root, data_dir, pin) {
            Ok(loaded) => {
                if let Some(failure) = &loaded.fallback {
                    warn_once(format!("preset {preset} is composed from its last good copy: {}", described(failure)));
                }
                let split = loaded.lead_identity_split();
                let lead = block_file(LEAD_BLOCK);
                let identity = block_file(LEAD_IDENTITY_BLOCK);
                let dirs = RULE_DIRS
                    .iter()
                    .map(|dir| {
                        let mut blocks: Vec<(String, Source)> =
                            loaded.enabled(dir).map(|block| (block.name.clone(), Source::File(block.path.clone()))).collect();
                        let unlisted = blocks.is_empty() && loaded.upstream.get(dir).is_some_and(Option::is_none);
                        if let (Some((identity_text, lead_text)), Some((lead_dir, lead_name)), Some((_, identity_name))) = (&split, &lead, &identity)
                            && lead_dir == dir
                        {
                            for (name, source) in &mut blocks {
                                if name == lead_name {
                                    *source = Source::Text(lead_text.clone().into_bytes());
                                }
                            }
                            if let Some(text) = identity_text {
                                blocks.retain(|(name, _)| name != identity_name);
                                blocks.push((identity_name.clone(), Source::Text(text.clone().into_bytes())));
                                blocks.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                            }
                        }
                        Dir { path: rules.join(dir), blocks: (!unlisted).then_some(blocks) }
                    })
                    .collect();
                let provided = |id: &str| loaded.block(id).is_some_and(|block| !block.disabled && block.layer.is_some());
                let mut mandatory: Vec<&'static str> = PROTECTED_BLOCKS.into_iter().chain([LEAD_IDENTITY_BLOCK]).filter(|id| provided(*id)).collect();
                if provided(LEAD_BLOCK) && split.as_ref().is_some_and(|(identity, _)| identity.is_some()) && !mandatory.contains(&LEAD_IDENTITY_BLOCK) {
                    mandatory.push(LEAD_IDENTITY_BLOCK);
                }
                let user_rules = data_dir.join("rules");
                let own = loaded.chain.iter().position(|layer| !layer.shipped);
                let own_blocks = loaded.blocks.iter().filter(|block| !block.disabled && own.is_some() && block.layer == own);
                let shadowed = mandatory
                    .iter()
                    .filter_map(|id| block_file(id))
                    .chain(own_blocks.map(|block| (block.dir, block.name.clone())))
                    .map(|(dir, name)| user_rules.join(dir).join(name))
                    .collect();
                let shielded = mandatory.iter().map(|id| role_slot(id).map_or_else(|| (*id).to_owned(), str::to_owned)).collect();
                Self { inner, dirs, shadowed, meta, shielded, revision: loaded.content_revision }
            }
            Err(failure) => {
                warn_once(format!("preset {preset} cannot be used, the shipped rules stand in: {}", described(&failure)));
                Self { inner, dirs: Vec::new(), shadowed: Vec::new(), meta, shielded: Vec::new(), revision: String::new() }
            }
        }
    }

    /// The preset's content revision; empty when it could not be used.
    pub(super) fn revision(&self) -> &str {
        &self.revision
    }

    fn redirect(&self, path: &Path) -> Redirect<'_> {
        if self.shadowed.iter().any(|shadowed| shadowed == path) {
            return Redirect::Absent;
        }
        let (Some(parent), Some(name)) = (path.parent(), path.file_name().and_then(|name| name.to_str())) else {
            return Redirect::Pass;
        };
        let Some(dir) = self.dirs.iter().find(|dir| dir.path == parent) else {
            return Redirect::Pass;
        };
        match &dir.blocks {
            None => Redirect::Pass,
            Some(blocks) => blocks.iter().find(|(listed, _)| listed == name).map_or(Redirect::Absent, |(_, source)| match source {
                Source::File(real) => Redirect::To(real),
                Source::Text(text) => Redirect::Text(text),
            }),
        }
    }

    /// `harness.json` as the composition reads it: the switches turning a mandatory block the preset provides off left
    /// out, every other setting as the file has it. A file that does not parse is passed on as it is.
    fn shielded_meta(&self, bytes: Vec<u8>) -> Vec<u8> {
        if self.shielded.is_empty() {
            return bytes;
        }
        let Ok(mut meta) = parse_harness_meta_strict(&bytes) else { return bytes };
        let before = meta.disabled_blocks.len();
        meta.disabled_blocks.retain(|id| !self.shielded.contains(id));
        if meta.disabled_blocks.len() == before {
            return bytes;
        }
        serde_json::to_vec(&meta).unwrap_or(bytes)
    }
}

impl PromptFiles for OverlayFiles<'_> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        if path == self.meta {
            return self.inner.read(path).map(|bytes| self.shielded_meta(bytes));
        }
        match self.redirect(path) {
            Redirect::Pass => self.inner.read(path),
            Redirect::To(real) => self.inner.read(real),
            Redirect::Text(text) => Some(text.to_vec()),
            Redirect::Absent => None,
        }
    }

    fn exists(&self, path: &Path) -> bool {
        match self.redirect(path) {
            Redirect::Pass => self.inner.exists(path),
            Redirect::To(real) => self.inner.exists(real),
            Redirect::Text(_) => true,
            Redirect::Absent => false,
        }
    }

    fn entries(&self, dir: &Path) -> Option<Vec<Entry>> {
        match self.dirs.iter().find(|held| held.path == dir).and_then(|held| held.blocks.as_ref()) {
            Some(blocks) => Some(
                blocks.iter().map(|(name, _)| Entry { name: OsString::from(name), kind: Some(EntryKind { dir: false, file: true }) }).collect(),
            ),
            None => self.inner.entries(dir),
        }
    }

    fn repository_root(&self, start: &str) -> RepositoryRoot {
        self.inner.repository_root(start)
    }

    fn instruction_head(&self, path: &Path, root: Option<&Path>) -> InstructionHead {
        self.inner.instruction_head(path, root)
    }
}

/// Whether a pattern of `applies.models` matches `model`, its full id or its leaf, ignoring case.
fn model_matches(applies: &AppliesTo, model: &str) -> bool {
    let model_id = js_trim(model).to_lowercase();
    let leaf = model_id.rsplit('/').next().unwrap_or_default().to_owned();
    applies.models.iter().any(|pattern| {
        let pattern = js_trim(pattern).to_lowercase();
        route_pattern_matches(&pattern, &model_id) || route_pattern_matches(&pattern, &leaf)
    })
}

/// The preset a new conversation of `role` on `model` is created with, with the knobs and the content revision of the
/// same load: the preset the active choice gives the role when it resolves and its `appliesTo` takes the role
/// ([`harness::role_matches`]) and has a pattern matching the model; `None` for `mixdog` and every other case. A preset
/// that cannot be used is `None`, never another preset in its place.
pub(super) fn harness_pin(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, role: &str, model: &str) -> Option<(String, HarnessKnobs, String)> {
    let active = harness::read_active(&Via(files), data_dir);
    if let Some(failure) = &active.failure {
        warn_once(format!("{} is unusable, {} stands in: {}", harness::ACTIVE_FILE, active.preset_id, described(failure)));
    }
    let (preset, explicit) = active.preset_for_role(role);
    if preset == harness::MIXDOG {
        return None;
    }
    let loaded = match load(files, plugin_root, data_dir, preset) {
        Ok(loaded) => loaded,
        Err(failure) => {
            warn_once(format!("preset {preset} cannot be used, new {role} conversations take mixdog: {}", described(&failure)));
            return None;
        }
    };
    let applies = loaded.applies_to();
    if harness::role_matches(&applies, role, explicit) && model_matches(&applies, model) {
        let knobs = loaded.knobs();
        Some((preset.to_owned(), knobs, loaded.content_revision))
    } else {
        None
    }
}

/// Whether the preset of `pin` applies to `model`: what an empty thread asks of the route its first turn starts on. The
/// preset is read as a composition reads it, its last good copy standing in, so the `appliesTo` weighed is the one that
/// would be composed. A preset that cannot be used applies to none.
pub(super) fn harness_applies(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, pin: &PresetPin, model: &str) -> bool {
    match load_pinned(files, plugin_root, data_dir, pin) {
        Ok(loaded) => model_matches(&loaded.applies_to(), model),
        Err(failure) => {
            warn_once(format!("preset {} cannot be used, the session takes mixdog: {}", pin.preset, described(&failure)));
            false
        }
    }
}

/// Whether the preset of `pin` can no longer be read or used, neither in place nor from the archive.
pub(super) fn harness_lost(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, pin: &PresetPin) -> bool {
    match load_pinned(files, plugin_root, data_dir, pin) {
        Err(failure) => {
            warn_once(format!("preset {} cannot be read, its conversations keep the prompt they have: {}", pin.preset, described(&failure)));
            true
        }
        Ok(_) => false,
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "test setup builds fixture trees")]
mod tests;
