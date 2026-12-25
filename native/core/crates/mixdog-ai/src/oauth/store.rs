//! One provider's credential file (`antigravity-oauth.json`, `openai-oauth.json`,
//! ...): the file name and field names are the stored ones. Unknown fields
//! survive a rewrite, a write is atomic (`mixdog-statefile`: temp file, fsync,
//! rename) and compare-and-swap under the file's lock (Node's `file-lock.mjs`
//! protocol, 2 s wait), and an unreadable file is never mistaken for a logout.
//!
//! All file I/O runs as lane jobs: reads on io-interactive, writes and locks
//! on io-durability.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "every std::fs call in this module is the body of a lane job")]

use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::io;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::PoisonError;

use mixdog_core_api::domain::provider::DeliveryState;
use mixdog_core_api::domain::provider::ErrorKind;
use mixdog_core_api::domain::provider::ProviderError;
use mixdog_rt::DurabilityIo;
use mixdog_rt::InLane;
use mixdog_rt::InteractiveIo;
use mixdog_rt::LaneToken;
use mixdog_statefile::LockOpts;
use mixdog_statefile::Opts;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Map;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

/// A credential lane job that never ran (the lane refused or dropped it). It says nothing about
/// the file: callers that would otherwise take the failure for "nothing stored" test
/// [`is_lane_unrun`].
#[derive(Debug)]
pub struct LaneUnrun;

impl std::fmt::Display for LaneUnrun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the provider account store could not be reached: its lane did not run the call")
    }
}

impl std::error::Error for LaneUnrun {}

/// Whether `error` is a [`LaneUnrun`].
pub fn is_lane_unrun(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<LaneUnrun>())
}

#[derive(Clone, Copy)]
pub struct CredentialIo {
    pub read: InteractiveIo,
    pub write: DurabilityIo,
}

impl CredentialIo {
    /// Runs `body` as a read-lane job. A full lane says nothing about what is stored: it is waited out in arrival order,
    /// never refused and read as nothing. [`LaneUnrun`] only when the lane cannot run it.
    // The `Send` bound is stated, not inferred: the job's higher-ranked `&InLane` signature otherwise defeats the
    // `Send` proof of a caller behind `async_trait`.
    pub(crate) fn read_job<R: Send + 'static>(
        &self,
        body: impl FnOnce(&InLane<InteractiveIo>) -> io::Result<R> + Send + 'static,
    ) -> impl Future<Output = io::Result<R>> + Send {
        required(self.read, body)
    }

    /// Runs `body` as a durability-lane job; it takes its own file locks. A full lane refuses it ([`LaneUnrun`]): nothing
    /// was written, and that is the caller's error.
    pub(crate) fn write_job<R: Send + 'static>(
        &self,
        body: impl FnOnce(&InLane<DurabilityIo>) -> io::Result<R> + Send + 'static,
    ) -> impl Future<Output = io::Result<R>> + Send {
        offered(self.write, body)
    }

    /// [`Self::write_job`] for the recovery a read needs under the file's lock: waited out like the read.
    pub(crate) fn write_required<R: Send + 'static>(
        &self,
        body: impl FnOnce(&InLane<DurabilityIo>) -> io::Result<R> + Send + 'static,
    ) -> impl Future<Output = io::Result<R>> + Send {
        required(self.write, body)
    }
}

async fn offered<R: Send + 'static>(lane: DurabilityIo, body: impl FnOnce(&InLane<DurabilityIo>) -> io::Result<R> + Send + 'static) -> io::Result<R> {
    let job = lane.submit(&CancellationToken::new(), body).map_err(|_| io::Error::other(LaneUnrun))?;
    job.await.map_err(|_| io::Error::other(LaneUnrun))?
}

async fn required<L: LaneToken, R: Send + 'static>(lane: L, body: impl FnOnce(&InLane<L>) -> io::Result<R> + Send + 'static) -> io::Result<R> {
    // Nothing cancels the wait but its caller going away, which drops it.
    let cancel = CancellationToken::new();
    let job = lane.submit_wait(&cancel, body).await.map_err(|_| io::Error::other(LaneUnrun))?;
    job.await.map_err(|_| io::Error::other(LaneUnrun))?
}

/// Tri-state presence. `Unreadable` means the file exists but cannot be read
/// or parsed now; it is never treated as logged out.
#[derive(Clone, PartialEq, Debug)]
pub enum Probe<T> {
    Present(T),
    Absent,
    Unreadable,
}

/// Why a credential file cannot be used now, as its read or write stated it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Unusable {
    /// The document is there and broken: not JSON, not an object, or not the credential's shape.
    Broken,
    /// The OS refused the read or write for a reason that holds until the user fixes it: the file's permissions, a
    /// read-only volume, a full disk, storage without the operation (file locks).
    Refused,
    /// The read or write failed for a reason that passes: a sharing violation, a busy lock, a lane that did not run it.
    Failed,
}

impl From<&io::Error> for Unusable {
    fn from(error: &io::Error) -> Self {
        match error.kind() {
            // This module's writes refuse a broken stored document with it.
            io::ErrorKind::InvalidData => Self::Broken,
            io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem | io::ErrorKind::StorageFull | io::ErrorKind::Unsupported => Self::Refused,
            _ => Self::Failed,
        }
    }
}

impl Unusable {
    /// It stays so until the user acts: repairs the file or its volume, or signs in again.
    pub fn lasting(self) -> bool {
        self != Self::Failed
    }

    /// The provider's failure for a credential file that cannot be used, `message` its text; every provider's credential
    /// read and write is classified here, by what that read or write stated.
    pub fn provider_error(self, message: impl Into<String>) -> ProviderError {
        let mut error = ProviderError::new(ErrorKind::Transient, DeliveryState::NotSent);
        error.lasting = self.lasting();
        error.message = message.into();
        error
    }
}

#[derive(Clone)]
pub struct CredentialFile {
    path: PathBuf,
    /// Where the credential is at each read and write, when that is not always `path`: the file of the account the
    /// provider resolves to at that moment (`boundProviderAuthPath`, which Node's loaders ask on every load).
    current: Option<CurrentPath>,
    pub(super) io: CredentialIo,
    /// `MIXDOG_MODEL_PROXY=client`: the server holds no model credentials, so the file reads as
    /// absent and refuses every write (`modelProxyClientMode()` at each Node credential loader).
    remote_client: bool,
}

/// Resolves the file a credential is read from and written to now.
pub type CurrentPath = std::sync::Arc<dyn Fn() -> futures::future::BoxFuture<'static, PathBuf> + Send + Sync>;

type Document = Map<String, Value>;

#[cfg(any(windows, test))]
fn read_windows(path: &Path, mut read: impl FnMut() -> io::Result<Vec<u8>>) -> io::Result<Vec<u8>> {
    // Same rename-over window as mixdog-statefile's read_or_null, on the caller's I/O lane.
    let mut retries = 0;
    loop {
        match read() {
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32 | 33)) && retries < 20 && !path.is_dir() => {
                retries += 1;
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            result => return result,
        }
    }
}

/// The file's document, with what [`Probe::Unreadable`] holds told apart: `Ok(Probe::Unreadable)` is content that was
/// read and is broken (not JSON, or not a JSON object), `Err` a file that could not be read at all now (a sharing
/// violation, a permission error), which may pass.
fn read_checked(path: &Path) -> io::Result<Probe<Document>> {
    #[cfg(feature = "count-work")]
    crate::work::credential_read();
    #[cfg(windows)]
    let read = read_windows(path, || fs::read(path));
    #[cfg(not(windows))]
    let read = fs::read(path);
    match read {
        Ok(bytes) => Ok(match mixdog_statefile::parse_json_text(&bytes) {
            Ok(Value::Object(map)) => Probe::Present(map),
            _ => Probe::Unreadable,
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Probe::Absent),
        Err(error) => Err(error),
    }
}

/// A renewed sign-in: what a refresh was granted for the sign-in whose refresh token it exchanged.
struct Renewed {
    /// Whether a document still holds the sign-in that was exchanged.
    spent: Arc<dyn Fn(&Document) -> bool + Send + Sync>,
    update: Document,
    /// The keys `update` states under another name.
    without: &'static [&'static str],
    /// `update` is the whole document, not fields over it.
    whole: bool,
}

/// The renewed sign-ins their files do not hold yet, by file. A refresh token is single-use, so from the exchange on the
/// grant is the only copy of the sign-in: it is here from before its write until the file has it, whatever becomes of the
/// write and of the refresh that asked for it.
static UNWRITTEN: LazyLock<Mutex<HashMap<PathBuf, Arc<Renewed>>>> = LazyLock::new(Mutex::default);

fn unwritten() -> MutexGuard<'static, HashMap<PathBuf, Arc<Renewed>>> {
    UNWRITTEN.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Renewed {
    fn over(&self, mut stored: Document) -> Document {
        if self.whole {
            return self.update.clone();
        }
        for key in self.without {
            stored.shift_remove(*key);
        }
        stored.extend(self.update.clone());
        stored
    }

    /// `stored` with this sign-in in place of the one it was exchanged for; `None` when `stored` holds another, or has it.
    fn renew(&self, stored: &Document) -> Option<Document> {
        let renewed = (self.spent)(stored).then(|| self.over(stored.clone()))?;
        (renewed != *stored).then_some(renewed)
    }

    /// Keeps it as the sign-in of `path`. One renewed from a sign-in that is itself unwritten stands for both exchanges:
    /// the file holds what the first was exchanged for, until a write of the first that is still under way puts that in.
    fn keep(self, path: &Path) -> Arc<Self> {
        let mut unwritten = unwritten();
        let kept = Arc::new(match unwritten.get(path) {
            Some(earlier) if (self.spent)(&earlier.over(Document::new())) => {
                let (first, second) = (earlier.spent.clone(), self.spent.clone());
                Self {
                    spent: Arc::new(move |stored: &Document| first(stored) || second(stored)),
                    update: self.over(earlier.update.clone()),
                    without: earlier.without,
                    whole: earlier.whole,
                }
            }
            _ => self,
        });
        unwritten.insert(path.to_owned(), kept.clone());
        kept
    }

    /// Whether the sign-in `path` holds now is the one this was exchanged for, or this one. `Err` when it cannot be read.
    fn stands(&self, path: &Path) -> io::Result<bool> {
        let stored = document_in(read_checked(path)?)?;
        Ok((self.spent)(&stored) || self.over(stored.clone()) == stored)
    }
}

/// The document a write goes over: a missing file is an empty one, and a broken one is refused.
fn document_in(read: Probe<Document>) -> io::Result<Document> {
    match read {
        Probe::Present(document) => Ok(document),
        Probe::Absent => Ok(Document::new()),
        Probe::Unreadable => Err(io::Error::from(io::ErrorKind::InvalidData)),
    }
}

/// [`read_checked`] with the file's unwritten sign-in ([`UNWRITTEN`]) in place of the one it was exchanged for, and whether
/// it is. A missing file is offered to it as an empty document.
fn read_current(path: &Path) -> io::Result<(Probe<Document>, bool)> {
    // Taken before the file is read: a write that ends in between has put it there.
    let kept = unwritten().get(path).cloned();
    let stored = read_checked(path)?;
    let renewed = kept.and_then(|kept| match &stored {
        Probe::Present(stored) => kept.renew(stored),
        Probe::Absent => kept.renew(&Document::new()),
        Probe::Unreadable => None,
    });
    Ok(renewed.map_or((stored, false), |renewed| (Probe::Present(renewed), true)))
}

/// Node's token files: `writeJsonAtomicAsync({ lock, fsyncDir, mode: 0o600, secret })`; the
/// caller holds the lock already. An unwritten sign-in the file now has, or has another one instead of, is let go.
fn publish(lane: &InLane<DurabilityIo>, path: &Path, document: &Document) -> io::Result<()> {
    let opts = Opts { secret: true, fsync_dir: true, ..Opts::default() };
    mixdog_statefile::write_json(lane, path, &Value::Object(document.clone()), &opts).map(drop).map_err(|error| match error {
        mixdog_statefile::StateError::Io(error) => error,
        other => io::Error::other(other.to_string()),
    })?;
    let mut unwritten = unwritten();
    if unwritten.get(path).is_some_and(|kept| kept.renew(document).is_none()) {
        unwritten.remove(path);
    }
    Ok(())
}

/// Writes the unwritten sign-in of `path`; the caller holds the lock. `None` when the file needs none.
fn write_unwritten(lane: &InLane<DurabilityIo>, path: &Path) -> io::Result<Option<Document>> {
    match read_current(path)? {
        (Probe::Present(document), true) => publish(lane, path, &document).map(|()| Some(document)),
        _ => Ok(None),
    }
}

/// A busy lock is a timeout (`ELOCKTIMEOUT`); a write cannot go on without it.
fn lock_error(error: mixdog_statefile::LockError) -> io::Error {
    match error {
        mixdog_statefile::LockError::Io(error) => error,
        busy => io::Error::new(io::ErrorKind::TimedOut, busy.to_string()),
    }
}

/// The merged document: `update`'s fields over what is stored, so fields this
/// code does not know stay. A document that was read and is broken has none to
/// keep, and storing a sign-in is what repairs it.
fn merged(path: &Path, update: Document) -> io::Result<Document> {
    let mut stored = match read_current(path)?.0 {
        Probe::Present(map) => map,
        Probe::Absent | Probe::Unreadable => Document::new(),
    };
    stored.extend(update);
    Ok(stored)
}

impl CredentialFile {
    pub fn new(path: PathBuf, io: CredentialIo) -> Self {
        Self { path, current: None, io, remote_client: false }
    }

    /// Reads and writes go to the file `current` names at that moment; [`Self::path`] stays the provider's own file.
    pub fn following(mut self, current: CurrentPath) -> Self {
        self.current = Some(current);
        self
    }

    async fn path_now(&self) -> PathBuf {
        match &self.current {
            Some(current) => current().await,
            None => self.path.clone(),
        }
    }

    pub(crate) async fn pinned(&self) -> Self {
        Self { path: self.path_now().await, current: None, ..self.clone() }
    }

    /// Whether the file read now is the provider's own (the `default` account's): false while a followed account
    /// scope or selection names another (`!boundProviderAuthPath(provider)`).
    pub async fn is_own_now(&self) -> bool {
        self.current.is_none() || self.path_now().await == self.path
    }

    /// The file of a server that holds no model credentials when `on`.
    pub fn remote_client(mut self, on: bool) -> Self {
        self.remote_client = on;
        self
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn io(&self) -> CredentialIo {
        self.io
    }
    /// One daemon-log line for a refresh that marked this file's sign-in as needing a new login: the provider, the
    /// account (its id under `provider-accounts/<provider>/`, else `default`) and the status of the answer; no token.
    pub async fn note_marked_reauth(&self, provider: &str, status: u16) {
        let path = self.path_now().await;
        let in_pool = path.parent().and_then(Path::parent).and_then(Path::file_name).is_some_and(|name| name == "provider-accounts");
        let account = match path.file_stem().and_then(|stem| stem.to_str()) {
            Some(id) if in_pool => id,
            _ => "default",
        };
        mixdog_rt::node_console_warn!("[providers] sign-in marked reauth_required: provider={provider} account={account} status={status}");
    }

    /// The credentials this file's account holds now, as its provider read or wrote them: each is a credential the process
    /// redacts from then on (`carried::keep`, the file naming the account).
    pub fn keep(&self, values: &[&str]) {
        super::carried::keep(&format!("file {}", self.path.display()), values);
    }

    /// The document of `path` as [`read_current`] tells it. An unwritten sign-in is written again here, in one try: while
    /// the file cannot take it, it stays the answer.
    async fn read_at(&self, path: PathBuf) -> io::Result<Probe<Document>> {
        let read = path.clone();
        // A busy lane says nothing about the file: the read waits for room.
        let (document, unwritten) = self.io.read_job(move |_| read_current(&read)).await?;
        if unwritten {
            let once = LockOpts { timeout: Some(std::time::Duration::ZERO), ..LockOpts::default() };
            let written =
                self.io.write_job(move |lane| mixdog_statefile::with_lock(lane, &path, &once, || write_unwritten(lane, &path)).map_err(lock_error)?);
            let _ = written.await;
        }
        Ok(document)
    }

    async fn read_job(&self) -> Probe<Document> {
        if self.remote_client {
            return Probe::Absent;
        }
        let path = self.path_now().await;
        self.read_at(path.clone()).await.unwrap_or_else(|error| {
            if !is_lane_unrun(&error) {
                // Node's watched-file cache logs the re-read of a watched input that failed (`watched-file-cache.mjs`), and keeps going.
                tracing::warn!("[watch] re-read of {} failed: {error}", path.display());
            }
            Probe::Unreadable
        })
    }

    pub async fn load_document(&self) -> Probe<Document> {
        self.read_job().await
    }

    /// [`Self::load_document`] with what its `Unreadable` holds told apart: `Ok(Probe::Unreadable)` is content that was
    /// read and is broken, `Err` a file that could not be read now (or a read its lane did not run), which may pass.
    pub async fn load_document_checked(&self) -> io::Result<Probe<Document>> {
        if self.remote_client {
            return Ok(Probe::Absent);
        }
        self.read_at(self.path_now().await).await
    }

    /// The typed credential: `None` when signed out, `Err` a file that cannot be used now, with what its read stated.
    pub async fn credential<T: DeserializeOwned>(&self) -> Result<Option<T>, Unusable> {
        match self.load_document_checked().await.map_err(|error| Unusable::from(&error))? {
            Probe::Present(map) => serde_json::from_value(Value::Object(map)).map(Some).map_err(|_| Unusable::Broken),
            Probe::Absent => Ok(None),
            Probe::Unreadable => Err(Unusable::Broken),
        }
    }

    /// The typed view of the file; a document that does not fit `T` is
    /// `Unreadable`.
    pub async fn load<T: DeserializeOwned>(&self) -> Probe<T> {
        match self.read_job().await {
            Probe::Present(map) => match serde_json::from_value(Value::Object(map)) {
                Ok(value) => Probe::Present(value),
                Err(_) => Probe::Unreadable,
            },
            Probe::Absent => Probe::Absent,
            Probe::Unreadable => Probe::Unreadable,
        }
    }

    async fn writable_path(&self) -> io::Result<PathBuf> {
        if self.remote_client {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "model credentials are not available on this server: MIXDOG_MODEL_PROXY=client runs every model call on the client PC.",
            ));
        }
        Ok(self.path_now().await)
    }

    async fn write_job<R: Send + 'static>(&self, body: impl FnOnce(&InLane<DurabilityIo>, &Path) -> io::Result<R> + Send + 'static) -> io::Result<R> {
        let path = self.writable_path().await?;
        let job = self
            .io
            .write
            .submit(&CancellationToken::new(), move |lane| {
                mixdog_statefile::with_lock(lane, &path, &LockOpts::default(), || body(lane, &path)).map_err(lock_error)?
            })
            .map_err(io::Error::other)?;
        job.await.map_err(io::Error::other)?
    }

    /// Stores `value`'s fields over the file, keeping unknown ones.
    pub async fn save<T: Serialize>(&self, value: &T) -> io::Result<()> {
        let Value::Object(update) = serde_json::to_value(value).map_err(io::Error::other)? else {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        };
        self.write_job(move |lane, path| publish(lane, path, &merged(path, update)?)).await
    }

    /// Stores `document` as the whole file, dropping the fields it lacks (Node's `forget…` writes
    /// the file back without the credential, and the sign-out of one provider overwrites it).
    pub async fn replace(&self, document: Document) -> io::Result<()> {
        self.write_job(move |lane, path| publish(lane, path, &document)).await
    }

    /// [`Self::replace`] only while the file holds `seen`, what [`Self::load_document_checked`] answered: another sign-in
    /// stored since is left. Returns whether it published.
    pub async fn replace_seen(&self, seen: Probe<Document>, document: Document) -> io::Result<bool> {
        self.write_job(move |lane, path| {
            if read_current(path)?.0 != seen {
                return Ok(false);
            }
            publish(lane, path, &document).map(|()| true)
        })
        .await
    }

    /// Publishes `update` only if `unchanged` accepts the stored document: a
    /// refresher that read the pair before another process refreshed it must
    /// not overwrite the newer login. A missing file is offered as an empty
    /// document. Returns whether it published.
    pub async fn replace_if(&self, unchanged: impl FnOnce(&Document) -> bool + Send + 'static, update: Document) -> io::Result<bool> {
        self.replace_if_without(unchanged, update, &[]).await
    }

    /// [`Self::replace_if`] that also drops the keys in `without` from the document it writes: another spelling of
    /// a field `update` states, which would otherwise stay beside it as a second representation.
    pub async fn replace_if_without(
        &self,
        unchanged: impl FnOnce(&Document) -> bool + Send + 'static,
        update: Document,
        without: &'static [&'static str],
    ) -> io::Result<bool> {
        self.write_job(move |lane, path| Self::merge_if_locked(lane, path, unchanged, update, without)).await
    }

    /// Stores a renewed sign-in as [`Self::replace_if_without`] does, `spent` telling the one whose refresh token was
    /// exchanged for it. It is the sign-in from here on (`true`) also when it cannot be written while the file still holds
    /// the one it was exchanged for: then every read answers with it and writes it again. `false` when the file holds
    /// another sign-in or none, which wins. `Err` when it can be neither written nor told from the file: it is kept for
    /// the reads after this, and its refresh token must not be exchanged again.
    pub async fn replace_renewed(
        &self,
        spent: impl Fn(&Document) -> bool + Send + Sync + 'static,
        update: Document,
        without: &'static [&'static str],
    ) -> io::Result<bool> {
        self.store_renewed(Renewed { spent: Arc::new(spent), update, without, whole: false }).await
    }

    async fn store_renewed(&self, renewed: Renewed) -> io::Result<bool> {
        let path = self.writable_path().await?;
        let kept = renewed.keep(&path);
        let writing = kept.clone();
        let written = self.write_job(move |lane, path| Self::write_renewed(lane, path, &writing)).await;
        self.settle_renewed(path, kept, written).await
    }

    /// Writes `kept`, unless a read did meanwhile. Whether the file has it; the caller holds the lock.
    fn write_renewed(lane: &InLane<DurabilityIo>, path: &Path, kept: &Arc<Renewed>) -> io::Result<bool> {
        let document = match write_unwritten(lane, path)? {
            Some(document) => document,
            None => document_in(read_checked(path)?)?,
        };
        let written = kept.over(document.clone()) == document;
        let mut unwritten = unwritten();
        if !written && unwritten.get(path).is_some_and(|other| Arc::ptr_eq(other, kept)) {
            unwritten.remove(path);
        }
        Ok(written)
    }

    /// A write that failed says nothing about the sign-in in the file: that is read, as a write under the lock would have.
    async fn settle_renewed(&self, path: PathBuf, kept: Arc<Renewed>, written: io::Result<bool>) -> io::Result<bool> {
        let error = match written {
            Err(error) => error,
            told => return told,
        };
        tracing::warn!("[providers] the renewed sign-in could not be written to {} and is kept until it can be: {error}", path.display());
        self.io.read_job(move |_| kept.stands(&path)).await.map_err(|_| error)
    }

    /// [`Self::replace_renewed`] that waits for the writer off the I/O lane, then hands the lock to the
    /// publishing job so cancellation cannot release it while the job is still writing.
    pub(crate) async fn replace_rotated_if(
        &self,
        process: &super::lease::LockProcess,
        pace: &dyn super::Pace,
        spent: impl Fn(&Document) -> bool + Send + Sync + 'static,
        update: Document,
    ) -> io::Result<bool> {
        let path = self.writable_path().await?;
        let kept = Renewed { spent: Arc::new(spent), update, without: &[], whole: false }.keep(&path);
        let (lock, at, writing) = (mixdog_statefile::lock_path(&path), path.clone(), kept.clone());
        let written = match super::lease::LeaseIo::Publishing(self.io).acquire(&lock, process, pace, super::lease::REFRESH_LEASE).await {
            Err(error) => Err(lock_error(error)),
            Ok(guard) => {
                self.io
                    .write_required(move |lane| {
                        let _guard = guard;
                        Self::write_renewed(lane, &at, &writing)
                    })
                    .await
            }
        };
        self.settle_renewed(path, kept, written).await
    }

    fn merge_if_locked(
        lane: &InLane<DurabilityIo>,
        path: &Path,
        unchanged: impl FnOnce(&Document) -> bool,
        update: Document,
        without: &[&str],
    ) -> io::Result<bool> {
        let mut current = document_in(read_current(path)?.0)?;
        if !unchanged(&current) {
            return Ok(false);
        }
        for key in without {
            current.shift_remove(*key);
        }
        current.extend(update);
        publish(lane, path, &current)?;
        Ok(true)
    }

    /// Runs the refresh `refresh` makes of the credential `held` (the refresh token the caller read from this file), or
    /// joins the one already running for that same credential in the file this handle reads now (one that follows the
    /// selected account and one bound to that account's file alike) and returns its result. `refresh` is handed that
    /// file pinned: the refresh reads and writes the account's file it started on whatever the selection does
    /// meanwhile. Re-read the credential at the start of the refresh: it may just have been renewed. A refresh that
    /// outlives its deadline, or whose runtime shuts down under it, ends for every joiner as that [`super::FlightLost`].
    pub async fn refresh_once<T, R, F>(&self, held: &str, refresh: R) -> Result<T, super::FlightLost>
    where
        T: Clone + Send + Sync + 'static,
        R: FnOnce(CredentialFile) -> F,
        F: Future<Output = T> + Send + 'static,
    {
        let pinned = self.pinned().await;
        let path = pinned.path.clone();
        super::single_flight::refresh_once(&path, held, refresh(pinned)).await
    }

    /// [`Self::replace_renewed`] with `document` as the whole file.
    pub async fn replace_refreshed(&self, spent: impl Fn(&Document) -> bool + Send + Sync + 'static, document: Document) -> io::Result<bool> {
        self.store_renewed(Renewed { spent: Arc::new(spent), update: document, without: &[], whole: true }).await
    }

    /// Removes the credential (logout).
    pub async fn remove(&self) -> io::Result<()> {
        self.write_job(|_, path| match fs::remove_file(path) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err),
            _ => {
                unwritten().remove(path);
                Ok(())
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    #[derive(Serialize, Deserialize, PartialEq, Debug)]
    struct Tokens {
        access: String,
        refresh: String,
    }

    fn file(dir: &tempfile::TempDir) -> CredentialFile {
        let tokens = mixdog_rt::testing::tokens();
        CredentialFile::new(dir.path().join("x-oauth.json"), CredentialIo { read: tokens.interactive_io, write: tokens.durability_io })
    }

    #[test]
    fn windows_read_retries_rename_conflicts_but_not_directories() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.json");
        fs::write(&path, r#"{"future":true}"#).unwrap();
        let mut failures = [5, 32, 33].into_iter();
        let bytes = read_windows(&path, || match failures.next() {
            Some(code) => Err(io::Error::from_raw_os_error(code)),
            None => fs::read(&path),
        })
        .unwrap();
        assert_eq!(bytes.as_slice(), br#"{"future":true}"#);
        let mut calls = 0;
        let error = read_windows(dir.path(), || {
            calls += 1;
            Err(io::Error::from_raw_os_error(5))
        })
        .unwrap_err();
        assert_eq!(error.raw_os_error(), Some(5));
        assert_eq!(calls, 1);
    }

    #[tokio::test]
    async fn writes_propagate_the_os_read_failure_instead_of_reporting_broken_json() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        fs::create_dir(f.path()).unwrap();
        let expected = fs::read(f.path()).unwrap_err().kind();
        assert_ne!(expected, io::ErrorKind::InvalidData);
        assert_eq!(f.save(&json!({"revision": 2})).await.unwrap_err().kind(), expected);
        assert_eq!(f.replace_if(|_| true, Map::new()).await.unwrap_err().kind(), expected);
        assert!(f.path().is_dir());
    }

    #[tokio::test]
    async fn save_keeps_unknown_fields_and_load_is_tri_state() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        assert_eq!(f.load::<Tokens>().await, Probe::Absent);
        f.save(&json!({"access":"a","refresh":"r","future":{"k":1}})).await.unwrap();
        f.save(&Tokens { access: "a2".into(), refresh: "r2".into() }).await.unwrap();
        let Probe::Present(doc) = f.load_document().await else { panic!("present") };
        assert_eq!(doc["future"], json!({"k": 1}));
        assert_eq!(doc["access"], "a2");
        assert_eq!(f.load::<Tokens>().await, Probe::Present(Tokens { access: "a2".into(), refresh: "r2".into() }));
        fs::write(f.path(), "{ half").unwrap();
        assert_eq!(f.load::<Tokens>().await, Probe::Unreadable);
        assert!(f.replace_if(|_| true, Map::new()).await.is_err(), "an unreadable file is never overwritten as if absent");
        assert_eq!(fs::read_to_string(f.path()).unwrap(), "{ half");
    }

    #[tokio::test]
    async fn replace_if_publishes_only_over_the_pair_the_refresher_read() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        fs::write(f.path(), r#"{"access":"old","refresh":"r1"}"#).unwrap();
        let fresh = |a: &str, r: &str| {
            let mut m = Map::new();
            m.insert("access".into(), a.into());
            m.insert("refresh".into(), r.into());
            m
        };
        let read_pair = |d: &Document| d["access"] == "old" && d["refresh"] == "r1";
        assert!(f.replace_if(read_pair, fresh("new", "r2")).await.unwrap());
        // A second refresher that read the same old pair loses.
        assert!(!f.replace_if(read_pair, fresh("stale", "r9")).await.unwrap());
        let Probe::Present(doc) = f.load_document().await else { panic!("present") };
        assert_eq!(doc["access"], "new");
        f.remove().await.unwrap();
        assert_eq!(f.load_document().await, Probe::Absent);
    }

    /// Regression: an unusable credential is classified by what its read or write stated: a broken document and a refusal
    /// by the OS last until the user acts, while a job its lane did not run says nothing about the file and passes.
    #[tokio::test]
    async fn an_unusable_credential_is_classified_by_what_its_read_stated() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        fs::write(f.path(), "[ half").unwrap();
        let broken = f.credential::<Tokens>().await.unwrap_err();
        assert_eq!(broken, Unusable::Broken);
        assert!(broken.provider_error("the credential file cannot be read").user_can_act());
        fs::write(f.path(), r#"{"access":"a"}"#).unwrap();
        assert_eq!(f.credential::<Tokens>().await.unwrap_err(), Unusable::Broken, "a document that is not the credential's shape");
        let unrun = Unusable::from(&io::Error::other(LaneUnrun));
        assert_eq!(unrun, Unusable::Failed);
        assert!(!unrun.provider_error("the credential file cannot be read").user_can_act(), "a read that never ran is no answer");
        assert!(Unusable::from(&io::Error::from(io::ErrorKind::PermissionDenied)).lasting());
        assert!(!Unusable::from(&io::Error::from(io::ErrorKind::TimedOut)).lasting(), "a busy lock passes");
        f.remove().await.unwrap();
        assert_eq!(f.credential::<Tokens>().await.unwrap(), None);
    }

    /// A new sign-in is stored over a file whose content is broken: there is nothing in it to keep, and signing in again
    /// is what the user is asked to do about it.
    #[tokio::test]
    async fn a_new_sign_in_repairs_a_broken_file() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        for broken in ["{ half", "[1]", ""] {
            fs::write(f.path(), broken).unwrap();
            f.save(&Tokens { access: "a".into(), refresh: "r".into() }).await.unwrap_or_else(|error| panic!("{broken:?}: {error}"));
            assert_eq!(f.load::<Tokens>().await, Probe::Present(Tokens { access: "a".into(), refresh: "r".into() }), "{broken:?}");
        }
    }

    fn pair(access: &str, refresh: &str) -> Document {
        let Value::Object(document) = json!({"access": access, "refresh": refresh}) else { unreachable!() };
        document
    }

    /// Stores `next` as renewed from `spent` while no write can run: the write fails and every read works.
    async fn renew_unwritten(f: &CredentialFile, spent: (&str, &str), next: Document) -> io::Result<bool> {
        let _full = mixdog_rt::testing::hold_full(mixdog_rt::LaneKind::DurabilityIo);
        let spent = pair(spent.0, spent.1);
        f.replace_renewed(move |stored| ["access", "refresh"].iter().all(|key| stored.get(*key) == spent.get(*key)), next, &[]).await
    }

    /// A renewed sign-in that cannot be written stands only while the file still holds the one it was made for: a sign-in
    /// another process stored meanwhile wins, and so does its sign-out.
    #[tokio::test]
    async fn an_unwritten_renewal_yields_to_what_the_file_holds_by_then() {
        let new = || Tokens { access: "a2".into(), refresh: "r2".into() };
        let other = Tokens { access: "b".into(), refresh: "s".into() };
        for (name, stored, stands, read) in [
            ("the sign-in exchanged", Some(r#"{"access":"a1","refresh":"r1"}"#), true, Probe::Present(new())),
            ("another sign-in", Some(r#"{"access":"b","refresh":"s"}"#), false, Probe::Present(other)),
            ("signed out", None, false, Probe::Absent),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let f = file(&dir);
            if let Some(stored) = stored {
                fs::write(f.path(), stored).unwrap();
            }
            assert_eq!(renew_unwritten(&f, ("a1", "r1"), pair("a2", "r2")).await.unwrap(), stands, "{name}");
            assert_eq!(f.load::<Tokens>().await, read, "{name}");
        }
    }

    /// A file that can be neither written nor read does not tell whose sign-in it holds: the renewal is an error and no
    /// sign-out, and it is served once the file reads as the sign-in it was made for.
    #[tokio::test]
    async fn a_renewal_over_a_file_that_cannot_be_read_is_an_error_and_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        fs::create_dir(f.path()).unwrap();
        assert!(renew_unwritten(&f, ("a1", "r1"), pair("a2", "r2")).await.is_err(), "taken for the sign-in of a file nobody could read");
        fs::remove_dir(f.path()).unwrap();
        fs::write(f.path(), r#"{"access":"a1","refresh":"r1"}"#).unwrap();
        assert_eq!(f.load::<Tokens>().await, Probe::Present(Tokens { access: "a2".into(), refresh: "r2".into() }));
        assert!(fs::read_to_string(f.path()).unwrap().contains("r2"), "the read wrote it");
    }

    /// Two renewals follow each other while the file cannot be written, and the write of the first reaches the file after
    /// the second was granted: the second is still the sign-in.
    #[tokio::test]
    async fn a_late_write_of_the_first_unwritten_renewal_does_not_lose_the_second() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        fs::write(f.path(), r#"{"access":"a1","refresh":"r1"}"#).unwrap();
        assert!(renew_unwritten(&f, ("a1", "r1"), pair("a2", "r2")).await.unwrap());
        assert!(renew_unwritten(&f, ("a2", "r2"), pair("a3", "r3")).await.unwrap());
        let (path, late) = (f.path().to_owned(), pair("a2", "r2"));
        f.io.write_job(move |lane| publish(lane, &path, &late)).await.unwrap();
        assert_eq!(f.load::<Tokens>().await, Probe::Present(Tokens { access: "a3".into(), refresh: "r3".into() }));
        assert!(fs::read_to_string(f.path()).unwrap().contains("r3"), "the read wrote it");
    }

    /// A read-lane job submitted while the lane's queue is full is not refused (which its callers read as nothing
    /// stored): it waits for room and is answered.
    #[tokio::test]
    async fn a_read_job_submitted_to_a_full_lane_waits_and_is_answered() {
        let tokens = mixdog_rt::testing::tokens();
        let io = CredentialIo { read: tokens.interactive_io, write: tokens.durability_io };
        let full = mixdog_rt::testing::hold_full(mixdog_rt::LaneKind::InteractiveIo);
        let mut read = std::pin::pin!(io.read_job(|_| Ok(7)));
        assert!(futures::poll!(read.as_mut()).is_pending(), "the read waits for the lane");
        drop(full);
        assert_eq!(read.await.expect("answered once the lane has room"), 7);
    }

    #[tokio::test]
    async fn rotation_waits_for_room_to_acquire_the_write_lock() {
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        let process = crate::oauth::lease::LockProcess::this_process();
        let full = mixdog_rt::testing::hold_full(mixdog_rt::LaneKind::DurabilityIo);
        let mut update = Document::new();
        update.insert("revision".into(), 2.into());
        let mut save = std::pin::pin!(f.replace_rotated_if(&process, &crate::oauth::SystemPace, Document::is_empty, update));
        assert!(futures::poll!(save.as_mut()).is_pending(), "rotation failed instead of waiting for the lane");
        drop(full);
        assert!(save.await.unwrap());
        assert!(matches!(f.load_document().await, Probe::Present(map) if map["revision"] == 2));
    }

    /// A handle that follows the selected account and one bound to that account's file hold one credential: the bound
    /// handle joins the refresh the following one started, so the single-use refresh token is spent once.
    #[tokio::test]
    async fn a_following_handle_and_one_bound_to_the_file_it_reads_share_one_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let tokens = mixdog_rt::testing::tokens();
        let io = CredentialIo { read: tokens.interactive_io, write: tokens.durability_io };
        let account = dir.path().join("provider-accounts").join("x-oauth").join("selected.json");
        let selected = account.clone();
        let following = CredentialFile::new(dir.path().join("x-oauth.json"), io).following(std::sync::Arc::new(move || {
            let selected = selected.clone();
            Box::pin(async move { selected })
        }));
        let bound = CredentialFile::new(account, io);
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let mut first = std::pin::pin!(following.refresh_once("r", |_| async move {
            released.await.ok();
            1u32
        }));
        assert!(futures::poll!(first.as_mut()).is_pending(), "the following handle's refresh is under way");
        let mut second = std::pin::pin!(bound.refresh_once("r", |_| async { 2u32 }));
        assert!(futures::poll!(second.as_mut()).is_pending());
        release.send(()).ok();
        assert_eq!((first.await, second.await), (Ok(1), Ok(1)), "the bound handle got the running refresh's result, not one of its own");
    }

    /// The refresh is handed the account's file the handle read when it started: the selection moving to another
    /// account meanwhile does not make it read that account's file.
    #[tokio::test]
    async fn a_refresh_reads_the_file_selected_when_it_started() {
        let dir = tempfile::tempdir().unwrap();
        let tokens = mixdog_rt::testing::tokens();
        let io = CredentialIo { read: tokens.interactive_io, write: tokens.durability_io };
        let (first, second) = (dir.path().join("first.json"), dir.path().join("second.json"));
        fs::write(&first, r#"{"account":"first"}"#).unwrap();
        fs::write(&second, r#"{"account":"second"}"#).unwrap();
        let moved = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let selection = moved.clone();
        let following = CredentialFile::new(dir.path().join("x-oauth.json"), io).following(std::sync::Arc::new(move || {
            let path = if selection.load(std::sync::atomic::Ordering::SeqCst) { second.clone() } else { first.clone() };
            Box::pin(async move { path })
        }));
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let mut refresh = std::pin::pin!(following.refresh_once("r", |file| async move {
            released.await.ok();
            file.load_document().await
        }));
        assert!(futures::poll!(refresh.as_mut()).is_pending(), "the refresh is under way");
        moved.store(true, std::sync::atomic::Ordering::SeqCst);
        release.send(()).ok();
        let Ok(Probe::Present(read)) = refresh.await else { panic!("the refresh read a document") };
        assert_eq!(read["account"], "first");
    }

    /// A refresh writes one spelling of a field: the other, imported one does not stay beside it.
    #[tokio::test]
    async fn a_merged_write_leaves_one_spelling_of_the_expiry() {
        mixdog_rt::testing::tokens();
        let dir = tempfile::tempdir().unwrap();
        let f = file(&dir);
        fs::write(f.path(), r#"{"access":"old","refresh":"r1","expiresAt":1,"future":true}"#).unwrap();
        let mut update = Map::new();
        update.insert("expires_at".into(), 5_000_000_000_000_u64.into());
        assert!(f.replace_if_without(|_| true, update, &["expiresAt"]).await.unwrap());
        let Probe::Present(doc) = f.load_document().await else { panic!("present") };
        assert!(doc.get("expiresAt").is_none(), "{doc:?}");
        assert_eq!(doc["expires_at"], 5_000_000_000_000_u64);
        assert_eq!(doc["future"], true, "unknown fields stay");
    }
}
