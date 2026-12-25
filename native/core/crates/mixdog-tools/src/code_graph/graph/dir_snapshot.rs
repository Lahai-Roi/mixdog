//! The warm check of a graph's inventory: the non-ignored directories and ignore files a full walk saw, read again by
//! parallel `read_dir` instead of walking the tree.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use mixdog_graph::MAX_FILE_BYTES;
use mixdog_graph::lang::{lang_for, lang_static};
use rayon::prelude::*;
use sha2::{Digest, Sha256};

use super::{Graph, rel_of, stamp_of};
use crate::code_graph::cache::is_cancelled;

type FileStamp = (u64, u64);
type IgnoreFileStamp = (PathBuf, Option<FileStamp>);

const IGNORE_FILE_NAMES: [&str; 3] = [".gitignore", ".ignore", ".rgignore"];

/// One directory as it was before the walk read it.
struct DirListing {
    subdirs: Vec<Box<OsStr>>,
    ignore_files: Vec<IgnoreFileStamp>,
    /// Basenames of the regular files a graph may index: of a known language, `len <= MAX_FILE_BYTES`.
    eligible: Vec<OsString>,
}

impl DirListing {
    fn read(dir: &Path) -> Option<Self> {
        let mut listing = Self { subdirs: Vec::new(), ignore_files: Vec::new(), eligible: Vec::new() };
        for entry in std::fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let ft = entry.file_type().ok()?;
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            if ft.is_dir() {
                listing.subdirs.push(name.into_boxed_os_str());
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            if IGNORE_FILE_NAMES.contains(&&*name.to_string_lossy()) {
                let stamp = entry.metadata().ok().and_then(|m| stamp_of(&m));
                listing.ignore_files.push((entry.path(), stamp));
                continue;
            }
            if Path::new(&name).extension().and_then(|s| s.to_str()).and_then(lang_for).is_none() {
                continue;
            }
            if entry.metadata().is_ok_and(|meta| meta.len() <= MAX_FILE_BYTES) {
                listing.eligible.push(name);
            }
        }
        Some(listing)
    }
}

#[cfg(test)]
type ListingHook = (PathBuf, Box<dyn FnOnce() + Send>);

/// Each runs once the folder it names has been listed, before the walk reads that folder, on the thread that listed it. Tests
/// running at once in one process each name a folder of their own.
#[cfg(test)]
pub(in crate::code_graph) static AFTER_LISTING: Mutex<Vec<ListingHook>> = Mutex::new(Vec::new());

/// What the directories of a full walk held before the walk read them. Whatever appears in one later is not in its listing, so
/// [`DirSnapshot::verify`] meets it as unknown; read after the walk, it would pass for something the ignore rules hide.
pub(super) struct DirListings {
    /// The ignore-rule files of the root and of the directories above it.
    above: Vec<IgnoreFileStamp>,
    dirs: Mutex<HashMap<PathBuf, DirListing>>,
}

impl DirListings {
    pub(super) fn new(root: &Path) -> Self {
        let mut above = Vec::new();
        for ancestor in root.ancestors() {
            let exclude = ancestor.join(".git").join("info").join("exclude");
            for path in IGNORE_FILE_NAMES.map(|name| ancestor.join(name)).into_iter().chain([exclude]) {
                let stamp = std::fs::metadata(&path).ok().and_then(|m| stamp_of(&m));
                above.push((path, stamp));
            }
        }
        Self { above, dirs: Mutex::default() }
    }

    /// Lists `dir`; one that cannot be read has no listing, and a walk that visits it gets no snapshot.
    pub(super) fn add(&self, dir: &Path) {
        if let Some(listing) = DirListing::read(dir) {
            self.dirs.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(dir.to_path_buf(), listing);
        }
        #[cfg(test)]
        {
            let mut hooks = AFTER_LISTING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let hook = hooks.iter().position(|hook| hook.0 == dir).map(|at| hooks.swap_remove(at));
            drop(hooks);
            if let Some((_, hook)) = hook {
                hook();
            }
        }
    }
}

fn ignored_names_digest(names: &mut [Vec<u8>]) -> Option<[u8; 32]> {
    if names.is_empty() {
        return None;
    }
    names.sort_unstable();
    let mut hasher = Sha256::new();
    hasher.update((names.len() as u64).to_le_bytes());
    for name in names.iter() {
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name);
    }
    Some(hasher.finalize().into())
}

/// `(rel_dir, ignored_digest)` for one non-ignored directory visited under `root` (`""` for root).
type DirDigestEntry = (Box<str>, Option<[u8; 32]>);

/// Joins a `/` relative directory path onto `root` component-by-component so Windows verbatim
/// (`\\?\`) roots keep native separators.
fn join_rel_dir(root: &Path, rel_dir: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    if !rel_dir.is_empty() {
        for comp in rel_dir.split('/') {
            path.push(comp);
        }
    }
    path
}

/// Snapshot of the non-ignored directory set and ignore files discovered by a full inventory walk,
/// allowing subsequent warm reconciles to verify the entire tree via parallel `read_dir` without
/// re-parsing `.gitignore` globs or allocating/sorting all file entries.
pub(in crate::code_graph) struct DirSnapshot {
    /// `(rel_dir, ignored_digest)` for every non-ignored directory visited under `root`
    /// (`""` for root). `ignored_digest` hashes the sorted basenames of classified regular files
    /// (`len <= MAX_FILE_BYTES`) directly inside the directory that were ignored during the walk,
    /// keeping snapshot memory O(visited dirs) regardless of ignored-file count.
    dirs: Box<[DirDigestEntry]>,
    /// Sorted `(dir_idx, child_name)` for all child directories (both visited and ignored/excluded)
    /// observed directly under `dirs`, avoiding duplicated full ancestor path prefixes.
    known_subdirs: Box<[(u32, Box<OsStr>)]>,
    /// Sorted ignore-rule files (`.gitignore`, `.ignore`, `.rgignore`, `.git/info/exclude`) and their `(size, mtime_ns)`.
    ignore_files: Box<[IgnoreFileStamp]>,
}

/// Result of synchronous `DirSnapshot::verify` on a warm reconcile.
pub(in crate::code_graph) enum FastVerify {
    /// Zero files added, removed, or stamp-changed; structure and ignore rules unchanged.
    Unchanged,
    /// Only existing indexed files changed `(size, mtime_ns)`; structure and ignore rules unchanged.
    Modified(Vec<String>),
    /// New/deleted file, new directory, ignore-file change, or read_dir failure: run full walk.
    FallbackFullWalk,
    /// Cooperative cancellation flag became true while verifying directories.
    Cancelled,
}

impl DirSnapshot {
    /// The snapshot of a walk that returned the directories `visited_dirs` and the files `indexed_rels`, and left out the
    /// directories `pruned` names. Of the rest of a directory's listing only what the ignore rules exclude counts as ignored:
    /// anything else was gone when the walk came by, and is left out, so that [`Self::verify`] meets it as unknown.
    pub(super) fn build(
        root: &Path,
        mut visited_dirs: Vec<PathBuf>,
        listings: &DirListings,
        indexed_rels: &HashSet<&str>,
        pruned: impl Fn(&Path) -> bool + Sync,
        cancel: Option<&AtomicBool>,
    ) -> Option<Arc<Self>> {
        if is_cancelled(cancel) {
            return None;
        }
        visited_dirs.sort_unstable();
        visited_dirs.dedup();
        let mut listed = std::mem::take(&mut *listings.dirs.lock().unwrap_or_else(std::sync::PoisonError::into_inner));
        let mut dirs: Vec<(&Path, String, DirListing)> = Vec::with_capacity(visited_dirs.len());
        for dir in &visited_dirs {
            let rel = if dir == root {
                String::new()
            } else {
                match rel_of(root, dir) {
                    Some(r) => r,
                    None => continue,
                }
            };
            dirs.push((dir.as_path(), rel, listed.remove(dir)?));
        }

        let rules = mixdog_graph::classified_walk(root).build_matchers().pop()?;
        let judged: Option<Vec<(DirDigestEntry, DirListing)>> = dirs
            .into_par_iter()
            .map_init(
                || rules.clone(),
                |rules, (dir, dir_rel, mut listing)| {
                    if is_cancelled(cancel) {
                        return None;
                    }
                    let below_root = dir.strip_prefix(root).ok()?;
                    let mut ignored_names: Vec<Vec<u8>> = Vec::new();
                    for name in &listing.eligible {
                        let name_str = name.to_string_lossy();
                        let rel = if dir_rel.is_empty() { name_str.into_owned() } else { format!("{dir_rel}/{name_str}") };
                        if !indexed_rels.contains(rel.as_str()) && rules.matched(below_root.join(name), false).is_ignore() {
                            ignored_names.push(name.as_encoded_bytes().to_vec());
                        }
                    }
                    listing.subdirs.retain(|name| {
                        let path = dir.join(&**name);
                        visited_dirs.binary_search(&path).is_ok() || pruned(&path) || rules.matched(below_root.join(&**name), true).is_ignore()
                    });
                    Some(((dir_rel.into_boxed_str(), ignored_names_digest(&mut ignored_names)), listing))
                },
            )
            .collect();

        let judged = judged?;
        if is_cancelled(cancel) {
            return None;
        }
        let mut known_subdirs: Vec<(u32, Box<OsStr>)> = Vec::new();
        let mut ignore_map: HashMap<PathBuf, Option<(u64, u64)>> = HashMap::new();
        let mut dir_entries: Vec<DirDigestEntry> = Vec::with_capacity(judged.len());
        for (dir_idx, (entry, listing)) in judged.into_iter().enumerate() {
            let dir_idx = dir_idx as u32;
            for sub in listing.subdirs {
                known_subdirs.push((dir_idx, sub));
            }
            for (p, st) in listing.ignore_files {
                ignore_map.insert(p, st);
            }
            dir_entries.push(entry);
        }
        known_subdirs.sort_unstable();
        for (path, stamp) in &listings.above {
            ignore_map.entry(path.clone()).or_insert(*stamp);
        }
        let mut ignore_files: Vec<(PathBuf, Option<(u64, u64)>)> = ignore_map.into_iter().collect();
        ignore_files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Some(Arc::new(Self {
            dirs: dir_entries.into_boxed_slice(),
            known_subdirs: known_subdirs.into_boxed_slice(),
            ignore_files: ignore_files.into_boxed_slice(),
        }))
    }

    pub(super) fn verify(&self, base: &Graph, cancel: Option<&AtomicBool>) -> FastVerify {
        for (path, prev_stamp) in self.ignore_files.iter() {
            if is_cancelled(cancel) {
                return FastVerify::Cancelled;
            }
            let now = std::fs::metadata(path).ok().and_then(|m| stamp_of(&m));
            if now != *prev_stamp {
                return FastVerify::FallbackFullWalk;
            }
        }
        let root = base.root();
        let fallback = AtomicBool::new(false);
        let seen_indexed = AtomicUsize::new(0);
        let modified: Mutex<Vec<String>> = Mutex::new(Vec::new());

        self.dirs.par_iter().enumerate().for_each(|(dir_idx, (dir_rel, expected_ignored))| {
            if fallback.load(Ordering::Relaxed) || is_cancelled(cancel) {
                return;
            }
            let dir_path = join_rel_dir(root, dir_rel);
            let Ok(rd) = std::fs::read_dir(&dir_path) else {
                fallback.store(true, Ordering::Relaxed);
                return;
            };
            let dir_idx = dir_idx as u32;
            let mut local_seen = 0usize;
            let mut local_mod: Vec<String> = Vec::new();
            let mut local_ignored: Vec<Vec<u8>> = Vec::new();
            for entry in rd {
                if is_cancelled(cancel) {
                    return;
                }
                let Ok(entry) = entry else {
                    fallback.store(true, Ordering::Relaxed);
                    return;
                };
                let Ok(ft) = entry.file_type() else {
                    fallback.store(true, Ordering::Relaxed);
                    return;
                };
                if ft.is_symlink() {
                    continue;
                }
                let name = entry.file_name();
                if ft.is_dir() {
                    let sub_name = name.as_os_str();
                    if self.known_subdirs.binary_search_by(|(d, n)| d.cmp(&dir_idx).then_with(|| n.as_ref().cmp(sub_name))).is_err() {
                        fallback.store(true, Ordering::Relaxed);
                        return;
                    }
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                let name_str = name.to_string_lossy();
                if IGNORE_FILE_NAMES.contains(&&*name_str) {
                    let path = entry.path();
                    if self.ignore_files.binary_search_by(|(known, _)| known.cmp(&path)).is_err() {
                        fallback.store(true, Ordering::Relaxed);
                        return;
                    }
                    continue;
                }
                let Some(lang) = Path::new(&name).extension().and_then(|s| s.to_str()).and_then(lang_for) else {
                    continue;
                };
                let Ok(meta) = entry.metadata() else {
                    fallback.store(true, Ordering::Relaxed);
                    return;
                };
                let rel = if dir_rel.is_empty() { name_str.into_owned() } else { format!("{dir_rel}/{name_str}") };
                if let Some(node) = base.node(&rel) {
                    if meta.len() > MAX_FILE_BYTES {
                        fallback.store(true, Ordering::Relaxed);
                        return;
                    }
                    local_seen += 1;
                    if stamp_of(&meta) != node.fingerprint || node.lang != lang_static(lang) {
                        local_mod.push(rel);
                    }
                } else if meta.len() <= MAX_FILE_BYTES {
                    if expected_ignored.is_none() {
                        fallback.store(true, Ordering::Relaxed);
                        return;
                    }
                    local_ignored.push(name.as_encoded_bytes().to_vec());
                }
            }
            if ignored_names_digest(&mut local_ignored) != *expected_ignored {
                fallback.store(true, Ordering::Relaxed);
                return;
            }
            seen_indexed.fetch_add(local_seen, Ordering::Relaxed);
            if !local_mod.is_empty() {
                modified.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend(local_mod);
            }
        });

        if is_cancelled(cancel) {
            return FastVerify::Cancelled;
        }
        if fallback.load(Ordering::Relaxed) || seen_indexed.load(Ordering::Relaxed) != base.nodes.len() {
            return FastVerify::FallbackFullWalk;
        }
        let mut modified = modified.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner);
        if modified.is_empty() {
            FastVerify::Unchanged
        } else {
            modified.sort_unstable();
            FastVerify::Modified(modified)
        }
    }

    pub(super) fn heap_bytes(&self) -> u64 {
        let dirs: u64 = self.dirs.iter().map(|(r, _)| (std::mem::size_of::<DirDigestEntry>() + r.len()) as u64).sum();
        let subdirs: u64 = self.known_subdirs.iter().map(|(_, n)| (std::mem::size_of::<(u32, Box<OsStr>)>() + n.len()) as u64).sum();
        let ignores: u64 = self.ignore_files.iter().map(|(p, _)| (std::mem::size_of::<IgnoreFileStamp>() + p.as_os_str().len()) as u64).sum();
        dirs + subdirs + ignores
    }
}
