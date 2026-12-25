//! What only this checkout holds: everything a removal takes away for good. One `git status` does not tell: it says nothing of
//! submodules' ignored files and history, of edits behind index flags, and only warns about folders it may not open.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "every blocking std::fs call in this module is the body of a lane job")]

use std::io::ErrorKind;
use std::path::Path;
use std::path::PathBuf;

use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use tokio_util::sync::CancellationToken;

use crate::error::ScmFailure;
use crate::git::RunOptions;
use crate::git::failure_text;
use crate::repo::on_lane;
use crate::worktree::dependencies::dependency_artefacts;
use crate::worktree::errors;
use crate::worktree::manager::Worktrees;
use crate::worktree::manager::is_snapshot;
use crate::worktree::measure::covered_by;
use crate::worktree::merge::parse_status_entries;
use crate::worktree::registry::WorktreeRecord;
use crate::worktree::removal::no_index_refresh;

/// Submodules count whatever `ignore` their settings say.
const FULL_STATUS: [&str; 6] = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"];
/// The staged state against HEAD, content included.
const STAGED: [&str; 8] = ["diff-index", "--cached", "--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "-z", "HEAD"];
/// Commits no remote branch reaches. A tag fetched from the remote may ask once too often: nothing here tells it from the user's own.
const OWN_COMMITS: [&str; 5] = ["rev-list", "--exclude=refs/remotes/*", "--all", "--not", "--remotes"];

/// What `git status` of the checkout leaves unsaid, named from its top.
#[derive(Default)]
pub(crate) struct Unsaid {
    /// Changed files inside submodules, and edited files behind a skip-worktree or assume-unchanged flag.
    pub edits: Vec<String>,
    /// Ignored entries inside submodules, and the dependency artefacts there.
    pub ignored: Vec<String>,
    pub artefacts: Vec<String>,
    /// Submodules with commits or stashes that exist only in their git folder, which goes with the worktree.
    pub submodules: Vec<String>,
    /// Folders nobody could look into, and submodules git fails in.
    pub unreadable: Vec<String>,
    state: Vec<String>,
}

/// What a removal by hand would take away.
#[derive(Default)]
pub(crate) struct Holdings {
    pub dirty: Vec<String>,
    pub ignored: Vec<String>,
    /// [`Unsaid::submodules`].
    pub submodules: Vec<String>,
    /// [`Unsaid::unreadable`].
    pub unreadable: Vec<String>,
    /// The kinds, staged contents and commits behind the names, for the fingerprint.
    state: Vec<String>,
}

impl Holdings {
    pub(crate) fn is_empty(&self) -> bool {
        self.dirty.is_empty() && self.ignored.is_empty() && self.submodules.is_empty() && self.unreadable.is_empty()
    }
}

/// One entry of an index listing (`ls-files -s -v -z`): the submodules, and the files whose edits git does not report.
#[derive(Default)]
struct IndexListing {
    submodules: Vec<String>,
    /// Object id and name.
    hidden: Vec<(String, String)>,
}

fn index_listing(listing: &str) -> Option<IndexListing> {
    let mut found = IndexListing::default();
    for entry in listing.split_terminator('\0') {
        let (head, name) = entry.split_once('\t')?;
        let mut head = head.split(' ');
        let (tag, mode, oid) = (head.next()?, head.next()?, head.next()?);
        if mode == "160000" {
            found.submodules.push(name.to_owned());
        } else if tag == "S" || tag.starts_with(|c: char| c.is_ascii_lowercase()) {
            found.hidden.push((oid.to_owned(), name.to_owned()));
        }
    }
    found.submodules.dedup();
    Some(found)
}

fn under(folder: &str, name: &str) -> String {
    if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
}

/// The git folder a submodule's checkout points to; `None` when it is the checkout's own `.git` folder.
fn git_folder(checkout: &Path) -> Option<PathBuf> {
    let link = std::fs::read_to_string(checkout.join(".git")).ok()?;
    std::fs::canonicalize(checkout.join(link.strip_prefix("gitdir:")?.trim())).ok()
}

/// Nothing is there. What cannot be asked about is not absent.
fn absent(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_err_and(|error| matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory))
}

/// The submodule git folders below `git_dir`, nested ones included, with their names, and the folders that could not be looked
/// into. They stay when a submodule loses its checkout (`deinit`, a branch without it), and `git status` never tells.
fn module_folders(git_dir: &Path) -> (Vec<(String, PathBuf)>, Vec<String>) {
    let top = git_dir.join("modules");
    let name = |path: &Path| path.strip_prefix(&top).ok().filter(|rest| !rest.as_os_str().is_empty()).unwrap_or(path).to_string_lossy().replace('\\', "/");
    let (mut found, mut unreadable, mut folders) = (Vec::new(), Vec::new(), vec![top.clone()]);
    while let Some(folder) = folders.pop() {
        if absent(&folder) {
            continue;
        }
        let listed: std::io::Result<Vec<_>> =
            std::fs::read_dir(&folder).and_then(|entries| entries.map(|entry| entry.and_then(|entry| Ok((entry.path(), entry.file_type()?)))).collect());
        let Ok(entries) = listed else {
            unreadable.push(name(&folder));
            continue;
        };
        for (path, _) in entries.into_iter().filter(|(_, kind)| kind.is_dir()) {
            // A damaged one counts too: git then fails in it, and it is named.
            if absent(&path.join("HEAD")) && (absent(&path.join("objects")) || absent(&path.join("refs"))) {
                folders.push(path);
                continue;
            }
            folders.push(path.join("modules"));
            match std::fs::canonicalize(&path) {
                Ok(folder) => found.push((name(&path), folder)),
                Err(_) => unreadable.push(name(&path)),
            }
        }
    }
    found.sort_unstable();
    (found, unreadable)
}

fn cannot_list(folder: &Path) -> bool {
    match std::fs::read_dir(folder) {
        Ok(mut entries) => entries.any(|entry| entry.is_err()),
        Err(error) => error.kind() == ErrorKind::PermissionDenied || std::fs::symlink_metadata(folder).is_ok_and(|meta| meta.is_dir()),
    }
}

/// Adds `name` with its size and time; `true`: it is a folder to look into. A link is the link itself.
fn hash_entry(hash: &mut Sha256, name: &[u8], meta: &std::io::Result<std::fs::Metadata>) -> bool {
    hash.update((name.len() as u64).to_le_bytes());
    hash.update(name);
    let Ok(meta) = meta else {
        hash.update(b"-");
        return false;
    };
    if meta.is_dir() {
        hash.update(b"d");
        return true;
    }
    let modified = meta.modified().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |since| since.as_nanos());
    hash.update(b"f");
    hash.update(meta.len().to_le_bytes());
    hash.update(modified.to_le_bytes());
    false
}

/// Adds the entry `named` of `top` and everything below it; what could not be looked into goes to `unreadable`.
fn hash_tree(hash: &mut Sha256, top: &Path, named: &str, unreadable: &mut Vec<String>) {
    let mut unseen = |path: &Path| unreadable.push(path.strip_prefix(top).unwrap_or(path).to_string_lossy().replace('\\', "/"));
    let refused = |meta: &std::io::Result<std::fs::Metadata>| meta.as_ref().is_err_and(|error| error.kind() != ErrorKind::NotFound);
    let root = top.join(named);
    let mut folders = Vec::new();
    let meta = std::fs::symlink_metadata(&root);
    if refused(&meta) {
        unseen(&root);
    }
    if hash_entry(hash, named.as_bytes(), &meta) {
        folders.push(root);
    }
    while let Some(folder) = folders.pop() {
        mixdog_rt::job_progress();
        let listed: std::io::Result<Vec<_>> = std::fs::read_dir(&folder).and_then(|entries| entries.collect());
        let Ok(entries) = listed else {
            hash.update(b"?");
            unseen(&folder);
            continue;
        };
        let mut entries: Vec<_> = entries.into_iter().map(|entry| (entry.file_name(), entry)).collect();
        entries.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
        for (name, entry) in entries {
            let meta = entry.metadata();
            if refused(&meta) {
                unseen(&entry.path());
            }
            if hash_entry(hash, name.as_encoded_bytes(), &meta) {
                folders.push(entry.path());
            }
        }
        hash.update(b"/");
    }
}

impl Worktrees {
    /// The full status of the repository at `path`, ignored entries included, and the folders git could not open: it leaves
    /// those out of the answer and only warns about them.
    pub(crate) async fn full_status(&self, path: &Path, cancel: &CancellationToken) -> Result<(String, Vec<String>), ScmFailure> {
        let mut options = no_index_refresh();
        // The warnings are read below; a translation may quote the name in another way.
        options.extra_env.extend(["LC_ALL", "LANGUAGE"].map(|name| (name.to_owned(), "C".to_owned())));
        let out = self.scm().git.outcome(cancel, path, &FULL_STATUS, &options).await?;
        if !out.success() {
            return Err(ScmFailure::git(failure_text(&out, &FULL_STATUS)));
        }
        let mut warned: Vec<String> = out
            .stderr_text()
            .lines()
            .filter_map(|line| line.split_once('\'')?.1.rsplit_once('\''))
            .map(|(name, _)| name.trim_end_matches('/').to_owned())
            .collect();
        if !warned.is_empty() {
            let top = path.to_path_buf();
            warned = on_lane(self.scm().lane, cancel, move || {
                warned.retain(|name| cannot_list(&top.join(name)));
                warned
            })
            .await?;
        }
        Ok((out.stdout_text(), warned))
    }

    /// [`Unsaid`] of the checkout and of every submodule initialized in it, nested ones included.
    pub(crate) async fn unsaid(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Unsaid, ScmFailure> {
        let top = PathBuf::from(&record.path);
        let mut unsaid = Unsaid::default();
        let git_dir = self.scm().open(&top, cancel).await?.identity.git_dir.clone();
        let mut seen = Vec::new();
        // Beside each folder, the commit it had when the worktree was made: that one came from elsewhere.
        let mut folders = vec![(String::new(), record.base_commit.clone())];
        while let Some((folder, base)) = folders.pop() {
            match self.look_into(&top, &folder, base.as_deref(), &mut unsaid, &mut seen, cancel).await {
                Ok(submodules) => folders.extend(submodules),
                Err(error) if folder.is_empty() || matches!(error, ScmFailure::Cancelled) => return Err(error),
                Err(_) => unsaid.unreadable.push(folder),
            }
        }
        let (left, unreadable) = on_lane(self.scm().lane, cancel, move || {
            let (mut left, unreadable) = module_folders(&git_dir);
            left.retain(|(_, folder)| !seen.contains(folder));
            (left, unreadable)
        })
        .await?;
        unsaid.unreadable.extend(unreadable);
        for (name, folder) in left {
            // Its settings name a checkout that is gone, where git would fail to start.
            match self.note_own_commits(&folder, &name, &["--git-dir=.", "--work-tree=."], None, &mut unsaid, cancel).await {
                Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
                Err(_) => unsaid.unreadable.push(name),
                Ok(()) => {}
            }
        }
        Ok(unsaid)
    }

    /// Adds what `folder` holds, the checkout's top when it is empty; its submodules with the commits `base` had for them.
    async fn look_into(
        &self,
        top: &Path,
        folder: &str,
        base: Option<&str>,
        unsaid: &mut Unsaid,
        seen: &mut Vec<PathBuf>,
        cancel: &CancellationToken,
    ) -> Result<Vec<(String, Option<String>)>, ScmFailure> {
        let path = if folder.is_empty() { top.to_path_buf() } else { top.join(folder) };
        if !folder.is_empty() {
            self.look_into_submodule(&path, folder, base, unsaid, cancel).await?;
        }
        let listing = self.scm().git.text(cancel, &path, &["ls-files", "-s", "-v", "-z"], &RunOptions::listing()).await?;
        let IndexListing { submodules, hidden } = index_listing(&listing).ok_or_else(|| errors::busy_text("The index could not be read.".into()))?;
        unsaid.edits.extend(self.hidden_edits(&path, hidden, cancel).await?.iter().map(|name| under(folder, name)));
        let mut found = Vec::new();
        for (submodule, git_folder) in self.checked_out(&path, submodules, cancel).await? {
            seen.extend(git_folder);
            let commit = match base {
                Some(base) => {
                    let spec = format!("{base}:{submodule}");
                    let out = self.scm().git.outcome(cancel, &path, &["rev-parse", "--verify", "-q", &spec], &RunOptions::read()).await?;
                    out.success().then(|| out.stdout_text().trim().to_owned())
                }
                None => None,
            };
            found.push((under(folder, &submodule), commit));
        }
        Ok(found)
    }

    async fn look_into_submodule(
        &self,
        path: &Path,
        folder: &str,
        base: Option<&str>,
        unsaid: &mut Unsaid,
        cancel: &CancellationToken,
    ) -> Result<(), ScmFailure> {
        let (status, unreadable) = self.full_status(path, cancel).await?;
        unsaid.unreadable.extend(unreadable.iter().map(|name| under(folder, name)));
        let (ignored, changed): (Vec<_>, Vec<_>) = parse_status_entries(&status).into_iter().partition(|(code, _)| code == "!!");
        if !ignored.is_empty() {
            unsaid.ignored.extend(ignored.iter().map(|(_, name)| under(folder, name)));
            unsaid.artefacts.extend(dependency_artefacts(self.scm(), cancel, path).await?.iter().map(|artefact| under(folder, artefact)));
        }
        if !changed.is_empty() {
            unsaid.state.push(self.staged(path, cancel).await?);
        }
        for (code, name) in changed {
            let name = under(folder, &name);
            unsaid.state.push(format!("{code} {name}"));
            unsaid.edits.push(name);
        }
        self.note_own_commits(path, folder, &[], base, unsaid, cancel).await
    }

    async fn note_own_commits(
        &self,
        path: &Path,
        name: &str,
        options: &[&str],
        base: Option<&str>,
        unsaid: &mut Unsaid,
        cancel: &CancellationToken,
    ) -> Result<(), ScmFailure> {
        let mut args = [options, &OWN_COMMITS].concat();
        args.extend(base);
        let options = RunOptions { read_limit: false, ..RunOptions::listing() };
        let own = match self.scm().git.text(cancel, path, &args, &options).await {
            // The submodule may never have fetched that commit.
            Err(error) if base.is_some() && !matches!(error, ScmFailure::Cancelled) => {
                self.scm().git.text(cancel, path, &args[..args.len() - 1], &options).await?
            }
            own => own?,
        };
        if !own.trim().is_empty() {
            unsaid.submodules.push(name.to_owned());
            unsaid.state.push(own);
        }
        Ok(())
    }

    /// Of the submodules `names` of the repository at `path`, the ones with a checkout, and their [`git_folder`]. Without a
    /// `.git` of its own, git run in the folder would answer for the repository around it.
    async fn checked_out(&self, path: &Path, names: Vec<String>, cancel: &CancellationToken) -> Result<Vec<(String, Option<PathBuf>)>, ScmFailure> {
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let top = path.to_path_buf();
        on_lane(self.scm().lane, cancel, move || {
            let checkouts = names.into_iter().map(|name| (top.join(&name), name));
            checkouts.filter(|(folder, _)| !absent(&folder.join(".git"))).map(|(folder, name)| (name, git_folder(&folder))).collect()
        })
        .await
    }

    /// Of the files `hidden` behind index flags, the ones on disk whose content is not the index's. A sparse checkout flags
    /// thousands of files that are not there at all.
    async fn hidden_edits(&self, path: &Path, mut hidden: Vec<(String, String)>, cancel: &CancellationToken) -> Result<Vec<String>, ScmFailure> {
        if hidden.is_empty() {
            return Ok(Vec::new());
        }
        let top = path.to_path_buf();
        let hidden = on_lane(self.scm().lane, cancel, move || {
            hidden.retain(|(_, name)| !absent(&top.join(name)));
            hidden
        })
        .await?;
        // `--stdin-paths` reads one name per line and unquotes one that starts with a quote.
        let unnameable = |name: &str| name.contains('\n') || name.starts_with('"');
        let input: String = hidden.iter().filter(|(_, name)| !unnameable(name)).map(|(_, name)| format!("{name}\n")).collect();
        let mut hashed = Vec::new();
        if !input.is_empty() {
            let options = RunOptions { input: Some(input.into_bytes()), read_limit: false, ..RunOptions::listing() };
            let out = self.scm().git.outcome(cancel, path, &["hash-object", "--stdin-paths"], &options).await?;
            // One file git cannot read fails them all: then none is known to be unchanged.
            if out.success() {
                hashed = out.stdout_text().lines().map(str::to_owned).collect();
            }
        }
        let mut hashed = hashed.into_iter();
        Ok(hidden.into_iter().filter(|(oid, name)| unnameable(name) || hashed.next().as_ref() != Some(oid)).map(|(_, name)| name).collect())
    }

    async fn staged(&self, path: &Path, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        // Without a commit there is no HEAD to compare with, and the names say it all.
        Ok(self.scm().git.outcome(cancel, path, &STAGED, &no_index_refresh()).await?.stdout_text())
    }

    pub(crate) async fn holdings(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Holdings, ScmFailure> {
        let path = PathBuf::from(&record.path);
        if is_snapshot(record) || !path.exists() {
            return Ok(Holdings { dirty: self.dirty_paths(record, cancel).await?, ..Holdings::default() });
        }
        let (status, mut unreadable) = self.full_status(&path, cancel).await?;
        let (identity, includes) = (Self::identity_path(record), self.include_roots(record));
        let (mut dirty, mut ignored, mut state) = (Vec::new(), Vec::new(), Vec::new());
        for (code, name) in parse_status_entries(&status) {
            if code == "!!" {
                ignored.push(name);
            } else if name != identity && !includes.iter().any(|root| covered_by(root, &name)) {
                state.push(format!("{code} {name}"));
                dirty.push(name);
            }
        }
        if !dirty.is_empty() {
            state.push(self.staged(&path, cancel).await?);
        }
        dirty.extend(self.modified_include_copies(record, cancel).await?);
        let mut artefacts = if ignored.is_empty() { Vec::new() } else { dependency_artefacts(self.scm(), cancel, &path).await? };
        let unsaid = self.unsaid(record, cancel).await?;
        dirty.extend(unsaid.edits);
        ignored.extend(unsaid.ignored);
        artefacts.extend(unsaid.artefacts);
        unreadable.extend(unsaid.unreadable);
        state.extend(unsaid.state);
        let ignored = self.unreproducible_ignored(record, ignored, artefacts, cancel).await?;
        Ok(Holdings { dirty, ignored, submodules: unsaid.submodules, unreadable, state })
    }

    /// A fingerprint of everything the removal would lose: HEAD, `operation` and unmerged count, the kind and staged content of
    /// every entry, own commits of submodules, and each file with its size and time. Git names a folder as one entry, so the
    /// folders are walked: a listing per folder and no content, far less than the deletion does in the same folders. What an
    /// install or rebuild restores is not among them. Folders the walk cannot look into are added to `holdings.unreadable`.
    pub(crate) async fn found_in_checkout(
        &self,
        record: &WorktreeRecord,
        operation: (bool, u64),
        holdings: &mut Holdings,
        cancel: &CancellationToken,
    ) -> Result<String, ScmFailure> {
        let head = self.checkout_head_commit(record, cancel).await?;
        let Holdings { dirty, ignored, submodules, unreadable, state } = &*holdings;
        let state = json!([head, operation, dirty, ignored, submodules, unreadable, state]).to_string();
        let mut named = [&dirty[..], &ignored[..]].concat();
        let top = PathBuf::from(&record.path);
        let (found, unreadable) = on_lane(self.scm().lane, cancel, move || {
            let mut hash = Sha256::new();
            hash.update(state);
            named.sort_unstable();
            named.dedup();
            let mut unreadable = Vec::new();
            for name in &named {
                hash_tree(&mut hash, &top, name, &mut unreadable);
            }
            (hash.finalize().iter().take(16).map(|byte| format!("{byte:02x}")).collect::<Vec<_>>().concat(), unreadable)
        })
        .await?;
        holdings.unreadable.extend(unreadable);
        holdings.unreadable.sort_unstable();
        holdings.unreadable.dedup();
        Ok(found)
    }
}
