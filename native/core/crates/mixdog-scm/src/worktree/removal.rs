//! The removal state machine of a managed worktree. Every function here runs under the repository's
//! write lock, taken by the caller. A removal is first decided and written down (`state:
//! deleting`, the `deleting` marker with what it needs to be resumed), then finished step by
//! step; what could not be removed stays in `deleting.remaining` and the next pass resumes it.
//! An *automatic* removal takes the whole folder away in one rename or leaves it as it was, and
//! then its record returns to `ready` with `removalIncomplete`, to be verified afresh. No
//! deletion goes through `git worktree remove`: git for Windows before 2.54 follows a junction
//! there and deletes what it names.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "every blocking std::fs call in this module is the body of a lane job")]

use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use mixdog_protocol::RemovalRemnant;
use mixdog_statefile::Last;
use serde_json::Value;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::error::ScmFailure;
use crate::repo::on_lane;
use crate::repo::operation_in_progress;
use crate::worktree::activity::Grant;
use crate::worktree::carry::Settled;
use crate::worktree::dependencies::dependency_artefacts;
use crate::worktree::errors;
use crate::worktree::housekeeping::remnant;
use crate::worktree::housekeeping::repo_cwd;
use crate::worktree::include;
use crate::worktree::maintenance::JobsInUse;
use crate::worktree::maintenance::SessionPlace;
use crate::worktree::maintenance::SessionSource;
use crate::worktree::maintenance::owner_works_in;
use crate::worktree::maintenance::worked_in;
use crate::worktree::manager::Worktrees;
use crate::worktree::manager::is_pinned;
use crate::worktree::manager::is_snapshot;
use crate::worktree::measure::DIRTY_CHOICE_PREVIEW;
use crate::worktree::measure::Files;
use crate::worktree::measure::GONE;
use crate::worktree::measure::covered_by;
use crate::worktree::measure::stamp_of;
use crate::worktree::measure::stamp_of_work;
use crate::worktree::merge::parse_status_entries;
use crate::worktree::ownership::Lease;
use crate::worktree::ownership::lease_path;
use crate::worktree::ownership::pid_alive_or_unknown;
use crate::worktree::path_lock::PathLock;
use crate::worktree::registry::Retired;
use crate::worktree::registry::RetiredLink;
use crate::worktree::registry::STORE_DIR;
use crate::worktree::registry::WorktreeRecord;

/// How long the cleanup's last dirty check under the folder hold may take: a full status of a large
/// checkout on a busy disk, while only a turn in that very folder waits for it.
pub const FINAL_DIRTY_CHECK_TIMEOUT: Duration = Duration::from_secs(20);
const CACHEDIR_SIGNATURE: &str = "Signature: 8a477f597d28d172789f06886806bc55";
const MIXDOG_LOCK_PREFIX: &str = "mixdog session=";
/// `recovery.reason` of a rollback of a creation whose process ended before it did.
pub(crate) const INTERRUPTED_CREATION: &str = "interrupted creation";
/// What stands for the submodules' git folders among the [`Files`] of a checkout. No file of one is called so: its `.git` is a file.
const MODULES: &str = ".git/modules";

/// Every change, untracked and ignored path, whatever the repository's or the user's settings hide
/// (a watcher that missed a change, a cached untracked list, ignored submodules).
pub(crate) const FULL_STATUS: [&str; 10] = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
    "--ignore-submodules=none",
];

/// A host cleanup tied to a folder going away (live terminal handles, caches keyed by it). A
/// failure is reported and retried with the deletion; it never keeps the checkout.
#[async_trait]
pub trait RootCleanup: Send + Sync {
    fn name(&self) -> &str;
    async fn run(&self, root: &Path, entry_id: &str) -> Result<(), String>;
    /// What it drops belongs to the conversation, not to the folder: it runs once the worktree is
    /// given up, not when the checkout can be made again.
    fn only_when_given_up(&self) -> bool {
        false
    }
}

/// The caller's view, asked again under each removal's folder hold: the sessions live now and
/// the jobs running now.
#[async_trait]
pub trait InUse: Send + Sync {
    async fn in_use(&self, record: &WorktreeRecord) -> bool;
    /// Only what works in the folder: its owner being open is not a use of it.
    async fn folder_in_use(&self, record: &WorktreeRecord) -> bool {
        self.in_use(record).await
    }
}

pub struct NeverInUse;

#[async_trait]
impl InUse for NeverInUse {
    async fn in_use(&self, _: &WorktreeRecord) -> bool {
        false
    }
}

/// Nothing goes from under another core: a checkout counts as in use once the data folder is not this one's.
struct InUseOrNotOurs(Arc<dyn Fn() -> bool + Send + Sync>, JobsInUse);

#[async_trait]
impl InUse for InUseOrNotOurs {
    async fn in_use(&self, record: &WorktreeRecord) -> bool {
        self.1.in_use(record).await || !(self.0)()
    }

    async fn folder_in_use(&self, record: &WorktreeRecord) -> bool {
        self.1.folder_in_use(record).await || !(self.0)()
    }
}

/// The removal of a merged worktree whose conversation is kept: nothing in it may have been used
/// after `before` (epoch milliseconds), and what makes the checkout again is written down.
#[derive(Clone)]
pub struct Idle {
    pub before: i64,
    pub sessions: Arc<dyn SessionSource>,
}

/// What only a checkout has, by path.
#[derive(Default)]
pub(crate) struct Local {
    /// Changed and untracked files, those inside submodules too.
    pub dirty: Vec<String>,
    /// Ignored ones no install or build restores.
    pub ignored: Vec<String>,
    /// Submodules with commits or stashes that exist only in their git folder, which goes with the worktree.
    pub submodules: Vec<String>,
    /// Folders nobody could look into, and submodules git fails in.
    pub unreadable: Vec<String>,
    /// Ignored ones that are made again.
    pub made_again: Vec<String>,
    /// The dependency artefacts that decided it.
    pub artefacts: Vec<String>,
}

impl Local {
    pub(crate) fn work(&self) -> Vec<String> {
        self.dirty.iter().chain(&self.ignored).cloned().collect()
    }
}

/// What the slow checks found of a checkout: why it stays, the dependency artefacts, and the files the user agreed to lose, as
/// they were.
pub(crate) struct Judged {
    pub keep: Option<Kept>,
    artefacts: Vec<String>,
    agreed: Files,
}

/// What a checkout held as its deletion was decided.
#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Decided {
    files: Files,
    made_again: Vec<String>,
    #[serde(default)]
    unreadable: Vec<String>,
}

#[derive(Clone)]
pub struct AutoOptions {
    pub in_use: Arc<dyn InUse>,
    pub preserve_branch: bool,
    pub final_check_timeout: Duration,
    pub idle: Option<Idle>,
    /// The stamp of the work the user agreed to lose with it ([`Worktrees::inspected`]): any other work keeps it.
    pub agreed: Option<String>,
    /// Its conversation works elsewhere: only what runs in the folder keeps it, not that it is open.
    pub owner_elsewhere: bool,
    /// The user asked for it: the terminals that stand idle in the folder are closed with it and do not keep it.
    pub by_user: bool,
}

impl Default for AutoOptions {
    fn default() -> Self {
        Self {
            in_use: Arc::new(NeverInUse),
            preserve_branch: false,
            final_check_timeout: FINAL_DIRTY_CHECK_TIMEOUT,
            idle: None,
            agreed: None,
            owner_elsewhere: false,
            by_user: false,
        }
    }
}

/// What a deletion did.
#[derive(Clone, Debug, Default)]
pub struct Deletion {
    pub removed: bool,
    pub incomplete: bool,
    pub remaining: Vec<RemovalRemnant>,
    pub branch_deleted: bool,
    pub preserved_branch: Option<Value>,
    pub recovery_refs: Vec<String>,
    /// The folder as it was moved away, still to be deleted.
    pub(crate) trash: Option<PathBuf>,
}

impl Deletion {
    fn pending(remaining: Vec<RemovalRemnant>, incomplete: bool) -> Self {
        Self { removed: false, incomplete, remaining, ..Self::default() }
    }

    pub fn to_json(&self) -> Value {
        if !self.removed {
            let mut out = json!({ "removed": false, "retryable": true, "remaining": self.remaining });
            if self.incomplete {
                out["incomplete"] = json!(true);
            }
            return out;
        }
        let mut out = json!({ "removed": true });
        if self.branch_deleted {
            out["branchDeleted"] = json!(true);
        }
        if let Some(preserved) = &self.preserved_branch {
            out["preservedBranch"] = preserved.clone();
        }
        if !self.recovery_refs.is_empty() {
            out["recoveryRefs"] = json!(self.recovery_refs);
        }
        out
    }
}

/// Why an automatic removal leaves a worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeepReason {
    Dirty,
    Ignored,
    Unmerged,
    /// It is not what was checked, or what was agreed to, any more.
    Changed,
    InUse,
    /// A check did not end in time.
    Busy,
    /// Used after the idle time began.
    Active,
    Missing,
    Unreadable,
    WorktreeConfig,
    FileRecovery,
}

impl KeepReason {
    /// Whether work in the checkout keeps it.
    pub(crate) fn is_work(self) -> bool {
        matches!(self, Self::Dirty | Self::Ignored | Self::Unmerged)
    }

    fn wire(self) -> &'static str {
        match self {
            Self::Dirty => "dirty",
            Self::Ignored => "ignored",
            Self::Unmerged => "unmerged",
            Self::Changed => "changed",
            Self::InUse => "in-use",
            Self::Busy => "busy",
            Self::Active => "active",
            Self::Missing => "missing",
            Self::Unreadable => "unreadable",
            Self::WorktreeConfig => "worktree-config",
            Self::FileRecovery => "file-recovery",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Kept {
    pub reason: KeepReason,
    /// The first of the `count` files that keep it, where they are named.
    files: Vec<String>,
    count: usize,
}

impl Kept {
    /// As a report tells it of worktree `id`.
    pub(crate) fn of(&self, id: &str) -> Value {
        let mut told = json!({ "reason": self.reason.wire() });
        if !self.files.is_empty() {
            told["files"] = json!(self.files);
            told["count"] = json!(self.count);
        }
        told["id"] = json!(id);
        told
    }
}

/// What came of an automatic removal.
pub enum Auto {
    Removed(Deletion),
    Kept(Kept),
}

pub(crate) fn split_status(status: &str) -> (Vec<String>, Vec<String>) {
    let (ignored, changed): (Vec<_>, Vec<_>) = parse_status_entries(status).into_iter().partition(|(code, _)| code == "!!");
    (changed.into_iter().map(|(_, path)| path).collect(), ignored.into_iter().map(|(_, path)| path).collect())
}

/// A git read that leaves the index as it is and may name every file of the checkout.
pub(crate) fn no_index_refresh() -> crate::git::RunOptions {
    let extra_env = vec![("GIT_OPTIONAL_LOCKS".into(), "0".into())];
    crate::git::RunOptions { extra_env, read_limit: false, ..crate::git::RunOptions::listing() }
}

/// What an automatic removal answers for folders nobody can look into: they are never read as empty.
fn assert_all_seen(unreadable: &[String]) -> Result<(), ScmFailure> {
    if unreadable.is_empty() {
        return Ok(());
    }
    let named = unreadable.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
    Err(errors::busy_text(format!("These folders of the worktree could not be looked into: {named}")))
}

/// A folder a build makes again, by its name or by what it says of itself.
pub(crate) fn is_build_cache(folder: &Path) -> bool {
    folder.file_name().is_some_and(|name| name == "__pycache__")
        || std::fs::read(folder.join("CACHEDIR.TAG")).is_ok_and(|bytes| bytes.starts_with(CACHEDIR_SIGNATURE.as_bytes()))
}

pub(crate) fn below(base: &Path, rel: &str) -> PathBuf {
    rel.split('/').filter(|part| !part.is_empty()).fold(base.to_path_buf(), |path, part| path.join(part))
}

pub(crate) fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

fn kept(reason: KeepReason) -> Kept {
    Kept { reason, files: Vec::new(), count: 0 }
}

fn ignored_keep(paths: &[String]) -> Kept {
    Kept { reason: KeepReason::Ignored, files: paths.iter().take(DIRTY_CHOICE_PREVIEW).cloned().collect(), count: paths.len() }
}

fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or("").trim()
}

use mixdog_rt::time::now_ms;

fn deleting_flag(record: &WorktreeRecord, key: &str) -> bool {
    record.extra.get("deleting").and_then(|d| d.get(key)).and_then(Value::as_bool).unwrap_or(false)
}

fn set_deleting(record: &mut WorktreeRecord, key: &str, value: Value) {
    let mut deleting = record.extra.get("deleting").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
    deleting[key] = value;
    record.extra.insert("deleting".into(), deleting);
}

fn lock_reason_is_ours(lock: &str) -> bool {
    lock.starts_with(MIXDOG_LOCK_PREFIX)
}

/// A refusal that only says "something still runs there" (retry once it ends).
pub(crate) fn snapshot_in_use(failure: &ScmFailure) -> bool {
    use mixdog_protocol::DomainErrorDetail;
    match failure {
        ScmFailure::Coded { code, detail: Some(detail), .. } if *code == errors::WORKTREE_BUSY_JOBS => {
            matches!(&**detail, DomainErrorDetail::WorktreeBusyJobs { reason, .. } if reason == "folder-in-use" || reason == "workspace-admission-unreadable")
        }
        _ => false,
    }
}

impl Worktrees {
    async fn git_try(&self, cancel: &CancellationToken, cwd: &Path, args: &[&str]) -> Result<(bool, String, String), ScmFailure> {
        let out = self.scm().git.outcome(cancel, cwd, args, &crate::git::RunOptions::default()).await?;
        Ok((out.success(), out.stdout_text(), out.stderr_text()))
    }

    /// Stops git's built-in file watcher of a checkout, which holds the folder open (Windows).
    pub(crate) async fn stop_file_watcher(&self, checkout: &Path, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        self.git_try(cancel, checkout, &["fsmonitor--daemon", "stop"]).await.map(|_| ())
    }

    /// Writes down that `record` is being deleted, so an interruption is finished later. On a full volume the deletion itself
    /// makes the room for that write, and what it needs to end is written then.
    async fn put_decision(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        match self.put_record(cancel, record.clone()).await {
            Err(error) if error.out_of_space() => {
                tracing::warn!(id = %record.id, "worktree removal: no room to write it down first: {error}");
                Ok(())
            }
            written => written,
        }
    }

    pub(crate) async fn lease_alive(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        Ok(self.read_owner_lease(record, cancel).await?.and_then(|lease| lease.owner.pid).is_some_and(|pid| pid_alive_or_unknown(Some(pid))))
    }

    /// Whether a lease keeps an automatic removal out: another core's always, one of this process only
    /// while nothing here can say who works in the folder.
    pub(crate) fn lease_holds(&self, lease: Option<&Lease>) -> bool {
        lease
            .and_then(|lease| lease.owner.pid)
            .is_some_and(|pid| (pid != std::process::id() || self.folder_users().is_none()) && pid_alive_or_unknown(Some(pid)))
    }

    /// Whether another core works in the checkout, as [`Self::lease_holds`] tells it.
    pub async fn leased_elsewhere(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        Ok(self.lease_holds(self.read_owner_lease(record, cancel).await?.as_ref()))
    }

    pub(crate) async fn remove_owner_lease(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let path = lease_path(self.data_dir(), record);
        on_lane(self.scm().lane, cancel, move || match std::fs::remove_file(path) {
            Err(error) if !matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Err(ScmFailure::from(error)),
            _ => Ok(()),
        })
        .await?
    }

    async fn delete_record(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        let (id, retired) = (record.id.clone(), Self::retired_entry(record));
        self.with_registry(cancel, move |registry| match retired {
            Some(entry) => registry.retire(entry),
            None => registry.delete(&id),
        })
        .await?;
        self.sizes().forget(Path::new(&record.path));
        Ok(())
    }

    /// What the decided removal keeps to make the checkout again, when its conversation is kept.
    fn retired_entry(record: &WorktreeRecord) -> Option<Retired> {
        let kept = record.extra.get("deleting")?.get("retire")?;
        let text = |key: &str| kept.get(key).and_then(Value::as_str).map(str::to_owned);
        let mut ready = record.clone();
        ready.state = "ready".into();
        ready.extra.shift_remove("deleting");
        ready.extra.shift_remove("removalIncomplete");
        Some(Retired {
            record: ready,
            branch: text("branch")?,
            head: text("head")?,
            retired_at: now_ms(),
            installed: kept.get("installed").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
            links: kept.get("links").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
            attempt: None,
        })
    }

    /// The HEAD commit of a branch worktree's checkout, read while it still exists.
    pub(crate) async fn checkout_head_commit(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Option<String>, ScmFailure> {
        let path = PathBuf::from(&record.path);
        if is_snapshot(record) || self.is_gone(&path) {
            return Ok(None);
        }
        let (ok, stdout, _) = self.git_try(cancel, &path, &["rev-parse", "--verify", "-q", "HEAD"]).await?;
        Ok(ok.then(|| first_line(&stdout).to_owned()).filter(|oid| !oid.is_empty()))
    }

    /// Holds the folder of a checkout against its consumers (`None`: it is no checkout, or
    /// there is no admission to hold it against). A turn or command already inside refuses.
    pub(crate) async fn hold_folder(&self, record: &WorktreeRecord) -> Result<Option<Grant>, ScmFailure> {
        let Some(activity) = self.activity() else { return Ok(None) };
        if !Path::new(&record.path).join(".git").exists() {
            return Ok(None);
        }
        Ok(Some(activity.hold(&[PathBuf::from(&record.path)], None, false).await?))
    }

    pub(crate) async fn release_folder(&self, grant: Option<Grant>) {
        if let (Some(grant), Some(activity)) = (grant, self.activity()) {
            let _ = grant.release(activity).await;
        }
    }

    /// A snapshot is in use while the turn that made it runs, or its lease holder runs in another
    /// process. Its session living on after that turn is no use of it.
    pub(crate) async fn snapshot_holder_live(&self, record: &WorktreeRecord, live: &HashSet<String>, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        let text = |key: &str| record.extra.get(key).and_then(Value::as_str).unwrap_or("");
        let (holder, tx) = (text("holderSessionId"), text("txId"));
        Ok(match self.read_owner_lease(record, cancel).await?.and_then(|lease| lease.owner.pid) {
            Some(pid) if pid == std::process::id() => live.contains(holder) && self.ledger().turn_open(holder, tx),
            Some(pid) => pid_alive_or_unknown(Some(pid)),
            None => live.contains(holder),
        })
    }

    // ----- the checkout step ------------------------------------------------------------

    /// Removes the checkout and its registration; what is still present afterwards. Links in it are
    /// unlinked, never followed, and `.git` goes last. With `carried`, the recovery ref of a carry, a checkout that holds more
    /// than that by now is kept, `ready`.
    async fn remove_checkout(
        &self,
        record: &mut WorktreeRecord,
        carried: Option<&str>,
        unchanged: bool,
        cancel: &CancellationToken,
    ) -> Result<Vec<RemovalRemnant>, ScmFailure> {
        self.assert_recovery_stores_clear(record, cancel).await?;
        self.assert_managed_path(record, cancel).await?;
        let path = PathBuf::from(&record.path);
        if path.exists() {
            self.stop_file_watcher(&path, cancel).await?;
        }
        let unused = self.left_alone(record, cancel).await?;
        // The last thing before the deletion.
        if let Some(reference) = carried
            && path.join(".git").is_file()
            && self.holds_more(record, reference, cancel).await?
        {
            self.keep_carried(record, cancel).await?;
            return Ok(vec![remnant("directory", Some(&record.path), Some("changed"))]);
        }
        let (store, folder) = (self.data_dir().join(STORE_DIR), self.stored_path(record));
        let last = Last { unused, unchanged, allowed: true };
        let cleared = on_lane(self.scm().lane, cancel, move || crate::worktree::trash::remove_tree(&store, &folder, last)).await?;
        self.freed().fetch_add(cleared.bytes, std::sync::atomic::Ordering::Relaxed);
        if let Some(blocker) = cleared.blocker() {
            return Ok(vec![remnant("directory", Some(&record.path), Some(&blocker))]);
        }
        self.prune_registration(record, true, cancel).await?;
        Ok(if self.registration_for(record, cancel).await?.is_some() { vec![remnant("registration", Some(&record.path), None)] } else { Vec::new() })
    }

    /// The checkout's folder as it lies in the data folder, whichever way the record spells it ([`Self::assert_managed_path`]).
    fn stored_path(&self, record: &WorktreeRecord) -> PathBuf {
        crate::worktree::names::managed_path(self.data_dir(), Path::new(&record.repo_common_dir), &record.id)
    }

    /// Takes the whole folder away in one step and drops git's registration of it: what refused
    /// it, with the folder as it was, or where the folder is now.
    async fn move_checkout_away(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<(Vec<RemovalRemnant>, Option<PathBuf>), ScmFailure> {
        let path = PathBuf::from(&record.path);
        self.stop_file_watcher(&path, cancel).await?;
        let (folder, id) = (self.stored_path(record), record.id.clone());
        let root = crate::worktree::names::managed_root(self.data_dir(), Path::new(&record.repo_common_dir));
        let store = self.data_dir().join(STORE_DIR);
        let moved = on_lane(self.scm().lane, cancel, move || {
            // As it was judged, with no work but what was agreed to, and with nobody in it: the caller has looked under its hold.
            let last = Last { unused: true, unchanged: true, allowed: true };
            crate::worktree::trash::into_trash(&store, &folder, &root, &id, last)
        })
        .await?;
        match moved {
            Err(blocker) => Ok((vec![remnant("directory", Some(&record.path), Some(&blocker))], None)),
            Ok(trash) => {
                // The folder is gone for good: what fails now is left over, and the trash is still the caller's to delete.
                let left = self
                    .prune_registration(record, true, cancel)
                    .await
                    .err()
                    .map(|error| remnant("registration", Some(&record.path), Some(&error.to_string())));
                Ok((left.into_iter().collect(), Some(trash)))
            }
        }
    }

    /// Puts back what an automatic removal attempt took apart in a checkout that survived: the
    /// recorded include links and Mixdog's worktree lock. Never fails; what could not be put back.
    pub(crate) async fn undo_automatic_attempt(&self, record: &WorktreeRecord, undo: &Value, _cancel: &CancellationToken) -> Vec<RemovalRemnant> {
        if undo.is_null() || !Path::new(&record.path).exists() {
            return Vec::new();
        }
        let cancel = &CancellationToken::new();
        let mut failures = Vec::new();
        if undo.get("links").and_then(Value::as_bool) == Some(true) {
            let links = include::ledger_of(record);
            match on_lane(self.scm().lane, cancel, move || include::restore_include_links(&links)).await {
                Ok(left) => failures.extend(left.into_iter().map(|(path, error)| remnant("link", Some(&path), Some(&error)))),
                Err(error) => failures.push(remnant("undo", Some(&record.path), Some(&error.to_string()))),
            }
        }
        if let Some(reason) = undo.get("lock").and_then(Value::as_str) {
            match self.registration_for(record, cancel).await {
                Ok(Some(registration)) if registration.locked.is_none() => {
                    match self.git_try(cancel, &repo_cwd(record), &["worktree", "lock", "--reason", reason, &record.path]).await {
                        Ok((true, ..)) => {}
                        Ok((false, _, stderr)) => failures.push(remnant("lock", Some(&record.path), Some(first_line(&stderr)))),
                        Err(error) => failures.push(remnant("undo", Some(&record.path), Some(&error.to_string()))),
                    }
                }
                Err(error) => failures.push(remnant("undo", Some(&record.path), Some(&error.to_string()))),
                _ => {}
            }
        }
        failures
    }

    /// The automatic cleanup's removal: the whole folder in one step, or nothing.
    async fn remove_checkout_verified(
        &self,
        record: &WorktreeRecord,
        cancel: &CancellationToken,
    ) -> Result<(Vec<RemovalRemnant>, Option<PathBuf>), ScmFailure> {
        self.assert_recovery_stores_clear(record, cancel).await?;
        self.assert_managed_path(record, cancel).await?;
        if !self.is_gone(Path::new(&record.path)) {
            let Some(registration) = self.registration_for(record, cancel).await? else {
                return Ok((vec![remnant("directory", Some(&record.path), Some("not-registered"))], None));
            };
            if registration.locked.as_deref().is_some_and(|reason| !lock_reason_is_ours(reason)) {
                return Ok((vec![remnant("lock", Some(&record.path), Some("external-lock"))], None));
            }
            return self.move_checkout_away(record, cancel).await;
        }
        self.prune_registration(record, true, cancel).await?;
        let left = self.registration_for(record, cancel).await?.is_some();
        Ok((if left { vec![remnant("registration", Some(&record.path), None)] } else { Vec::new() }, None))
    }

    /// Folder-only cleanup never force-removes a checkout or user files.
    async fn remove_checkout_safely(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Option<PathBuf>, ScmFailure> {
        let registration = self.registration_for(record, cancel).await?;
        if registration.is_none() && self.is_gone(Path::new(&record.path)) {
            return Ok(None);
        }
        self.assert_managed_path(record, cancel).await?;
        self.assert_recovery_stores_clear(record, cancel).await?;
        if !self.left_alone(record, cancel).await? {
            return Err(errors::busy_with("folder-in-use", None, Some(record.id.clone()), None));
        }
        self.assert_removable(record, &RemovalConsent::default(), cancel).await?;
        let owned_lock = format!("{MIXDOG_LOCK_PREFIX}{}", record.owner_session_id.as_deref().unwrap_or("undefined"));
        let locked = registration.as_ref().and_then(|r| r.locked.clone());
        if locked.as_deref().is_some_and(|reason| reason != owned_lock) {
            return Err(errors::busy_text("The worktree has an external Git lock.".into()));
        }
        if self.is_gone(Path::new(&record.path)) {
            self.prune_registration(record, true, cancel).await?;
            return Ok(None);
        }
        let (left, trash) = self.move_checkout_away(record, cancel).await?;
        match left.first() {
            Some(kept) if trash.is_none() => Err(errors::busy_text(format!("The worktree folder was kept: {}.", kept.error.as_deref().unwrap_or("busy")))),
            _ => Ok(trash),
        }
    }

    // ----- the deletion state machine ----------------------------------------------------

    /// The folder step of a deletion; what is left over goes to `remaining`. Where the folder was moved to, if it was.
    async fn remove_folder(
        &self,
        record: &mut WorktreeRecord,
        remaining: &mut Vec<RemovalRemnant>,
        cancel: &CancellationToken,
    ) -> Result<Option<PathBuf>, ScmFailure> {
        let automatic = deleting_flag(record, "automatic");
        if !automatic {
            self.remove_owner_lease(record, cancel).await?;
        }
        // A cache that could not be dropped never keeps a checkout that is made again from the record.
        let comes_back = Self::retired_entry(record).is_some();
        for (name, error) in self.run_root_cleanups(record, |cleanup| !(comes_back && cleanup.only_when_given_up())).await {
            if comes_back {
                tracing::warn!(id = %record.id, "worktree cleanup {name}: {error}");
            } else {
                remaining.push(RemovalRemnant { kind: "cleanup".into(), path: None, name: Some(name), error: Some(error) });
            }
        }
        if automatic {
            let (left, trash) = self.remove_checkout_verified(record, cancel).await?;
            if left.is_empty()
                && let Err(error) = self.remove_owner_lease(record, cancel).await
            {
                remaining.push(remnant("error", None, Some(&crate::worktree::reconcile::describe(&error))));
            }
            remaining.extend(left);
            return Ok(trash);
        }
        if deleting_flag(record, "safeOnly") {
            return self.remove_checkout_safely(record, cancel).await;
        }
        let unchanged = !self.worked_in_since(record, cancel).await?;
        remaining.extend(self.remove_checkout(record, None, unchanged, cancel).await?);
        Ok(None)
    }

    /// Runs the host cleanups `wanted` for the checkout and the session's folder in it: `(name, error)` of each that failed.
    pub(crate) async fn run_root_cleanups(&self, record: &WorktreeRecord, wanted: impl Fn(&dyn RootCleanup) -> bool) -> Vec<(String, String)> {
        let mut roots = vec![PathBuf::from(&record.path)];
        let session_root = crate::worktree::setup_claim::session_root(record);
        if session_root != roots[0] {
            roots.push(session_root);
        }
        let mut failed = Vec::new();
        for cleanup in self.cleanups().iter().filter(|cleanup| wanted(cleanup.as_ref())) {
            for root in &roots {
                if let Err(error) = cleanup.run(root, &record.id).await {
                    failed.push((cleanup.name().to_owned(), error));
                }
            }
        }
        failed
    }

    /// An automatic removal that did not finish is not a decided deletion: the record goes back
    /// to `ready` with `removalIncomplete`, so only a later pass that verifies it afresh tries again.
    pub(crate) async fn keep_incomplete_removal(
        &self,
        record: &mut WorktreeRecord,
        remaining: Vec<RemovalRemnant>,
        reason: &str,
        cancel: &CancellationToken,
    ) -> Result<Deletion, ScmFailure> {
        record.state = "ready".into();
        record.extra.insert("deleting".into(), Value::Null);
        record.extra.insert("removalIncomplete".into(), json!({ "at": now_ms(), "reason": reason, "remaining": remaining }));
        self.put_record(cancel, record.clone()).await?;
        Ok(Deletion::pending(remaining, true))
    }

    /// Finishes (or resumes) a decided deletion, in order: release the host's handles on the
    /// folder, delete the checkout and git's registration, then the branch Mixdog created,
    /// and a recovery ref for any commit no ref reaches any more. It holds the cross-process write
    /// lock the git tool takes on the worktree it writes in, so no git write and no removal of
    /// another process runs while the folder goes (Node `withAdvisoryLocks([record.path])`).
    /// An automatic decision is only settled: whoever acts on it still holds the freshly verified folder
    /// ([`Self::finish_deletion_held`]).
    pub(crate) async fn finish_deletion(&self, record: &mut WorktreeRecord, cancel: &CancellationToken) -> Result<Deletion, ScmFailure> {
        if Self::is_automatic(record) {
            return Ok(self.settle_automatic(record, cancel).await?.unwrap_or_else(|| Deletion::pending(Vec::new(), false)));
        }
        self.assert_recovery_stores_clear(record, cancel).await?;
        let deletion = {
            let _held = match PathLock::acquire(self.scm().lane, Path::new(&record.path), cancel).await {
                Ok(held) => held,
                Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
                // Its holder may be the one removing it: the record is that process's to write.
                Err(error) => return Ok(Deletion::pending(vec![remnant("error", None, Some(&crate::worktree::reconcile::describe(&error)))], false)),
            };
            self.finish_deletion_held(record, cancel).await?
        };
        self.discard(&deletion).await;
        Ok(deletion)
    }

    /// Deletes the folder a finished deletion moved away. What stays is swept by the next pass, which names it.
    async fn discard(&self, deletion: &Deletion) {
        let Some(trash) = deletion.trash.clone() else { return };
        match self.empty_trash(trash.clone()).await {
            Ok(cleared) => {
                if let Some(blocker) = cleared.blocker() {
                    tracing::warn!("worktree removal: {} is not deleted yet: {blocker}", trash.display());
                }
            }
            Err(error) => tracing::warn!("worktree removal: {} is not deleted yet: {error}", trash.display()),
        }
    }

    /// [`Self::finish_deletion`] for a caller that holds the path lock; the caller deletes `trash`.
    pub(crate) async fn finish_deletion_held(&self, record: &mut WorktreeRecord, cancel: &CancellationToken) -> Result<Deletion, ScmFailure> {
        let mut remaining = Vec::new();
        let trash = match self.remove_folder(record, &mut remaining, cancel).await {
            Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
            Err(error) => {
                remaining.push(remnant("error", None, Some(&crate::worktree::reconcile::describe(&error))));
                None
            }
            Ok(trash) => trash,
        };
        let moved = Deletion { trash, ..Deletion::default() };
        match self.end_deletion(record, remaining.clone(), cancel).await {
            Err(error) if moved.trash.is_some() => {
                // Nothing may be left holding the room a full volume needs for these very writes.
                self.discard(&moved).await;
                if matches!(error, ScmFailure::Cancelled) { Err(error) } else { self.end_deletion(record, remaining, cancel).await }
            }
            ended => Ok(Deletion { trash: moved.trash, ..ended? }),
        }
    }

    /// What follows the folder: the branch, the commits only it held, and the record, or what is left over on it.
    async fn end_deletion(&self, record: &mut WorktreeRecord, remaining: Vec<RemovalRemnant>, cancel: &CancellationToken) -> Result<Deletion, ScmFailure> {
        if !remaining.is_empty() && deleting_flag(record, "automatic") && !self.is_gone(Path::new(&record.path)) {
            return self.keep_incomplete_removal(record, remaining, "git-remove-failed", cancel).await;
        }
        if !remaining.is_empty() {
            set_deleting(record, "remaining", json!(remaining));
            set_deleting(record, "lastAttemptAt", json!(now_ms()));
            self.put_record(cancel, record.clone()).await?;
            return Ok(Deletion::pending(remaining, false));
        }
        self.finish_record_deletion(record, cancel).await
    }

    async fn finish_record_deletion(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Deletion, ScmFailure> {
        let branch = self.settle_branch(record, cancel).await?;
        let recovery_refs = self.keep_unreachable_commits(record, branch.head.clone(), cancel).await?;
        self.delete_record(record, cancel).await?;
        self.prune_empty_repo_root(&record.repo_common_dir, cancel).await?;
        Ok(Deletion { removed: true, branch_deleted: branch.deleted, preserved_branch: branch.preserved, recovery_refs, ..Deletion::default() })
    }

    /// The folder-only removal promises the branch stays, as does an automatic cleanup with
    /// deleteBranch off. Only a record that says Mixdog created the branch deletes it.
    async fn settle_branch(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<BranchFate, ScmFailure> {
        let existing = record.extra.get("existingBranch").and_then(Value::as_bool);
        Ok(match &record.branch {
            Some(_) if deleting_flag(record, "safeOnly") || deleting_flag(record, "preserveBranch") || existing == Some(true) => BranchFate::default(),
            Some(name) if existing == Some(false) => self.delete_created_branch(record, name, cancel).await?,
            Some(name) => self.keep_branch(&repo_cwd(record), name, cancel).await?,
            None => BranchFate::default(),
        })
    }

    /// A recovery ref for each of the deletion's head commit and the deleted branch's tip that no ref reaches.
    pub(crate) async fn keep_unreachable_commits(
        &self,
        record: &WorktreeRecord,
        branch_head: Option<String>,
        cancel: &CancellationToken,
    ) -> Result<Vec<String>, ScmFailure> {
        let cwd = repo_cwd(record);
        let head_commit = record.extra.get("deleting").and_then(|d| d.get("headCommit")).and_then(Value::as_str).map(str::to_owned);
        let mut commits: Vec<String> = head_commit.into_iter().chain(branch_head).collect();
        commits.dedup();
        let mut recovery_refs = Vec::new();
        for commit in commits {
            if self.any_ref_contains(&cwd, &commit, cancel).await? {
                continue;
            }
            recovery_refs.push(self.keep_commit(record, &commit, cancel).await?);
        }
        Ok(recovery_refs)
    }

    /// A branch a removal leaves, reported `preserved` unless it is gone or checked out.
    async fn keep_branch(&self, cwd: &Path, name: &str, cancel: &CancellationToken) -> Result<BranchFate, ScmFailure> {
        let Some(head) = self.branch_commit(cwd, name, cancel).await? else { return Ok(BranchFate::default()) };
        let live_holder = self.list_git_worktrees(cwd, cancel).await?.iter().any(|row| row.branch.as_deref() == Some(name) && !row.prunable);
        if live_holder {
            return Ok(BranchFate::default());
        }
        Ok(BranchFate { preserved: Some(json!({ "name": name, "head": head })), ..BranchFate::default() })
    }

    /// After a removal, the recorded branch Mixdog created goes when git's `branch -d` accepts
    /// it, or when its changes are all in the merge reference (head-guarded). A branch checked
    /// out in any worktree stays, be its folder there or not (its drive can be away). Unmerged work
    /// stays and is reported `preserved`. An automatic removal only measures: `branch -d` also
    /// accepts a branch merged into its upstream alone.
    pub(crate) async fn delete_created_branch(&self, record: &WorktreeRecord, name: &str, cancel: &CancellationToken) -> Result<BranchFate, ScmFailure> {
        let cwd = repo_cwd(record);
        let Some(head) = self.branch_commit(&cwd, name, cancel).await? else { return Ok(BranchFate::default()) };
        if self.list_git_worktrees(&cwd, cancel).await?.iter().any(|row| row.branch.as_deref() == Some(name)) {
            return Ok(BranchFate::default());
        }
        if !deleting_flag(record, "automatic") && self.git_try(cancel, &cwd, &["branch", "-d", "--", name]).await?.0 {
            return Ok(BranchFate { deleted: true, head: Some(head), ..BranchFate::default() });
        }
        if self.unmerged_commits(record, Some(&head), cancel).await?.is_empty() {
            match self.force_delete_branch(&cwd, name, &head, cancel).await {
                Ok(()) => return Ok(BranchFate { deleted: true, head: Some(head), ..BranchFate::default() }),
                Err(ScmFailure::Coded { .. }) => {}
                Err(other) => return Err(other),
            }
        }
        Ok(BranchFate { preserved: Some(json!({ "name": name, "head": head })), ..BranchFate::default() })
    }

    /// True when any ref still reaches `commit`; unknown counts as unreachable (the commit is kept).
    async fn any_ref_contains(&self, cwd: &Path, commit: &str, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        let (ok, stdout, _) = self.git_try(cancel, cwd, &["for-each-ref", "--count=1", "--format=%(refname)", "--contains", commit]).await?;
        Ok(ok && !first_line(&stdout).is_empty())
    }

    /// Keeps `commit` reachable at `refs/mixdog/recovered/<id>/<commit>`, created only where
    /// none is, so nothing is ever overwritten.
    async fn keep_commit(&self, record: &WorktreeRecord, commit: &str, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        let cwd = repo_cwd(record);
        let reference = format!("refs/mixdog/recovered/{}/{commit}", record.id);
        let message = format!("mixdog: removed worktree {}", record.id);
        let (made, _, stderr) = self.git_try(cancel, &cwd, &["update-ref", "-m", &message, &reference, commit, ""]).await?;
        if !made {
            let (found, stdout, _) = self.git_try(cancel, &cwd, &["rev-parse", "--verify", "--quiet", &reference]).await?;
            if !(found && first_line(&stdout) == commit) {
                return Err(ScmFailure::git(format!("Could not keep {commit} at {reference}: {}", first_line(&stderr))));
            }
        }
        Ok(reference)
    }

    /// `git branch -D` of the record's branch unless it is gone or checked out; only a failed
    /// creation's rollback calls it. The reason it stayed, if it did.
    async fn delete_branch_if_free(&self, record: &WorktreeRecord, name: &str, cancel: &CancellationToken) -> Result<Option<String>, ScmFailure> {
        if record.extra.get("existingBranch").and_then(Value::as_bool) == Some(true) {
            return Ok(Some("pre-existing".into()));
        }
        let cwd = repo_cwd(record);
        if self.branch_commit(&cwd, name, cancel).await?.is_none() {
            return Ok(Some("missing".into()));
        }
        if self.list_git_worktrees(&cwd, cancel).await?.iter().any(|row| row.branch.as_deref() == Some(name)) {
            return Ok(Some("checked-out".into()));
        }
        let (ok, _, stderr) = self.git_try(cancel, &cwd, &["branch", "-D", "--", name]).await?;
        Ok((!ok).then(|| first_line(&stderr).to_owned()))
    }

    /// Undoes an incomplete creation using only the ledger's proof. The record moves to
    /// `recovery` first, so an interruption stays attributable. `(complete, remaining)`. `carried` as in
    /// [`Self::remove_checkout`].
    pub(crate) async fn rollback_record(
        &self,
        record: &mut WorktreeRecord,
        cause: Option<&str>,
        carried: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<(bool, Vec<RemovalRemnant>), ScmFailure> {
        record.state = "recovery".into();
        let tx = record.extra.get("txId").cloned().unwrap_or(Value::Null);
        record.extra.insert("recovery".into(), json!({ "txId": tx, "reason": cause.unwrap_or(INTERRUPTED_CREATION), "at": now_ms() }));
        let mut remaining = Vec::new();
        // The filesystem cleanup never waits on the registry: with a full disk this write can
        // fail too, and the checkout must still go.
        if let Err(error) = self.put_record(cancel, record.clone()).await {
            if matches!(error, ScmFailure::Cancelled) {
                return Err(error);
            }
            remaining.push(remnant("registry", None, Some(&error.to_string())));
        }
        let resources = record.extra.get("resources").cloned().unwrap_or(Value::Null);
        let truthy = |key: &str| resources.get(key).is_some_and(|v| !v.is_null() && v != &json!(false) && v != &json!(""));
        let step: Result<(), ScmFailure> = async {
            if truthy("owner") {
                self.remove_owner_lease(record, cancel).await?;
            }
            if truthy("worktree") {
                // What an unfinished creation made: nobody was given it yet.
                let left = self.remove_checkout(record, carried, true, cancel).await?;
                let empty = left.is_empty();
                remaining.extend(left);
                let exact_not_created = record.extra.get("exactBranch").and_then(Value::as_bool) == Some(true)
                    && resources.get("worktree").and_then(Value::as_str) != Some("created");
                if let (true, Some(branch), false, false) =
                    (empty, record.branch.clone(), record.extra.get("existingBranch").and_then(Value::as_bool) == Some(true), exact_not_created)
                {
                    // The slug was free when this transaction reserved it, so a branch still at
                    // the base commit is the one `worktree add -b` made; one that moved holds
                    // someone's commits and is kept.
                    let tip = self.branch_commit(&repo_cwd(record), &branch, cancel).await?;
                    match tip {
                        Some(tip) if Some(&tip) == record.base_commit.as_ref() => {
                            if let Some(reason) = self.delete_branch_if_free(record, &branch, cancel).await? {
                                remaining.push(RemovalRemnant { kind: "branch".into(), path: None, name: Some(branch), error: Some(reason) });
                            }
                        }
                        Some(_) => remaining.push(RemovalRemnant { kind: "branch".into(), path: None, name: Some(branch), error: Some("moved".into()) }),
                        None => {}
                    }
                }
            }
            Ok(())
        }
        .await;
        match step {
            Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
            Err(error) => remaining.push(remnant("error", None, Some(&error.to_string()))),
            Ok(()) => {}
        }
        if !remaining.iter().any(|item| item.kind != "registry") {
            let done: Result<(), ScmFailure> = async {
                self.delete_record(record, cancel).await?;
                self.prune_empty_repo_root(&record.repo_common_dir, cancel).await
            }
            .await;
            match done {
                Ok(()) => {
                    self.drop_returned_carry(record, cancel).await;
                    return Ok((true, Vec::new()));
                }
                Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
                Err(error) => remaining.push(remnant("registry", None, Some(&error.to_string()))),
            }
        }
        if let Some(recovery) = record.extra.get_mut("recovery") {
            recovery["remaining"] = json!(remaining);
        }
        let _ = self.put_record(cancel, record.clone()).await;
        Ok((false, remaining))
    }

    // ----- the automatic path ------------------------------------------------------------

    /// A cheap fingerprint of what the cleanup's slow checks looked at: HEAD, the index file's
    /// stamp, the folder's own stamp, the branch tip and the merge target's tip.
    pub(crate) async fn checkout_token(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<String, ScmFailure> {
        let (cwd, path) = (repo_cwd(record), PathBuf::from(&record.path));
        // The three reads run together (Node `checkoutToken`).
        let ((code, paths, _), tip, target) = tokio::try_join!(
            self.git_try(cancel, &path, &["rev-parse", "HEAD", "--git-path", "index"]),
            async {
                match &record.branch {
                    Some(branch) => self.branch_commit(&cwd, branch, cancel).await,
                    None => Ok(None),
                }
            },
            async {
                match &record.merge_target {
                    Some(branch) => self.branch_commit(&cwd, branch, cancel).await,
                    None => Ok(None),
                }
            },
        )?;
        let mut lines = paths.lines();
        let head = lines.next().unwrap_or("").trim().to_owned();
        let index = lines.next().unwrap_or("").trim().to_owned();
        let index_path = (!index.is_empty()).then(|| path.join(&index));
        let folder = path.clone();
        let stamps = on_lane(self.scm().lane, cancel, move || {
            let stamp = |p: &Path| match std::fs::metadata(p) {
                Ok(meta) => {
                    format!("{}:{}", meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos()), meta.len())
                }
                Err(_) => "none".to_owned(),
            };
            (index_path.as_deref().map_or_else(|| "none".to_owned(), stamp), stamp(&folder))
        })
        .await?;
        Ok(json!([code, head, stamps.0, stamps.1, tip, target]).to_string())
    }

    fn user_status_paths(record: &WorktreeRecord, paths: Vec<String>, roots: &[String]) -> Vec<String> {
        let identity = Self::identity_path(record);
        paths.into_iter().filter(|path| *path != identity && !roots.iter().any(|root| covered_by(root, path))).collect()
    }

    /// Of the ignored status entries, the ones no install or rebuild restores: user data only
    /// this checkout holds; and those one does restore. Reproducible or nothing of its own: the identity file, recorded include
    /// items, whole dependency artefacts, `__pycache__` and `CACHEDIR.TAG`-marked folders. A link
    /// holds nothing itself: only the link goes.
    pub(crate) async fn unreproducible_ignored(
        &self,
        record: &WorktreeRecord,
        entries: Vec<String>,
        artefacts: Vec<String>,
        cancel: &CancellationToken,
    ) -> Result<(Vec<String>, Vec<String>), ScmFailure> {
        let roots = self.intact_include_roots(record, cancel).await?;
        let identity = Self::identity_path(record);
        let base = PathBuf::from(&record.path);
        on_lane(self.scm().lane, cancel, move || {
            let identity_dir = identity.rsplit_once('/').map_or("", |(dir, _)| dir).to_owned();
            let mut told: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
            let mut cache_dir = |dir: &str| *told.entry(dir.to_owned()).or_insert_with(|| is_build_cache(&below(&base, dir)));
            let (mut kept, mut made_again) = (Vec::new(), Vec::new());
            for entry in entries {
                let path = entry.strip_suffix('/').unwrap_or(&entry).to_owned();
                if path == identity || roots.iter().any(|root| covered_by(root, &path)) || is_link(&below(&base, &path)) {
                    continue;
                }
                if artefacts.iter().any(|a| path == *a || path.starts_with(&format!("{a}/"))) {
                    made_again.push(path);
                    continue;
                }
                if path == identity_dir {
                    let folder = path.split('/').fold(base.clone(), |p, s| p.join(s));
                    let names: Option<Vec<String>> =
                        std::fs::read_dir(folder).and_then(|rd| rd.map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned())).collect()).ok();
                    if names.is_some_and(|n| n.len() == 1 && n[0] == "project.id") {
                        continue;
                    }
                }
                let parts: Vec<&str> = path.split('/').collect();
                let folders: &[&str] = if entry.ends_with('/') { &parts } else { &parts[..parts.len() - 1] };
                let cache = (1..=folders.len()).any(|depth| cache_dir(&folders[..depth].join("/")));
                if cache { made_again.push(path) } else { kept.push(path) }
            }
            (kept, made_again)
        })
        .await
    }

    /// What the checkout has that is nowhere else, also inside its submodules and in their history; for a list (`listed`) copies the
    /// project may no longer have as they are here are read only where their times do not tell.
    pub(crate) async fn local(&self, record: &WorktreeRecord, listed: bool, cancel: &CancellationToken) -> Result<Local, ScmFailure> {
        let path = PathBuf::from(&record.path);
        if self.is_gone(&path) {
            return Ok(Local::default());
        }
        // Node runs the two reads together (`Promise.all` in `automaticKeepPaths`).
        let (status, artefacts) = tokio::try_join!(self.full_status(&path, cancel), dependency_artefacts(self.scm(), cancel, &path))?;
        self.local_of(record, status, artefacts.into_iter().map(|found| found.artefact).collect(), listed, cancel).await
    }

    /// [`Self::local`] by the answer of [`Worktrees::full_status`].
    async fn local_of(
        &self,
        record: &WorktreeRecord,
        (status, mut unreadable): (String, Vec<String>),
        mut artefacts: Vec<String>,
        listed: bool,
        cancel: &CancellationToken,
    ) -> Result<Local, ScmFailure> {
        let (changed, mut ignored) = split_status(&status);
        let unsaid = self.unsaid(record, cancel).await?;
        ignored.extend(unsaid.ignored);
        artefacts.extend(unsaid.artefacts);
        unreadable.extend(unsaid.unreadable);
        let roots = self.intact_include_roots(record, cancel).await?;
        let mut dirty = Self::user_status_paths(record, changed, &roots);
        let inside: Vec<String> = unsaid.edits.into_iter().filter(|edit| !dirty.contains(edit)).collect();
        dirty.extend(inside);
        dirty.extend(self.modified_include_copies(record, cancel).await?);
        let (mut ignored, made_again) = self.unreproducible_ignored(record, ignored, artefacts.clone(), cancel).await?;
        ignored.extend(self.copies_the_project_lost(record, listed, cancel).await?.into_iter().filter(|rel| !dirty.contains(rel)));
        Ok(Local { dirty, ignored, submodules: unsaid.submodules, unreadable, made_again, artefacts })
    }

    /// What keeps `record` from an automatic removal: [`Self::local`], of a checkout all of which could be looked into.
    pub(crate) async fn automatic_keep_paths(&self, record: &WorktreeRecord, listed: bool, cancel: &CancellationToken) -> Result<Local, ScmFailure> {
        let local = self.local(record, listed, cancel).await?;
        assert_all_seen(&local.unreadable)?;
        Ok(local)
    }

    /// What the work `local` is like now: its files, and the git folders of the submodules whose history it holds.
    pub(crate) async fn work_now(&self, record: &WorktreeRecord, local: &Local, listed: bool, cancel: &CancellationToken) -> Result<Files, ScmFailure> {
        let mut files = self.files_now(record, local.work(), listed, cancel).await?;
        if !local.submodules.is_empty() {
            files.append(&mut self.history_now(record, &local.submodules, cancel).await?);
        }
        Ok(files)
    }

    /// What the git folders of the submodules are like, beside the worktree's own and in the checkouts of `submodules`: any commit or
    /// stash made since changes one of them, and a deletion of the checkout leaves the first as they were.
    async fn history_now(&self, record: &WorktreeRecord, submodules: &[String], cancel: &CancellationToken) -> Result<Files, ScmFailure> {
        let mut files = self.files_now(record, submodules.iter().map(|name| format!("{name}/.git")).collect(), false, cancel).await?;
        let modules = self.scm().open(Path::new(&record.path), cancel).await?.identity.git_dir.join("modules");
        files.insert(MODULES.to_owned(), on_lane(self.scm().lane, cancel, move || stamp_of(&modules, false)).await?);
        Ok(files)
    }

    /// Everything a deletion decided now takes.
    async fn held_now(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<Decided, ScmFailure> {
        let local = self.local(record, false, cancel).await?;
        let mut files = self.files_now(record, local.work(), false, cancel).await?;
        files.append(&mut self.history_now(record, &local.submodules, cancel).await?);
        Ok(Decided { files, made_again: local.made_again, unreadable: local.unreadable })
    }

    /// The cleanup's last word before a removal, under the folder hold: the full status and
    /// everything else the checkout has again, bounded by `timeout`. `None`: clean, or nothing but the files
    /// of `agreed` as they were. A check that cannot finish in time is `busy`, never read as clean.
    pub(crate) async fn final_dirty_check(
        &self,
        record: &WorktreeRecord,
        timeout: Duration,
        artefacts: Vec<String>,
        agreed: &Files,
        cancel: &CancellationToken,
    ) -> Result<Option<Kept>, ScmFailure> {
        let path = PathBuf::from(&record.path);
        if self.is_gone(&path) {
            return Ok(None);
        }
        let started = std::time::Instant::now();
        let Some(status) = self.bounded_status(&path, timeout, cancel).await? else {
            return Ok(Some(kept(KeepReason::Busy)));
        };
        let roots = self.intact_include_roots(record, cancel).await?;
        if agreed.is_empty() && !Self::user_status_paths(record, split_status(&status.0).0, &roots).is_empty() {
            return Ok(Some(kept(KeepReason::Dirty)));
        }
        let left = timeout.saturating_sub(started.elapsed());
        let child = cancel.child_token();
        let checks = async {
            let local = self.local_of(record, status, artefacts, false, &child).await?;
            assert_all_seen(&local.unreadable)?;
            let now = if agreed.is_empty() { Files::new() } else { self.work_now(record, &local, false, &child).await? };
            Ok::<_, ScmFailure>((local, now))
        };
        let (local, now) = match mixdog_rt::time::timeout(left, checks).await {
            Ok(Ok(found)) => found,
            Ok(Err(ScmFailure::Cancelled)) => return Err(ScmFailure::Cancelled),
            Ok(Err(_)) => return Ok(Some(kept(KeepReason::Busy))),
            Err(_) => {
                child.cancel();
                return Ok(Some(kept(KeepReason::Busy)));
            }
        };
        Ok(if !agreed.is_empty() {
            let as_agreed = now.iter().all(|(path, now)| now.is_some() && agreed.get(path) == Some(now));
            (!as_agreed).then(|| kept(KeepReason::Changed))
        } else if !local.dirty.is_empty() {
            Some(kept(KeepReason::Dirty))
        } else if !local.submodules.is_empty() {
            Some(kept(KeepReason::Unmerged))
        } else {
            (!local.ignored.is_empty()).then(|| ignored_keep(&local.ignored))
        })
    }

    /// The full status of `path`, `None` when git failed or did not answer within `timeout`.
    async fn bounded_status(&self, path: &Path, timeout: Duration, cancel: &CancellationToken) -> Result<Option<(String, Vec<String>)>, ScmFailure> {
        let child = cancel.child_token();
        let status = mixdog_rt::time::timeout(timeout, self.full_status(path, &child)).await;
        match status {
            Err(_) => {
                // The timed-out git is killed before this returns, so none keeps running in the folder.
                child.cancel();
                Ok(None)
            }
            Ok(Err(ScmFailure::Cancelled)) => Err(ScmFailure::Cancelled),
            Ok(Err(_)) => Ok(None),
            Ok(Ok(out)) => Ok(Some(out)),
        }
    }

    /// Why the work in the checkout keeps it: any does, but for the very work whose stamp is `agreed`.
    pub(crate) async fn checkout_keep(&self, record: &WorktreeRecord, agreed: Option<&str>, cancel: &CancellationToken) -> Result<Judged, ScmFailure> {
        let local = match self.automatic_keep_paths(record, false, cancel).await {
            Err(error) if error.code() == Some(errors::WORKTREE_BUSY_JOBS) => {
                return Ok(Judged { keep: Some(kept(KeepReason::Busy)), artefacts: Vec::new(), agreed: Files::new() });
            }
            other => other?,
        };
        let (tip, unmerged) = self.checkout_unmerged(record, cancel).await?;
        let any_commits = !unmerged.is_empty() || !local.submodules.is_empty();
        let judged = |keep: Option<Kept>, agreed: Files| Ok(Judged { keep, artefacts: local.artefacts.clone(), agreed });
        let mut files = Files::new();
        if let Some(agreed) = agreed.filter(|_| any_commits || !local.work().is_empty()) {
            files = self.work_now(record, &local, false, cancel).await?;
            if stamp_of_work(tip.as_deref(), &unmerged, &files).as_deref() != Some(agreed) {
                return judged(Some(kept(KeepReason::Changed)), Files::new());
            }
        } else if !local.dirty.is_empty() {
            return judged(Some(kept(KeepReason::Dirty)), Files::new());
        } else if any_commits {
            return judged(Some(kept(KeepReason::Unmerged)), Files::new());
        }
        // As assert_removable: an operation in progress keeps the checkout; one git cannot open is not proven free of any.
        if !self.is_gone(Path::new(&record.path)) {
            let opened = self.scm().open(Path::new(&record.path), cancel).await?;
            if operation_in_progress(&opened.identity.git_dir).is_some() {
                return judged(Some(kept(KeepReason::Dirty)), Files::new());
            }
        }
        if agreed.is_none() && !local.ignored.is_empty() {
            return judged(Some(ignored_keep(&local.ignored)), Files::new());
        }
        judged(None, files)
    }

    /// What `git status` cannot say about a checkout that is otherwise clean: a repository of its own
    /// inside it, a folder nobody can read, and for an idle removal a use since `before`, a branch
    /// that is not merged into the recorded target, or settings of this checkout alone.
    async fn unfit(&self, record: &WorktreeRecord, options: &AutoOptions, cancel: &CancellationToken) -> Result<Option<Kept>, ScmFailure> {
        let path = PathBuf::from(&record.path);
        if self.is_gone(&path) {
            return Ok(options.idle.is_some().then(|| kept(KeepReason::Missing)));
        }
        let before = options.idle.as_ref().map_or(i64::MAX, |idle| idle.before);
        let found = self.survey_checkout(record, before, cancel).await?;
        if found.newest > before {
            return Ok(Some(kept(KeepReason::Active)));
        }
        if let Some(nested) = found.nested {
            return Ok(Some(Kept { reason: KeepReason::Dirty, files: vec![nested], count: 1 }));
        }
        if found.unreadable.is_some() {
            return Ok(Some(kept(KeepReason::Unreadable)));
        }
        if options.idle.is_none() {
            return Ok(None);
        }
        if self.merged_checkout(record, cancel).await?.is_none() {
            return Ok(Some(kept(KeepReason::Unmerged)));
        }
        let settings = self.scm().open(&path, cancel).await?.identity.git_dir.join("config.worktree");
        let own = on_lane(self.scm().lane, cancel, move || std::fs::metadata(settings).is_ok_and(|meta| meta.len() > 0)).await?;
        Ok(own.then(|| kept(KeepReason::WorktreeConfig)))
    }

    /// What the checkout needs beyond its branch to be made again: the installed dependencies and
    /// the ignored links. `None`: it is not the merged branch any more.
    async fn retirement(&self, record: &WorktreeRecord, artefacts: Vec<String>, cancel: &CancellationToken) -> Result<Option<Value>, ScmFailure> {
        let Some((branch, head)) = self.merged_checkout(record, cancel).await? else { return Ok(None) };
        let base = PathBuf::from(&record.path);
        let (_, ignored) = split_status(&self.scm().git.text(cancel, &base, &FULL_STATUS, &no_index_refresh()).await?);
        let roots = self.intact_include_roots(record, cancel).await?;
        let session_root = crate::worktree::setup_claim::session_root(record);
        let (installed, links) = on_lane(self.scm().lane, cancel, move || {
            let installed: Vec<String> = artefacts
                .iter()
                .map(|rel| below(&base, rel))
                .filter(|path| std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()))
                .filter_map(|path| path.strip_prefix(&session_root).ok().map(|rel| rel.to_string_lossy().replace('\\', "/")))
                .collect();
            let links: Vec<RetiredLink> = ignored
                .iter()
                .map(|rel| rel.trim_end_matches('/'))
                .filter(|rel| !roots.iter().any(|root| covered_by(root, rel)) && is_link(&below(&base, rel)))
                .filter_map(|rel| std::fs::read_link(below(&base, rel)).ok().map(|target| (rel, target)))
                .map(|(rel, target)| RetiredLink {
                    rel: rel.to_owned(),
                    target: target.to_string_lossy().into_owned(),
                    kind: Some(include::link_kind(&below(&base, rel)).to_owned()),
                })
                .collect();
            (installed, links)
        })
        .await?;
        Ok(Some(json!({ "branch": branch, "head": head, "installed": installed, "links": links })))
    }

    /// Whether a session that works in the checkout did so after `before`; sessions nobody can list may have.
    pub(crate) async fn sessions_used_since(&self, record: &WorktreeRecord, idle: &Idle) -> bool {
        let Ok(places) = idle.sessions.places().await else { return true };
        worked_in(std::slice::from_ref(record), &places).values().any(|at| *at > idle.before)
    }

    /// Whether somebody who can go on in the checkout at any time has it open: another core, or the conversation that opened it
    /// unless it works elsewhere.
    pub(crate) async fn opened(
        &self,
        record: &WorktreeRecord,
        live: &HashSet<String>,
        places: &[SessionPlace],
        cancel: &CancellationToken,
    ) -> Result<bool, ScmFailure> {
        let lease = self.read_owner_lease(record, cancel).await?;
        let alive = lease.as_ref().and_then(|lease| lease.owner.pid).is_some_and(|pid| pid_alive_or_unknown(Some(pid)));
        let open = alive || record.owner_session_id.as_ref().is_some_and(|id| live.contains(id));
        Ok(self.lease_holds(lease.as_ref()) || open && owner_works_in(record, places))
    }

    /// Keeps new work out of the folder and refuses while anything runs there, and unless it goes `by_user` while a terminal is
    /// open there. `None`: nothing here knows who works in folders, or there is no folder.
    pub(crate) async fn hold_users(&self, record: &WorktreeRecord, by_user: bool) -> Result<Option<Box<dyn Send>>, ScmFailure> {
        let path = Path::new(&record.path);
        match self.folder_users() {
            Some(users) if path.join(".git").exists() => users.hold(path, by_user).await.map(Some),
            _ => Ok(None),
        }
    }

    /// Takes the folder of `checked` for a cleanup, under the repository lock the caller holds: the path lock every
    /// core's removals and git writes share, then the registry record exactly as checked (a claim, share, mark or any
    /// other write since keeps it, `changed`) and the owner lease as it was, then the folder itself, against every turn,
    /// job, command, terminal and process that works in it. The verdict when it is not free.
    pub(crate) async fn take_folder(
        &self,
        checked: &WorktreeRecord,
        lease: Option<&Lease>,
        options: &AutoOptions,
        cancel: &CancellationToken,
    ) -> Result<Result<FolderHold, Kept>, ScmFailure> {
        let path = match PathLock::acquire(self.scm().lane, Path::new(&checked.path), cancel).await {
            Ok(path) => path,
            Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
            Err(_) => return Ok(Err(kept(KeepReason::InUse))),
        };
        if self.record(cancel, &checked.id).await?.as_ref() != Some(checked) {
            return Ok(Err(kept(KeepReason::Changed)));
        }
        let current = self.read_owner_lease(checked, cancel).await?;
        let by_folder = options.idle.is_some() || options.owner_elsewhere;
        let held = if by_folder {
            self.lease_holds(current.as_ref())
        } else {
            current.as_ref().and_then(|lease| lease.owner.pid).is_some_and(|pid| pid_alive_or_unknown(Some(pid)))
        };
        if held || current.as_ref() != lease {
            return Ok(Err(kept(KeepReason::InUse)));
        }
        let users = match self.hold_users(checked, options.by_user).await {
            Ok(users) => users,
            Err(error) if error.code() == Some(errors::WORKTREE_BUSY_JOBS) => return Ok(Err(kept(KeepReason::InUse))),
            Err(error) => return Err(error),
        };
        // With nobody to ask who works in the folder, an open owner may.
        let busy = if by_folder && users.is_some() { options.in_use.folder_in_use(checked).await } else { options.in_use.in_use(checked).await };
        // The shell of a terminal that closes with the folder is such a process: the user's own removal asks once it is closed.
        if busy || !options.by_user && self.process_in(checked, cancel).await?.is_some() {
            return Ok(Err(kept(KeepReason::InUse)));
        }
        if let Some(idle) = &options.idle
            && self.sessions_used_since(checked, idle).await
        {
            return Ok(Err(kept(KeepReason::Active)));
        }
        match self.hold_folder(checked).await {
            Ok(grant) => Ok(Ok(FolderHold { _path: path, _users: users, grant })),
            Err(error) if snapshot_in_use(&error) => Ok(Err(kept(KeepReason::InUse))),
            Err(error) => Err(error),
        }
    }

    /// One automatic removal of the ready worktree `record`. The caller does
    /// not hold the repository lock: the slow checks run first, outside the lock and the folder hold, so no claim,
    /// creation, git write or turn waits through them. Only a clean, merged worktree then takes the repository lock
    /// and its folder ([`Self::take_folder`]), and under the hold a cheap token is compared with the one taken before
    /// the checks, and one time-bounded full status runs. Only then is the deletion decided, `automatic`.
    pub async fn remove_automatically(&self, record: &mut WorktreeRecord, options: &AutoOptions, cancel: &CancellationToken) -> Result<Auto, ScmFailure> {
        if record.state != "ready" {
            return Ok(Auto::Kept(kept(KeepReason::Changed)));
        }
        let snapshot = record.clone();
        if options.idle.is_some()
            && let Err(error) = self.assert_recovery_stores_clear(record, cancel).await
        {
            return if error.code() == Some(errors::WORKTREE_FILE_RECOVERY) { Ok(Auto::Kept(kept(KeepReason::FileRecovery))) } else { Err(error) };
        }
        let lease = self.read_owner_lease(record, cancel).await?;
        let checked: Result<(String, Judged), ScmFailure> = async {
            let token = self.checkout_token(record, cancel).await?;
            let mut judged = self.checkout_keep(record, options.agreed.as_deref(), cancel).await?;
            if judged.keep.is_none() {
                judged.keep = self.unfit(record, options, cancel).await?;
            }
            Ok((token, judged))
        }
        .await;
        let (token, mut judged) = match checked {
            Ok(checked) => checked,
            Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
            // Outside the lock a concurrent removal or claim can pull the folder away mid-check.
            Err(error) => {
                if self.record(cancel, &snapshot.id).await?.as_ref() != Some(&snapshot) {
                    return Ok(Auto::Kept(kept(KeepReason::Changed)));
                }
                return Err(error);
            }
        };
        if let Some(keep) = judged.keep.take() {
            return Ok(Auto::Kept(keep));
        }
        let outcome = {
            let opened = self.scm().open(&repo_cwd(record), cancel).await?;
            let _lock = opened.lock_repository().await?;
            let mut hold = match self.take_folder(&snapshot, lease.as_ref(), options, cancel).await? {
                Ok(hold) => hold,
                Err(verdict) => return Ok(Auto::Kept(verdict)),
            };
            let outcome = self.remove_under_hold(record, options, &token, judged, cancel).await;
            self.release_folder(hold.grant.take()).await;
            outcome?
        };
        // Hundreds of megabytes: deleted once nothing waits for the locks any more.
        if let Auto::Removed(deletion) = &outcome {
            self.discard(deletion).await;
        }
        Ok(outcome)
    }

    async fn remove_under_hold(
        &self,
        record: &mut WorktreeRecord,
        options: &AutoOptions,
        token: &str,
        Judged { artefacts, agreed, .. }: Judged,
        cancel: &CancellationToken,
    ) -> Result<Auto, ScmFailure> {
        // What a terminal there still began is seen by the checks below, as nothing begins anew once it is closed.
        if options.by_user {
            for (name, error) in self.run_root_cleanups(record, |cleanup| !cleanup.only_when_given_up()).await {
                tracing::warn!(id = %record.id, "worktree cleanup {name}: {error}");
            }
            if !self.left_alone(record, cancel).await? {
                return Ok(Auto::Kept(kept(KeepReason::InUse)));
            }
        }
        if self.checkout_token(record, cancel).await? != token {
            return Ok(Auto::Kept(kept(KeepReason::Changed)));
        }
        // The token misses nested untracked files and unstaged edits: one bounded full status
        // decides. Dirty, slow or failed means kept.
        if let Some(verdict) = self.final_dirty_check(record, options.final_check_timeout, artefacts.clone(), &agreed, cancel).await? {
            return Ok(Auto::Kept(verdict));
        }
        self.assert_recovery_stores_clear(record, cancel).await?;
        let head = self.checkout_head_commit(record, cancel).await?;
        let mut deleting = json!({ "force": options.agreed.is_some(), "automatic": true, "headCommit": head, "startedAt": now_ms(), "remaining": [] });
        if options.preserve_branch || options.idle.is_some() {
            deleting["preserveBranch"] = json!(true);
        }
        if options.idle.is_some() {
            let Some(retire) = self.retirement(record, artefacts, cancel).await? else { return Ok(Auto::Kept(kept(KeepReason::Changed))) };
            deleting["retire"] = retire;
        }
        record.state = "deleting".into();
        record.extra.shift_remove("removalIncomplete");
        record.extra.insert("deleting".into(), deleting);
        self.put_decision(record, cancel).await?;
        // Decided: a stop of the pass no longer leaves it half done.
        Ok(Auto::Removed(self.finish_deletion_held(record, &CancellationToken::new()).await?))
    }

    /// An automatic removal another run left undone, for the caller that holds the repository lock. The folder is gone:
    /// the removal is finished. It is still there: what an earlier version took apart is put back and the record is
    /// `ready` again, never removed without being checked anew. `None`: another core works on it.
    pub(crate) async fn settle_automatic(&self, record: &mut WorktreeRecord, cancel: &CancellationToken) -> Result<Option<Deletion>, ScmFailure> {
        let _held = match PathLock::acquire(self.scm().lane, Path::new(&record.path), cancel).await {
            Ok(held) => held,
            Err(ScmFailure::Cancelled) => return Err(ScmFailure::Cancelled),
            Err(_) => return Ok(None),
        };
        if self.record(cancel, &record.id).await?.as_ref() != Some(record) {
            return Ok(None);
        }
        if self.is_gone(Path::new(&record.path)) {
            return self.finish_deletion_held(record, cancel).await.map(Some);
        }
        let deleting = record.extra.get("deleting").cloned().unwrap_or(Value::Null);
        let mut not_restored = self.undo_automatic_attempt(record, deleting.get("undo").unwrap_or(&Value::Null), cancel).await;
        let mut remaining: Vec<RemovalRemnant> = deleting.get("remaining").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
        remaining.append(&mut not_restored);
        self.keep_incomplete_removal(record, remaining, "interrupted", cancel).await.map(Some)
    }

    pub(crate) fn is_automatic(record: &WorktreeRecord) -> bool {
        record.state == "deleting" && deleting_flag(record, "automatic")
    }

    /// Whether a deletion finds other work in the folder than there was when it was decided. What it has already taken is none; what
    /// was there is told by its marker, and an earlier version's, which does not tell, is only good for a folder without work.
    /// What git cannot answer is an error.
    pub(crate) async fn worked_in_since(&self, record: &WorktreeRecord, cancel: &CancellationToken) -> Result<bool, ScmFailure> {
        if is_snapshot(record) || self.is_gone(&Path::new(&record.path).join(".git")) {
            return Ok(false);
        }
        let told = |key: &str| record.extra.get("deleting").and_then(|deleting| deleting.get(key));
        let decided: Option<Decided> = told("held").and_then(|held| serde_json::from_value(held.clone()).ok());
        let other_commits = if deleting_flag(record, "force") {
            decided.is_none() || self.checkout_head_commit(record, cancel).await?.as_deref() != told("headCommit").and_then(Value::as_str)
        } else {
            !self.checkout_unmerged(record, cancel).await?.1.is_empty()
        };
        if other_commits {
            return Ok(true);
        }
        let Decided { files, made_again, unreadable } = decided.unwrap_or_default();
        let mut local = self.local(record, false, cancel).await?;
        if local.unreadable.iter().any(|name| !unreadable.contains(name)) {
            return Ok(true);
        }
        // With the ignore file already taken, what it named is listed as untracked.
        let other = |rel: &String| !made_again.iter().any(|root| covered_by(root, rel));
        local.dirty.retain(other);
        local.ignored.retain(other);
        // The folder of a submodule is never what it was once anything in it is taken: its files and its history are compared themselves.
        let (base, mut dirty) = (PathBuf::from(&record.path), std::mem::take(&mut local.dirty));
        local.dirty = on_lane(self.scm().lane, cancel, move || {
            dirty.retain(|rel| rel.ends_with('/') || !below(&base, rel).join(".git").exists());
            dirty
        })
        .await?;
        let now = self.work_now(record, &local, false, cancel).await?;
        Ok(now.iter().any(|(rel, now)| now.as_deref() != Some(GONE) && (now.is_none() || files.get(rel) != Some(now))))
    }

    /// Takes a decided deletion back: the tracked files it had already deleted, the links and the lock return.
    pub(crate) async fn take_back_deletion(&self, record: &mut WorktreeRecord, cancel: &CancellationToken) -> Result<(), ScmFailure> {
        self.git_try(cancel, Path::new(&record.path), &["checkout-index", "-q", "-a"]).await?;
        let lock = format!("{MIXDOG_LOCK_PREFIX}{}", record.owner_session_id.as_deref().unwrap_or("undefined"));
        let left = self.undo_automatic_attempt(record, &json!({ "links": true, "lock": lock }), cancel).await;
        self.keep_incomplete_removal(record, left, "changed", cancel).await?;
        Ok(())
    }

    // ----- the entry points --------------------------------------------------------------

    /// Kept reasons of an automatic removal as the typed refusals a request raises.
    pub(crate) fn automatic_refusal(record: &WorktreeRecord, kept: Kept) -> ScmFailure {
        let Kept { reason, files, .. } = kept;
        match reason {
            KeepReason::Dirty if !files.is_empty() => errors::dirty_files(record.id.clone(), files),
            KeepReason::Dirty => errors::dirty(Some(record.id.clone()), None, None, None),
            KeepReason::Ignored => {
                let mut failure = errors::dirty_files(record.id.clone(), files);
                if let ScmFailure::Coded { message, .. } = &mut failure {
                    *message = Some("The worktree holds ignored files no install restores.".into());
                }
                failure
            }
            KeepReason::Unmerged => errors::unmerged(Some(record.id.clone()), None, None, None),
            other => errors::busy_with("folder-in-use", None, Some(record.id.clone()), Some(other.wire().to_owned())),
        }
    }

    /// The removal of `current`, under its repository lock. Without a `session_id` the owner is
    /// the acting session, as in Node.
    pub async fn remove_locked(&self, current: &mut WorktreeRecord, request: &RemoveRequest, cancel: &CancellationToken) -> Result<Value, ScmFailure> {
        if is_snapshot(current) {
            if let Some(caller) = request.session_id.as_deref() {
                crate::worktree::snapshots::assert_snapshot_holder(current, caller)?;
            }
        } else {
            Self::assert_not_shared(current, request.session_id.as_deref().or(current.owner_session_id.as_deref()))?;
        }
        if current.state == "creating" || current.state == "recovery" {
            let unasked = request.force && request.found.is_none();
            let settled = if unasked { Settled::RollBack(None) } else { self.settle_carried(current, cancel).await? };
            // Kept with the project folder's changes in it, it is a ready worktree: its guards ask before those go.
            if let Settled::RollBack(carried) = settled {
                let (complete, remaining) = self.rollback_record(current, None, carried.as_deref(), cancel).await?;
                return Ok(if complete { json!({ "removed": true }) } else { json!({ "removed": false, "retryable": true, "remaining": remaining }) });
            }
        }
        // An automatic removal that stopped half way was never this caller's decision: checked like any other from here.
        if Self::is_automatic(current) {
            match self.settle_automatic(current, cancel).await? {
                Some(deletion) if deletion.incomplete => {}
                Some(deletion) => return Ok(deletion.to_json()),
                None => return Err(errors::busy_with("folder-in-use", None, Some(current.id.clone()), None)),
            }
        }
        // Every deletion attempt of a snapshot, a resumed one included, waits for (refuses on) its consumers.
        let grant = if is_snapshot(current) { self.hold_folder(current).await? } else { None };
        let outcome = self.decide_and_finish_deletion(current, request, cancel).await;
        self.release_folder(grant).await;
        outcome
    }

    /// Marks a ready worktree `deleting` (after its guards), then finishes the deletion.
    async fn decide_and_finish_deletion(&self, current: &mut WorktreeRecord, request: &RemoveRequest, cancel: &CancellationToken) -> Result<Value, ScmFailure> {
        if current.state == "ready" {
            self.assert_recovery_stores_clear(current, cancel).await?;
            self.assert_managed_path(current, cancel).await?;
            // Read before the guards: what comes into the checkout after this is no part of what they let go.
            let head = self.checkout_head_commit(current, cancel).await?;
            let read = !is_snapshot(current) && !self.is_gone(&Path::new(&current.path).join(".git"));
            let held = if read { Some(self.held_now(current, cancel).await?) } else { None };
            let consent = RemovalConsent { force: request.force, found: request.found.clone() };
            if !consent.unlimited() {
                let mut view = current.clone();
                view.branch = self.checked_out_branch_of(current, cancel).await?;
                self.assert_removable(&view, &consent, cancel).await?;
            }
            // An answered refusal agreed to lose what it found, unmerged commits too.
            let agreed = consent.force || consent.found.is_some();
            let mut deleting = json!({ "force": agreed, "safeOnly": request.safe_only, "headCommit": head, "startedAt": now_ms(), "remaining": [] });
            if let Some(held) = held {
                deleting["held"] = json!(held);
            }
            current.state = "deleting".into();
            current.extra.insert("deleting".into(), deleting);
            self.put_decision(current, cancel).await?;
        }
        Ok(self.finish_deletion(current, cancel).await?.to_json())
    }

    /// Removes a worktree whose owner is gone, on an explicit request: its retention is read
    /// again under the lock, so an owner that came back or a session the store still keeps it
    /// for refuses. `allow_retained` (the user deleting it from the list): a retained session
    /// no longer protects it; one that has it open or another session's shared reference still does.
    pub async fn remove_orphaned(
        &self,
        entry_id: &str,
        consent: impl Into<RemovalConsent>,
        live: &HashSet<String>,
        sessions: &Arc<dyn SessionSource>,
        allow_retained: bool,
        cancel: &CancellationToken,
    ) -> Result<Value, ScmFailure> {
        let RemovalConsent { force, found } = consent.into();
        let record = self.record(cancel, entry_id).await?.ok_or_else(|| errors::missing(Some(entry_id.to_owned()), None, None))?;
        let opened = self.scm().open(&repo_cwd(&record), cancel).await?;
        let _lock = opened.lock_repository().await?;
        let mut current =
            self.record(cancel, entry_id).await?.filter(|r| !is_snapshot(r)).ok_or_else(|| errors::missing(Some(entry_id.to_owned()), None, None))?;
        let retained = sessions.stored_session_ids().await?;
        let (owner_live, _, removable) = self.retention_of(&current, live, &retained, cancel).await?;
        let open = if allow_retained { self.opened(&current, live, &sessions.places().await?, cancel).await? } else { owner_live };
        if open {
            return Err(errors::busy_with(errors::RefusalReason::WorkspaceLease.wire(), None, Some(entry_id.to_owned()), None));
        }
        let request = RemoveRequest { entry_id: entry_id.to_owned(), force, found, session_id: current.owner_session_id.clone(), ..RemoveRequest::default() };
        if allow_retained {
            self.assert_recovery_stores_clear(&current, cancel).await?;
            return self.remove_locked(&mut current, &request, cancel).await;
        }
        if !removable {
            self.assert_recovery_stores_clear(&current, cancel).await?;
            let sessions = current.owner_session_id.iter().chain(current.shared_session_ids.iter()).cloned().collect();
            return Err(errors::retained_by(sessions));
        }
        self.remove_locked(&mut current, &request, cancel).await
    }

    /// Removes a managed worktree under the repository lock. `expected` pins the record the
    /// caller selected: one that no longer matches (removed, its slug reused) is left alone and
    /// reported `{removed: false, skipped: true}`.
    pub async fn remove_managed(&self, request: RemoveRequest, cancel: &CancellationToken) -> Result<Value, ScmFailure> {
        let skipped = json!({ "removed": false, "skipped": true });
        let matches = |record: &WorktreeRecord| {
            request.expected.as_ref().is_none_or(|expected| {
                let kind = record.extra.get("kind").and_then(Value::as_str);
                kind == expected.kind.as_deref()
                    && record.extra.get("txId").and_then(Value::as_str) == expected.tx_id.as_deref()
                    && record.extra.get("holderSessionId").and_then(Value::as_str) == expected.holder_session_id.as_deref()
            })
        };
        let missing = || if request.expected.is_some() { Ok(skipped.clone()) } else { Err(errors::missing(Some(request.entry_id.clone()), None, None)) };
        // This read only names the repository whose lock to take (a record never changes repository); the routing is
        // decided from the locked read below.
        let Some(found) = self.record(cancel, &request.entry_id).await? else { return missing() };
        let opened = self.scm().open(&repo_cwd(&found), cancel).await?;
        let mut preserve_branch = request.preserve_branch;
        let mut automatic = {
            let _lock = opened.lock_repository().await?;
            let Some(mut current) = self.record(cancel, &request.entry_id).await? else { return missing() };
            if !matches(&current) {
                return Ok(skipped);
            }
            if request.automatic && !request.force && !is_snapshot(&current) && Self::is_automatic(&current) {
                Self::assert_not_shared(&current, request.session_id.as_deref().or(current.owner_session_id.as_deref()))?;
                preserve_branch |= deleting_flag(&current, "preserveBranch");
                let recovered = self.finish_deletion(&mut current, cancel).await?;
                if recovered.removed || !recovered.remaining.is_empty() {
                    return Ok(recovered.to_json());
                }
            }
            if request.automatic && !request.force && current.state == "ready" && !is_snapshot(&current) {
                Self::assert_not_shared(&current, request.session_id.as_deref().or(current.owner_session_id.as_deref()))?;
                current
            } else {
                return self.remove_locked(&mut current, &request, cancel).await;
            }
        };
        let options = AutoOptions { preserve_branch, ..AutoOptions::default() };
        self.remove_verified(&mut automatic, &options, cancel).await?.map_or_else(missing, Ok)
    }

    /// [`Self::remove_automatically`] on a request: a kept one refuses. `None`: it is gone meanwhile.
    async fn remove_verified(&self, record: &mut WorktreeRecord, options: &AutoOptions, cancel: &CancellationToken) -> Result<Option<Value>, ScmFailure> {
        match self.remove_automatically(record, options, cancel).await? {
            Auto::Removed(deletion) => Ok(Some(deletion.to_json())),
            Auto::Kept(kept) => {
                if kept.reason == KeepReason::Changed && self.record(cancel, &record.id).await?.is_none() {
                    return Ok(None);
                }
                Err(Self::automatic_refusal(record, kept))
            }
        }
    }

    /// Removes the worktree `entry_id` the user chose among others. One the user keeps stays, and one its owner works in, both
    /// read under the lock. It is verified like any the cleanup takes: under its hold, against any work but the one whose stamp the
    /// user agreed to (`agreed`), users and repositories of its own inside it. `ours`: this core still owns the data folder, asked before anything goes.
    pub async fn remove_chosen(
        &self,
        entry_id: &str,
        agreed: Option<String>,
        sessions: &Arc<dyn SessionSource>,
        live: &Arc<dyn Fn() -> HashSet<String> + Send + Sync>,
        ours: &Arc<dyn Fn() -> bool + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<Value, ScmFailure> {
        let missing = || errors::missing(Some(entry_id.to_owned()), None, None);
        let refused = |why: &str| errors::busy_with(why, None, Some(entry_id.to_owned()), Some(why.to_owned()));
        let found = self.record(cancel, entry_id).await?.ok_or_else(missing)?;
        let opened = self.scm().open(&repo_cwd(&found), cancel).await?;
        let places = sessions.places().await?;
        let mut current = {
            let _lock = opened.lock_repository().await?;
            let mut current = self.record(cancel, entry_id).await?.filter(|record| !is_snapshot(record)).ok_or_else(missing)?;
            if is_pinned(&current) {
                return Err(refused("pinned"));
            }
            if self.opened(&current, &live(), &places, cancel).await? {
                return Err(refused("in-use"));
            }
            self.assert_recovery_stores_clear(&current, cancel).await?;
            if !ours() {
                return Err(refused("not-owner"));
            }
            Self::assert_not_shared(&current, current.owner_session_id.as_deref())?;
            if Self::is_automatic(&current) {
                match self.settle_automatic(&mut current, cancel).await? {
                    Some(deletion) if deletion.incomplete => {}
                    Some(deletion) => return Ok(deletion.to_json()),
                    None => return Err(refused("in-use")),
                }
            } else if current.state == "deleting" && self.worked_in_since(&current, cancel).await? {
                self.take_back_deletion(&mut current, cancel).await?;
            }
            if current.state != "ready" || self.is_gone(Path::new(&current.path)) {
                let _users = self.hold_users(&current, true).await?;
                // Of a folder that is gone only commits can still be missed.
                let (tip, unmerged) = self.checkout_unmerged(&current, cancel).await?;
                let told = || agreed.is_some() && stamp_of_work(tip.as_deref(), &unmerged, &Files::new()) == agreed;
                let force = current.state == "ready" && (unmerged.is_empty() || told());
                let request = RemoveRequest { entry_id: entry_id.to_owned(), force, session_id: current.owner_session_id.clone(), ..RemoveRequest::default() };
                return self.remove_locked(&mut current, &request, cancel).await;
            }
            current
        };
        let options = AutoOptions {
            in_use: Arc::new(InUseOrNotOurs(ours.clone(), JobsInUse { sessions: sessions.clone(), live: HashSet::new(), current_live: live.clone() })),
            preserve_branch: !self.current_settings().await.delete_branch,
            agreed,
            owner_elsewhere: !owner_works_in(&current, &places),
            by_user: true,
            ..AutoOptions::default()
        };
        self.remove_verified(&mut current, &options, cancel).await?.ok_or_else(missing)
    }

    /// Marks an entry disposable: a reconcile may remove it once clean and merged. A deleted
    /// session's mark carries no archive rule.
    pub async fn mark_disposable(&self, entry_id: &str, disposable: bool, cancel: &CancellationToken) -> Result<WorktreeRecord, ScmFailure> {
        let record = self.record(cancel, entry_id).await?.ok_or_else(|| errors::missing(Some(entry_id.to_owned()), None, None))?;
        let opened = self.scm().open(&repo_cwd(&record), cancel).await?;
        let _lock = opened.lock_repository().await?;
        let mut current = self.record(cancel, entry_id).await?.ok_or_else(|| errors::missing(Some(entry_id.to_owned()), None, None))?;
        current.extra.insert("disposable".into(), json!(disposable));
        current.extra.shift_remove("disposableReason");
        self.put_record(cancel, current.clone()).await?;
        Ok(current)
    }

    /// Marks (or unmarks) every ready managed worktree the sessions own disposable: an archived
    /// session's, so a pass deletes it once clean and merged. Snapshots are left alone.
    pub async fn set_session_worktrees_disposable(
        &self,
        session_ids: &HashSet<String>,
        disposable: bool,
        cancel: &CancellationToken,
    ) -> Result<Vec<String>, ScmFailure> {
        let mut changed = Vec::new();
        if session_ids.is_empty() {
            return Ok(changed);
        }
        for record in self.all_records(cancel).await? {
            if is_snapshot(&record) || !record.owner_session_id.as_ref().is_some_and(|id| session_ids.contains(id)) {
                continue;
            }
            let opened = self.scm().open(&repo_cwd(&record), cancel).await?;
            let _lock = opened.lock_repository().await?;
            let Some(mut current) = self.record(cancel, &record.id).await? else { continue };
            let still_owned = current.owner_session_id.as_ref().is_some_and(|id| session_ids.contains(id));
            let marked = current.extra.get("disposable").and_then(Value::as_bool).unwrap_or(false);
            if current.state != "ready" || !still_owned || marked == disposable {
                continue;
            }
            current.extra.insert("disposable".into(), json!(disposable));
            if disposable {
                current.extra.insert("disposableReason".into(), json!("archived"));
                current.extra.insert("archivedAt".into(), json!(now_ms()));
            } else {
                current.extra.shift_remove("disposableReason");
            }
            self.put_record(cancel, current.clone()).await?;
            changed.push(current.id);
        }
        Ok(changed)
    }
}

#[derive(Default)]
pub(crate) struct BranchFate {
    pub(crate) deleted: bool,
    pub(crate) head: Option<String>,
    preserved: Option<Value>,
}

/// A checkout's folder taken for a cleanup: nothing enters it until this goes.
pub(crate) struct FolderHold {
    _path: PathLock,
    _users: Option<Box<dyn Send>>,
    pub(crate) grant: Option<Grant>,
}

/// Pins the record the caller selected.
#[derive(Clone, Debug, Default)]
pub struct Expected {
    pub kind: Option<String>,
    pub tx_id: Option<String>,
    pub holder_session_id: Option<String>,
}

/// What the person already agreed to lose with the folder.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RemovalConsent {
    /// Everything, whatever it is by then. Counts only without `found`.
    pub force: bool,
    /// The `found` of the refusal that was answered: only what was there then.
    pub found: Option<String>,
}

impl From<bool> for RemovalConsent {
    fn from(force: bool) -> Self {
        Self { force, found: None }
    }
}

impl RemovalConsent {
    pub(crate) fn unlimited(&self) -> bool {
        self.force && self.found.is_none()
    }
}

#[derive(Clone, Debug, Default)]
pub struct RemoveRequest {
    pub entry_id: String,
    pub force: bool,
    /// [`RemovalConsent::found`].
    pub found: Option<String>,
    pub session_id: Option<String>,
    /// The branch-row "Remove worktree folder": the branch stays, nothing is forced.
    pub safe_only: bool,
    pub expected: Option<Expected>,
    pub automatic: bool,
    pub preserve_branch: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::golden_tests::git;
    use crate::worktree::manager::lifecycle_fixture;

    /// A store of no session: nobody keeps a worktree.
    struct NoSessions;

    #[async_trait]
    impl SessionSource for NoSessions {
        async fn stored_session_ids(&self) -> Result<HashSet<String>, ScmFailure> {
            Ok(HashSet::new())
        }
        async fn favorites(&self) -> Option<HashSet<String>> {
            Some(HashSet::new())
        }
        async fn archived(&self) -> Option<HashSet<String>> {
            None
        }
        async fn places(&self) -> Result<Vec<SessionPlace>, ScmFailure> {
            Ok(Vec::new())
        }
        async fn running_jobs(&self) -> Result<Vec<crate::worktree::maintenance::ShellJob>, ScmFailure> {
            Ok(Vec::new())
        }
    }

    fn no_sessions() -> Arc<dyn SessionSource> {
        Arc::new(NoSessions)
    }

    /// The files only this checkout holds are named before a deletion by hand, beside whatever else it would lose; a cache is not.
    #[tokio::test]
    async fn a_removal_by_hand_names_the_ignored_files_it_would_delete() {
        use mixdog_protocol::DomainErrorDetail as D;
        let (_dir, repo, wt, request) = lifecycle_fixture();
        std::fs::write(repo.join(".gitignore"), "*.local\n__pycache__/\n").unwrap();
        git(&repo, &["add", ".gitignore"]);
        git(&repo, &["commit", "-qm", "ignore"]);
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        std::fs::create_dir(path.join("__pycache__")).unwrap();
        std::fs::write(path.join("__pycache__/a.pyc"), "cache").unwrap();
        wt.assert_worktree_removable(&record.id, false, None, &cancel).await.expect("a cache holds nobody up");
        std::fs::write(path.join("설정 [1].local"), "secret").unwrap();

        let none = no_sessions();
        let refusal = async || match wt.remove_orphaned(&record.id, false, &HashSet::new(), &none, true, &cancel).await.unwrap_err() {
            ScmFailure::Coded { code, detail: Some(detail), .. } => match *detail {
                D::WorktreeDirty { reason, count, ignored, .. } => (code, reason, count, ignored),
                other => panic!("{other:?}"),
            },
            other => panic!("{other:?}"),
        };
        let named = Some(vec!["설정 [1].local".to_owned()]);
        assert_eq!(refusal().await, (errors::WORKTREE_DIRTY, Some("ignored".into()), Some(0), named.clone()));
        std::fs::write(path.join("draft.txt"), "draft").unwrap();
        assert_eq!(refusal().await, (errors::WORKTREE_DIRTY, None, Some(1), named.clone()), "with uncommitted work");
        git(&path, &["add", "-A"]);
        git(&path, &["commit", "-qm", "work"]);
        assert_eq!(refusal().await, (errors::WORKTREE_DIRTY, None, Some(0), named), "with unmerged work");
        assert!(path.join("설정 [1].local").exists());
        assert_eq!(wt.remove(&record.id, true, None, &cancel).await.unwrap()["removed"], true);
    }

    /// Reason, named ignored files, their number and the fingerprint of a refused removal.
    fn refused(failure: ScmFailure) -> (Option<String>, Vec<String>, Option<u64>, RemovalConsent) {
        use mixdog_protocol::DomainErrorDetail as D;
        let ScmFailure::Coded { detail: Some(detail), .. } = failure else { panic!("{failure:?}") };
        let (reason, ignored, count, found) = match *detail {
            D::WorktreeDirty { reason, ignored, ignored_count, found, .. } => (reason, ignored, ignored_count, found),
            D::WorktreeUnmerged { found, .. } => (Some("unmerged".into()), None, None, found),
            other => panic!("{other:?}"),
        };
        assert!(found.as_ref().is_some_and(|found| found.len() == 32), "{found:?}");
        (reason, ignored.unwrap_or_default(), count, RemovalConsent { force: false, found })
    }

    /// A yes covers what the answered refusal found: whatever is saved, made or committed after it refuses the same yes, also
    /// inside an ignored folder Git names as one entry. A plain `force` still takes everything.
    #[tokio::test]
    async fn a_yes_to_a_removal_covers_nothing_that_came_later() {
        let (_dir, repo, wt, request) = lifecycle_fixture();
        std::fs::write(repo.join(".gitignore"), "*.local\ndata/\n").unwrap();
        git(&repo, &["add", ".gitignore"]);
        git(&repo, &["commit", "-qm", "ignore"]);
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        let (none, live) = (no_sessions(), HashSet::new());
        let ask = async |consent: RemovalConsent| {
            let early = refused(wt.assert_worktree_removable(&record.id, consent.clone(), None, &cancel).await.unwrap_err());
            let late = refused(wt.remove_orphaned(&record.id, consent, &live, &none, true, &cancel).await.unwrap_err());
            assert_eq!(early, late, "nothing changed in between");
            late
        };
        std::fs::create_dir_all(path.join("data/깊은 곳")).unwrap();
        std::fs::write(path.join("data/깊은 곳/a.db"), "one").unwrap();
        let (reason, ignored, count, mut yes) = ask(RemovalConsent::default()).await;
        assert_eq!((reason.as_deref(), ignored, count), (Some("ignored"), vec!["data".to_owned()], Some(1)));

        type Step<'a> = (&'a str, &'a dyn Fn());
        let write = |name: &str, text: &str| std::fs::write(path.join(name), text).unwrap();
        let steps: [Step; 9] = [
            ("a file made inside the ignored folder", &|| write("data/깊은 곳/b.db", "new")),
            ("an ignored file changed", &|| write("data/깊은 곳/a.db", "longer than before")),
            ("another ignored file", &|| write("c.local", "secret")),
            ("the ignored file staged as it is", &|| {
                git(&path, &["add", "-f", "c.local"]);
            }),
            ("new uncommitted work", &|| write("draft.txt", "draft")),
            ("uncommitted work saved again", &|| write("draft.txt", "draft, longer")),
            ("the work staged as it is", &|| {
                git(&path, &["add", "draft.txt"]);
            }),
            ("the work committed", &|| {
                git(&path, &["add", "-A"]);
                git(&path, &["commit", "-qm", "work"]);
            }),
            ("a further commit", &|| {
                git(&path, &["commit", "-q", "--allow-empty", "-m", "more"]);
            }),
        ];
        for (what, step) in steps {
            step();
            let (.., next) = ask(yes.clone()).await;
            assert_ne!(next, yes, "{what}");
            yes = next;
        }
        assert_eq!(std::fs::read_to_string(path.join("data/깊은 곳/b.db")).unwrap(), "new");
        // `force` beside the fingerprint widens nothing.
        write("c.local", "changed again");
        let (.., last) = ask(RemovalConsent { force: true, ..yes }).await;
        assert_eq!(wt.remove_orphaned(&record.id, last, &live, &none, true, &cancel).await.unwrap()["removed"], true);
        assert!(!path.exists());
    }

    /// Unmerged commits alone, without any file in the way.
    #[tokio::test]
    async fn a_yes_to_unmerged_commits_covers_those_alone() {
        let (_dir, _repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        std::fs::write(path.join("work.txt"), "work").unwrap();
        git(&path, &["add", "-A"]);
        git(&path, &["commit", "-qm", "work"]);
        let (reason, .., yes) = refused(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!(reason.as_deref(), Some("unmerged"));
        std::fs::write(path.join("later.txt"), "later").unwrap();
        let (.., yes) = refused(wt.remove(&record.id, yes, None, &cancel).await.unwrap_err());
        assert_eq!(wt.remove(&record.id, yes, None, &cancel).await.unwrap()["removed"], true);
    }

    /// The refusal stays small however many ignored files there are, and the answer covers them all.
    #[tokio::test]
    async fn a_refusal_names_fifty_ignored_files_and_counts_the_rest() {
        let (_dir, repo, wt, request) = lifecycle_fixture();
        std::fs::write(repo.join(".gitignore"), "*.local\n").unwrap();
        git(&repo, &["add", ".gitignore"]);
        git(&repo, &["commit", "-qm", "ignore"]);
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        for n in 0..60 {
            std::fs::write(Path::new(&record.path).join(format!("{n}.local")), "x").unwrap();
        }
        let (_, ignored, count, yes) = refused(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!((ignored.len(), count), (50, Some(60)));
        assert_eq!(wt.remove(&record.id, yes, None, &cancel).await.unwrap()["removed"], true);
    }

    /// `git status` of the checkout never names what an initialized submodule ignores, and the removal takes the submodule too.
    #[tokio::test]
    async fn ignored_files_inside_submodules_are_named_and_keep_an_automatic_removal_away() {
        let (dir, repo, wt, request) = lifecycle_fixture();
        let (inner, outer) = (submodule_origin(dir.path(), "inner"), submodule_origin(dir.path(), "outer"));
        add_submodule(&outer, &inner, "안쪽");
        add_submodule(&repo, &outer, "하위 모듈");
        let cancel = CancellationToken::new();
        let mut record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        wt.assert_worktree_removable(&record.id, false, None, &cancel).await.expect("submodules without a checkout hold nothing");
        check_submodules_out(&path);
        let module = path.join("하위 모듈");
        std::fs::create_dir(module.join("__pycache__")).unwrap();
        std::fs::write(module.join("__pycache__/a.pyc"), "cache").unwrap();
        wt.assert_worktree_removable(&record.id, false, None, &cancel).await.expect("a cache holds nobody up");
        std::fs::write(module.join("키.local"), "secret").unwrap();
        std::fs::write(module.join("안쪽/깊은.local"), "secret").unwrap();

        let (reason, mut ignored, _, yes) = refused(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!(reason.as_deref(), Some("ignored"));
        ignored.sort();
        assert_eq!(ignored, ["하위 모듈/안쪽/깊은.local", "하위 모듈/키.local"]);
        let Auto::Kept(verdict) = wt.remove_automatically(&mut record, &AutoOptions::default(), &cancel).await.unwrap() else {
            panic!("the automatic clean-up deleted them")
        };
        assert_eq!(verdict.reason, KeepReason::Ignored);
        let last = wt.final_dirty_check(&record, crate::git::GIT_READ_LIMIT, Vec::new(), &Files::new(), &cancel).await.unwrap();
        assert_eq!(last.expect("the last check looks there too").reason, KeepReason::Ignored);
        assert!(module.join("키.local").exists());
        assert_eq!(wt.remove(&record.id, yes, None, &cancel).await.unwrap()["removed"], true);
    }

    fn submodule_origin(dir: &Path, name: &str) -> PathBuf {
        let folder = dir.join(name);
        std::fs::create_dir(&folder).unwrap();
        git(&folder, &["init", "-q"]);
        std::fs::write(folder.join(".gitignore"), "*.local\n__pycache__/\n").unwrap();
        git(&folder, &["add", "-A"]);
        git(&folder, &["commit", "-qm", "base"]);
        folder
    }

    fn add_submodule(into: &Path, from: &Path, at: &str) {
        git(into, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &from.to_string_lossy(), at]);
        git(into, &["commit", "-qm", "submodule"]);
    }

    fn check_submodules_out(path: &Path) {
        git(path, &["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive"]);
    }

    /// Uncommitted files, submodules, folders nobody could look into and the consent of a refused removal.
    fn named(failure: ScmFailure) -> (Vec<String>, Vec<String>, Vec<String>, RemovalConsent) {
        use mixdog_protocol::DomainErrorDetail as D;
        let ScmFailure::Coded { detail: Some(detail), .. } = failure else { panic!("{failure:?}") };
        let D::WorktreeDirty { files, submodules, unreadable, found, .. } = *detail else { panic!("{detail:?}") };
        let files = match files {
            Some(mixdog_protocol::DirtyFiles::Paths(files)) => files,
            other => panic!("{other:?}"),
        };
        (files, submodules.unwrap_or_default(), unreadable.unwrap_or_default(), RemovalConsent { force: false, found })
    }

    async fn kept_reason(wt: &Worktrees, record: &WorktreeRecord, cancel: &CancellationToken) -> KeepReason {
        let Auto::Kept(verdict) = wt.remove_automatically(&mut record.clone(), &AutoOptions::default(), cancel).await.unwrap() else {
            panic!("the automatic clean-up deleted it")
        };
        assert!(Path::new(&record.path).exists());
        verdict.reason
    }

    /// A folder this user may not list, until it is dropped.
    struct Locked(PathBuf);

    impl Locked {
        fn new(folder: PathBuf) -> Self {
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join("안.txt"), "unseen").unwrap();
            let locked = Self(folder);
            locked.set(true);
            assert!(std::fs::read_dir(&locked.0).is_err(), "the folder must not be listable for this test");
            locked
        }

        fn set(&self, on: bool) {
            #[cfg(windows)]
            {
                let rule: &[&str] = if on { &["/deny", "*S-1-1-0:(RD)"] } else { &["/remove:d", "*S-1-1-0"] };
                assert!(std::process::Command::new("icacls").arg(&self.0).args(rule).output().unwrap().status.success());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(if on { 0 } else { 0o755 })).unwrap();
            }
        }
    }

    impl Drop for Locked {
        fn drop(&mut self) {
            self.set(false);
        }
    }

    /// `git status` succeeds and leaves a folder it may not open out of its answer.
    #[tokio::test]
    async fn folders_nobody_can_look_into_are_named_and_keep_an_automatic_removal_away() {
        let (_dir, repo, wt, request) = lifecycle_fixture();
        std::fs::write(repo.join(".gitignore"), "data/\n").unwrap();
        git(&repo, &["add", ".gitignore"]);
        git(&repo, &["commit", "-qm", "ignore"]);
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);

        let untracked = Locked::new(path.join("잠긴 폴더"));
        let (files, _, unreadable, _) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!((files, unreadable), (vec![], vec!["잠긴 폴더".to_owned()]));
        assert_eq!(kept_reason(&wt, &record, &cancel).await, KeepReason::Busy);

        let ignored = Locked::new(path.join("data/깊은 곳"));
        let (.., unreadable, yes) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!(unreadable, ["data/깊은 곳", "잠긴 폴더"]);
        wt.assert_worktree_removable(&record.id, yes.clone(), None, &cancel).await.expect("the yes covers what the question named");
        drop((untracked, ignored));
        let (.., unreadable, now) = named(wt.remove(&record.id, yes.clone(), None, &cancel).await.unwrap_err());
        assert!(unreadable.is_empty());
        assert_ne!(now, yes, "what can be seen now was not in the question");
        assert_eq!(wt.remove(&record.id, now, None, &cancel).await.unwrap()["removed"], true);
    }

    /// The git folder of a worktree's submodule goes with the worktree, and the superproject's status says nothing about it.
    #[tokio::test]
    async fn history_only_a_submodule_holds_is_named_and_keeps_an_automatic_removal_away() {
        let (dir, repo, wt, request) = lifecycle_fixture();
        add_submodule(&repo, &submodule_origin(dir.path(), "origin"), "하위 모듈");
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        check_submodules_out(&path);
        let module = path.join("하위 모듈");
        let clean = async |what: &str| wt.assert_worktree_removable(&record.id, false, None, &cancel).await.expect(what);
        let lost = async |consent: RemovalConsent| {
            assert_eq!(git(&path, &["status", "--porcelain", "--ignore-submodules=none"]), "");
            let (files, submodules, _, yes) = named(wt.remove(&record.id, consent, None, &cancel).await.unwrap_err());
            assert_eq!((files, submodules), (vec![], vec!["하위 모듈".to_owned()]));
            assert_eq!(kept_reason(&wt, &record, &cancel).await, KeepReason::Unmerged);
            let last = wt.final_dirty_check(&record, crate::git::GIT_READ_LIMIT, Vec::new(), &Files::new(), &cancel).await.unwrap();
            assert_eq!(last.expect("the last check looks there too").reason, KeepReason::Unmerged);
            yes
        };
        clean("its remote has everything").await;

        std::fs::write(module.join(".gitignore"), "stashed").unwrap();
        git(&module, &["stash", "-q"]);
        lost(RemovalConsent::default()).await;
        git(&module, &["stash", "drop", "-q"]);
        clean("the stash is gone").await;

        let pinned = git(&module, &["rev-parse", "HEAD"]);
        git(&module, &["checkout", "-q", "--detach"]);
        git(&module, &["commit", "-q", "--allow-empty", "-m", "tagged"]);
        git(&module, &["tag", "표시"]);
        git(&module, &["checkout", "-q", "--detach", &pinned]);
        lost(RemovalConsent::default()).await;
        git(&module, &["tag", "-d", "표시"]);
        clean("no tag holds the commit").await;

        git(&module, &["checkout", "-q", "-B", "작업"]);
        git(&module, &["commit", "-q", "--allow-empty", "-m", "own"]);
        git(&module, &["checkout", "-q", "--detach", &pinned]);
        let first = lost(RemovalConsent::default()).await;
        git(&module, &["branch", "-f", "작업", &git(&module, &["commit-tree", "-p", "작업", "-m", "later", "HEAD^{tree}"])]);
        let second = lost(first.clone()).await;
        assert_ne!(second, first, "a commit made after the question");

        git(&path, &["submodule", "deinit", "-f", "-q", "--all"]);
        assert!(!module.join(".git").exists());
        lost(RemovalConsent::default()).await;
        let modules = PathBuf::from(git(&path, &["rev-parse", "--absolute-git-dir"])).join("modules");
        let locked = Locked::new(modules.clone());
        let (.., unreadable, _) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert!(matches!(&unreadable[..], [folder] if folder.ends_with("/modules")), "{unreadable:?}");
        assert_eq!(kept_reason(&wt, &record, &cancel).await, KeepReason::Busy);
        drop(locked);
        std::fs::write(modules.join("하위 모듈/HEAD"), "broken").unwrap();
        let (.., unreadable, yes) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!(unreadable, ["하위 모듈"], "git fails in it");
        assert_eq!(kept_reason(&wt, &record, &cancel).await, KeepReason::Busy);
        assert_eq!(wt.remove(&record.id, yes, None, &cancel).await.unwrap()["removed"], true);
    }

    /// Every listing of the check is over the 32,000,000 bytes an ordinary git command may answer.
    #[tokio::test]
    async fn a_worktree_with_very_many_files_can_be_checked_and_removed() {
        let (dir, repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        let feed = |args: &[&str], text: String| {
            let file = dir.path().join("names");
            std::fs::write(&file, text).unwrap();
            let input = std::fs::File::open(&file).unwrap();
            assert!(crate::git_launch::std_command().args(args).current_dir(&path).stdin(input).status().unwrap().success());
        };
        // Few and long names, never on disk.
        let folder = (0..12).map(|n| format!("{n:x<250}")).collect::<Vec<_>>().join("/");
        let names: Vec<String> = (0..11_000).map(|n| format!("{folder}/{n}\0")).collect();
        let blob = git(&path, &["hash-object", "-w", "a.txt"]);
        feed(&["update-index", "-z", "--index-info"], names.iter().map(|name| format!("100644 {blob}\t{name}")).collect());
        feed(&["update-index", "--skip-worktree", "-z", "--stdin"], names.concat());

        assert_eq!(wt.dirty_paths(&record, &cancel).await.unwrap().len(), names.len());
        let (files, ..) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!(files.len(), 50);
        git(&path, &["commit", "-qm", "many"]);
        let target = format!("refs/heads/{}", record.merge_target.as_deref().unwrap());
        git(&repo, &["update-ref", &target, &git(&path, &["rev-parse", "HEAD"])]);
        let local = wt.automatic_keep_paths(&record, false, &cancel).await.expect("the flags could be read");
        assert!(local.work().is_empty(), "a skipped file that is not there is no work");
        assert_eq!(wt.remove(&record.id, false, None, &cancel).await.unwrap()["removed"], true);
    }

    /// `submodule.<name>.ignore` quiets `git status`, not the deletion.
    #[tokio::test]
    async fn edits_in_a_submodule_status_is_told_to_ignore_are_named() {
        let (dir, repo, wt, request) = lifecycle_fixture();
        add_submodule(&repo, &submodule_origin(dir.path(), "origin"), "하위 모듈");
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        check_submodules_out(&path);
        std::fs::write(path.join("하위 모듈/.gitignore"), "edited").unwrap();
        for ignore in ["dirty", "all"] {
            git(&repo, &["config", "submodule.하위 모듈.ignore", ignore]);
            assert_eq!(git(&path, &["status", "--porcelain"]), "", "{ignore}");
            assert_eq!(wt.dirty_paths(&record, &cancel).await.unwrap(), ["하위 모듈"], "{ignore}");
            let (files, ..) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
            assert_eq!(files, ["하위 모듈", "하위 모듈/.gitignore"], "{ignore}");
            assert_eq!(kept_reason(&wt, &record, &cancel).await, KeepReason::Dirty, "{ignore}");
        }
    }

    /// Git reports no edit behind these index flags.
    #[tokio::test]
    async fn a_removal_by_hand_names_edits_hidden_behind_index_flags() {
        let (_dir, _repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        git(&path, &["update-index", "--assume-unchanged", "a.txt"]);
        git(&path, &["update-index", "--skip-worktree", "new.txt"]);
        wt.assert_worktree_removable(&record.id, false, None, &cancel).await.expect("a flag alone loses nothing");
        std::fs::write(path.join("a.txt"), "hidden").unwrap();
        let (files, .., first) = named(wt.remove(&record.id, false, None, &cancel).await.unwrap_err());
        assert_eq!(files, ["a.txt"]);
        std::fs::write(path.join("new.txt"), "hidden too").unwrap();
        assert!(git(&path, &["status", "--porcelain"]).is_empty());
        let (files, .., second) = named(wt.remove(&record.id, first, None, &cancel).await.unwrap_err());
        assert_eq!(files, ["a.txt", "new.txt"]);
        std::fs::write(path.join("new.txt"), "hidden, and saved again").unwrap();
        let (.., third) = named(wt.remove(&record.id, second, None, &cancel).await.unwrap_err());
        assert_eq!(wt.remove(&record.id, third, None, &cancel).await.unwrap()["removed"], true);
    }

    #[tokio::test]
    async fn hidden_edits_block_both_automatic_cleanup_checks() {
        let (_dir, _repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let mut record = wt.create(request, &cancel).await.unwrap();
        let path = PathBuf::from(&record.path);
        for (flag, file) in [("--assume-unchanged", "a.txt"), ("--skip-worktree", "new.txt")] {
            git(&path, &["update-index", flag, file]);
            std::fs::write(path.join(file), "hidden").unwrap();
            assert!(git(&path, &["status", "--porcelain"]).is_empty());
            let Auto::Kept(verdict) = wt.remove_automatically(&mut record, &AutoOptions::default(), &cancel).await.unwrap() else {
                panic!("removed {flag} file");
            };
            assert_eq!(verdict.reason, KeepReason::Dirty);
            let last = wt.final_dirty_check(&record, crate::git::GIT_READ_LIMIT, Vec::new(), &Files::new(), &cancel).await.unwrap();
            assert_eq!(last.map(|kept| kept.reason), Some(KeepReason::Dirty));
            assert_eq!(std::fs::read_to_string(path.join(file)).unwrap(), "hidden");
            if flag == "--assume-unchanged" {
                git(&path, &["update-index", "--no-assume-unchanged", file]);
                git(&path, &["restore", file]);
            }
        }
    }

    #[tokio::test]
    async fn interrupted_automatic_delete_after_folder_removal_finishes_instead_of_returning_a_missing_checkout() {
        for retry_removal in [true, false] {
            let (_dir, repo, wt, mut request) = lifecycle_fixture();
            let cancel = CancellationToken::new();
            let mut record = wt.create(request.clone(), &cancel).await.unwrap();
            record.state = "deleting".into();
            record.extra.insert("deleting".into(), json!({"automatic": true, "preserveBranch": true, "headCommit": record.base_commit}));
            wt.put_record(&cancel, record.clone()).await.unwrap();
            git(&repo, &["worktree", "unlock", &record.path]);
            git(&repo, &["worktree", "remove", &record.path]);
            if retry_removal {
                let removal = RemoveRequest { entry_id: record.id.clone(), automatic: true, ..Default::default() };
                assert_eq!(wt.remove_managed(removal, &cancel).await.unwrap()["removed"], true);
            } else {
                request.name_hint = "replacement".into();
                let replacement = wt.create(request, &cancel).await.unwrap();
                assert_ne!(replacement.id, record.id);
                assert!(Path::new(&replacement.path).join(".git").is_file());
            }
            assert!(wt.record(&cancel, &record.id).await.unwrap().is_none());
            assert!(wt.registration_for(&record, &cancel).await.unwrap().is_none());
            assert_eq!(wt.branch_commit(&repo, record.branch.as_deref().unwrap(), &cancel).await.unwrap(), record.base_commit);
        }
    }

    #[tokio::test]
    async fn interrupted_automatic_delete_recovers_the_lock_and_keeps_new_edits_on_both_retries() {
        let (_dir, repo, wt, request) = lifecycle_fixture();
        let cancel = CancellationToken::new();
        let mut record = wt.create(request.clone(), &cancel).await.unwrap();
        let sentinel = Path::new(&record.path).join("late.txt");
        std::fs::write(&sentinel, "new work").unwrap();
        for retry_removal in [true, false] {
            git(&repo, &["worktree", "unlock", &record.path]);
            record.state = "deleting".into();
            record.extra.insert("deleting".into(), json!({"automatic": true, "remaining": [], "undo": {"lock": "mixdog session=session"}}));
            wt.put_record(&cancel, record.clone()).await.unwrap();
            if retry_removal {
                let removal = RemoveRequest { entry_id: record.id.clone(), automatic: true, ..Default::default() };
                let failure = wt.remove_managed(removal, &cancel).await.unwrap_err();
                assert_eq!(failure.code(), Some(errors::WORKTREE_DIRTY));
            } else {
                assert_eq!(wt.create(request.clone(), &cancel).await.unwrap().id, record.id);
            }
            record = wt.record(&cancel, &record.id).await.unwrap().unwrap();
            assert_eq!(record.state, "ready");
            assert_eq!(record.extra["removalIncomplete"]["reason"], "interrupted");
            assert_eq!(wt.registration_for(&record, &cancel).await.unwrap().unwrap().locked.as_deref(), Some("mixdog session=session"));
            assert_eq!(std::fs::read_to_string(&sentinel).unwrap(), "new work");
        }
    }
}
