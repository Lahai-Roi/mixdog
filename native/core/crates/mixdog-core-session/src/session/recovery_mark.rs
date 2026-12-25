//! The mark of a conversation whose unfinished turns an open recovers. It is on disk before a draft of theirs is read, or the open
//! is to be asked again, and goes once the recovery ended, however it ended: only a core that died in between leaves it. A panic
//! there would otherwise end the core on every open of the conversation (`panic = "abort"`).

use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::Once;
use std::sync::PoisonError;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering::Relaxed;

use mixdog_core_api::CoreError;
use mixdog_core_base::support::on_lane_wait;
use mixdog_rt::CancellationToken;
use mixdog_rt::InLane;
use mixdog_rt::InteractiveIo;
use mixdog_rt::LaneToken;
use mixdog_rt::TaskClass;
use mixdog_store::fsio::Access;
use mixdog_store::fsio::IoError;
use mixdog_store::fsio::publish_file_with;
use mixdog_store::offload_sources;
use serde_json::Value;
use serde_json::json;

use super::seams::Unfinished;

/// The starts of the core in a row that died in the recovery of the same turns, the last one by a panic, after which it is left
/// out. The panic says so itself, but not in which of several recoveries under way it was: a second one, of a recovery that
/// runs alone, does.
const PANICKED: u64 = 2;
/// The same for deaths that said nothing. A power cut and an ended process are such, and the draft outlives two of them in a row;
/// so are a stack overflow and whatever else ends the core without a panic.
const SILENT: u64 = 3;

const MARK: &str = "mark.json";

/// What concerns the recovery of `session`: its mark, and the drafts an open that left it out kept for a repair.
pub(super) fn dir(data: &Path, session: &str) -> PathBuf {
    data.join("session-recovery").join(offload_sources::safe_segment(session))
}

/// What an open does about the turns a session left unfinished.
pub(crate) enum Recovery {
    /// It recovers them, marked while it does.
    Run { _mark: Option<RecoveryMark> },
    /// It ends them without reading what they left. Their mark goes once their ends are stored: an open before that leaves them
    /// out as well.
    LeftOut(MarkFile),
}

impl Default for Recovery {
    fn default() -> Self {
        Self::Run { _mark: None }
    }
}

/// The mark of one session on disk.
pub(crate) struct MarkFile {
    path: PathBuf,
    io: InteractiveIo,
}

impl MarkFile {
    /// The mark goes, unless a later open of the session marked it again.
    pub(crate) fn clear(&self) {
        fn job(path: PathBuf) -> impl FnOnce(&InLane<InteractiveIo>) + Send {
            move |_: &InLane<InteractiveIo>| remove(&path)
        }
        if self.io.submit(&CancellationToken::new(), job(self.path.clone())).is_err() {
            let (io, waiting) = (self.io, job(self.path.clone()));
            drop(mixdog_rt::spawn("recovery-mark", TaskClass::Work, async move {
                let _ = on_lane_wait(io, &CancellationToken::new(), waiting).await;
            }));
        }
    }

    /// Writes `mark` and answers the recovery it stands for (an io-lane job).
    fn set(self, mark: Value) -> Result<RecoveryMark, IoError> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let _files = lock(&FILES);
        let id = NEXT.fetch_add(1, Relaxed);
        lock(&UNDER_WAY).push(UnderWay { id, path: self.path.clone(), mark: mark.clone() });
        let written = write(&self.path, &mark);
        let mut under_way = RecoveryMark { id, file: Some(self), _alone: None };
        written.inspect_err(|_| under_way.file = None)?;
        Ok(under_way)
    }
}

/// A recovery under way.
pub(crate) struct RecoveryMark {
    id: u64,
    /// The mark this recovery wrote; none when it could not be written, and what stood there still counts.
    file: Option<MarkFile>,
    _alone: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for RecoveryMark {
    fn drop(&mut self) {
        lock(&UNDER_WAY).retain(|under_way| under_way.id != self.id);
        if let Some(file) = &self.file {
            file.clear();
        }
    }
}

struct UnderWay {
    id: u64,
    path: PathBuf,
    mark: Value,
}

/// The recoveries under way, and what the mark of each says.
static UNDER_WAY: Mutex<Vec<UnderWay>> = Mutex::new(Vec::new());

/// Held while a mark is written or removed: the removal an ended recovery asked for may run beside the next open of its session,
/// and takes no mark of that one.
static FILES: Mutex<()> = Mutex::new(());

/// The recoveries an earlier start died in run one at a time: of several conversations opened together, only the one that ends the
/// core is found marked again.
static ALONE: LazyLock<Arc<tokio::sync::Mutex<()>>> = LazyLock::new(Arc::default);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Marks the recovery of `unfinished`, or says that it is left out. A mark that cannot be read or written now fails the open, which
/// is to be asked again: a recovery that ends the core unmarked would end it on every open.
pub(super) async fn begin(io: InteractiveIo, unfinished: &Unfinished) -> Result<Recovery, CoreError> {
    let (file, token) = (MarkFile { path: unfinished.dir.join(MARK), io }, CancellationToken::new());
    let failed = |error: &dyn std::fmt::Display| CoreError::Internal { incident_id: format!("recovery-mark: {error}").into() };
    let (path, runs) = (file.path.clone(), json!(unfinished.runs));
    let left = on_lane_wait(io, &token, move |_| read(&path)).await?.map_err(|error| failed(&error))?;
    let left = left.filter(|mark| mark["runs"] == runs).unwrap_or_default();
    let (boot, starts) = (offload_sources::boot(), left["starts"].as_u64().unwrap_or(0));
    // A mark of this process is of an earlier open of its own, which did not end the core.
    let counted = starts > 0 && left["boot"] == boot;
    if !counted && starts >= if left["panicked"] == true { PANICKED } else { SILENT } {
        return Ok(Recovery::LeftOut(file));
    }
    let starts = if counted { starts } else { starts + 1 };
    let alone = if starts > 1 { Some(ALONE.clone().lock_owned().await) } else { None };
    let mark = json!({ "boot": boot, "starts": starts, "runs": unfinished.runs });
    say_panics();
    let mut under_way = on_lane_wait(io, &token, move |_| file.set(mark)).await?.map_err(|error| failed(&error))?;
    under_way._alone = alone;
    Ok(Recovery::Run { _mark: Some(under_way) })
}

/// From now on a panic, on any thread, is written into the mark of every recovery under way before the hooks installed earlier
/// see it and the process aborts.
fn say_panics() {
    static HOOK: Once = Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            for UnderWay { path, mark, .. } in UNDER_WAY.try_lock().iter().flat_map(|under_way| under_way.iter()) {
                let mut mark = mark.clone();
                mark["panicked"] = json!(true);
                let _ = write(path, &mark);
            }
            previous(info);
        }));
    });
}

fn write(path: &Path, mark: &Value) -> Result<(), IoError> {
    publish_file_with(path, mark.to_string().as_bytes(), Access::Inherit)
}

/// The mark at `path`; `None` when there is none, or what is there is no mark.
#[allow(clippy::disallowed_methods, reason = "runs inside an interactive-io lane job")]
fn read(path: &Path) -> std::io::Result<Option<Value>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// The mark at `path` goes unless a recovery under way stands under it, and its folder when nothing was set aside in it.
#[allow(clippy::disallowed_methods, reason = "runs inside an interactive-io lane job")]
fn remove(path: &Path) {
    let _files = lock(&FILES);
    let marked_again = lock(&UNDER_WAY).iter().any(|under_way| under_way.path == path);
    if marked_again || std::fs::remove_file(path).is_err() {
        return;
    }
    if let Some(dir) = path.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_methods, reason = "the test looks at a file of its own temporary folder")]
    use super::*;

    /// An open retried at once: the removal the failed one asked for runs after the retry marked its own recovery, and leaves that
    /// mark; the retry's end takes it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_end_of_an_earlier_open_leaves_the_mark_of_the_next_one() {
        let data = tempfile::tempdir().expect("a data folder");
        let io = mixdog_rt::testing::tokens().interactive_io;
        let unfinished = Unfinished { dir: dir(data.path(), "sess_retried"), runs: vec!["turn".to_owned()] };
        let mark = unfinished.dir.join(MARK);
        let failed = begin(io, &unfinished).await.expect("marked");
        let retried = begin(io, &unfinished).await.expect("marked again");
        drop(failed);
        let late = mark.clone();
        on_lane_wait(io, &CancellationToken::new(), move |_| remove(&late)).await.expect("the removal ran");
        assert!(mark.exists(), "the recovery under way lost its mark");
        drop(retried);
        let gone = async {
            while mark.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        };
        crate::session::testing::awaiting(|| "the mark of the ended recovery to go".to_owned(), gone).await;
    }
}
