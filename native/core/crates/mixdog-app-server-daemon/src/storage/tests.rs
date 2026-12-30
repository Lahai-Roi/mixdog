#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "tests lay out and read their folders on the test thread")]

use std::collections::VecDeque;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering::SeqCst;

use async_trait::async_trait;
use mixdog_ai::providers::antigravity_cli::SessionFiles;
use mixdog_core_api::domain::mock::MockOwnership;
use mixdog_rt::testing::tokens;
use mixdog_scm::error::ScmFailure;
use mixdog_services::media::MediaStore;
use mixdog_store::blobs::BlobStore;
use mixdog_store::blobs::digest_of;
use mixdog_store::blobs::hex;
use serde_json::Value;
use serde_json::json;
use tokio::sync::oneshot;

use super::*;
use crate::storage::keepers;
use crate::temp_sweep::Standing;
use crate::temp_sweep::TempSessions;
use crate::temp_sweep::TempSweeper;
use crate::temp_sweep::UnusedTemp;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap()
}

type Then = Box<dyn FnOnce(&World) + Send>;

/// The conversations of a made-up data folder; a delete removes what the real one does.
#[derive(Default)]
struct World {
    data: PathBuf,
    sessions: Mutex<Vec<Session>>,
    /// Sessions the process has that are not stored yet.
    unsaved: Mutex<Vec<String>>,
    in_use: Mutex<HashSet<String>>,
    unread: Mutex<HashSet<String>>,
    /// Sessions whose stored record cannot be read.
    unreadable: Mutex<HashSet<String>>,
    sessions_calls: AtomicUsize,
    sessions_calls_at_delete: Mutex<Vec<usize>>,
    /// What happens right after the next questions which conversations there are were answered, one for each.
    once_listed: Mutex<VecDeque<Then>>,
    /// The next delete tells that it is there and waits.
    held: Mutex<Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>>,
    /// The next question which conversations there are tells that it is there and gets no answer.
    unanswered: Mutex<Option<oneshot::Sender<()>>>,
    deleted: Mutex<Vec<String>>,
    worktrees: Mutex<Vec<Value>>,
    /// Each worktree deleted, with the stamp of the work that was agreed to.
    lost: Mutex<Vec<(String, Option<String>)>>,
    not_ready: AtomicBool,
    /// Another core owns the data folder.
    fenced: AtomicBool,
}

impl House {
    fn choose(self: &Arc<Self>, ids: Vec<String>, kind: Option<StorageKind>, confirmed: Vec<StorageLoss>) -> Result<StorageCleanStarted, CoreError> {
        self.clean(uuid::Uuid::new_v4().to_string(), ids, kind, confirmed)
    }
}

/// The person agreed to lose `item` with what the question told him.
fn agreed(item: &StorageItem) -> StorageLoss {
    let some = |count: Option<u32>| count.filter(|count| *count > 0);
    StorageLoss {
        id: item.id.clone(),
        uncommitted: some(item.detail.uncommitted),
        unmerged: some(item.detail.unmerged),
        stamp: Some(contents_of(&item.name)),
        ..StorageLoss::default()
    }
}

/// What stands for the work in worktree `id` once it is looked into.
fn contents_of(id: &str) -> String {
    format!("contents of {id}")
}

struct Watch;

impl UnusedTemp for Watch {
    fn while_unused(&self, work: &mut dyn FnMut()) -> bool {
        work();
        true
    }
}

#[async_trait]
impl TempSessions for World {
    async fn known_ids(&self) -> Result<Vec<String>, String> {
        Ok(lock(&self.sessions).iter().map(|session| session.id.clone()).chain(lock(&self.unsaved).clone()).collect())
    }
    async fn standing(&self, id: &str) -> Result<Standing, String> {
        if lock(&self.unreadable).contains(id) {
            return Err("its record was not read".into());
        }
        if lock(&self.unread).contains(id) {
            return Ok(Standing::Agent { heard: false });
        }
        Ok(Standing::Conversation)
    }
    async fn in_use(&self, id: &str) -> bool {
        lock(&self.in_use).contains(id)
    }
    fn watch(&self, _: &str) -> Arc<dyn UnusedTemp> {
        Arc::new(Watch)
    }
    async fn prune_results(&self, _: &str, _: bool, candidates: Vec<PathBuf>, _: &CancellationToken) -> bool {
        candidates.iter().for_each(|path| std::fs::remove_file(path).unwrap());
        true
    }
}

#[async_trait]
impl Conversations for World {
    fn is_ready(&self) -> bool {
        !self.not_ready.load(SeqCst)
    }
    fn owns(&self) -> bool {
        !self.fenced.load(SeqCst)
    }
    async fn at_work(&self) -> Vec<String> {
        lock(&self.in_use).iter().cloned().collect()
    }
    async fn sessions(&self) -> Result<Vec<Session>, String> {
        self.sessions_calls.fetch_add(1, SeqCst);
        let unanswered = lock(&self.unanswered).take();
        if let Some(arrived) = unanswered {
            arrived.send(()).unwrap();
            std::future::pending::<()>().await;
        }
        let sessions = lock(&self.sessions).clone();
        let then = lock(&self.once_listed).pop_front();
        if let Some(then) = then {
            then(self);
        }
        Ok(sessions)
    }
    fn held(&self) -> Vec<String> {
        lock(&self.unsaved).clone()
    }
    async fn in_use(&self, id: &str) -> bool {
        lock(&self.in_use).contains(id)
    }
    async fn is_unread(&self, id: &str) -> Result<bool, String> {
        Ok(matches!(self.standing(id).await?, Standing::Agent { heard: false }))
    }
    async fn delete(&self, id: &str, activity: i64, _: &CancellationToken) -> Result<bool, String> {
        lock(&self.sessions_calls_at_delete).push(self.sessions_calls.load(SeqCst));
        let held = lock(&self.held).take();
        if let Some((arrived, go)) = held {
            arrived.send(()).unwrap();
            go.await.unwrap();
        }
        let mut sessions = lock(&self.sessions);
        let Some(at) = sessions.iter().position(|session| session.id == id && session.activity == activity) else { return Ok(false) };
        sessions.remove(at);
        drop(sessions);
        std::fs::remove_dir_all(self.data.join("sessions").join(id)).map_err(|error| error.to_string())?;
        lock(&self.deleted).push(id.to_owned());
        Ok(true)
    }
    async fn prune_results(&self, own: &str, candidates: Vec<PathBuf>, cancel: &CancellationToken) -> bool {
        TempSessions::prune_results(self, own, false, candidates, cancel).await
    }
    async fn collect(&self, blobs: Vec<String>, cancel: &CancellationToken) -> Option<u64> {
        let (data, chosen, stop) = (self.data.clone(), blobs.into_iter().collect(), cancel.clone());
        let collect = move |lane: &mixdog_rt::InLane<MaintenanceIo>| {
            mixdog_store::blob_gc::collect_chosen_blobs(lane, &data, &MockOwnership::default(), &chosen, &stop).unwrap()
        };
        Some(on_lane(tokens().maintenance_io, cancel, collect).await?.freed_bytes)
    }
}

#[async_trait]
impl keepers::Checkouts for World {
    async fn inspected(&self, _: &CancellationToken) -> Result<Vec<Value>, ScmFailure> {
        Ok(lock(&self.worktrees).clone())
    }
    async fn inspected_one(&self, id: &str, chosen: bool, _: &CancellationToken) -> Result<Option<Value>, ScmFailure> {
        let mut row = lock(&self.worktrees).iter().find(|row| row["id"] == id).cloned();
        if let Some(row) = row.as_mut().filter(|_| chosen) {
            row["work"] = json!(contents_of(id));
        }
        Ok(row)
    }
    async fn delete(&self, id: &str, agreed: Option<String>, _: &Ours, _: &CancellationToken) -> Result<Option<String>, ScmFailure> {
        let mut rows = lock(&self.worktrees);
        let at = rows.iter().position(|row| row["id"] == id).unwrap();
        std::fs::remove_dir_all(rows.remove(at)["path"].as_str().unwrap()).unwrap();
        lock(&self.lost).push((id.to_owned(), agreed));
        Ok(None)
    }
}

struct Rig {
    _dir: tempfile::TempDir,
    data: PathBuf,
    world: Arc<World>,
    media: Arc<MediaStore>,
    news: Arc<Mutex<Vec<StorageCleanRun>>>,
}

fn write(path: &Path, bytes: usize) -> PathBuf {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, vec![b'x'; bytes]).unwrap();
    path.to_path_buf()
}

/// A directory link: a junction on Windows, which needs no privilege, a symlink elsewhere.
fn link_dir(target: &Path, link: &Path) {
    #[cfg(windows)]
    {
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
        assert!(made.status.success(), "mklink: {made:?}");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

async fn until(what: &str, done: impl Fn() -> bool) {
    let wait = async {
        while !done() {
            mixdog_rt::time::sleep(Duration::from_millis(5)).await;
        }
    };
    mixdog_rt::time::timeout(Duration::from_secs(30), wait).await.unwrap_or_else(|_| panic!("not reached: {what}"));
}

impl Rig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let world = Arc::new(World { data: data.clone(), ..World::default() });
        let media = Arc::new(MediaStore::new(&data, tokens().durability_io));
        Self { _dir: dir, data, world, media, news: Arc::default() }
    }

    /// Stores conversation `id` whose log names a blob of its own for each of `tags`.
    fn conversation(&self, id: &str, tags: &[&str]) {
        self.started(id, json!({ "title": id }), tags);
    }

    /// [`Self::conversation`] begun with `header`.
    fn started(&self, id: &str, header: Value, tags: &[&str]) {
        let log_id = "4f1c2a9e0b7d3c5a6e8f9012";
        let mut records = vec![json!({ "k": "session", "v": 2, "id": id, "log_id": log_id, "header": { "inline": header } })];
        records.extend(tags.iter().map(|tag| json!({ "k": "meta", "change": { "inline": { "set": { "k": big(tag) }, "unset": [] } } })));
        let (blobs, mut log) = (BlobStore::new(&self.data), Vec::new());
        for (ordinal, record) in records.into_iter().enumerate() {
            let encoded = mixdog_store::encode::encode_record(serde_json::from_value(record).unwrap()).unwrap();
            for blob in encoded.blobs() {
                let path = blobs.path(&digest_of(&blob.bytes));
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, &blob.bytes).unwrap();
            }
            mixdog_store::framing::encode_into(&mut log, ordinal as u64, encoded.payload());
        }
        let folder = self.data.join("sessions").join(id);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join(mixdog_store::log::log_name(0)), log).unwrap();
        let session = Session { id: id.into(), title: format!("About {id}"), activity: 1000, ..Session::default() };
        lock(&self.world.sessions).push(session);
    }

    /// Stores conversation `id` with a log of `records`, each with its ordinal. It is listed when it has a title.
    fn log(&self, id: &str, title: Option<&str>, records: &[(u64, String)]) -> PathBuf {
        let text: String = records.iter().map(|(ordinal, record)| format!("{ordinal:016x} 00000000 00000000 00000000 {record}\n")).collect();
        let log = self.data.join("sessions").join(id).join(mixdog_store::log::log_name(0));
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        std::fs::write(&log, text).unwrap();
        if let Some(title) = title {
            lock(&self.world.sessions).push(Session { id: id.into(), title: title.into(), activity: 1000, ..Session::default() });
        }
        log
    }

    /// Attaches a file `name` of `bytes`: its blob and the copy under its name, and what a message that has it says.
    fn attachment(&self, name: &str, bytes: usize) -> (PathBuf, String) {
        let (blobs, content) = (BlobStore::new(&self.data), format!("{name}{}", "x".repeat(bytes)));
        let digest = digest_of(content.as_bytes());
        let copy = blobs.copies_dir().join(hex(&digest)).join(name);
        for path in [&blobs.path(&digest), &copy] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, &content).unwrap();
        }
        (copy, format!(r#"{{"k":"item","body":{{"inline":{{"attachmentRef":"{}"}}}}}}"#, hex(&digest)))
    }

    /// The conversation `agy` keeps under `n`, unchanged for two hours, and the checkpoint of `session` that goes on with it.
    fn agent_work(&self, n: usize, session: Option<&str>) -> [PathBuf; 2] {
        let (account, id) = (self.data.join("acp-agents/runtime/acct"), format!("0a1b2c3d-0000-4000-8000-{n:012}"));
        let database = write(&account.join("antigravity-cli/conversations").join(format!("{id}.db")), 5000);
        let checkpoint = write(&account.join("mixdog-sessions").join(format!("{n}.json")), 0);
        match session {
            Some(session) => std::fs::write(&checkpoint, json!({ "conversation_id": id, "session": session }).to_string()).unwrap(),
            None => std::fs::remove_file(&checkpoint).unwrap(),
        }
        let then = std::time::SystemTime::now() - Duration::from_secs(2 * 60 * 60);
        for path in [&database, &checkpoint].into_iter().filter(|path| path.exists()) {
            std::fs::File::options().write(true).open(path).unwrap().set_modified(then).unwrap();
        }
        [database, checkpoint]
    }

    /// Leaves the record of a run the app ended in.
    fn record<const N: usize>(&self, lines: [Line; N]) {
        let text: Vec<u8> = lines.iter().flat_map(|line| line.text().unwrap()).collect();
        std::fs::write(self.data.join("storage").join("clean.journal"), text).unwrap();
    }

    fn blobs(&self) -> usize {
        let folders = std::fs::read_dir(BlobStore::new(&self.data).root()).unwrap();
        folders.map(|folder| std::fs::read_dir(folder.unwrap().path()).unwrap().count()).sum()
    }

    fn picture(&self, prompt: &str, bytes: usize) -> PathBuf {
        let asset = self.media.save_asset("image", "gemini", "m/1", prompt, json!({}), "image/png", &vec![b'p'; bytes], Default::default()).unwrap();
        self.media.asset_path(asset["id"].as_str().unwrap()).unwrap().unwrap()
    }

    /// The page as a start of the app opens it.
    async fn open(&self) -> Arc<House> {
        let (lane, world, news) = (tokens().maintenance_io, self.world.clone(), self.news.clone());
        let migrated = Arc::new(AtomicBool::new(true));
        let temps = Arc::new(TempSweeper::new(&self.data, lane, Arc::new(MockOwnership::default()), migrated, world.clone()));
        let mut keepers: Vec<Arc<dyn Keeper>> = vec![
            Arc::new(ConversationKeeper { data: self.data.clone(), lane, sessions: world.clone() }),
            Arc::new(keepers::Media(self.media.clone())),
            Arc::new(keepers::Attachments { blobs: BlobStore::new(&self.data), lane, busy: world.clone() }),
            Arc::new(keepers::AgentWork { files: SessionFiles::new(&self.data, lane) }),
            Arc::new(keepers::Temporary(temps)),
            Arc::new(keepers::Worktrees(world.clone())),
        ];
        let others = keepers.iter().flat_map(|keeper| keeper.roots().iter().copied()).collect();
        keepers.push(Arc::new(keepers::Rest { data: self.data.clone(), lane, others }));
        let announce = Arc::new(move |told| {
            if let News::Clean(run) = told {
                lock(&news).push(run);
            }
        });
        House::open(Parts {
            data: self.data.clone(),
            lane,
            keepers,
            conversations: world,
            announce,
            work: Work::new(&CancellationToken::new()),
            reserve: Arc::new(Reserve::new(&self.data)),
        })
        .await
    }

    async fn measured(&self) -> Arc<House> {
        let house = self.open().await;
        measure(&house).await;
        house
    }
}

fn big(tag: &str) -> String {
    format!("{tag} {}", "x".repeat(mixdog_protocol::INLINE_MAX + 128))
}

/// Measures anew.
async fn survey(house: &Arc<House>) {
    // One at work, begun as a run ended, may have looked before what the test did since.
    until("the measurement before", || house.lock().survey.is_none()).await;
    house.lock().surveyed = None;
    house.refresh();
    until("measured", || house.lock().surveyed.is_some()).await;
}

async fn measure(house: &Arc<House>) {
    survey(house).await;
    assert!(!house.summary().measuring, "{:?}", house.summary());
}

/// Everybody is refused `rights` on a file or folder until this goes.
#[cfg(windows)]
struct Denied(PathBuf);

#[cfg(windows)]
impl Denied {
    fn new(path: &Path, rights: &str) -> Self {
        let done = std::process::Command::new("icacls").arg(path).args(["/deny", &format!("*S-1-1-0:({rights})")]).output().unwrap();
        assert!(done.status.success(), "{done:?}");
        Self(path.to_path_buf())
    }
}

#[cfg(windows)]
impl Drop for Denied {
    fn drop(&mut self) {
        let _ = std::process::Command::new("icacls").arg(&self.0).args(["/remove:d", "*S-1-1-0"]).output();
    }
}

async fn listed(house: &House, kind: StorageKind) -> Vec<StorageItem> {
    house.items(&StorageItemsQuery { kind: Some(kind), ..StorageItemsQuery::default() }).await.unwrap().items
}

/// What all of `kind` takes.
fn bytes_of(house: &House, kind: StorageKind) -> u64 {
    house.summary().kinds.iter().find(|usage| usage.kind == kind).unwrap().bytes
}

async fn ended(house: &House) -> StorageCleanRun {
    until("the run ended", || !house.lock().working).await;
    let run = house.summary().clean.unwrap();
    assert!(run.finished_at.is_some() && run.current.is_none(), "{run:?}");
    run
}

async fn cleaned<'a>(house: &Arc<House>, items: impl IntoIterator<Item = &'a StorageItem>) -> StorageCleanRun {
    assert!(house.choose(items.into_iter().map(|item| item.id.clone()).collect(), None, Vec::new()).unwrap().started);
    ended(house).await
}

fn reasons(run: &StorageCleanRun) -> Vec<(&str, StorageRefusal)> {
    run.failures.iter().map(|failure| (failure.name.as_str(), failure.reason)).collect()
}

fn named<'a>(items: &'a [StorageItem], name: &str) -> &'a StorageItem {
    items.iter().find(|item| item.name == name).unwrap_or_else(|| panic!("{name}: {items:?}"))
}

/// A conversation's size leaves out the blob another one holds, and its deletion leaves that blob: what it freed is what went.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_blob_is_not_promised_and_stays() {
    let rig = Rig::new();
    rig.conversation("sess_a", &["own", "shared"]);
    rig.conversation("sess_b", &["shared"]);
    assert_eq!(rig.blobs(), 2);
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Conversations).await;
    let (a, b) = (named(&items, "About sess_a"), named(&items, "About sess_b"));
    let blob = big("own").len() as u64;
    assert!(a.bytes >= blob && a.bytes < 2 * blob && b.bytes < blob, "{items:?}");
    assert!(!a.safe && !b.safe, "a conversation is only ever chosen by hand");

    let run = cleaned(&house, [a]).await;
    assert_eq!((run.state, run.done, reasons(&run)), (StorageCleanState::Completed, 1, Vec::new()));
    assert!(run.freed_bytes >= blob && run.freed_bytes <= a.bytes, "{run:?} of {a:?}");
    assert!(!rig.data.join("sessions/sess_a").exists() && rig.data.join("sessions/sess_b").exists());
    assert_eq!(rig.blobs(), 1);

    measure(&house).await;
    let items = listed(&house, StorageKind::Conversations).await;
    assert!(named(&items, "About sess_b").bytes >= blob, "alone with it now");
    cleaned(&house, [named(&items, "About sess_b")]).await;
    assert_eq!(rig.blobs(), 0);
}

/// The header a conversation starts with lies out of line where it is large: it is counted, and goes with the conversation.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_a_deletion_is_told_to_free_is_what_it_frees() {
    let rig = Rig::new();
    rig.started("sess_a", json!({ "title": "About sess_a", "tools": big("catalog") }), &["own"]);
    assert_eq!(rig.blobs(), 2);
    let house = rig.measured().await;
    let item = listed(&house, StorageKind::Conversations).await.remove(0);
    let run = cleaned(&house, [&item]).await;
    assert_eq!((rig.blobs(), run.freed_bytes), (0, item.bytes));
}

/// Of three chosen conversations the one at work and the one used since it was listed stay and are named; the third goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_conversation_at_work_or_just_reopened_stays() {
    let rig = Rig::new();
    for id in ["sess_works", "sess_reopened", "sess_done"] {
        rig.conversation(id, &[]);
    }
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Conversations).await;
    lock(&rig.world.in_use).insert("sess_works".into());
    lock(&rig.world.sessions).iter_mut().find(|session| session.id == "sess_reopened").unwrap().activity = 2000;
    assert_eq!(named(&listed(&house, StorageKind::Conversations).await, "About sess_works").in_use, Some(StorageRefusal::Running), "told of a listed page");

    let mut run = cleaned(&house, &items).await;
    run.failures.sort_by(|a, b| a.name.cmp(&b.name));
    assert_eq!(reasons(&run), [("About sess_reopened", StorageRefusal::Changed), ("About sess_works", StorageRefusal::Running)]);
    assert_eq!((run.state, run.done), (StorageCleanState::Completed, 3));
    assert_eq!(*lock(&rig.world.deleted), ["sess_done"]);
}

/// A file the system does not let go of is named, the run goes on past it, and its entry stays whole.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_cannot_be_deleted_is_named_and_the_rest_goes() {
    use std::os::windows::fs::OpenOptionsExt;
    let rig = Rig::new();
    let (held, free) = (rig.picture("held", 50_000), rig.picture("free", 10_000));
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Media).await;
    assert_eq!(items[0].name, "held", "largest first");
    let _open = std::fs::OpenOptions::new().read(true).share_mode(1).open(&held).unwrap();
    let run = cleaned(&house, &items).await;
    assert_eq!(reasons(&run), [("held", StorageRefusal::Locked)]);
    assert!(run.failures[0].message.is_some());
    assert_eq!((run.state, run.done, run.freed_bytes), (StorageCleanState::Completed, 2, items[1].bytes));
    assert!(held.exists() && !free.exists());
    assert_eq!(rig.media.list_assets(None, None, None, "").unwrap()["total"], 1);
}

/// Tool results that cannot be read are not told as none: their folder is not safe, and stays without being told as deleted.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_results_that_cannot_be_read_stay_and_are_told_so() {
    let rig = Rig::new();
    let result = write(&rig.data.join("tool-results/sess_gone/1.txt"), 100);
    let denied = Denied::new(result.parent().unwrap(), "RD");
    let house = rig.open().await;
    survey(&house).await;
    let items = listed(&house, StorageKind::Conversations).await;
    let run = cleaned(&house, &items).await;
    assert_eq!(run.failures.iter().map(|failure| failure.reason).collect::<Vec<_>>(), [StorageRefusal::Unknown]);
    assert_eq!((items[0].safe, items[0].in_use), (false, Some(StorageRefusal::Unknown)));

    // Not to be read any more once it was listed.
    drop(denied);
    measure(&house).await;
    let items = listed(&house, StorageKind::Conversations).await;
    assert!(items[0].safe);
    let denied = Denied::new(result.parent().unwrap(), "RD");
    assert_eq!(reasons(&cleaned(&house, &items).await), [("", StorageRefusal::Unknown)]);
    let root = Denied::new(&rig.data.join("tool-results"), "RD");
    drop(denied);
    assert_eq!(reasons(&cleaned(&house, &items).await), [("", StorageRefusal::Unknown)]);
    drop(root);
    assert!(result.exists());
}

/// A cancel lets the item at work end and leaves those after it; a second call meanwhile is told of the run and doubles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_is_cancelled_midway_and_never_doubled() {
    let rig = Rig::new();
    for id in ["sess_a", "sess_b", "sess_c"] {
        rig.conversation(id, &[]);
    }
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Conversations).await;
    let ids: Vec<String> = items.iter().map(|item| item.id.clone()).collect();
    let ((arrived, there), (go, wait)) = (oneshot::channel(), oneshot::channel());
    *lock(&rig.world.held) = Some((arrived, wait));
    let first = house.choose(ids[..2].to_vec(), Some(StorageKind::Conversations), Vec::new()).unwrap();
    assert!(first.started && first.run.total == 2 && first.left == 1, "{first:?}");
    there.await.unwrap();

    let second = house.choose(ids, None, Vec::new()).unwrap();
    assert!(!second.started);
    assert_eq!(second.run.kind, Some(StorageKind::Conversations), "every device tells the row it runs in");
    assert_eq!(second.run.run_id, first.run.run_id);
    assert!(!house.cancel("another"));
    assert!(house.cancel(&first.run.run_id));
    assert_eq!(house.summary().clean.unwrap().state, StorageCleanState::Stopping);
    go.send(()).unwrap();

    let run = ended(&house).await;
    assert_eq!((run.state, run.done, reasons(&run)), (StorageCleanState::Cancelled, 1, Vec::new()));
    assert_eq!(lock(&rig.world.deleted).len(), 1);
    assert_eq!(lock(&rig.world.sessions).len(), 2);
    until("the end was told", || lock(&rig.news).last().is_some_and(|told| told.state == StorageCleanState::Cancelled)).await;
    assert!(lock(&rig.news).windows(2).all(|two| two[0].seq < two[1].seq));
    assert!(!house.cancel(&run.run_id), "nothing is at work any more");
}

/// A run does not wait for the measurement it stops, nor a cancel for what the run reads before the first item goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reading_under_way_holds_up_neither_a_run_nor_its_cancel() {
    let rig = Rig::new();
    rig.conversation("sess_a", &[]);
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Conversations).await;
    let stuck = || {
        let (arrived, there) = oneshot::channel();
        *lock(&rig.world.unanswered) = Some(arrived);
        mixdog_rt::time::timeout(Duration::from_secs(30), there)
    };
    let there = stuck();
    house.lock().surveyed = None;
    house.refresh();
    there.await.unwrap().unwrap();

    let there = stuck();
    let run = house.choose(vec![items[0].id.clone()], None, Vec::new()).unwrap().run;
    there.await.expect("the run began").unwrap();
    assert!(house.cancel(&run.run_id));
    let run = ended(&house).await;
    assert_eq!((run.state, run.done), (StorageCleanState::Cancelled, 0));
    assert!(lock(&rig.world.deleted).is_empty());
    until("measured after all", || house.lock().surveyed.is_some()).await;
    assert_eq!(cleaned(&house, &items).await.state, StorageCleanState::Completed);
}

/// What a link in a scratch folder leads to is neither counted nor deleted, and a folder something was written to since it was
/// listed stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_link_is_not_followed_and_a_changed_folder_stays() {
    let rig = Rig::new();
    let scratch = |id: &str| mixdog_tools::exec::session_scratch_dir(&rig.data, id).unwrap();
    for id in ["sess_links", "sess_grows"] {
        rig.conversation(id, &[]);
        let temp = mixdog_tools::exec::CommandTemp::ensure(&mixdog_fsio::Unlaned, &scratch(id)).unwrap();
        write(&temp.dir().join("build"), 20_000);
    }
    let outside = write(&rig.data.parent().unwrap().join("outside").join("theirs.bin"), 900_000);
    let temp = |id: &str| mixdog_tools::exec::CommandTemp::of(&mixdog_fsio::Unlaned, &scratch(id)).unwrap().dir();
    link_dir(outside.parent().unwrap(), &temp("sess_links").join("linked"));

    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Temporary).await;
    assert!(items.iter().all(|item| (20_000..100_000).contains(&item.bytes)), "{items:?}");
    write(&temp("sess_grows").join("fresh"), 10);
    let run = cleaned(&house, &items).await;
    assert_eq!(reasons(&run), [("About sess_grows", StorageRefusal::Changed)]);
    assert!(outside.exists() && temp("sess_grows").join("build").exists() && !temp("sess_links").join("build").exists());
    assert_eq!(run.freed_bytes, named(&items, "About sess_links").bytes);
}

/// A session the process has is not stored until something is said in it: what is there for it is nobody else's to choose.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_a_session_not_stored_yet_holds_is_no_orphans() {
    let rig = Rig::new();
    write(&rig.data.join("tool-results/sess_new/1.txt"), 100);
    // An empty folder is nothing to choose either.
    std::fs::create_dir(rig.data.join("tool-results/sess_left")).unwrap();
    rig.agent_work(1, Some("sess_new"));
    let shown = async |house: &House| {
        let mut shown = Vec::new();
        for kind in [StorageKind::Conversations, StorageKind::AgentWork] {
            shown.extend(listed(house, kind).await.iter().map(|item| (kind, item.safe)));
        }
        shown
    };
    let house = rig.measured().await;
    assert_eq!(shown(&house).await, [(StorageKind::Conversations, true), (StorageKind::AgentWork, true)]);
    lock(&rig.world.unsaved).push("sess_new".into());
    measure(&house).await;
    assert_eq!(shown(&house).await, [(StorageKind::AgentWork, false)]);
}

/// The app ended in a run: the item that had begun goes at the next start, those after it stay, and the blobs a conversation
/// left are taken back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_the_app_ended_in_is_ended_by_the_next_start() {
    let rig = Rig::new();
    rig.conversation("sess_gone", &["left"]);
    let (begun, after) = (rig.picture("begun", 50_000), rig.picture("after", 10_000));
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Media).await;
    std::fs::remove_dir_all(rig.data.join("sessions/sess_gone")).unwrap();
    lock(&rig.world.sessions).clear();
    let blob = std::fs::read_dir(BlobStore::new(&rig.data).root()).unwrap().flat_map(|folder| std::fs::read_dir(folder.unwrap().path()).unwrap());
    let left = blob.map(|file| file.unwrap().file_name().into_string().unwrap()).collect();
    let chosen = items.iter().map(|item| {
        let subject = house.view().items.iter().find(|(found, _)| found.id == item.id).map(|(_, subject)| subject.clone());
        Chosen { id: item.id.clone(), subject, kind: Some(item.kind), name: item.name.clone(), loss: Loss::default() }
    });
    let chosen = chosen.collect();
    rig.record([Line::Run { run: "r1".into(), kind: Some(StorageKind::Media), at: 1, items: chosen, left: 0 }, Line::Blobs(left), Line::Begin(0)]);

    let next = rig.open().await;
    let run = ended(&next).await;
    assert_eq!((run.run_id.as_str(), run.kind, run.state), ("r1", Some(StorageKind::Media), StorageCleanState::Interrupted));
    assert_eq!((run.done, run.total, run.failed), (1, 2, 0));
    assert!(!begun.exists() && after.exists() && rig.blobs() == 0);
    assert!(run.freed_bytes >= 50_000 + big("left").len() as u64, "{run:?}");

    let again = rig.open().await;
    assert_eq!(again.summary().clean.map(|run| (run.state, run.done, run.freed_bytes)), Some((StorageCleanState::Interrupted, 1, run.freed_bytes)));
    assert!(!again.lock().working && after.exists(), "ended once");
}

/// On a full disk the reserve gives a deletion the room for what it writes first, whether its record finds none or there is less
/// than the reserve left; with room it stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_full_disk_gives_the_reserve_up_and_the_deletion_goes_on() {
    use mixdog_fsio::space::GIB;
    use mixdog_fsio::space::Space;
    use mixdog_fsio::space::testing::set_space;
    for (free, is_full, gives) in [(None, true, true), (Some(1024), false, true), (Some(GIB), false, false)] {
        let rig = Rig::new();
        set_space(&rig.data, None);
        Reserve::new(&rig.data).keep(&mixdog_fsio::Unlaned).unwrap();
        let picture = rig.picture("a red fox", 10_000);
        let house = rig.measured().await;
        let items = listed(&house, StorageKind::Media).await;
        set_space(&rig.data, free.map(|free| Space { free, total: 1000 * GIB }));
        if is_full {
            lock(&crate::storage::FULL).push(rig.data.clone());
        }
        let run = cleaned(&house, &items).await;
        assert_eq!((run.state, reasons(&run).len()), (StorageCleanState::Completed, 0), "{free:?}");
        assert!(!picture.exists() && rig.data.join(mixdog_store::reserve::RESERVE_FILE).exists() != gives, "{free:?}");
    }
}

/// Without its record nothing is deleted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_goes_when_the_record_cannot_be_written() {
    let rig = Rig::new();
    let picture = rig.picture("a red fox", 10_000);
    let house = rig.measured().await;
    let journal = rig.data.join("storage").join("clean.journal");
    if cfg!(windows) {
        // Refused at once; a folder in its place is taken for a file somebody holds, and tried again for seconds.
        std::fs::write(&journal, "").unwrap();
        mixdog_testkit::set_readonly(&journal, true);
    } else {
        std::fs::create_dir_all(journal.join("in the way")).unwrap();
    }
    let run = cleaned(&house, &listed(&house, StorageKind::Media).await).await;
    assert_eq!((run.state, run.done, run.freed_bytes), (StorageCleanState::Failed, 0, 0));
    assert!(picture.exists());
}

/// Only a merged, clean worktree nobody uses is safe; one that is not is refused by name until its loss is agreed to, and one in
/// use stays whatever is asked.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worktree_is_safe_only_merged_clean_and_unused() {
    let rig = Rig::new();
    let row = |id: &str, dirty: u32, unmerged: u32, live: bool| {
        let path = write(&rig.data.join("worktrees-v1/repo").join(id).join("file"), 20_000);
        json!({ "id": id, "branch": id, "path": path.parent().unwrap(), "projectPath": "/p", "state": "ready", "createdAt": 5,
            "removable": !live && dirty == 0 && unmerged == 0, "ownerLive": live, "dirty": dirty, "unmerged": unmerged, "ignored": 0 })
    };
    let mut dirty = row("dirty", 2, 0, false);
    dirty["files"] = json!(["a.txt"]);
    dirty["copies"] = json!([".env"]);
    *lock(&rig.world.worktrees) = vec![row("done", 0, 0, false), dirty, row("live", 0, 0, true)];
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Worktrees).await;
    assert_eq!(items.iter().filter(|item| item.safe).map(|item| item.name.as_str()).collect::<Vec<_>>(), ["done"]);
    assert_eq!(named(&items, "live").in_use, Some(StorageRefusal::Running));
    let safe = house.items(&StorageItemsQuery { safe: Some(true), ..StorageItemsQuery::default() }).await.unwrap();
    assert_eq!((safe.total, safe.items[0].name.as_str(), safe.total_bytes), (1, "done", house.summary().safe_bytes));

    let all: Vec<String> = items.iter().map(|item| item.id.clone()).collect();
    let dirty = StorageLoss { files: vec!["a.txt".into()], copies: vec![".env".into()], ..agreed(named(&items, "dirty")) };
    assert_eq!(house.preview(&all).await.unwrap().losses, [dirty], "of what can go, what is lost with it");
    let run = cleaned(&house, &items).await;
    assert_eq!(reasons(&run).into_iter().collect::<HashSet<_>>(), HashSet::from([("dirty", StorageRefusal::Uncommitted), ("live", StorageRefusal::Running)]));
    assert!(
        house
            .choose(
                ["dirty", "live"].map(|name| named(&items, name).id.clone()).to_vec(),
                None,
                ["dirty", "live"].map(|name| agreed(named(&items, name))).to_vec()
            )
            .unwrap()
            .started
    );
    assert_eq!(reasons(&ended(&house).await), [("live", StorageRefusal::Running)]);
    assert_eq!(lock(&rig.world.worktrees).len(), 1);
}

/// Only the worktree whose loss was agreed to goes with work in it, and only with what was told: the others of the run stay, one that
/// holds more than was told or as much of other work stays, as does one whose work was not looked into for the question, and so it is
/// for the run the next start ends.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_loss_agreed_to_is_that_worktrees_alone_and_no_more_than_was_told() {
    let rig = Rig::new();
    let row = |id: &str, dirty: u32, unmerged: u32| {
        let path = write(&rig.data.join("worktrees-v1/repo").join(id).join("file"), 20_000);
        json!({ "id": id, "branch": id, "path": path.parent().unwrap(), "state": "ready", "removable": true, "ownerLive": false,
            "dirty": dirty, "unmerged": unmerged, "ignored": 0, "stamp": format!("work of {id}") })
    };
    *lock(&rig.world.worktrees) = vec![row("edited", 2, 1), row("agreed", 2, 1), row("dirty", 1, 0), row("ahead", 0, 1), row("more", 3, 2), row("clean", 0, 0)];
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Worktrees).await;
    let own = &named(&items, "more").detail;
    assert_eq!((own.uncommitted, own.unmerged, own.merged), (Some(3), Some(2), Some(false)));
    let ids: Vec<String> = items.iter().map(|item| item.id.clone()).collect();
    let less = |uncommitted: u32, unmerged: u32| StorageLoss {
        id: named(&items, "more").id.clone(),
        uncommitted: Some(uncommitted),
        unmerged: Some(unmerged),
        stamp: Some(contents_of("more")),
        ..StorageLoss::default()
    };
    lock(&rig.world.worktrees)[0]["stamp"] = json!("other work");
    let told = house.preview(&ids).await.unwrap().losses;
    assert_eq!(
        told.iter().map(|loss| loss.id.as_str()).collect::<HashSet<_>>(),
        HashSet::from(["agreed", "dirty", "ahead", "more"].map(|name| named(&items, name).id.as_str()))
    );
    let unread = StorageLoss { stamp: None, ..agreed(named(&items, "dirty")) };
    house.choose(ids, None, vec![agreed(named(&items, "edited")), agreed(named(&items, "agreed")), unread, less(2, 2)]).unwrap();
    let run = ended(&house).await;
    let stayed = [
        ("edited", StorageRefusal::Changed),
        ("dirty", StorageRefusal::Uncommitted),
        ("ahead", StorageRefusal::Unmerged),
        ("more", StorageRefusal::Uncommitted),
    ];
    assert_eq!(reasons(&run).into_iter().collect::<HashSet<_>>(), HashSet::from(stayed));
    let lost: HashMap<String, Option<String>> = lock(&rig.world.lost).drain(..).collect();
    assert_eq!(lost, HashMap::from([("agreed".to_owned(), Some(contents_of("agreed"))), ("clean".to_owned(), None)]));
    house.choose(vec![named(&items, "more").id.clone()], None, vec![less(3, 1)]).unwrap();
    assert_eq!(reasons(&ended(&house).await), [("more", StorageRefusal::Unmerged)]);

    // Begun as the app ended, with the loss agreed to or without.
    for (loss, gone) in [(Loss::default(), false), (Loss { uncommitted: 3, unmerged: 2, stamp: Some(contents_of("more")) }, true)] {
        let item = Chosen { id: named(&items, "more").id.clone(), subject: Some("more".into()), kind: Some(StorageKind::Worktrees), name: "more".into(), loss };
        rig.record([Line::Run { run: "r1".into(), kind: None, at: 1, items: vec![item], left: 0 }, Line::Begin(0)]);
        let next = rig.open().await;
        ended(&next).await;
        assert_eq!(lock(&rig.world.worktrees).iter().all(|row| row["id"] != "more"), gone);
    }
}

/// Where an item lies is asked by every spelling of its path: one git tells in another way than the data folder is told leads
/// through no link either.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_item_spelled_another_way_goes_through_no_link() {
    let rig = Rig::new();
    let theirs = write(&rig.data.parent().unwrap().join("outside").join("one").join("theirs.txt"), 10);
    write(&rig.data.join("worktrees-v1/repo/two/file"), 10);
    link_dir(theirs.parent().unwrap().parent().unwrap(), &rig.data.join("worktrees-v1").join("linked"));
    // The verbatim form on Windows, through a link elsewhere.
    link_dir(&rig.data, &rig.data.parent().unwrap().join("placed"));
    let spelled = if cfg!(windows) { std::fs::canonicalize(&rig.data).unwrap() } else { rig.data.parent().unwrap().join("placed") };
    let row = |id: &str, folder: &str| {
        json!({ "id": id, "branch": id, "path": spelled.join("worktrees-v1").join(folder).join(id), "state": "ready", "removable": true,
            "ownerLive": false, "dirty": 0, "unmerged": 0, "ignored": 0 })
    };
    *lock(&rig.world.worktrees) = vec![row("one", "linked"), row("two", "repo")];
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Worktrees).await;
    let run = cleaned(&house, &items).await;
    assert_eq!(reasons(&run), [("one", StorageRefusal::Unknown)]);
    assert!(theirs.exists() && !rig.data.join("worktrees-v1/repo/two").exists());
}

/// An attachment's copies go and the attachment stays; the page follows its cursor through every item once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_attachments_copies_go_and_the_file_itself_stays() {
    let rig = Rig::new();
    let copies = ["one.pdf", "two.pdf", "three.pdf"].map(|name| rig.attachment(name, 9_000).0);
    let house = rig.measured().await;
    let (mut seen, mut cursor) = (Vec::new(), None);
    loop {
        let query = StorageItemsQuery { kind: Some(StorageKind::Attachments), limit: Some(2), cursor, ..StorageItemsQuery::default() };
        let page = house.items(&query).await.unwrap();
        assert_eq!(page.total, 3);
        seen.extend(page.items);
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen.iter().map(|item| item.name.as_str()).collect::<HashSet<_>>(), HashSet::from(["one.pdf", "two.pdf", "three.pdf"]));
    assert!(seen.len() == 3 && seen.iter().all(|item| !item.safe && item.detail.conversations == Some(0)));
    let run = cleaned(&house, [named(&seen, "one.pdf")]).await;
    assert!(run.failures.is_empty() && run.freed_bytes >= 9_000);
    assert_eq!(copies.each_ref().map(|copy| copy.exists()), [false, true, true]);
    assert_eq!(rig.blobs(), 3);

    // One somebody worked in is nowhere else, whether it shows by its size or only by what it says.
    std::fs::write(&copies[1], "edited").unwrap();
    let content = std::fs::read(&copies[2]).unwrap();
    std::fs::write(&copies[2], vec![b'y'; content.len()]).unwrap();
    measure(&house).await;
    let items = listed(&house, StorageKind::Attachments).await;
    assert_eq!((named(&items, "two.pdf").in_use, named(&items, "three.pdf").in_use), (Some(StorageRefusal::Kept), None));
    let run = cleaned(&house, &items).await;
    assert!(run.failures.len() == 2 && run.failures.iter().all(|failure| failure.reason == StorageRefusal::Kept), "{run:?}");
    assert!(copies[1].exists() && copies[2].exists());
}

/// A fork goes on with what its base had attached up to where it began, a deleted base's too: while the fork is at work the copies
/// stay, at the next start as well, and where a log cannot be read. A deleted conversation shows nothing itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_attachment_a_fork_at_work_goes_on_with_stays() {
    let rig = Rig::new();
    let session = |id: &str, base: &str| format!(r#"{{"k":"session","v":2,"id":"{id}","log_id":"L"{base},"header":{{"inline":{{}}}}}}"#);
    let (handed, said) = rig.attachment("handed.pdf", 9_000);
    let (later, said_later) = rig.attachment("later.pdf", 9_000);
    let deleted = r#"{"k":"meta","change":{"inline":{"set":{"deleted":true},"unset":[]}}}"#.to_owned();
    rig.log("sess_base", None, &[(0, session("sess_base", "")), (1, said), (2, said_later), (3, deleted)]);
    let base = r#","base":{"session":"sess_base","log_id":"L","end_ordinal_exclusive":2}"#;
    let log = rig.log("sess_fork", Some("About sess_fork"), &[(2, session("sess_fork", base))]);
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Attachments).await;
    let shown = |name: &str| named(&items, name).detail.conversations;
    assert_eq!((shown("handed.pdf"), shown("later.pdf")), (Some(1), Some(0)));
    let handed_item = named(&items, "handed.pdf");
    assert_eq!(house.preview(&items.iter().map(|item| item.id.clone()).collect::<Vec<_>>()).await.unwrap().conversations, Some(1));

    lock(&rig.world.in_use).insert("sess_fork".into());
    assert_eq!(reasons(&cleaned(&house, [handed_item]).await), [("handed.pdf", StorageRefusal::Running)]);

    // The app ended as the item had begun, and the turn goes on: nothing of the logs was read yet at this start.
    let item = Chosen {
        id: handed_item.id.clone(),
        subject: Some(handed.parent().unwrap().file_name().unwrap().to_string_lossy().into_owned()),
        kind: Some(StorageKind::Attachments),
        name: "handed.pdf".into(),
        loss: Loss::default(),
    };
    rig.record([Line::Run { run: "r1".into(), kind: None, at: 1, items: vec![item], left: 0 }, Line::Begin(0)]);
    std::fs::remove_file(rig.data.join("storage").join("refs.json")).unwrap();
    let next = rig.open().await;
    assert_eq!(reasons(&ended(&next).await), [("handed.pdf", StorageRefusal::Running)]);

    #[cfg(windows)]
    {
        use std::io::Write;
        use std::os::windows::fs::OpenOptionsExt;
        lock(&rig.world.in_use).clear();
        until("nobody reads it", || [&house, &next].iter().all(|house| house.lock().surveyed.is_some())).await;
        std::fs::OpenOptions::new().append(true).open(&log).unwrap().write_all(b"\n").unwrap();
        let _held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&log).unwrap();
        assert_eq!(reasons(&cleaned(&house, [handed_item]).await), [("handed.pdf", StorageRefusal::Unknown)]);
    }
    assert!(log.exists() && handed.exists() && later.exists());
}

/// Another core took the data folder over in the middle of a run: the item at work ends, and nothing after it goes or is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_goes_once_another_core_owns_the_data_folder() {
    let rig = Rig::new();
    rig.conversation("sess_a", &[]);
    let (picture, copy) = (rig.picture("a red fox", 10_000), rig.attachment("one.pdf", 9_000).0);
    let [work, _] = rig.agent_work(1, None);
    let house = rig.measured().await;
    let mut ids = Vec::new();
    for kind in [StorageKind::Conversations, StorageKind::Media, StorageKind::Attachments, StorageKind::AgentWork] {
        ids.extend(listed(&house, kind).await.into_iter().map(|item| item.id));
    }
    assert_eq!(ids.len(), 4);
    let ((arrived, there), (go, wait)) = (oneshot::channel(), oneshot::channel());
    *lock(&rig.world.held) = Some((arrived, wait));
    house.choose(ids, None, Vec::new()).unwrap();
    there.await.unwrap();
    rig.world.fenced.store(true, SeqCst);
    let kept = || ["clean.journal", "measured.json", "refs.json"].map(|name| std::fs::read(rig.data.join("storage").join(name)).unwrap());
    let before = kept();
    go.send(()).unwrap();
    let run = ended(&house).await;
    assert_eq!(run.state, StorageCleanState::Failed);
    assert!(picture.exists() && copy.exists() && work.exists());
    until("a new measurement ended", || house.lock().surveyed.is_some()).await;
    assert!(kept() == before, "the files are the other core's");
}

/// What a conversation goes on with is no more to choose, however long it rests; what nothing goes on with goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_agent_work_a_conversation_goes_on_with_stays() {
    let rig = Rig::new();
    rig.conversation("sess_idle", &[]);
    let (needed, orphan) = (rig.agent_work(1, Some("sess_idle")), rig.agent_work(2, None));
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::AgentWork).await;
    assert_eq!(items.len(), 2);
    let own = named(&items, "About sess_idle");
    assert_eq!((own.in_use, own.safe), (Some(StorageRefusal::Needed), false));
    let run = cleaned(&house, &items).await;
    assert_eq!(reasons(&run), [("About sess_idle", StorageRefusal::Needed)]);
    assert!(needed.iter().all(|path| path.exists()) && !orphan[0].exists());
}

/// A worktree the user keeps is not offered, and one kept after it was listed stays, its loss agreed to or not; a favorite's is only ever
/// chosen by hand, and a deletion that was decided is safe to go on with only while nothing came in.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worktree_the_user_keeps_is_neither_safe_nor_deleted() {
    let rig = Rig::new();
    let row = |id: &str, marks: Value| {
        let path = write(&rig.data.join("worktrees-v1/repo").join(id).join("file"), 20_000);
        let mut row = json!({ "id": id, "branch": id, "path": path.parent().unwrap(), "state": "ready", "removable": true, "ownerLive": false,
            "dirty": 0, "unmerged": 0, "ignored": 0, "pinned": false, "favorite": false, "decided": false });
        row.as_object_mut().unwrap().extend(marks.as_object().unwrap().clone());
        row
    };
    let half = |decided: bool| json!({ "state": "deleting", "dirty": null, "unmerged": null, "decided": decided });
    *lock(&rig.world.worktrees) = vec![
        row("free", json!({})),
        row("pinned", json!({ "pinned": true })),
        row("favorite", json!({ "favorite": true })),
        row("half", half(true)),
        row("worked", half(false)),
    ];
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Worktrees).await;
    assert_eq!(items.iter().filter(|item| item.safe).map(|item| item.name.as_str()).collect::<HashSet<_>>(), HashSet::from(["free", "half"]));
    let stays = |name: &str| named(&items, name).in_use;
    assert_eq!([stays("pinned"), stays("favorite"), stays("worked")], [Some(StorageRefusal::Kept), None, Some(StorageRefusal::Unknown)]);

    lock(&rig.world.worktrees)[0]["pinned"] = json!(true);
    let ids: Vec<String> = ["free", "pinned"].map(|name| named(&items, name).id.clone()).into();
    let both = ["free", "pinned"].map(|name| agreed(named(&items, name)));
    for confirmed in [Vec::new(), both.to_vec()] {
        house.choose(ids.clone(), None, confirmed).unwrap();
        assert_eq!(reasons(&ended(&house).await), [("free", StorageRefusal::Kept), ("pinned", StorageRefusal::Kept)]);
    }
    assert_eq!(lock(&rig.world.worktrees).len(), 5);
}

/// The answer of an operation that is asked for again has the one shape, one too long to keep too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repeated_operation_answers_as_the_first_did() {
    use mixdog_core_base::support::testing;
    let rig = Rig::new();
    let names: Vec<String> = (0..100).map(|n| format!("sess_{n:03}{}", "x".repeat(100))).collect();
    names.iter().for_each(|id| rig.conversation(id, &[]));
    let house = rig.measured().await;
    let ids: Vec<String> =
        names.iter().map(|id| named(&house.view().items.iter().map(|(item, _)| item.clone()).collect::<Vec<_>>(), &format!("About {id}")).id.clone()).collect();
    lock(&rig.world.in_use).extend(names[..99].iter().cloned());
    let ops = tempfile::tempdir().unwrap();
    let state = testing::op_state(ops.path());
    let service = super::super::service::StorageService::new(Arc::new(std::sync::OnceLock::from(house.clone())), testing::scopes_over(state, "storage").await);
    let ask = async |method: &'static str, params: Value, n: u64| {
        testing::value(&service, testing::request(method, testing::with_op(params, n), Some(n))).await.unwrap()
    };

    let ((arrived, there), (go, wait)) = (oneshot::channel(), oneshot::channel());
    *lock(&rig.world.held) = Some((arrived, wait));
    let first = ask("storage/cleanStorage", json!({ "input": { "ids": ids } }), 1).await;
    assert_eq!((&first["started"], &first["run"]["runId"]), (&json!(true), &json!(testing::op(1).as_str())));
    there.await.unwrap();
    until("the others were refused", || house.summary().clean.is_some_and(|run| run.failed == 99)).await;

    let clean = json!({ "input": { "ids": [ids[0]] } });
    let told = ask("storage/cleanStorage", clean.clone(), 2).await;
    assert!(told.to_string().len() > 16 * 1024 && told["started"] == false);
    assert_eq!(ask("storage/cleanStorage", clean, 2).await["run"], told["run"]);
    let again: StorageCleanStarted = serde_json::from_value(ask("storage/cleanStorage", json!({ "input": { "ids": [ids[0]] } }), 2).await).unwrap();
    assert!(!again.started && again.run.run_id == testing::op(1).as_str());
    go.send(()).unwrap();
    ended(&house).await;
}

/// An id nothing was listed under, or whose item is gone, deletes nothing else; none is asked for while an update converts.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_id_that_names_nothing_listed_deletes_nothing() {
    let rig = Rig::new();
    let picture = rig.picture("a red fox", 10_000);
    let database = write(&rig.data.join("core.sqlite"), 8192);
    let house = rig.measured().await;
    let id = listed(&house, StorageKind::Media).await[0].id.clone();
    let (_, _, which) = parsed(&id).unwrap();
    assert!(id.len() + 3 <= 200 * 1024 / IDS_MAX, "a whole choice is one frame of the page: {id}");
    let changed = write(&rig.data.join("scratch/tool/note.txt"), 10);
    measure(&house).await;
    let note = listed(&house, StorageKind::Temporary).await.remove(0);
    write(&changed, 20);
    measure(&house).await;
    let again = listed(&house, StorageKind::Temporary).await.remove(0);
    assert!(again.id != note.id && again.subject == note.subject, "the same folder, however it changed: {note:?} {again:?}");
    let ids = vec![format!("m{}{which}", "0".repeat(STAMP_DIGITS)), "nonsense".to_owned(), listed(&house, StorageKind::Other).await[0].id.clone()];
    assert!(house.choose(ids, None, Vec::new()).unwrap().started);
    let run = ended(&house).await;
    assert_eq!(run.failures.iter().map(|failure| failure.reason).collect::<Vec<_>>(), [StorageRefusal::Changed, StorageRefusal::Changed, StorageRefusal::Kept]);
    assert_eq!((run.failed, run.failures[0].name.as_str()), (3, "a red fox"), "one that changed is still named");
    assert!(picture.exists() && database.exists());
    assert!(house.choose(Vec::new(), None, Vec::new()).is_err());
    rig.world.not_ready.store(true, SeqCst);
    assert!(house.choose(vec![id], None, Vec::new()).is_err());
    assert!(picture.exists());
}

/// Single-pass scratch measurement produces identical fingerprints and hardlink-safe accounting (internal hardlinks counted once
/// in `own`, external hardlinks tracked in `linked`, links/junctions never followed).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_pass_scratch_accounting_preserves_fingerprints_and_hardlinks() {
    let rig = Rig::new();
    rig.conversation("sess_a", &[]);
    let scratch = |id: &str| mixdog_tools::exec::session_scratch_dir(&rig.data, id).unwrap();
    let temp = mixdog_tools::exec::CommandTemp::ensure(&mixdog_fsio::Unlaned, &scratch("sess_a")).unwrap().dir();

    // Internal hardlink pair inside one Temp entry (`work/`): deleting it frees the bytes once.
    let work_a = write(&temp.join("work").join("a.bin"), 16_384);
    std::fs::hard_link(&work_a, temp.join("work").join("b.bin")).unwrap();

    // External hardlink inside Temp + large outside directory behind a link/junction.
    let outside = rig.data.parent().unwrap().join("outside_scratch");
    let ext_out = write(&outside.join("shared.bin"), 24_576);
    std::fs::hard_link(&ext_out, temp.join("shared.bin")).unwrap();
    let giant = write(&outside.join("giant.bin"), 300_000);
    link_dir(&outside, &temp.join("linked_out"));

    // SetAside file beside TEMP.
    let kept = write(&scratch("sess_a").join("kept.pdf"), 12_288);

    // Orphan scratch folder with an internal hardlink spanning two subdirectories.
    let orphan_a = write(&scratch("sess_gone").join("sub1").join("one.bin"), 16_384);
    std::fs::create_dir_all(scratch("sess_gone").join("sub2")).unwrap();
    std::fs::hard_link(&orphan_a, scratch("sess_gone").join("sub2").join("two.bin")).unwrap();

    // Unnamed folder under `<data>/scratch`.
    write(&rig.data.join("scratch").join("tool-cache").join("blob.bin"), 8_192);

    // Verify `scratch_measured` preserves exact `Scratch` fingerprints (`stamp`, `changed`, `paths`, `unread`).
    let lane = tokens().maintenance_io;
    let sweeper = TempSweeper::new(&rig.data, lane, Arc::new(MockOwnership::default()), Arc::new(AtomicBool::new(true)), rig.world.clone());
    let cancel = CancellationToken::new();
    let mut ref_parts = sweeper.scratch(&cancel).await.unwrap();
    let mut measured_parts: Vec<_> = sweeper.scratch_measured(&cancel).await.unwrap().into_iter().map(|(s, _)| s).collect();
    ref_parts.sort_by(|a, b| a.folder.cmp(&b.folder).then_with(|| (a.part as u8).cmp(&(b.part as u8))));
    measured_parts.sort_by(|a, b| a.folder.cmp(&b.folder).then_with(|| (a.part as u8).cmp(&(b.part as u8))));
    assert_eq!(measured_parts, ref_parts);

    let house = rig.measured().await;

    let items = listed(&house, StorageKind::Temporary).await;
    assert_eq!(items.len(), 4, "{items:?}");
    let temp_item = items.iter().find(|item| item.name == "About sess_a" && item.detail.set_aside.is_none()).unwrap();
    let aside_item = items.iter().find(|item| item.name == "About sess_a" && item.detail.set_aside == Some(true)).unwrap();
    let orphan_item = items.iter().find(|item| item.detail.owner == Some(mixdog_app_protocol::v2::storage::StorageOwner::Orphan)).unwrap();
    let unnamed_item = items.iter().find(|item| item.name == "tool-cache").unwrap();

    assert!(temp_item.bytes >= 16_384 && temp_item.bytes < 64_000, "internal hardlink once, external excluded from own, link skipped: {temp_item:?}");
    assert!(aside_item.bytes >= 12_288 && aside_item.bytes < 32_000, "{aside_item:?}");
    assert!(orphan_item.bytes >= 16_384 && orphan_item.bytes < 48_000, "cross-subdir hardlink merged into own: {orphan_item:?}");
    assert!(unnamed_item.bytes >= 8_192 && unnamed_item.bytes < 24_000, "{unnamed_item:?}");

    let temp_usage = house.summary().kinds.into_iter().find(|k| k.kind == StorageKind::Temporary).unwrap();
    let item_sum = temp_item.bytes + aside_item.bytes + orphan_item.bytes + unnamed_item.bytes;
    assert!(temp_usage.bytes >= item_sum + 24_576, "kind total includes external hardlink: {temp_usage:?} vs {item_sum}");
    assert!(temp_usage.bytes < 250_000, "outside junction target excluded from total: {temp_usage:?}");

    let run = cleaned(&house, [temp_item]).await;
    assert_eq!((run.state, reasons(&run), run.freed_bytes), (StorageCleanState::Completed, Vec::new(), temp_item.bytes));
    assert!(kept.exists() && ext_out.exists() && giant.exists() && !work_a.exists());
}

/// Each listing of a survey asks whether a conversation is at work: a terminal opened in it since the first is told, though nothing
/// was stored in it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_begins_between_the_listings_of_a_survey_is_told() {
    let rig = Rig::new();
    rig.conversation("sess_a", &[]);
    let begins: Then = Box::new(|world| {
        lock(&world.in_use).insert("sess_a".into());
    });
    lock(&rig.world.once_listed).extend([Box::new(|_: &World| ()) as Then, begins]);
    let house = rig.measured().await;
    assert!(lock(&rig.world.once_listed).is_empty(), "listed twice");
    assert_eq!(house.view().items.iter().find(|(_, subject)| subject == "sess_a").unwrap().0.in_use, Some(StorageRefusal::Running));
}

/// A session and its scratch folder that came after the survey asked which there are: the folder is not told as nobody's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_scratch_of_a_session_begun_during_a_survey_is_no_orphans() {
    let rig = Rig::new();
    let begins: Then = Box::new(|world| {
        lock(&world.unsaved).push("sess_new".into());
        write(&mixdog_tools::exec::session_scratch_dir(&world.data, "sess_new").unwrap().join("note.txt"), 10);
    });
    lock(&rig.world.once_listed).push_back(begins);
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Temporary).await;
    assert_eq!(items.iter().map(|item| (item.safe, item.detail.owner, item.detail.set_aside)).collect::<Vec<_>>(), [(false, None, Some(true))]);
}

/// A conversation whose stored record cannot be read is no more deleted than one at work, nor is its TEMP told as safe.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_conversation_whose_record_cannot_be_read_stays_with_its_temp() {
    let rig = Rig::new();
    rig.conversation("sess_a", &[]);
    let scratch = mixdog_tools::exec::session_scratch_dir(&rig.data, "sess_a").unwrap();
    let build = write(&mixdog_tools::exec::CommandTemp::ensure(&mixdog_fsio::Unlaned, &scratch).unwrap().dir().join("build"), 10);
    let house = rig.measured().await;
    let mut items = listed(&house, StorageKind::Conversations).await;
    items.extend(listed(&house, StorageKind::Temporary).await);
    assert_eq!(items.iter().map(|item| item.in_use).collect::<Vec<_>>(), [None, None]);

    lock(&rig.world.unreadable).insert("sess_a".into());
    let unknown = ("About sess_a", StorageRefusal::Unknown);
    assert_eq!(reasons(&cleaned(&house, &items).await), [unknown, unknown]);
    assert!(build.exists() && lock(&rig.world.deleted).is_empty());
    measure(&house).await;
    for kind in [StorageKind::Conversations, StorageKind::Temporary] {
        let items = listed(&house, kind).await;
        assert_eq!(items.iter().map(|item| (item.safe, item.in_use)).collect::<Vec<_>>(), [(false, Some(StorageRefusal::Unknown))], "{kind:?}");
    }
}

/// The chat of a deleted bot stays when the bot is restored while the run is at an item before it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_chat_of_a_bot_restored_during_a_run_stays() {
    let rig = Rig::new();
    let bot = "sess_home_fox";
    rig.conversation("sess_a", &[]);
    rig.conversation(bot, &[]);
    let retire = |retired: bool| lock(&rig.world.sessions).iter_mut().find(|session| session.id == bot).unwrap().retired = retired;
    retire(true);
    let house = rig.measured().await;
    let items = listed(&house, StorageKind::Conversations).await;
    assert_eq!(named(&items, "About sess_home_fox").in_use, None, "its owner is gone");

    let ((arrived, there), (go, wait)) = (oneshot::channel(), oneshot::channel());
    *lock(&rig.world.held) = Some((arrived, wait));
    let ids = ["About sess_a", "About sess_home_fox"].map(|name| named(&items, name).id.clone());
    house.choose(ids.to_vec(), None, Vec::new()).unwrap();
    there.await.unwrap();
    retire(false);
    go.send(()).unwrap();
    assert_eq!(reasons(&ended(&house).await), [("About sess_home_fox", StorageRefusal::Kept)]);
    assert_eq!(*lock(&rig.world.deleted), ["sess_a"]);
    assert!(rig.data.join("sessions").join(bot).exists());
}

/// The tool results and the agent work nobody had when the run began stay when a session that has them is stored during it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_a_session_stored_during_a_run_owns_stays() {
    let rig = Rig::new();
    rig.conversation("sess_a", &[]);
    let result = write(&rig.data.join("tool-results/sess_new/1.txt"), 100);
    let work = rig.agent_work(1, Some("sess_new"));
    let house = rig.measured().await;
    let mut items = listed(&house, StorageKind::Conversations).await;
    items.extend(listed(&house, StorageKind::AgentWork).await);
    items.sort_by_key(|item| item.name != "About sess_a");
    assert_eq!(items.iter().map(|item| item.safe).collect::<Vec<_>>(), [false, true, true]);

    let ((arrived, there), (go, wait)) = (oneshot::channel(), oneshot::channel());
    *lock(&rig.world.held) = Some((arrived, wait));
    house.choose(items.iter().map(|item| item.id.clone()).collect(), None, Vec::new()).unwrap();
    there.await.unwrap();
    lock(&rig.world.sessions).push(Session { id: "sess_new".into(), title: "New".into(), activity: 1000, ..Session::default() });
    go.send(()).unwrap();
    let run = ended(&house).await;
    assert_eq!(run.failures.iter().map(|failure| failure.reason).collect::<Vec<_>>(), [StorageRefusal::Changed, StorageRefusal::Changed]);
    assert!(result.exists() && work.iter().all(|path| path.exists()));
}

/// Conversations kept elsewhere through a link are read all the same. While the folder they are kept in is away, or something below
/// is a link of its own, who has an attachment is not known, and it stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversations_kept_elsewhere_through_a_link_still_hold_what_they_name() {
    let rig = Rig::new();
    let (copy, said) = rig.attachment("held.pdf", 9_000);
    let session = r#"{"k":"session","v":2,"id":"sess_a","log_id":"L","header":{"inline":{}}}"#.to_owned();
    let long = format!(r#"{{"k":"meta","change":{{"inline":{{"set":{{"note":"{}"}},"unset":[]}}}}}}"#, "x".repeat(20_000));
    rig.log("sess_a", Some("About sess_a"), &[(0, session), (1, said), (2, long)]);
    let (sessions, outside) = (rig.data.join("sessions"), rig.data.parent().unwrap().to_path_buf());
    let (elsewhere, away) = (outside.join("elsewhere"), outside.join("away"));
    std::fs::rename(&sessions, &elsewhere).unwrap();
    link_dir(&elsewhere, &sessions);
    let house = rig.measured().await;
    let shown = async || {
        let item = listed(&house, StorageKind::Attachments).await.remove(0);
        (item.detail.conversations, item.in_use)
    };
    assert_eq!(shown().await, (Some(1), None));
    let conversations = listed(&house, StorageKind::Conversations).await;
    assert!((20_000..100_000).contains(&conversations[0].bytes), "{conversations:?}");
    lock(&rig.world.in_use).insert("sess_a".into());
    let items = listed(&house, StorageKind::Attachments).await;
    assert_eq!(reasons(&cleaned(&house, &items).await), [("held.pdf", StorageRefusal::Running)]);
    lock(&rig.world.in_use).clear();

    // The measurement a run ends with holds folders open, which Windows does not rename.
    measure(&house).await;
    let unknown = (None, Some(StorageRefusal::Unknown));
    std::fs::rename(&elsewhere, &away).unwrap();
    measure(&house).await;
    assert_eq!(shown().await, unknown, "the folder is away");
    std::fs::rename(&away, &elsewhere).unwrap();
    measure(&house).await;
    assert_eq!(shown().await, (Some(1), None));

    let theirs = outside.join("theirs");
    write(&theirs.join("theirs.bin"), 900_000);
    link_dir(&theirs, &elsewhere.join("sess_linked"));
    measure(&house).await;
    assert!((20_000..100_000).contains(&bytes_of(&house, StorageKind::Conversations)), "what a link below leads to is not counted");
    assert_eq!(shown().await, unknown, "a link below is not read");
    assert_eq!(reasons(&cleaned(&house, &items).await), [("held.pdf", StorageRefusal::Unknown)]);
    assert!(copy.exists());
}

/// Tool results behind a linked `tool-results` root are never listed for deletion (fail-closed against junction retargeting).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_results_behind_a_linked_root_stay_fail_closed() {
    let rig = Rig::new();
    let outside = rig.data.parent().unwrap().to_path_buf();
    let result = write(&outside.join("elsewhere/sess_gone/1.txt"), 20_000);
    link_dir(&outside.join("elsewhere"), &rig.data.join("tool-results"));
    let house = rig.measured().await;
    assert!(listed(&house, StorageKind::Conversations).await.is_empty());
    assert!(result.exists());
}

/// A folder that cannot be read deep in a scratch folder leaves the size of what lies beside it, told as not all.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_can_be_read_of_a_scratch_folder_is_counted() {
    let rig = Rig::new();
    let scratch = mixdog_tools::exec::session_scratch_dir(&rig.data, "sess_gone").unwrap();
    write(&scratch.join("deep/open.bin"), 50_000);
    let closed = write(&scratch.join("deep/closed/theirs.bin"), 10);
    let _denied = Denied::new(closed.parent().unwrap(), "RD");
    let house = rig.open().await;
    survey(&house).await;
    let items = listed(&house, StorageKind::Temporary).await;
    assert_eq!(items.iter().map(|item| (item.safe, item.in_use, item.measuring)).collect::<Vec<_>>(), [(false, Some(StorageRefusal::Unknown), true)]);
    assert!(items[0].bytes >= 50_000, "{items:?}");
}

/// A run over many items of several kinds asks anew which conversations there are before each, and refuses the same ones.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_asks_anew_which_conversations_there_are_before_each_item() {
    let rig = Rig::new();
    for n in 0..8 {
        rig.conversation(&format!("sess_{n}"), &[]);
    }
    rig.conversation("sess_busy", &[]);
    rig.conversation("sess_moved", &[]);
    let owned_work = rig.agent_work(1, Some("sess_busy"));
    let orphan_works = [rig.agent_work(2, None), rig.agent_work(3, None), rig.agent_work(4, None)];
    let pics: Vec<PathBuf> = (0..5).map(|n| rig.picture(&format!("pic_{n}"), 10_000 + n * 1000)).collect();

    let house = rig.measured().await;
    let mut all_items = Vec::new();
    for kind in [StorageKind::Conversations, StorageKind::AgentWork, StorageKind::Media] {
        all_items.extend(listed(&house, kind).await);
    }
    assert_eq!(all_items.len(), 19);

    lock(&rig.world.in_use).insert("sess_busy".into());
    lock(&rig.world.sessions).iter_mut().find(|s| s.id == "sess_moved").unwrap().activity = 2000;
    rig.world.sessions_calls.store(0, SeqCst);
    lock(&rig.world.sessions_calls_at_delete).clear();

    let run = cleaned(&house, &all_items).await;
    assert_eq!((run.state, run.done), (StorageCleanState::Completed, 19));
    let asked = lock(&rig.world.sessions_calls_at_delete).clone();
    assert!(asked.len() == 8 && asked[0] > 1 && asked.windows(2).all(|two| two[0] < two[1]), "{asked:?}");
    assert_eq!(
        reasons(&run).into_iter().collect::<HashSet<_>>(),
        HashSet::from([
            ("About sess_busy", StorageRefusal::Running),
            ("About sess_moved", StorageRefusal::Changed),
            ("About sess_busy", StorageRefusal::Needed),
        ])
    );
    assert_eq!(lock(&rig.world.deleted).len(), 8);
    assert!(owned_work.iter().all(|path| path.exists()));
    assert!(orphan_works.iter().all(|[db, _]| !db.exists()));
    assert!(pics.iter().all(|pic| !pic.exists()));
    assert_eq!(rig.media.list_assets(None, None, None, "").unwrap()["total"], 0);
}
