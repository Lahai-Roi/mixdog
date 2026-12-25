//! A project checkout's uncommitted changes and their move into a new managed worktree
//! (`create` runs it under the repository lock, before the include entries are copied).
//!
//! One scope everywhere: the whole repository checkout (a project in a subfolder included).
//! Detection, snapshot, apply and clear all cover every tracked and untracked path; only an
//! untracked session identity file (`<project>/.mixdog/project.id`) is left out. Ignored files
//! (dependencies, build output, env files) are never carried: they stay in the project folder.
//!
//! A snapshot is two trees taken through a temporary copy of the index, so the checkout is
//! never touched while it is read: `index` (what is staged) and `tree` (the working tree:
//! tracked changes, deletions and untracked files). The carry, in order:
//!   1. refuse what cannot move faithfully ([`Worktrees::assert_carryable`]);
//!   2. snapshot the project checkout and keep it at a named recovery ref
//!      (`refs/mixdog/carry/<id>-<time>`: a commit of the working tree whose first parent is
//!      HEAD and whose second parent is the commit of the index);
//!   3. write it into the fresh worktree and verify the worktree snapshots identically;
//!   4. re-snapshot the project checkout (unchanged since 2, else refuse), then clear it:
//!      delete exactly its untracked files and `reset --hard`; verify it is clean.
//!
//! A failure restores the project checkout unless new edits intervene and reports `WORKTREE_DIRTY`
//! (`carry-failed`) with the kept ref. A success returns the ref too: the caller drops it once
//! the whole session move is committed, and restores from it if anything after the carry fails.
//! A creation that ended with its process is settled from the ref too ([`Worktrees::settle_carried`]).
//!
//! Sessions are kept out by the caller (the project folder is held and must be quiet), but a
//! process outside Mixdog can still write between the final comparison and the clear; such a
//! write is not captured.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "every blocking std::fs call in this module is the body of a lane job")]

use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use mixdog_protocol::DirtyFiles;
use tokio_util::sync::CancellationToken;

use crate::error::ScmFailure;
use crate::git::RunOptions;
use crate::git::nul_records;
use crate::inspect::status::path_text;
use crate::locks::path_key;
use crate::repo::on_lane;
use crate::repo::operation_in_progress;
use crate::repo::operation_verb;
use crate::worktree::errors::DirtyDetail;
use crate::worktree::housekeeping::repo_cwd;
use crate::worktree::include;
use crate::worktree::manager::Worktrees;
use crate::worktree::registry::WorktreeRecord;
use crate::worktree::removal::INTERRUPTED_CREATION;
use crate::worktree::removal::snapshot_in_use;

const IDENTITY_PATH: &str = ".mixdog/project.id";
const RECOVERY_REF_PREFIX: &str = "refs/mixdog/carry/";
/// In a worktree record: the git dir of the checkout its changes were carried from.
pub(crate) const PROJECT_GIT_DIR: &str = "projectGitDir";
/// In a worktree record: how far the settling of its carry came. `restoring`, then `restored`: the changes go back to the
/// project folder; `left`: it cannot take them and only the recovery ref names them; `told`: the session works with them.
pub(crate) const CARRY_STATE: &str = "carryState";
/// The warning of a worktree that holds changes of the project folder its session never followed.
pub const CARRIED_CHANGES: &str = "carried-changes";
/// Untracked files beyond these limits are refused rather than snapshotted.
pub(crate) const UNTRACKED_MAX_BYTES: u64 = 256 * 1024 * 1024;
pub(crate) const UNTRACKED_MAX_FILES: usize = 10_000;
const CHECK_ATTR_CHUNK: usize = 200;
/// `CE_INTENT_TO_ADD` in an index entry's flags (`git add -N`).
const INTENT_TO_ADD_FLAG: u64 = 0x2000_0000;
/// Recovery commits are Mixdog's own, independent of the user's identity config.
pub(crate) const COMMIT_ENV: [(&str, &str); 4] =
    [("GIT_AUTHOR_NAME", "Mixdog"), ("GIT_AUTHOR_EMAIL", "mixdog@localhost"), ("GIT_COMMITTER_NAME", "Mixdog"), ("GIT_COMMITTER_EMAIL", "mixdog@localhost")];

pub(crate) fn identity_path(project_subdir: &str) -> String {
    if project_subdir.is_empty() { IDENTITY_PATH.to_owned() } else { format!("{project_subdir}/{IDENTITY_PATH}") }
}

/// What [`Worktrees::settle_carried`] leaves to do.
pub(crate) enum Settled {
    /// The rollback, unless the worktree holds more by then than was carried, which is at this recovery ref.
    RollBack(Option<String>),
    /// Nothing: the project folder cannot take the changes, or someone worked in the worktree since. It is kept.
    Kept,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusRow {
    pub path: String,
    pub untracked: bool,
    pub unmerged: bool,
    pub submodule: bool,
    pub(crate) index_changed: bool,
    pub(crate) worktree_changed: bool,
}

/// `git status --porcelain=v2 -z` rows: path, untracked, unmerged, submodule, and index/worktree flags.
pub fn parse_status_v2(raw: &str) -> Vec<StatusRow> {
    let mut rows = Vec::new();
    let mut fields = nul_records(raw);
    while let Some(field) = fields.next() {
        let kind = field.chars().next().unwrap_or(' ');
        if kind == '?' {
            rows.push(StatusRow {
                path: field[2..].to_owned(),
                untracked: true,
                unmerged: false,
                submodule: false,
                index_changed: false,
                worktree_changed: true,
            });
            continue;
        }
        // Leading fields before the path: 1 → 8, 2 → 9 (then the original path), u → 10.
        let lead = match kind {
            '1' => 8,
            '2' => 9,
            'u' => 10,
            _ => continue,
        };
        let parts: Vec<&str> = field.split(' ').collect();
        let (index_changed, worktree_changed) = if kind == 'u' {
            (true, true)
        } else {
            let mut xy = parts.get(1).copied().unwrap_or("..").chars();
            let x = xy.next().unwrap_or('.');
            let y = xy.next().unwrap_or('.');
            (x != '.', y != '.')
        };
        rows.push(StatusRow {
            path: parts.iter().skip(lead).copied().collect::<Vec<_>>().join(" "),
            untracked: false,
            unmerged: kind == 'u',
            submodule: parts.get(2).is_some_and(|p| p.starts_with('S')),
            index_changed,
            worktree_changed,
        });
        if kind == '2' {
            fields.next();
        }
    }
    rows
}

/// One `git status` read of the checkout: the changed rows, their paths, the untracked (not
/// ignored) files (nested repositories end in `/`) and the untracked-and-not-ignored session
/// identity file's path, which is left out of every step.
#[derive(Clone, Debug, Default)]
pub struct Checkout {
    pub rows: Vec<StatusRow>,
    pub files: Vec<String>,
    pub untracked: Vec<String>,
    pub identity: Option<String>,
}

impl Checkout {
    pub(crate) fn snapshot_status(&self) -> SnapshotStatus {
        SnapshotStatus { index_changed: self.rows.iter().any(|r| r.index_changed), worktree_changed: self.rows.iter().any(|r| r.worktree_changed) }
    }
}

/// Already-resolved HEAD commit, HEAD tree, and index path for a checkout, avoiding a duplicate
/// `rev-parse` call inside [`Worktrees::checkout_snapshot_with_hints`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct KnownHead<'a> {
    pub(crate) head: &'a str,
    pub(crate) head_tree: &'a str,
    pub(crate) index_file: &'a Path,
}

/// Summary from a preceding `git status --porcelain=v2` (with no hidden index entries) telling
/// [`Worktrees::checkout_snapshot_with_hints`] which half of the snapshot can be skipped as a no-op.
#[derive(Clone, Copy, Debug)]
pub(crate) struct SnapshotStatus {
    pub(crate) index_changed: bool,
    pub(crate) worktree_changed: bool,
}

/// The state of one checkout as three trees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snap {
    pub head: String,
    pub index: String,
    pub tree: String,
}

struct Hidden {
    skip_worktree: Vec<String>,
    assume_unchanged: Vec<String>,
    intent_to_add: Vec<String>,
    sparse: bool,
}

fn refusal(reason: &str, message: &str) -> DirtyDetail {
    DirtyDetail {
        reason: Some(reason.to_owned()),
        cause: Some(format!("{message} Leave the changes in the project folder instead, or fix this and retry.")),
        ..DirtyDetail::default()
    }
}

/// The refusal naming `paths`, when there are any.
fn refuse_paths(reason: &str, message: &str, paths: &[String]) -> Result<(), ScmFailure> {
    if paths.is_empty() {
        return Ok(());
    }
    let mut detail = refusal(reason, message);
    detail.paths = Some(paths.iter().take(50).cloned().collect());
    Err(detail.failure())
}

/// Parses combined `git ls-files -v --debug -z` output (`<tag> <path> NUL stat… flags: <hex> LF <next>`):
/// returns `(skip_worktree, assume_unchanged, intent_to_add)` paths from one git invocation.
fn parse_ls_files_v_debug_z(raw: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let (mut skip_worktree, mut assume_unchanged, mut intent_to_add) = (Vec::new(), Vec::new(), Vec::new());
    let segments: Vec<&str> = raw.split('\0').collect();
    let Some(first) = segments.first() else {
        return (skip_worktree, assume_unchanged, intent_to_add);
    };
    let mut tagged = *first;
    for segment in segments.iter().skip(1) {
        let Some(tag) = tagged.chars().next() else { break };
        let path = tagged.get(2..).unwrap_or("");
        if tag == 'S' || tag == 's' {
            skip_worktree.push(path.to_owned());
        } else if tag.is_alphabetic() && tag != tag.to_ascii_uppercase() {
            assume_unchanged.push(path.to_owned());
        }
        let Some(at) = segment.find("flags: ") else { break };
        let after = &segment[at + "flags: ".len()..];
        let Some(newline) = after.find('\n') else { break };
        let flags = u64::from_str_radix(after[..newline].trim(), 16).unwrap_or(0);
        if flags & INTENT_TO_ADD_FLAG != 0 {
            intent_to_add.push(path.to_owned());
        }
        tagged = &after[newline + 1..];
    }
    (skip_worktree, assume_unchanged, intent_to_add)
}

static NEXT: AtomicU64 = AtomicU64::new(0);

/// Only a target's first non-directory ancestor or the existing target itself can obstruct it.
fn existing_obstructions(root: &Path, paths: &str) -> std::io::Result<(BTreeSet<String>, BTreeSet<String>)> {
    let mut files = BTreeSet::new();
    let mut dirs = BTreeSet::new();
    for path in nul_records(paths) {
        for end in path.match_indices('/').map(|(at, _)| at).chain(std::iter::once(path.len())) {
            let rel = &path[..end];
            let meta = match root.join(rel).symlink_metadata() {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => return Err(error),
            };
            if !meta.is_dir() || meta.is_symlink() || include::is_junction(&meta) {
                files.insert(rel.to_owned());
                break;
            }
            if end == path.len() {
                dirs.insert(format!("{rel}/"));
            }
        }
    }
    Ok((files, dirs))
}

impl crate::engine::Scm {
    pub(super) async fn ignored_obstructions(&self, top: &Path, tree: &str, cancel: &CancellationToken) -> Result<Vec<String>, ScmFailure> {
        // From the destination tree to the current checkout: additions are absent from the destination.
        let args = ["--no-optional-locks", "diff", "--no-ext-diff", "--no-renames", "--name-only", "--diff-filter=DMT", "-z", tree, "--"];
        let paths = self.git.read(cancel, top, &args).await?;
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let root = top.to_owned();
        let (files, dirs) = on_lane(self.lane, cancel, move || existing_obstructions(&root, &paths)).await??;
        let mut ignored = Vec::new();
        if !files.is_empty() {
            // check-ignore rejects literal pathspec magic; "./" protects leading colons.
            let mut input = Vec::new();
            for path in files {
                input.extend_from_slice(b"./");
                input.extend_from_slice(path.as_bytes());
                input.push(0);
            }
            let options = RunOptions { input: Some(input), ..RunOptions::read() };
            let out = self.git.outcome(cancel, top, &["check-ignore", "--stdin", "-z"], &options).await?;
            if !matches!(out.code, Some(0 | 1)) {
                return Err(ScmFailure::git(format!("git check-ignore failed: {}", out.stderr_text().trim())));
            }
            ignored.extend(nul_records(&out.stdout_text()).map(|path| path.strip_prefix("./").unwrap_or(path).to_owned()));
        }
        // Only descend into directories which would themselves be replaced by a file.
        for dir in dirs {
            let args = ["--literal-pathspecs", "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", &dir];
            let listing = self.git.read(cancel, top, &args).await?;
            ignored.extend(nul_records(&listing).map(str::to_owned));
        }
        Ok(ignored)
    }
}

fn checked_untracked_path(root: &Path, rel: &Path) -> std::io::Result<PathBuf> {
    let mut path = root.to_path_buf();
    let mut parts = rel.components().peekable();
    while let Some(part) = parts.next() {
        let std::path::Component::Normal(name) = part else {
            return Err(std::io::Error::other("invalid untracked path"));
        };
        path.push(name);
        if !path.starts_with(root) {
            return Err(std::io::Error::other("untracked path outside checkout"));
        }
        if parts.peek().is_some() {
            let meta = path.symlink_metadata()?;
            if !meta.is_dir() || meta.is_symlink() || include::is_junction(&meta) {
                return Err(std::io::Error::other("untracked path traverses a link or non-directory"));
            }
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::golden_tests::git;
    use crate::worktree::manager::lifecycle_fixture;

    #[tokio::test]
    async fn ignored_replacement_blocks_carry_before_either_checkout_changes() {
        let (_dir, repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let work = Path::new(&record.path);
        git(&repo, &["rm", "--cached", "a.txt"]);
        std::fs::write(repo.join(".git/info/exclude"), "a.txt\n").unwrap();
        std::fs::write(repo.join("a.txt"), "local only").unwrap();
        let index = git(&repo, &["write-tree"]);
        let base = git(work, &["rev-parse", "HEAD"]);
        let snapshot = wt.check_carryable_with_limits(&repo, "", UNTRACKED_MAX_FILES, UNTRACKED_MAX_BYTES, &cancel).await.unwrap();
        assert_eq!(snapshot.files, ["a.txt"]);
        let error = wt.carry_uncommitted_changes(&repo, "", work, &base, "topic", &cancel).await.unwrap_err();
        assert_eq!(error.code(), Some("WORKTREE_DIRTY"));
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "local only");
        assert_eq!(git(&repo, &["write-tree"]), index);
        assert!(git(work, &["status", "--porcelain"]).is_empty());
        assert!(git(&repo, &["for-each-ref", RECOVERY_REF_PREFIX]).is_empty());
    }

    #[test]
    fn obstruction_candidates_stop_at_files_and_skip_unrelated_directories() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("node_modules")).unwrap();
        std::fs::create_dir(root.join("replacement")).unwrap();
        std::fs::write(root.join("node_modules/cache"), "unrelated").unwrap();
        std::fs::write(root.join("blocker"), "local").unwrap();
        let (files, dirs) = existing_obstructions(root, "blocker/child\0replacement\0node_modules/missing\0").unwrap();
        assert_eq!(files, BTreeSet::from(["blocker".to_owned()]));
        assert_eq!(dirs, BTreeSet::from(["replacement/".to_owned()]));
    }

    #[tokio::test]
    async fn clearing_before_restoring_a_directory_link_never_unlinks_the_external_file() {
        let (dir, repo, wt, _) = lifecycle_fixture();
        let outside = dir.path().join("external");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("draft"), "external").unwrap();
        let assets = repo.join("assets");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &assets).unwrap();
        #[cfg(windows)]
        {
            if let Err(error) = std::os::windows::fs::symlink_dir(&outside, &assets) {
                if error.raw_os_error() == Some(1314) {
                    return; // No symlink privilege.
                }
                panic!("directory symlink: {error}");
            }
            git(&repo, &["config", "core.symlinks", "true"]);
        }
        assert!(checked_untracked_path(&repo, Path::new("assets/draft")).is_err());
        wt.clear_checkout(&repo, &["assets".into()], &CancellationToken::new()).await.unwrap();
        assert!(assets.symlink_metadata().is_err());
        assert_eq!(std::fs::read_to_string(outside.join("draft")).unwrap(), "external");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &assets).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&outside, &assets).unwrap();
        git(&repo, &["add", "assets"]);
        git(&repo, &["commit", "-qm", "link"]);
        git(&repo, &["rm", "assets"]);
        std::fs::create_dir(&assets).unwrap();
        std::fs::write(assets.join("draft"), "internal").unwrap();
        wt.clear_checkout(&repo, &["assets/draft".into()], &CancellationToken::new()).await.unwrap();
        assert_eq!(std::fs::read_to_string(outside.join("draft")).unwrap(), "external");
        assert!(git(&repo, &["status", "--porcelain"]).is_empty());
    }

    #[tokio::test]
    async fn partial_clear_restores_deleted_untracked_files_while_the_checkout_is_still_dirty() {
        let (_dir, repo, wt, _) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        std::fs::write(repo.join("a.txt"), "tracked edit").unwrap();
        std::fs::write(repo.join("draft"), "must come back").unwrap();
        std::fs::write(repo.join("remaining"), "still here").unwrap();
        let checkout = wt.inspect_checkout(&repo, "", &cancel).await.unwrap();
        let snap = wt.checkout_snapshot(&repo, None, &cancel).await.unwrap();
        let reference = wt.keep_recovery_ref(&repo, &snap, "topic", &cancel).await.unwrap();
        std::fs::create_dir(repo.join("blocked")).unwrap();
        let cleared = wt.clear_checkout(&repo, &["draft".into(), "blocked".into(), "remaining".into()], &cancel).await;
        assert!(cleared.is_err());
        assert!(!repo.join("draft").exists());
        assert!(repo.join("blocked").is_dir());
        cancel.cancel();
        let failure = wt.finish_carry(&repo, "", &reference, &checkout, cleared, &cancel).await.unwrap_err();
        assert!(matches!(failure.detail(), Some(mixdog_protocol::DomainErrorDetail::WorktreeDirty { restored: Some(true), .. })));
        assert_eq!(std::fs::read_to_string(repo.join("draft")).unwrap(), "must come back");
        assert_eq!(wt.checkout_snapshot(&repo, None, &CancellationToken::new()).await.unwrap(), snap);
    }

    /// The creation ended between the recovery ref and the filled worktree, and the project folder, never cleared, changed after
    /// that: there is nothing to give back, and no worktree without the changes is handed out.
    #[tokio::test]
    async fn a_carry_that_had_not_filled_its_worktree_yet_is_rolled_back() {
        let (_dir, repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let mut record = wt.create(request, &cancel).await.unwrap();
        std::fs::write(repo.join("a.txt"), "edited").unwrap();
        std::fs::write(repo.join("draft"), "untracked").unwrap();
        let snap = wt.checkout_snapshot(&repo, None, &cancel).await.unwrap();
        wt.keep_recovery_ref(&repo, &snap, &record.id, &cancel).await.unwrap();
        record.state = "creating".into();
        wt.put_record(&cancel, record.clone()).await.unwrap();
        std::fs::write(repo.join("a.txt"), "newer edit").unwrap();
        let report = wt.reconcile(&crate::worktree::reconcile::ReconcileOptions::default(), &cancel).await.unwrap();
        assert_eq!(report.recovered, [record.id.clone()], "{report:?}");
        assert!(!Path::new(&record.path).exists());
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "newer edit");
        assert_eq!(std::fs::read_to_string(repo.join("draft")).unwrap(), "untracked");
    }

    #[tokio::test]
    async fn a_post_clear_save_survives_and_the_carried_version_remains_recoverable() {
        let (_dir, repo, wt, _) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        std::fs::write(repo.join("a.txt"), "carried").unwrap();
        let checkout = wt.inspect_checkout(&repo, "", &cancel).await.unwrap();
        let snap = wt.checkout_snapshot(&repo, None, &cancel).await.unwrap();
        let reference = wt.keep_recovery_ref(&repo, &snap, "topic", &cancel).await.unwrap();
        wt.clear_checkout(&repo, &[], &cancel).await.unwrap();
        std::fs::write(repo.join("a.txt"), "editor save").unwrap();
        let failure = wt.finish_carry(&repo, "", &reference, &checkout, Ok(()), &cancel).await.unwrap_err();
        let Some(mixdog_protocol::DomainErrorDetail::WorktreeDirty { recovery_ref, restored: Some(false), .. }) = failure.detail() else {
            panic!("{failure}");
        };
        assert_eq!(recovery_ref.as_ref(), Some(&reference));
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "editor save");
        assert_eq!(git(&repo, &["show", &format!("{reference}:a.txt")]), "carried");
    }

    /// Git writes over an ignored file without a word.
    #[tokio::test]
    async fn an_ignored_file_saved_after_the_look_is_not_overwritten_by_the_restore() {
        let (_dir, repo, wt, _) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let base = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        std::fs::write(repo.join("a.txt"), "carried").unwrap();
        std::fs::write(repo.join("draft"), "carried").unwrap();
        let snap = wt.checkout_snapshot(&repo, None, &cancel).await.unwrap();
        let reference = wt.keep_recovery_ref(&repo, &snap, "topic", &cancel).await.unwrap();
        wt.clear_checkout(&repo, &["draft".into()], &cancel).await.unwrap();
        std::fs::write(repo.join(".git/info/exclude"), "draft\n").unwrap();
        let (checkout, now, snap) = wt.restorable(&repo, "", &reference, &cancel).await.unwrap();
        std::fs::write(repo.join("draft"), "later save").unwrap();
        wt.write_back(&repo, &checkout, (&now, &snap), &reference).await.unwrap_err();
        assert_eq!(std::fs::read_to_string(repo.join("draft")).unwrap(), "later save");
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), base, "nothing was written");
    }

    #[tokio::test]
    async fn cancellation_at_post_clear_inspection_restores_the_original_snapshot() {
        let (_dir, repo, wt, _) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        std::fs::write(repo.join("a.txt"), "carried").unwrap();
        std::fs::write(repo.join("draft"), "draft").unwrap();
        let checkout = wt.inspect_checkout(&repo, "", &cancel).await.unwrap();
        let snap = wt.checkout_snapshot(&repo, None, &cancel).await.unwrap();
        let reference = wt.keep_recovery_ref(&repo, &snap, "topic", &cancel).await.unwrap();
        wt.clear_checkout(&repo, &["draft".into()], &cancel).await.unwrap();
        cancel.cancel();
        let error = wt.finish_carry(&repo, "", &reference, &checkout, Ok(()), &cancel).await.unwrap_err();
        assert!(matches!(error.detail(), Some(mixdog_protocol::DomainErrorDetail::WorktreeDirty { restored: Some(true), .. })));
        assert_eq!(wt.checkout_snapshot(&repo, None, &CancellationToken::new()).await.unwrap(), snap);
    }

    #[test]
    fn status_v2_rows_know_untracked_unmerged_and_submodules() {
        let rows = parse_status_v2(
            "1 .M N... 100644 100644 100644 a b src/a b.txt\02 R. N... 100644 100644 100644 a b R100 new.txt\0old.txt\0u UU N... 100644 100644 100644 100644 a b c conflict.txt\01 .M S.M. 160000 160000 160000 a b sub\0? new.bin\0",
        );
        let paths: Vec<_> = rows.iter().map(|r| r.path.as_str()).collect();
        assert_eq!(paths, ["src/a b.txt", "new.txt", "conflict.txt", "sub", "new.bin"]);
        assert!(rows[2].unmerged && rows[3].submodule && rows[4].untracked);
        assert!(!rows[0].index_changed && rows[0].worktree_changed);
        assert!(rows[1].index_changed && !rows[1].worktree_changed);
        assert!(!rows[4].index_changed && rows[4].worktree_changed);
    }

    #[test]
    fn hidden_entries_and_intent_to_add_are_parsed_from_combined_ls_files() {
        let combined = concat!(
            "H a b.txt\0  ctime: 1700000000:1\n  mtime: 1700000000:1\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 5\tflags: 0\n",
            "h assume.txt\0  ctime: 1700000000:2\n  mtime: 1700000000:2\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 3\tflags: 8000\n",
            "s both.txt\0  ctime: 1700000000:3\n  mtime: 1700000000:3\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 3\tflags: 4000c000\n",
            "M conf.txt\0  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 1000\n",
            "M conf.txt\0  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 2000\n",
            "M conf.txt\0  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 3000\n",
            "H line1\nline2.txt\0  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 20004000\n",
            "S skip.txt\0  ctime: 1700000000:4\n  mtime: 1700000000:4\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 4\tflags: 40004000\n",
        );
        let (skip, assume, ita) = parse_ls_files_v_debug_z(combined);
        assert_eq!(skip, ["both.txt", "skip.txt"]);
        assert_eq!(assume, ["assume.txt"]);
        assert_eq!(ita, ["line1\nline2.txt"]);
    }
}

fn temp_suffix() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("mixdog-carry-{}-{nanos}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// A copy of an index file that keeps its modification time on every platform: Git judges an
/// entry by its file's time against the index's own, and a copy stamped later would hide an edit
/// made within the second the index was written.
fn copy_index(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::copy(from, to)?;
    let modified = std::fs::metadata(from)?.modified()?;
    std::fs::File::options().write(true).open(to)?.set_modified(modified)
}
impl Worktrees {
    async fn gtext(&self, cwd: &Path, args: &[&str], options: &RunOptions, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        self.scm().git.text(cancel, cwd, args, options).await
    }

    pub(crate) async fn inspect_checkout(&self, top: &Path, subdir: &str, cancel: &CancellationToken) -> Result<Checkout, ScmFailure> {
        let status = self.gtext(top, &["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"], &RunOptions::read(), cancel).await?;
        let identity = identity_path(subdir);
        let all = parse_status_v2(&status);
        let rows: Vec<StatusRow> = all.iter().filter(|r| !(r.untracked && r.path == identity)).cloned().collect();
        Ok(Checkout {
            files: rows.iter().map(|r| r.path.clone()).collect(),
            untracked: rows.iter().filter(|r| r.untracked).map(|r| r.path.clone()).collect(),
            identity: (rows.len() < all.len()).then_some(identity),
            rows,
        })
    }

    /// Uncommitted paths of the whole checkout at `top`: staged, unstaged and untracked;
    /// ignored files and an untracked identity file excluded.
    pub async fn uncommitted_changes(&self, top: &Path, subdir: &str, cancel: &CancellationToken) -> Result<Vec<String>, ScmFailure> {
        Ok(self.inspect_checkout(top, subdir, cancel).await?.files)
    }

    async fn filtered_paths(&self, top: &Path, paths: &[String], cancel: &CancellationToken) -> Result<Vec<String>, ScmFailure> {
        let mut filtered = Vec::new();
        for chunk in paths.chunks(CHECK_ATTR_CHUNK) {
            let mut args = vec!["check-attr", "-z", "filter", "--"];
            args.extend(chunk.iter().map(String::as_str));
            let out = self.gtext(top, &args, &RunOptions::read(), cancel).await?;
            let fields: Vec<&str> = out.split('\0').collect();
            let mut at = 0;
            while at + 2 < fields.len() {
                if !matches!(fields[at + 2], "unspecified" | "unset") {
                    filtered.push(fields[at].to_owned());
                }
                at += 3;
            }
        }
        Ok(filtered)
    }

    /// Index entries git does not look at (their edits are invisible to status, so a carry
    /// would silently drop or leave them), intent-to-add entries, and sparse checkout.
    async fn hidden_index_entries(&self, top: &Path, cancel: &CancellationToken) -> Result<Hidden, ScmFailure> {
        let read = RunOptions::read();
        let (combined, sparse) = tokio::try_join!(
            self.gtext(top, &["ls-files", "-v", "--debug", "-z"], &read, cancel),
            self.scm().git.outcome(cancel, top, &["config", "--type=bool", "--get", "core.sparseCheckout"], &read),
        )?;
        let (skip_worktree, assume_unchanged, intent_to_add) = parse_ls_files_v_debug_z(&combined);
        Ok(Hidden { skip_worktree, assume_unchanged, intent_to_add, sparse: sparse.stdout_text().trim() == "true" })
    }

    /// `WORKTREE_DIRTY` (with a `reason`) when the checkout's changes cannot be carried
    /// faithfully. Resolves the status read the checks were made on.
    async fn check_carryable(&self, top: &Path, subdir: &str, cancel: &CancellationToken) -> Result<Checkout, ScmFailure> {
        let checkout = self.check_carryable_with_limits(top, subdir, UNTRACKED_MAX_FILES, UNTRACKED_MAX_BYTES, cancel).await?;
        if !checkout.files.is_empty() {
            self.check_reset_obstructions(top, cancel).await?;
        }
        Ok(checkout)
    }

    pub(crate) async fn check_carryable_with_limits(
        &self,
        top: &Path,
        subdir: &str,
        max_files: usize,
        max_bytes: u64,
        cancel: &CancellationToken,
    ) -> Result<Checkout, ScmFailure> {
        let identity = self.scm().open(top, cancel).await?.identity;
        let hidden = self.hidden_index_entries(top, cancel).await?;
        let checkout = self.inspect_checkout(top, subdir, cancel).await?;
        if let Some(operation) = operation_in_progress(&identity.git_dir) {
            let verb = operation_verb(operation);
            let mut detail = refusal("operation-in-progress", &format!("A {verb} is in progress in the project folder; finish or abort it first."));
            detail.operation = Some(verb.to_owned());
            return Err(detail.failure());
        }
        if hidden.sparse {
            return Err(refusal("sparse-checkout", "The project folder uses a sparse checkout, which a carry cannot reproduce.").failure());
        }
        refuse_paths("skip-worktree", "Files marked skip-worktree have changes git does not see, so they cannot be carried.", &hidden.skip_worktree)?;
        refuse_paths("assume-unchanged", "Files marked assume-unchanged have changes git does not see, so they cannot be carried.", &hidden.assume_unchanged)?;
        if checkout.rows.iter().any(|r| r.unmerged) {
            return Err(refusal("unmerged-paths", "The project folder has unresolved merge conflicts; resolve them first.").failure());
        }
        let submodules: Vec<String> = checkout.rows.iter().filter(|r| r.submodule).map(|r| r.path.clone()).collect();
        refuse_paths("dirty-submodules", "Submodules with changes cannot be carried; commit or reset them first.", &submodules)?;
        refuse_paths(
            "intent-to-add",
            "Files added with \"git add -N\" (intent to add) cannot be carried; stage or unstage them first.",
            &hidden.intent_to_add,
        )?;
        let nested: Vec<String> = checkout.untracked.iter().filter(|p| p.ends_with('/')).cloned().collect();
        refuse_paths("nested-repository", "The project folder has untracked nested repositories, which cannot be carried.", &nested)?;
        self.assert_untracked_fit(top, &checkout.untracked, max_files, max_bytes, cancel).await?;
        let filtered = self.filtered_paths(top, &checkout.files, cancel).await?;
        refuse_paths("filtered-paths", "Changed files use a git filter (such as Git LFS), which a carry cannot reproduce exactly.", &filtered)?;
        Ok(checkout)
    }

    async fn check_reset_obstructions(&self, top: &Path, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let ignored = self.scm().ignored_obstructions(top, "HEAD", cancel).await?;
        refuse_paths("ignored-obstruction", "Restoring HEAD would overwrite ignored files.", &ignored)
    }

    async fn assert_untracked_fit(
        &self,
        top: &Path,
        untracked: &[String],
        max_files: usize,
        max_bytes: u64,
        cancel: &CancellationToken,
    ) -> Result<(), ScmFailure> {
        if untracked.len() > max_files {
            let mut detail = refusal(
                "too-large",
                &format!("The project folder has {} untracked files (limit {max_files}); add generated output to .gitignore first.", untracked.len()),
            );
            detail.files = Some(DirtyFiles::Count(untracked.len() as u64));
            detail.max_files = Some(max_files as u64);
            return Err(detail.failure());
        }
        let (root, untracked) = (top.to_path_buf(), untracked.to_vec());
        let over = on_lane(self.scm().lane, cancel, move || {
            let mut bytes = 0u64;
            for rel in &untracked {
                bytes += std::fs::symlink_metadata(rel.split('/').fold(root.clone(), |p, s| p.join(s))).map_or(0, |m| m.len());
                if bytes > max_bytes {
                    return true;
                }
            }
            false
        })
        .await?;
        if over {
            let mut detail = refusal(
                "too-large",
                &format!(
                    "The project folder's untracked files exceed {} bytes ({} MB); add large or generated files to .gitignore first.",
                    max_bytes,
                    max_bytes.div_ceil(1_048_576)
                ),
            );
            detail.max_bytes = Some(max_bytes);
            return Err(detail.failure());
        }
        Ok(())
    }

    /// The checkout's uncommitted paths, or the refusal that says why they cannot be carried.
    pub async fn assert_carryable(&self, top: &Path, subdir: &str, cancel: &CancellationToken) -> Result<Vec<String>, ScmFailure> {
        Ok(self.check_carryable(top, subdir, cancel).await?.files)
    }

    async fn write_tree_with(&self, cwd: &Path, index: &Path, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        let options = RunOptions { index_file: Some(index.to_path_buf()), ..RunOptions::default() };
        Ok(self.gtext(cwd, &["write-tree"], &options, cancel).await?.trim().to_owned())
    }

    /// The working tree's tree, built in `index` by `add` and, when given, `unlink`.
    async fn add_all_tree(&self, cwd: &Path, index: &Path, add: &[&str], unlink: Option<&[&str]>, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        let options = RunOptions { index_file: Some(index.to_path_buf()), ..RunOptions::default() };
        self.gtext(cwd, add, &options, cancel).await?;
        if let Some(unlink) = unlink {
            self.gtext(cwd, unlink, &options, cancel).await?;
        }
        self.write_tree_with(cwd, index, cancel).await
    }

    /// `{head, index, tree}` of the checkout at `cwd`, read through temporary copies of its
    /// index: the live index is copied once, and two duplicates of that capture (one stays as
    /// staged, one takes `add --all`) are what git works on side by side.
    pub(crate) async fn checkout_snapshot(&self, cwd: &Path, identity: Option<&str>, cancel: &CancellationToken) -> Result<Snap, ScmFailure> {
        self.checkout_snapshot_with_hints(cwd, identity, &[], None, None, cancel).await
    }

    /// [`Self::checkout_snapshot`] with optional already-resolved HEAD/index metadata and status
    /// flags from a preceding `status --porcelain=v2` (with no hidden index entries) so no-op
    /// `rev-parse`, `write-tree`, and `add --all` processes are skipped.
    pub(crate) async fn checkout_snapshot_with_hints(
        &self,
        cwd: &Path,
        identity: Option<&str>,
        links: &[&str],
        known_head: Option<KnownHead<'_>>,
        status: Option<SnapshotStatus>,
        cancel: &CancellationToken,
    ) -> Result<Snap, ScmFailure> {
        if let Some(st) = status
            && !st.index_changed
            && !st.worktree_changed
        {
            if let Some(kh) = known_head {
                return Ok(Snap { head: kh.head.to_owned(), index: kh.head_tree.to_owned(), tree: kh.head_tree.to_owned() });
            }
            let rev = self.gtext(cwd, &["rev-parse", "HEAD^{commit}", "HEAD^{tree}"], &RunOptions::default(), cancel).await?;
            let mut lines = rev.lines().map(str::trim);
            let head = lines.next().unwrap_or("").to_owned();
            let head_tree = lines.next().unwrap_or("").to_owned();
            return Ok(Snap { head, index: head_tree.clone(), tree: head_tree });
        }

        let need_index_tree = status.is_none_or(|s| s.index_changed);
        let need_worktree_tree = status.is_none_or(|s| s.worktree_changed);
        let (head, head_tree, index_file) = if let Some(kh) = known_head {
            (kh.head.to_owned(), kh.head_tree.to_owned(), kh.index_file.to_path_buf())
        } else {
            let paths = self
                .gtext(cwd, &["rev-parse", "--path-format=absolute", "HEAD^{commit}", "HEAD^{tree}", "--git-path", "index"], &RunOptions::default(), cancel)
                .await?;
            let mut lines = paths.lines().map(str::trim);
            let head = lines.next().unwrap_or("").to_owned();
            let head_tree = lines.next().unwrap_or("").to_owned();
            let index_file = PathBuf::from(lines.next().unwrap_or(""));
            (head, head_tree, index_file)
        };
        let base = format!("{}.{}", index_file.display(), temp_suffix());
        let (captured, staged, tree_index) =
            (PathBuf::from(format!("{base}-captured")), PathBuf::from(format!("{base}-staged")), PathBuf::from(format!("{base}-tree")));
        let built = async {
            // The live index is read once; working copies come from that capture.
            self.capture_index(cwd, index_file, &head, &captured, cancel).await?;
            let exclude = identity.map(|path| format!(":(exclude,literal){path}"));
            let mut add = vec!["add", "--all", "--", "."];
            if let Some(exclude) = &exclude {
                add.push(exclude);
            }
            let mut unlink = vec!["update-index", "--force-remove", "--"];
            unlink.extend(links);
            let unlink = (!links.is_empty()).then_some(unlink.as_slice());

            let (index, tree) = match (need_index_tree, need_worktree_tree) {
                (true, true) => {
                    let (from, a, b) = (captured.clone(), staged.clone(), tree_index.clone());
                    on_lane(self.scm().lane, cancel, move || copy_index(&from, &a).and_then(|()| copy_index(&from, &b))).await??;
                    tokio::try_join!(self.write_tree_with(cwd, &staged, cancel), self.add_all_tree(cwd, &tree_index, &add, unlink, cancel))?
                }
                (false, true) => (head_tree, self.add_all_tree(cwd, &captured, &add, unlink, cancel).await?),
                (true, false) => {
                    let index = self.write_tree_with(cwd, &captured, cancel).await?;
                    (index.clone(), index)
                }
                (false, false) => (head_tree.clone(), head_tree),
            };
            Ok::<_, ScmFailure>(Snap { head: head.clone(), index, tree })
        }
        .await;
        self.drop_indexes(vec![captured, staged, tree_index]).await;
        built
    }

    /// Copies the `live` index of the checkout at `cwd` to `to`; without one, `head` is read into it.
    async fn capture_index(&self, cwd: &Path, live: PathBuf, head: &str, to: &Path, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let copy = to.to_path_buf();
        let copied = on_lane(self.scm().lane, cancel, move || if live.exists() { copy_index(&live, &copy).map(|()| true) } else { Ok(false) }).await??;
        if !copied {
            let options = RunOptions { index_file: Some(to.to_path_buf()), ..RunOptions::default() };
            self.gtext(cwd, &["read-tree", head], &options, cancel).await?;
        }
        Ok(())
    }

    async fn drop_indexes(&self, files: Vec<PathBuf>) {
        let _ = on_lane(self.scm().lane, &CancellationToken::new(), move || {
            for file in files {
                let _ = std::fs::remove_file(&file);
                let _ = std::fs::remove_file(format!("{}.lock", file.display()));
            }
        })
        .await;
    }

    async fn keep_recovery_ref(&self, cwd: &Path, snap: &Snap, label: &str, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        let options = RunOptions { extra_env: COMMIT_ENV.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(), ..RunOptions::default() };
        let commit = |tree: String, parents: Vec<String>, message: String| {
            let options = options.clone();
            async move {
                let mut args: Vec<String> = vec!["commit-tree".into(), tree];
                for parent in parents {
                    args.extend(["-p".to_owned(), parent]);
                }
                args.extend(["-m".to_owned(), message]);
                let refs: Vec<&str> = args.iter().map(String::as_str).collect();
                Ok::<_, ScmFailure>(self.gtext(cwd, &refs, &options, cancel).await?.trim().to_owned())
            }
        };
        let index_commit = commit(snap.index.clone(), vec![snap.head.clone()], format!("mixdog: staged changes carried into worktree {label}")).await?;
        let state_commit = commit(
            snap.tree.clone(),
            vec![snap.head.clone(), index_commit],
            format!("mixdog: uncommitted changes (untracked included) carried into worktree {label}"),
        )
        .await?;
        let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let reference = format!("{RECOVERY_REF_PREFIX}{label}-{millis}");
        self.gtext(cwd, &["update-ref", "-m", &format!("mixdog: carry into worktree {label}"), &reference, &state_commit], &RunOptions::default(), cancel)
            .await?;
        Ok(reference)
    }

    /// Makes the fresh checkout at `cwd` (index and files) exactly `snap`; HEAD stays.
    /// `head_tree` (`HEAD^{tree}`) lets a no-op `read-tree -u -m` be skipped.
    pub(crate) async fn write_snapshot(&self, cwd: &Path, snap: &Snap, head_tree: Option<&str>, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let plain = RunOptions::default();
        if head_tree != Some(snap.tree.as_str()) {
            self.gtext(cwd, &["read-tree", "-u", "-m", &snap.head, &snap.tree], &plain, cancel).await?;
        }
        // The index now equals the working tree; moving it on to the staged state as a two-tree
        // switch (-i: files are already as wanted) keeps the stat data of every entry that
        // does not change, and is a no-op when `snap.tree == snap.index`.
        if snap.tree != snap.index {
            self.gtext(cwd, &["read-tree", "-m", "-i", &snap.tree, &snap.index], &plain, cancel).await?;
        }
        Ok(())
    }

    /// Puts `snap` over the project checkout at `top`, which was `now` when it was looked at. An index of its own knows every
    /// file as it is read here: git compares each one it would replace with that, and writes nothing when one was saved since or
    /// when a file it would add is there already.
    async fn write_over(&self, top: &Path, identity: Option<&str>, now: &Snap, snap: &Snap, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let plain = RunOptions::default();
        let live = PathBuf::from(self.gtext(top, &["rev-parse", "--path-format=absolute", "--git-path", "index"], &plain, cancel).await?.trim());
        let read = PathBuf::from(format!("{}.{}-read", live.display(), temp_suffix()));
        let written = async {
            self.capture_index(top, live, &now.head, &read, cancel).await?;
            let exclude = identity.map(|path| format!(":(exclude,literal){path}"));
            let mut add = vec!["add", "--all", "--", "."];
            add.extend(exclude.as_deref());
            let tree = self.add_all_tree(top, &read, &add, None, cancel).await?;
            // An ignored file git would write over.
            if tree != now.tree || !self.scm().ignored_obstructions(top, &snap.tree, cancel).await?.is_empty() {
                return Err(ScmFailure::git("the project folder changed meanwhile"));
            }
            let options = RunOptions { index_file: Some(read.clone()), ..RunOptions::default() };
            self.gtext(top, &["read-tree", "-m", "-u", &now.tree, &snap.tree], &options, cancel).await?;
            if now.index != snap.index {
                self.gtext(top, &["read-tree", "-m", "-i", &now.index, &snap.index], &plain, cancel).await?;
            }
            Ok(())
        }
        .await;
        self.drop_indexes(vec![read]).await;
        written
    }

    /// Never resolve an old untracked path through a link restored by reset.
    async fn clear_checkout(&self, top: &Path, untracked: &[String], cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let (root, files) = (top.to_path_buf(), untracked.to_vec());
        on_lane(self.scm().lane, cancel, move || -> std::io::Result<()> {
            let mut folders: Vec<PathBuf> = Vec::new();
            for rel in &files {
                let path = checked_untracked_path(&root, Path::new(rel))?;
                if include::is_directory_link(&path.symlink_metadata()?) {
                    std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path))?;
                } else {
                    std::fs::remove_file(&path)?;
                }
                let mut dir = path.parent().map(Path::to_path_buf);
                while let Some(current) = dir {
                    if current.as_os_str().len() <= root.as_os_str().len() || !current.starts_with(&root) {
                        break;
                    }
                    if !folders.contains(&current) {
                        folders.push(current.clone());
                    }
                    dir = current.parent().map(Path::to_path_buf);
                }
            }
            folders.sort_by_key(|f| std::cmp::Reverse(f.as_os_str().len()));
            for dir in folders {
                checked_untracked_path(&root, dir.strip_prefix(&root).expect("checkout folder"))?;
                let _ = std::fs::remove_dir(dir);
            }
            Ok(())
        })
        .await??;
        self.gtext(top, &["reset", "--hard", "--quiet", "HEAD"], &RunOptions::default(), cancel).await?;
        Ok(())
    }

    async fn finish_carry(
        &self,
        top: &Path,
        subdir: &str,
        reference: &str,
        checkout: &Checkout,
        cleared: Result<(), ScmFailure>,
        cancel: &CancellationToken,
    ) -> Result<(), ScmFailure> {
        let error = match cleared {
            Ok(()) => match self.inspect_checkout(top, subdir, cancel).await {
                Ok(left) if left.files.is_empty() => return Ok(()),
                Ok(left) => {
                    return Err(DirtyDetail {
                        reason: Some("carry-restore-refused".into()),
                        recovery_ref: Some(reference.to_owned()),
                        restored: Some(false),
                        count: Some(left.files.len() as u64),
                        cause: Some("Recovery conflict: the project folder changed after cleanup. New edits were left intact.".into()),
                        ..DirtyDetail::default()
                    }
                    .failure());
                }
                Err(error) => error,
            },
            Err(error) => error,
        };
        let restore_error = self.restore_from_recovery_ref(top, subdir, reference, &CancellationToken::new()).await.err().map(|e| e.to_string());
        Err(DirtyDetail {
            reason: Some("carry-failed".into()),
            recovery_ref: Some(reference.to_owned()),
            restored: Some(restore_error.is_none()),
            count: Some(checkout.files.len() as u64),
            cause: Some(error.to_string()),
            restore_error,
            ..DirtyDetail::default()
        }
        .failure())
    }

    fn recovery_hint(reference: &str) -> String {
        format!("\"git read-tree --reset -u {reference}\" then \"git read-tree {reference}^2\" (the staged state)")
    }

    /// Moves the uncommitted changes of the project checkout at `top` into the fresh worktree
    /// at `worktree_path` (a checkout of `base_commit`). Nothing to move resolves
    /// `(0, None)` without touching either. On success the recovery ref is kept for the caller.
    pub async fn carry_uncommitted_changes(
        &self,
        top: &Path,
        subdir: &str,
        worktree_path: &Path,
        base_commit: &str,
        label: &str,
        cancel: &CancellationToken,
    ) -> Result<(usize, Option<String>), ScmFailure> {
        // Checked again right before acting (the worktree took a while to create).
        let checkout = self.check_carryable(top, subdir, cancel).await?;
        if checkout.files.is_empty() {
            return Ok((0, None));
        }
        let identity = checkout.identity.clone();
        let snap = self.checkout_snapshot_with_hints(top, identity.as_deref(), &[], None, Some(checkout.snapshot_status()), cancel).await?;
        if snap.head != base_commit {
            let mut detail = refusal("head-moved", "The project folder moved to another commit while the worktree was created.");
            detail.head = Some(snap.head.clone());
            detail.base_commit = Some(base_commit.to_owned());
            return Err(detail.failure());
        }
        // The recovery ref is written before anything in the project folder is touched.
        let reference = self.keep_recovery_ref(top, &snap, label, cancel).await?;
        let moved: Result<(), String> = async {
            self.write_snapshot(worktree_path, &snap, None, cancel).await.map_err(|e| e.to_string())?;
            if self.checkout_snapshot(worktree_path, identity.as_deref(), cancel).await.map_err(|e| e.to_string())? != snap {
                return Err("the worktree does not match the project folder after the changes were applied".into());
            }
            if self.checkout_snapshot(top, identity.as_deref(), cancel).await.map_err(|e| e.to_string())? != snap {
                return Err("the project folder changed while its changes were being moved".into());
            }
            self.check_reset_obstructions(top, cancel).await.map_err(|e| e.to_string())?;
            Ok(())
        }
        .await;
        if let Err(cause) = moved {
            return Err(DirtyDetail {
                reason: Some("carry-failed".into()),
                recovery_ref: Some(reference),
                restored: Some(true),
                count: Some(checkout.files.len() as u64),
                cause: Some(cause),
                ..DirtyDetail::default()
            }
            .failure());
        }
        // Finish the destructive step even if cancelled, then compensate from a known clean state.
        let cleared = self.clear_checkout(top, &checkout.untracked, &CancellationToken::new()).await;
        self.finish_carry(top, subdir, &reference, &checkout, cleared, cancel).await?;
        Ok((checkout.files.len(), Some(reference)))
    }

    fn assert_recovery_ref(reference: &str) -> Result<(), ScmFailure> {
        if reference.starts_with(RECOVERY_REF_PREFIX) && !reference.contains("..") {
            Ok(())
        } else {
            Err(ScmFailure::invalid("recoveryRef", "a mixdog carry ref"))
        }
    }

    async fn changed_paths(&self, top: &Path, from: &str, to: &str, cancel: &CancellationToken) -> Result<BTreeSet<String>, ScmFailure> {
        self.diff_paths(top, &[from, to], cancel).await
    }

    async fn diff_paths(&self, top: &Path, trees: &[&str], cancel: &CancellationToken) -> Result<BTreeSet<String>, ScmFailure> {
        let args = [&["diff-tree", "-r", "-z", "--name-only", "--no-renames"][..], trees].concat();
        let listed = self.gtext(top, &args, &RunOptions::read(), cancel).await?;
        Ok(nul_records(&listed).map(str::to_owned).collect())
    }

    /// Whether `here` is as `kept`, staged and in the files, on every path `of` (one of the two) changes since `kept`'s commit.
    async fn agree_on_changes_of(&self, cwd: &Path, of: &Snap, here: &Snap, kept: &Snap, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        for (of, here, kept_as) in [(&of.tree, &here.tree, &kept.tree), (&of.index, &here.index, &kept.index)] {
            let changed = self.changed_paths(cwd, &kept.head, of, cancel).await?;
            if !changed.is_disjoint(&self.changed_paths(cwd, here, kept_as, cancel).await?) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// The snapshot of `checkout` at `top` (on `snap`'s commit) if every change it shows is one `snap` holds as it is there, as
    /// after a clear that stopped part-way: writing `snap` over it then takes nothing away.
    async fn part_of(&self, top: &Path, checkout: &Checkout, snap: &Snap, cancel: &CancellationToken) -> Result<Option<Snap>, ScmFailure> {
        // An edit git was told not to look at shows in no status.
        let hidden = self.hidden_index_entries(top, cancel).await?;
        if !hidden.skip_worktree.is_empty() || !hidden.assume_unchanged.is_empty() {
            return Ok(None);
        }
        let carried = self.changed_paths(top, &snap.head, &snap.tree, cancel).await?;
        if !checkout.untracked.iter().all(|path| carried.contains(path)) {
            return Ok(None);
        }
        let now = self.checkout_snapshot_with_hints(top, checkout.identity.as_deref(), &[], None, Some(checkout.snapshot_status()), cancel).await?;
        Ok(self.agree_on_changes_of(top, &now, &now, snap, cancel).await?.then_some(now))
    }

    /// The snapshot a recovery ref keeps.
    async fn kept_snapshot(&self, cwd: &Path, reference: &str, cancel: &CancellationToken) -> Result<Snap, ScmFailure> {
        Self::assert_recovery_ref(reference)?;
        let rev = |spec: String| async move {
            Ok::<_, ScmFailure>(self.gtext(cwd, &["rev-parse", "--verify", &spec], &RunOptions::default(), cancel).await?.trim().to_owned())
        };
        Ok(Snap {
            head: rev(format!("{reference}^1")).await?,
            index: rev(format!("{reference}^2^{{tree}}")).await?,
            tree: rev(format!("{reference}^{{tree}}")).await?,
        })
    }

    fn restore_refused(reference: &str, count: Option<u64>, why: &str) -> ScmFailure {
        DirtyDetail {
            reason: Some("carry-restore-refused".into()),
            recovery_ref: Some(reference.to_owned()),
            count,
            cause: Some(format!("The carried changes could not be put back: {why}. Recover them with {}.", Self::recovery_hint(reference))),
            ..DirtyDetail::default()
        }
        .failure()
    }

    /// Puts the changes kept at `reference` back into the project checkout after a carry whose
    /// session move failed later. Only a checkout on the ref's base commit with no change but the
    /// ref's own is restored (nothing there can be overwritten); otherwise `carry-restore-refused`
    /// and the ref stays.
    pub async fn restore_from_recovery_ref(&self, top: &Path, subdir: &str, reference: &str, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        let (checkout, now, snap) = self.restorable(top, subdir, reference, cancel).await?;
        self.write_back(top, &checkout, (&now, &snap), reference).await?;
        Ok(reference.to_owned())
    }

    /// The checkout at `top` with its snapshot, and the one kept at `reference`, once nothing there stands against that one.
    async fn restorable(&self, top: &Path, subdir: &str, reference: &str, cancel: &CancellationToken) -> Result<(Checkout, Snap, Snap), ScmFailure> {
        let snap = self.kept_snapshot(top, reference, cancel).await?;
        let head = self.gtext(top, &["rev-parse", "--verify", "HEAD^{commit}"], &RunOptions::default(), cancel).await?;
        let checkout = self.inspect_checkout(top, subdir, cancel).await?;
        let changed = || Self::restore_refused(reference, Some(checkout.files.len() as u64), "the project folder changed meanwhile");
        if head.trim() != snap.head {
            return Err(changed());
        }
        let Some(now) = self.part_of(top, &checkout, &snap, cancel).await? else { return Err(changed()) };
        if !self.scm().ignored_obstructions(top, &snap.tree, cancel).await?.is_empty() {
            return Err(changed());
        }
        Ok((checkout, now, snap))
    }

    async fn write_back(&self, top: &Path, checkout: &Checkout, (now, snap): (&Snap, &Snap), reference: &str) -> Result<(), ScmFailure> {
        let (cancel, identity) = (&CancellationToken::new(), checkout.identity.as_deref());
        let written = self.write_over(top, identity, now, snap, cancel).await;
        // A clear that failed before changing anything needs no restore at all.
        if self.checkout_snapshot(top, identity, cancel).await.ok().as_ref() == Some(snap) {
            return Ok(());
        }
        let failure = written.err().map_or_else(|| "the project folder does not match the snapshot after the restore".to_owned(), |f| f.to_string());
        Err(DirtyDetail {
            reason: Some("carry-restore-failed".into()),
            recovery_ref: Some(reference.to_owned()),
            cause: Some(format!("The carried changes could not be put back ({failure}). Recover them with {}.", Self::recovery_hint(reference))),
            ..DirtyDetail::default()
        }
        .failure())
    }

    /// Forgets a carry's recovery ref once the move it protected is committed.
    pub async fn drop_recovery_ref(&self, top: &Path, reference: &str, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        Self::assert_recovery_ref(reference)?;
        self.scm().git.outcome(cancel, top, &["update-ref", "-d", reference], &RunOptions::default()).await?;
        Ok(())
    }

    /// The recovery ref of the carry the creation of `record` made. One that an earlier worktree of the same name left is
    /// older than the record.
    async fn carry_ref_of(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Option<String>, ScmFailure> {
        let common = record.repo_common_dir.as_str();
        let args = ["--git-dir", common, "for-each-ref", "--format=%(refname)", RECOVERY_REF_PREFIX];
        let listed = self.gtext(Path::new(common), &args, &RunOptions::read(), cancel).await?;
        let own = format!("{RECOVERY_REF_PREFIX}{}-", record.id);
        let refs = listed.lines().filter_map(|name| Some((name.strip_prefix(&own)?.parse::<i64>().ok()?, name)));
        Ok(refs.filter(|(at, _)| *at >= record.created_at).max().map(|(_, name)| name.to_owned()))
    }

    /// The changes a carry moved into the worktree of `record` for a session that never followed: their count, and their
    /// recovery ref when the worktree still holds them all, so that nothing needs it once the session is there.
    pub async fn unfinished_carry(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Option<(u64, Option<String>)>, ScmFailure> {
        if carry_state(record) == Some("told") || carry_returned(record) {
            return Ok(None);
        }
        let Some(reference) = self.carry_ref_of(record, cancel).await? else { return Ok(None) };
        let path = Path::new(&record.path);
        let kept = self.kept_snapshot(path, &reference, cancel).await?;
        let mut paths = self.changed_paths(path, &kept.head, &kept.tree, cancel).await?;
        paths.append(&mut self.changed_paths(path, &kept.head, &kept.index, cancel).await?);
        let whole = self.holds_carried(record, &reference, cancel).await?;
        Ok(Some((paths.len() as u64, whole.then_some(reference))))
    }

    /// The session of the worktree `entry_id` works in it now and knows of the changes carried there: they are not told again,
    /// and `reference`, their recovery ref, goes.
    pub async fn finish_carry_move(&self, entry_id: &str, reference: Option<&str>, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let Some(found) = self.record(cancel, entry_id).await? else { return Ok(()) };
        let repo = self.scm().open(&repo_cwd(&found), cancel).await?;
        let _lock = repo.lock_repository().await?;
        let Some(mut record) = self.record(cancel, entry_id).await? else { return Ok(()) };
        if let Some(warnings) = record.extra.get_mut("warnings").and_then(serde_json::Value::as_array_mut) {
            warnings.retain(|warning| warning != CARRIED_CHANGES);
        }
        self.put_carry_state(&mut record, "told", cancel).await?;
        match reference {
            Some(reference) => self.drop_recovery_ref(&repo_cwd(&record), reference, cancel).await,
            None => Ok(()),
        }
    }

    /// Drops the recovery ref of the unfinished creation `record`, now rolled back or kept, if the project folder has its changes.
    /// Until then it tells later work in the worktree from the changes carried there.
    pub(crate) async fn drop_returned_carry(&self, record: &WorktreeRecord, cancel: &CancellationToken) {
        if !carry_returned(record) {
            return;
        }
        let dropped = async {
            match self.carry_ref_of(record, cancel).await? {
                Some(reference) => self.drop_recovery_ref(&repo_cwd(record), &reference, cancel).await,
                None => Ok(()),
            }
        }
        .await;
        if let Err(error) = dropped {
            tracing::warn!(id = %record.id, "the recovery ref of a carry that was undone stays: {error}");
        }
    }

    async fn put_carry_state(&self, record: &mut WorktreeRecord, state: &str, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        record.extra.insert(CARRY_STATE.into(), serde_json::json!(state));
        self.put_record(cancel, record.clone()).await
    }

    /// Puts what the interrupted creation of `record` had moved out of the project folder back there. A turn or command
    /// running in that folder refuses, and so does a folder not known to be the one they came from.
    async fn give_back_carried(&self, record: &mut WorktreeRecord, reference: &str, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let (project, top, _, repo) = self.open_checkout_repo(Path::new(&record.project_path), cancel).await?;
        let subdir = record.extra.get("projectSubdir").and_then(serde_json::Value::as_str).unwrap_or("").to_owned();
        // Without its own in the record, only the repository's main checkout can be told: its git dir is the common one.
        let own = record.extra.get(PROJECT_GIT_DIR).and_then(serde_json::Value::as_str).unwrap_or(&record.repo_common_dir);
        if path_key(Path::new(own)) != path_key(Path::new(&path_text(&repo.identity.git_dir))) || path_key(&top.join(&subdir)) != path_key(&project) {
            return Err(Self::restore_refused(reference, None, "the folder at its path is not known to be the checkout they came from"));
        }
        if carry_state(record) == Some("restoring") {
            let kept = self.kept_snapshot(&top, reference, cancel).await?;
            let now = self.checkout_snapshot(&top, None, cancel).await?;
            if self.agree_on_changes_of(&top, &kept, &now, &kept, cancel).await? {
                return Ok(());
            }
            return Err(Self::restore_refused(reference, None, "the process ended while they were put back, and the project folder does not hold them all"));
        }
        let held = match self.activity() {
            Some(activity) => Some(activity.hold(std::slice::from_ref(&top), record.owner_session_id.as_deref(), false).await?),
            None => None,
        };
        let restored = async {
            let (checkout, now, snap) = self.restorable(&top, &subdir, reference, cancel).await?;
            // Written first: what the user takes out of the folder afterwards is not put back by the next start.
            self.put_carry_state(record, "restoring", cancel).await?;
            self.write_back(&top, &checkout, (&now, &snap), reference).await
        }
        .await;
        self.release_folder(held).await;
        restored
    }

    /// Whether the worktree of `record` holds every change kept at `reference`.
    async fn holds_carried(&self, record: &WorktreeRecord, reference: &str, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        let path = Path::new(&record.path);
        let kept = self.kept_snapshot(path, reference, cancel).await?;
        let here = self.checkout_snapshot(path, None, cancel).await?;
        self.agree_on_changes_of(path, &kept, &here, &kept, cancel).await
    }

    /// Whether the worktree of `record` holds something that is neither in its base commit nor at `reference`: work done there
    /// since, which would go with it. What is saved while this looks counts as such.
    pub(crate) async fn holds_more(&self, record: &WorktreeRecord, reference: &str, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        let path = Path::new(&record.path);
        let here = self.checkout_snapshot(path, None, cancel).await?;
        let held = self.holdings(record, cancel).await?;
        if !held.ignored.is_empty() || !held.submodules.is_empty() || !held.unreadable.is_empty() {
            return Ok(true);
        }
        let kept = self.kept_snapshot(path, reference, cancel).await?;
        if here.head != kept.head {
            return Ok(true);
        }
        let (mut changed, mut unknown) = (BTreeSet::new(), BTreeSet::new());
        for tree in [&here.tree, &here.index] {
            changed.append(&mut self.changed_paths(path, &kept.head, tree, cancel).await?);
            // A deletion holds nothing.
            let mut new = self.diff_paths(path, &["--diff-filter=d", &kept.head, tree], cancel).await?;
            for known in [&kept.tree, &kept.index] {
                let other = self.diff_paths(path, &["--diff-filter=d", known, tree], cancel).await?;
                new.retain(|name| other.contains(name));
            }
            unknown.append(&mut new);
        }
        // The copy of an include that the creation was at when it ended.
        let copying: BTreeSet<String> = include::ledger_of(record).into_iter().filter(|item| item.status != "created").map(|item| item.rel).collect();
        if held.dirty.iter().any(|name| !copying.contains(name) && (unknown.contains(name) || !changed.contains(name))) {
            return Ok(true);
        }
        Ok(self.checkout_snapshot(path, None, cancel).await? != here)
    }

    /// Before an unfinished creation is rolled back: the project folder's changes it had moved go back there.
    pub(crate) async fn settle_carried(&self, record: &mut WorktreeRecord, cancel: &CancellationToken) -> Result<Settled, ScmFailure> {
        // A rollback with another reason is of a creation that failed in its own process, which put them back or named the ref.
        let rolled_back_for = record.extra.get("recovery").and_then(|recovery| recovery["reason"].as_str());
        if rolled_back_for.is_some_and(|reason| reason != INTERRUPTED_CREATION) {
            return Ok(Settled::RollBack(None));
        }
        let Some(reference) = self.carry_ref_of(record, cancel).await? else { return Ok(Settled::RollBack(None)) };
        let there = Path::new(&record.path).join(".git").is_file();
        if there && self.holds_more(record, &reference, cancel).await? {
            self.keep_carried(record, cancel).await?;
            return Ok(Settled::Kept);
        }
        if matches!(carry_state(record), Some("restored" | "left")) {
            return Ok(Settled::RollBack(Some(reference)));
        }
        let Err(refused) = self.give_back_carried(record, &reference, cancel).await else {
            self.put_carry_state(record, "restored", cancel).await?;
            return Ok(Settled::RollBack(Some(reference)));
        };
        if matches!(refused, ScmFailure::Cancelled) || snapshot_in_use(&refused) {
            return Err(refused);
        }
        if there && self.holds_carried(record, &reference, cancel).await? {
            self.keep_carried(record, cancel).await?;
            return Ok(Settled::Kept);
        }
        // The project folder is cleared only once the worktree holds them all: a worktree no rollback has begun to take apart
        // that does not had taken nothing yet.
        let never_left = there && record.state == "creating";
        if !never_left && !restore_was_refused(&refused) {
            return Err(refused);
        }
        tracing::warn!(id = %record.id, %reference, never_left, "the changes of an interrupted carry stay at their recovery ref: {refused}");
        self.put_carry_state(record, "left", cancel).await?;
        // Said once, with the ref; the next attempt rolls back what is left of the worktree.
        if never_left { Ok(Settled::RollBack(Some(reference))) } else { Err(refused) }
    }

    /// Makes the worktree of an unfinished creation a kept one, `ready`. Its warnings name the project folder's changes unless
    /// that folder has them back.
    pub(crate) async fn keep_carried(&self, record: &mut WorktreeRecord, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let mut warnings: Vec<String> = record.extra.get("warnings").and_then(|w| serde_json::from_value(w.clone()).ok()).unwrap_or_default();
        warnings.retain(|warning| warning != CARRIED_CHANGES);
        if !carry_returned(record) {
            warnings.push(CARRIED_CHANGES.to_owned());
        }
        record.extra.insert("warnings".into(), serde_json::json!(warnings));
        record.extra.entry("setup").or_insert_with(|| serde_json::json!({ "pending": true }));
        record.extra.shift_remove("recovery");
        record.state = "ready".into();
        self.put_record(cancel, record.clone()).await?;
        self.drop_returned_carry(record, cancel).await;
        Ok(())
    }
}

/// Whether the changes once carried into the worktree of `record` went back to the project folder: they may be in both.
pub fn carry_returned(record: &WorktreeRecord) -> bool {
    carry_state(record) == Some("restored")
}

fn carry_state(record: &WorktreeRecord) -> Option<&str> {
    record.extra.get(CARRY_STATE).and_then(serde_json::Value::as_str)
}

/// The project folder is there and cannot take the changes, unlike one that is away or a git that failed: asking again changes
/// nothing.
fn restore_was_refused(failure: &ScmFailure) -> bool {
    matches!(failure.detail(), Some(mixdog_protocol::DomainErrorDetail::WorktreeDirty { reason: Some(reason), .. }) if reason == "carry-restore-refused")
}
