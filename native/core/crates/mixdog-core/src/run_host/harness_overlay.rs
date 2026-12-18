//! A harness preset laid over the shipped rules for one composition: the rule builders read
//! `<plugin_root>/rules/{shared,routes,lead}` through [`OverlayFiles`], which answers those directories from the preset's
//! resolved blocks and passes every other question to the files underneath. It reads only through those files, so the
//! read step and the assembly over its snapshot ask the same questions.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::path::Path;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::sync::PoisonError;

use mixdog_core_api::domain::harness_knobs::HarnessKnobs;
use mixdog_core_config::harness;
use mixdog_core_config::harness::Failure;
use mixdog_core_config::harness::HarnessFiles;
use mixdog_core_config::harness::Layout;
use mixdog_core_config::harness::Loaded;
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
        Ok(self.0.entries(dir).map(|entries| entries.into_iter().filter_map(|entry| entry.name.into_string().ok()).collect()))
    }
}

fn load(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, preset: &str) -> Result<Loaded, Failure> {
    let rules = plugin_root.join("rules");
    let shipped = harness::shipped_presets_dir(plugin_root);
    harness::load(&Via(files), &Layout { upstream_rules: &rules, shipped_presets: &shipped, data_dir }, preset)
}

/// One overlaid rule directory: `None` passes its questions through.
struct Dir {
    path: PathBuf,
    blocks: Option<Vec<(String, PathBuf)>>,
}

enum Redirect<'a> {
    Pass,
    To(&'a Path),
    Absent,
}

/// The composition's files with a preset's rule blocks in place of the shipped ones.
pub(super) struct OverlayFiles<'a> {
    inner: &'a dyn PromptFiles,
    dirs: Vec<Dir>,
    revision: String,
}

impl<'a> OverlayFiles<'a> {
    /// Preset `preset` over `inner`. A preset that cannot be resolved lays nothing over the shipped rules, and says so
    /// once in the log.
    pub(super) fn new(inner: &'a dyn PromptFiles, plugin_root: &Path, data_dir: &Path, preset: &str) -> Self {
        let rules = plugin_root.join("rules");
        match load(inner, plugin_root, data_dir, preset) {
            Ok(loaded) => {
                if let Some(failure) = &loaded.fallback {
                    warn_once(format!("preset {preset} is composed from its last good copy: {}", described(failure)));
                }
                let dirs = RULE_DIRS
                    .iter()
                    .map(|dir| {
                        let blocks: Vec<(String, PathBuf)> = loaded.enabled(dir).map(|block| (block.name.clone(), block.path.clone())).collect();
                        let unlisted = blocks.is_empty() && loaded.upstream.get(dir).is_some_and(Option::is_none);
                        Dir { path: rules.join(dir), blocks: (!unlisted).then_some(blocks) }
                    })
                    .collect();
                Self { inner, dirs, revision: loaded.content_revision }
            }
            Err(failure) => {
                warn_once(format!("preset {preset} cannot be used, the shipped rules stand in: {}", described(&failure)));
                Self { inner, dirs: Vec::new(), revision: String::new() }
            }
        }
    }

    /// The preset's content revision; empty when it could not be used.
    pub(super) fn revision(&self) -> &str {
        &self.revision
    }

    fn redirect(&self, path: &Path) -> Redirect<'_> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name().and_then(|name| name.to_str())) else {
            return Redirect::Pass;
        };
        let Some(dir) = self.dirs.iter().find(|dir| dir.path == parent) else {
            return Redirect::Pass;
        };
        match &dir.blocks {
            None => Redirect::Pass,
            Some(blocks) => blocks.iter().find(|(listed, _)| listed == name).map_or(Redirect::Absent, |(_, real)| Redirect::To(real)),
        }
    }
}

impl PromptFiles for OverlayFiles<'_> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        match self.redirect(path) {
            Redirect::Pass => self.inner.read(path),
            Redirect::To(real) => self.inner.read(real),
            Redirect::Absent => None,
        }
    }

    fn exists(&self, path: &Path) -> bool {
        match self.redirect(path) {
            Redirect::Pass => self.inner.exists(path),
            Redirect::To(real) => self.inner.exists(real),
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

/// The preset a new Lead conversation on `model` is created with, and the knobs frozen with it from the same load: the
/// active one when it resolves and its `appliesTo` names the Lead role and a pattern matching the model; `None` for
/// `mixdog` and every other case.
pub(super) fn harness_pin(files: &dyn PromptFiles, plugin_root: &Path, data_dir: &Path, model: &str) -> Option<(String, HarnessKnobs)> {
    let active = harness::read_active(&Via(files), data_dir);
    if let Some(failure) = &active.failure {
        warn_once(format!("{} is unusable, {} stands in: {}", harness::ACTIVE_FILE, active.preset_id, described(failure)));
    }
    if active.preset_id == harness::MIXDOG {
        return None;
    }
    let loaded = match load(files, plugin_root, data_dir, &active.preset_id) {
        Ok(loaded) => loaded,
        Err(failure) => {
            warn_once(format!("active preset {} cannot be used, new conversations take mixdog: {}", active.preset_id, described(&failure)));
            return None;
        }
    };
    let applies = loaded.applies_to();
    let model_id = js_trim(model).to_lowercase();
    let leaf = model_id.rsplit('/').next().unwrap_or_default().to_owned();
    let matches = applies.models.iter().any(|pattern| {
        let pattern = js_trim(pattern).to_lowercase();
        route_pattern_matches(&pattern, &model_id) || route_pattern_matches(&pattern, &leaf)
    });
    (applies.roles.iter().any(|role| role == "lead") && matches).then(|| (active.preset_id, loaded.knobs()))
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "test setup builds fixture trees")]
mod tests;
