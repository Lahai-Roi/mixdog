//! What a user's delete leaves of a conversation in memory: nothing, whenever the delete fell.

use std::sync::atomic::{AtomicBool, AtomicUsize};

use async_trait::async_trait;

use super::*;
use crate::memory::error::MemoryError;
use crate::memory::ingest::NowMs;
use crate::memory::ingest::embed_flush::RawEmbedFlush;
use crate::memory::pg::db::Schema;
use crate::memory::recall::period::Clock;
use crate::memory::recall::{Recall, RecallDeps};
use crate::memory::schema::ensure_memory_schema;
use crate::memory::sensitive::SensitiveStore;
use crate::memory::service::LocalMemory;
use crate::memory::session_search::ingest::IngestSession;
use crate::memory::tests::support::TestPg;
use crate::memory::thread_search::ThreadSearchService;
use crate::memory::transcript::TranscriptIo;

/// The stored sessions, as their listing names them, and the sub-agent sessions under each conversation.
struct Listed(&'static [&'static str], &'static [(&'static str, &'static [&'static str])]);

#[async_trait]
impl StoredSessions for Listed {
    async fn session_ids(&self) -> Result<Vec<String>> {
        Ok(self.0.iter().map(|id| (*id).to_owned()).collect())
    }
    async fn record_stamp(&self, _: &str) -> Result<Option<String>> {
        unreachable!("only the listing is asked")
    }
    async fn read(&self, _: &str) -> Option<IngestSession> {
        unreachable!("only the listing is asked")
    }
    async fn agents_below(&self, sessions: &[String]) -> Result<Vec<Vec<String>>> {
        let below =
            |session: &String| self.1.iter().filter(|(lead, _)| session == lead).flat_map(|(_, agents)| agents.iter().map(|id| (*id).to_owned())).collect();
        Ok(sessions.iter().map(below).collect())
    }
}

/// A session catalog that cannot be read while the flag is set; then it knows the sub-agent session `worker` under any conversation.
struct Away(AtomicBool);

#[async_trait]
impl StoredSessions for Away {
    async fn session_ids(&self) -> Result<Vec<String>> {
        unreachable!("how the deletes ended is told")
    }
    async fn record_stamp(&self, _: &str) -> Result<Option<String>> {
        unreachable!("only the sub-agent sessions are asked for")
    }
    async fn read(&self, _: &str) -> Option<IngestSession> {
        unreachable!("only the sub-agent sessions are asked for")
    }
    async fn agents_below(&self, sessions: &[String]) -> Result<Vec<Vec<String>>> {
        if self.0.load(Ordering::SeqCst) {
            return Err(MemoryError::Runtime("the catalog is away".into()));
        }
        Ok(vec![vec!["worker".to_owned()]; sessions.len()])
    }
}

fn listing(ids: &'static [&'static str]) -> Option<Arc<dyn StoredSessions>> {
    Some(Arc::new(Listed(ids, &[])))
}

/// A database that does not open: the memory service is off, or its start fails. The count is of the uses that tried.
fn shut(schema: Schema) -> (Db, Arc<AtomicUsize>) {
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = asked.clone();
    let opener = move || -> futures::future::BoxFuture<'static, Result<deadpool_postgres::Pool>> {
        counted.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Err(MemoryError::Runtime("memory is off".into())) })
    };
    (Db::deferred(schema, Arc::new(opener), Arc::new(|| None)), asked)
}

fn over(memory: &Db, search: &Db, stored: Option<Arc<dyn StoredSessions>>, data: &std::path::Path) -> Arc<Forgetting> {
    let tokens = mixdog_rt::testing::tokens();
    let now: NowMs = Arc::new(|| 1_773_543_600_000);
    let flush = Arc::new(RawEmbedFlush::new(memory.clone(), None));
    let io = TranscriptIo { maintenance: tokens.maintenance_io, durability: tokens.durability_io };
    Forgetting::new(
        memory.clone(),
        SessionSearchIngest::new(SessionSearchDb::over(search.clone()), Arc::new(SensitiveStore::default())),
        SessionIngest::new(memory.clone(), flush, None, now.clone(), tokens.durability_io),
        TranscriptIngest::new(memory.clone(), io, now),
        stored,
        data.to_owned(),
        tokens.durability_io,
    )
}

/// The account of a process whose memory is off.
fn off(stored: Option<Arc<dyn StoredSessions>>, data: &std::path::Path) -> Arc<Forgetting> {
    over(&shut(Schema::Memory).0, &shut(Schema::SessionSearch).0, stored, data)
}

/// What the file owes: each session with the name of its stage.
fn filed(data: &std::path::Path) -> Vec<(String, String)> {
    let file = std::fs::read(data.join(FILE_NAME)).expect("the file");
    let file: Value = serde_json::from_slice(&file).expect("JSON");
    sessions_of(Some(&file)).into_iter().map(|(id, owed)| (id, owed["stage"].as_str().expect("a stage").to_owned())).collect()
}

fn owes(id: &str, stage: &str) -> Vec<(String, String)> {
    vec![(id.to_owned(), stage.to_owned())]
}

struct World {
    memory: Db,
    search: Db,
    pg: TestPg,
}

impl World {
    async fn open() -> Self {
        let pg = TestPg::start().await;
        let memory = pg.db(Schema::Memory).await;
        ensure_memory_schema(&memory, 384, &json!({ "model": "test" })).await.expect("schema");
        let search = pg.db(Schema::SessionSearch).await;
        SessionSearchDb::open(search.clone()).await.expect("search schema");
        Self { memory, search, pg }
    }

    fn data(&self) -> &std::path::Path {
        self.pg.dir.path()
    }

    /// The account of a process that serves this memory, over the sessions `stored`.
    fn served(&self, stored: Option<Arc<dyn StoredSessions>>) -> Arc<Forgetting> {
        over(&self.memory, &self.search, stored, self.data())
    }

    async fn say(&self, session: Option<&str>, content: &str) -> i64 {
        let sql = "INSERT INTO entries(ts, role, content, source_ref, session_id) VALUES (1, 'user', $1, $1, $2) RETURNING id";
        self.memory.query(sql, &[&content, &session]).await.expect("row")[0].get(0)
    }

    /// Makes the row `root` the summary of itself and `members`.
    async fn summarise(&self, root: i64, members: &[i64]) {
        let sql = "UPDATE entries SET is_root = 1, chunk_root = id, element = content, summary = content, category = 'fact', status = 'active' WHERE id = $1";
        self.memory.execute(sql, &[&root]).await.expect("root");
        self.memory.execute("UPDATE entries SET chunk_root = $1 WHERE id = ANY($2::bigint[])", &[&root, &members]).await.expect("members");
    }

    /// One message of each session, in memory and in the search copy.
    async fn remember(&self, sessions: &[&str]) {
        for session in sessions {
            self.say(Some(session), &format!("{session} heron")).await;
            let copy = SessionSearchDb::over(self.search.clone());
            copy.append(session, &[json!({ "role": "user", "content": format!("{session} heron") })]).await.expect("search copy");
        }
    }

    async fn remembered(&self) -> Vec<String> {
        self.memory.query("SELECT content FROM entries ORDER BY id", &[]).await.expect("rows").iter().map(|row| row.get(0)).collect()
    }

    async fn found(&self) -> Vec<String> {
        let mut found: Vec<String> =
            SessionSearchDb::over(self.search.clone()).search("heron", 10).await.expect("search").into_iter().map(|hit| hit.session_id).collect();
        found.sort();
        found
    }
}

/// A recall over `memory` that waits for what `forgetting` owes, as the stack composes it: its text and whether it is a failure.
async fn recalled(memory: &Db, forgetting: &Arc<Forgetting>, data: &std::path::Path) -> (String, bool) {
    let lane = mixdog_rt::testing::tokens().durability_io;
    let recall = Recall::new(RecallDeps {
        db: memory.clone(),
        clock: Arc::new(|| Clock { now_ms: 1_773_543_600_000, zone: chrono_tz::UTC }),
        embedder: None,
        session_cwd: None,
        lane,
        estimate_tokens: Arc::new(mixdog_js::token_estimate::estimate_tokens),
        trace: None,
    });
    let ingest = SessionIngest::new(memory.clone(), Arc::new(RawEmbedFlush::new(memory.clone(), None)), None, Arc::new(|| 1_773_543_600_000), lane);
    let local = LocalMemory::new(memory.clone(), data.to_owned(), recall, ingest, lane);
    local.attach_forgetting(forgetting.clone());
    let args = json!({ "query": "heron", "projectScope": "all", "includeRaw": true });
    let outcome = local.recall_outcome_cancellable(&args, &mixdog_rt::CancellationToken::new()).await;
    (outcome.text, outcome.is_error)
}

const CLOSES: &str = "\
[2026-12-01T00:00:00.000Z] [session-close] owner=cli agent=lead reason=desktop-session-delete lifeMs=1 id=own
[2026-12-01T00:00:01.000Z] [session-close] owner=agent agent=worker reason=desktop-session-delete lifeMs=1 id=worker
[2026-12-01T00:00:02.000Z] [session-close] owner=cli agent=lead reason=desktop-auto-delete lifeMs=1 id=aged
[2026-12-01T00:00:03.000Z] [session-close] owner=cli agent=lead reason=idle-sweep lifeMs=1 id=swept
[2026-12-01T00:00:04.000Z] [session-close] owner=cli agent=lead reason=desktop-session-delete lifeMs=1 id=swept
[2026-12-01T00:00:05.000Z] [session-close] owner=- agent=- reason=desktop-session-delete lifeMs=1 id=unowned
[2026-12-01T00:00:06.000Z] [tool] something else reason=desktop-session-delete id=other
[2026-12-01T00:00:07.000Z] [session-close] owner=cli agent=lead reason=desktop-session-delete lifeMs=1 id=back
";

#[test]
fn the_close_log_tells_the_users_deletes_from_what_went_by_age() {
    assert_eq!(user_deletes(CLOSES), ["back", "own"]);
}

/// The debt is on disk before the delete lands, stays while memory cannot pay it, and goes with a delete that was refused.
#[tokio::test(flavor = "multi_thread")]
async fn a_delete_stays_owed_until_memory_could_forget_it() {
    let dir = tempfile::tempdir().unwrap();
    let forgetting = off(None, dir.path());
    for session in ["refused", "gone"] {
        forgetting.asked(session).await;
    }
    assert_eq!(filed(dir.path()), [owes("refused", "asked"), owes("gone", "asked")].concat());
    forgetting.kept("refused").await;
    forgetting.deleted("gone").await;
    assert_eq!(filed(dir.path()), owes("gone", "deleted"));
    assert!(forgetting.settle(None).await.is_err(), "the database does not open");
    assert_eq!(filed(dir.path()), owes("gone", "deleted"));
}

/// A process without a memory runtime (`MIXDOG_DAEMON_SKIP_MEMORY`) records the delete and leaves the database shut, though the
/// profile holds one.
#[tokio::test(flavor = "multi_thread")]
async fn a_delete_records_what_memory_owes_and_never_opens_the_database_for_it() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("pgdata")).unwrap();
    std::fs::write(dir.path().join("pgdata").join("PG_VERSION"), "16\n").unwrap();
    let ((memory, memory_asked), (search, search_asked)) = (shut(Schema::Memory), shut(Schema::SessionSearch));
    let forgetting = over(&memory, &search, None, dir.path());
    forgetting.asked("gone").await;
    forgetting.deleted("gone").await;
    while memory.scope().running() > 0 {
        tokio::task::yield_now().await;
    }
    assert_eq!((memory_asked.load(Ordering::SeqCst), search_asked.load(Ordering::SeqCst)), (0, 0));
    assert_eq!(filed(dir.path()), owes("gone", "deleted"));
}

/// The sub-agent sessions of a conversation are written down with its delete: they are still stored after it, so nothing else
/// would tell a later start that memory owes them too. Until they are forgotten none of them is answered.
#[tokio::test(flavor = "multi_thread")]
async fn a_delete_owes_the_conversations_sub_agent_sessions_too() {
    let dir = tempfile::tempdir().unwrap();
    let stored = || -> Option<Arc<dyn StoredSessions>> { Some(Arc::new(Listed(&["worker", "nested"], &[("lead", &["worker", "nested"])]))) };
    let forgetting = off(stored(), dir.path());
    forgetting.asked("lead").await;
    assert!(forgetting.withheld().is_empty(), "the delete is still under way");
    forgetting.deleted("lead").await;
    assert_eq!(forgetting.withheld(), ["lead", "worker", "nested"]);

    let next = off(stored(), dir.path());
    next.load().await.unwrap();
    assert_eq!(next.withheld(), ["lead", "worker", "nested"], "the next start reads them back");
}

/// Sub-agent sessions the catalog could not tell when their conversation was deleted are asked for again before memory is read.
/// Until they are known nothing is answered: nobody could say what to leave out.
#[tokio::test(flavor = "multi_thread")]
async fn sub_agent_sessions_the_catalog_could_not_tell_are_asked_for_again() {
    let dir = tempfile::tempdir().unwrap();
    let (memory, asked) = shut(Schema::Memory);
    let catalog = Arc::new(Away(AtomicBool::new(true)));
    let forgetting = over(&memory, &shut(Schema::SessionSearch).0, Some(catalog.clone()), dir.path());
    forgetting.asked("lead").await;
    forgetting.deleted("lead").await;
    let (text, failed) = recalled(&memory, &forgetting, dir.path()).await;
    assert!(failed && text.contains("the catalog is away"), "{text}");
    assert!(forgetting.left_out().await.is_err(), "a search is refused too");
    assert_eq!(asked.load(Ordering::SeqCst), 0, "the delete is not settled in part");

    catalog.0.store(false, Ordering::SeqCst);
    assert_eq!(forgetting.left_out().await.expect("all known"), ["lead", "worker"]);
    let next = off(None, dir.path());
    next.load().await.unwrap();
    assert_eq!(next.withheld(), ["lead", "worker"], "the file has them now");
}

/// A search leaves out what is still owed, so it is refused while the account of it cannot be read, and reads it again the next time.
#[tokio::test(flavor = "multi_thread")]
async fn a_search_is_refused_while_the_account_of_the_deletes_cannot_be_read() {
    let dir = tempfile::tempdir().unwrap();
    let unreadable = dir.path().join(FILE_NAME);
    std::fs::create_dir(&unreadable).unwrap();
    let (search, asked) = shut(Schema::SessionSearch);
    let forgetting = over(&shut(Schema::Memory).0, &search, None, dir.path());
    let service = ThreadSearchService::hiding(crate::memory::access::MemoryAccess::over(search), Arc::new(Vec::new), forgetting);
    assert!(service.run("heron").await.is_err());
    assert_eq!(asked.load(Ordering::SeqCst), 0, "nothing is searched");

    std::fs::remove_dir(&unreadable).unwrap();
    assert!(service.run("heron").await.is_err(), "this database does not open");
    assert!(asked.load(Ordering::SeqCst) > 0, "the account is read, so the search goes on to the database");
}

/// From the landed delete mark on the conversation is withheld, though its purge still runs and its end is not told; a request
/// dropped meanwhile changes nothing about that.
#[tokio::test(flavor = "multi_thread")]
async fn a_conversation_is_withheld_from_its_landed_delete_on() {
    let dir = tempfile::tempdir().unwrap();
    let forgetting = off(None, dir.path());
    forgetting.landed("aged");
    forgetting.asked("gone").await;
    assert!(forgetting.withheld().is_empty(), "an automatic delete owes nothing, and the user's is still under way");
    forgetting.landed("gone");
    assert_eq!(forgetting.withheld(), ["gone"]);
    forgetting.unsure("gone");
    assert!(forgetting.settle(None).await.is_err(), "it is forgotten now, not decided by a listing: the database does not open");
    assert_eq!(forgetting.withheld(), ["gone"]);
    forgetting.deleted("gone").await;
    assert_eq!(filed(dir.path()), owes("gone", "deleted"));
}

/// While a deleted conversation could not be forgotten, a recall is refused rather than answered from it; each one tries again.
#[tokio::test(flavor = "multi_thread")]
async fn a_recall_is_refused_while_a_deleted_conversation_is_not_forgotten() {
    let dir = tempfile::tempdir().unwrap();
    let (memory, asked) = shut(Schema::Memory);
    let forgetting = over(&memory, &shut(Schema::SessionSearch).0, None, dir.path());
    forgetting.asked("gone").await;
    forgetting.deleted("gone").await;
    for tries in 1..=2 {
        let (text, failed) = recalled(&memory, &forgetting, dir.path()).await;
        assert!(failed && text.contains("memory is off"), "{text}");
        assert_eq!(asked.load(Ordering::SeqCst), tries, "the forgetting is tried, and nothing is read after it failed");
    }
}

/// Its messages and its sub-agent sessions', every summary made of them alone and its search copy go; a summary that covers another
/// conversation too stays. Nothing that still holds its text stores it again.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn a_deleted_conversation_is_quoted_nowhere_and_does_not_come_back() {
    let world = World::open().await;
    world.remember(&["gone", "kept", "worker", "other-worker"]).await;
    let (root, member, shared) =
        (world.say(Some("gone"), "gone root").await, world.say(Some("gone"), "gone member").await, world.say(Some("gone"), "gone shared").await);
    let other = world.say(Some("kept"), "kept shared").await;
    let (alone, both) = (world.say(None, "summary of gone alone").await, world.say(None, "summary of both").await);
    world.summarise(root, &[]).await;
    world.summarise(alone, &[member]).await;
    world.summarise(both, &[shared, other]).await;

    let stored = Listed(&["kept", "worker", "other-worker"], &[("gone", &["worker"]), ("kept", &["other-worker"])]);
    let forgetting = world.served(Some(Arc::new(stored)));
    forgetting.asked("gone").await;
    forgetting.deleted("gone").await;
    forgetting.before_read().await.expect("forgotten");
    assert_eq!(world.remembered().await, ["kept heron", "other-worker heron", "kept shared", "summary of both"]);
    assert_eq!(world.found().await, ["kept", "other-worker"]);
    assert!(filed(world.data()).is_empty() && forgetting.withheld().is_empty());

    let late = json!({ "sessionId": "gone", "messages": [{ "role": "user", "content": "gone heron" }] });
    assert_eq!(forgetting.ingest.ingest_session(&late).await.expect("answered"), "ingest_session: considered=0 inserted=0 session=gone");
    let transcript = world.data().join("gone.jsonl");
    std::fs::write(&transcript, format!("{}\n", json!({ "type": "user", "message": { "content": "gone heron" } }))).unwrap();
    assert_eq!(forgetting.transcripts.ingest_transcript_file(&transcript, Some(world.data())).await.expect("read"), 0);
    assert_eq!(world.remembered().await.len(), 4);
}

/// The first recall after a delete never quotes it, whether or not the delete's own work got to run, nor does one while the rest of
/// the conversation is still being removed; nor does a search in past sessions.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn a_read_right_after_the_delete_forgets_the_conversation_first() {
    let world = World::open().await;
    world.remember(&["gone", "purging", "searched", "kept"]).await;
    let forgetting = world.served(None);
    forgetting.asked("gone").await;
    forgetting.deleted("gone").await;
    let (text, failed) = recalled(&world.memory, &forgetting, world.data()).await;
    assert!(!failed && text.contains("kept heron") && !text.contains("gone heron"), "{text}");

    forgetting.asked("purging").await;
    forgetting.landed("purging");
    let (text, failed) = recalled(&world.memory, &forgetting, world.data()).await;
    assert!(!failed && text.contains("kept heron") && !text.contains("purging heron"), "{text}");
    forgetting.deleted("purging").await;

    forgetting.asked("searched").await;
    forgetting.deleted("searched").await;
    let access = crate::memory::access::MemoryAccess::over(world.search.clone());
    let hits = ThreadSearchService::hiding(access, Arc::new(Vec::new), forgetting).run("heron").await.expect("search");
    let found: Vec<&str> = hits.as_array().unwrap().iter().filter_map(|hit| hit["sessionId"].as_str()).collect();
    assert_eq!(found, ["kept"]);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn a_delete_while_memory_was_off_is_settled_at_its_next_opening() {
    let world = World::open().await;
    world.remember(&["gone", "kept"]).await;
    let before = off(None, world.data());
    before.asked("gone").await;
    before.deleted("gone").await;
    assert_eq!(world.remembered().await.len(), 2, "nothing could be forgotten");

    // The opening's own handles: the stack's do not serve yet.
    let next = off(None, world.data());
    next.settle_opening(&world.memory, &world.search).await;
    assert_eq!(world.remembered().await, ["kept heron"]);
    assert_eq!(world.found().await, ["kept"]);
    assert!(filed(world.data()).is_empty() && next.withheld().is_empty());
}

/// A process killed between the user's order and its end leaves the order only: the stored sessions say whether the delete landed,
/// before the opening serves anything.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn a_delete_a_crash_cut_off_is_decided_by_the_stored_sessions() {
    let world = World::open().await;
    world.remember(&["gone", "worker", "kept"]).await;
    let killed = off(Some(Arc::new(Listed(&["gone", "worker", "kept"], &[("gone", &["worker"])]))), world.data());
    for session in ["gone", "kept"] {
        killed.asked(session).await;
    }
    let next = off(listing(&["worker", "kept"]), world.data());
    next.settle_opening(&world.memory, &world.search).await;
    assert_eq!(world.remembered().await, ["kept heron"]);
    assert_eq!(world.found().await, ["kept"]);
    assert!(filed(world.data()).is_empty() && next.withheld().is_empty());
}

/// A delete this process carries out is its own to end, whatever the listing says meanwhile; one whose end nobody could tell is
/// decided by the listing before memory is read.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn a_delete_under_way_is_left_alone_until_nobody_can_tell_its_end() {
    let world = World::open().await;
    world.remember(&["asked"]).await;
    let forgetting = world.served(listing(&[]));
    forgetting.asked("asked").await;
    forgetting.settle(None).await.expect("settled");
    assert_eq!(world.remembered().await, ["asked heron"]);
    assert_eq!(filed(world.data()), owes("asked", "asked"), "its record stays for a crash");

    forgetting.unsure("asked");
    forgetting.before_read().await.expect("settled");
    assert!(world.remembered().await.is_empty() && filed(world.data()).is_empty());
}

/// The deletes of earlier versions are taken from the close log, once, and only what the user deleted and is gone, with the sub-agent
/// sessions still stored under it.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn conversations_deleted_before_memory_kept_account_are_forgotten_once() {
    let world = World::open().await;
    world.remember(&["own", "own-worker", "worker", "aged", "swept", "unowned", "back", "later"]).await;
    let log = world.data().join(CLOSE_LOG);
    std::fs::write(&log, CLOSES).unwrap();
    let stored = Listed(&["own-worker", "back", "later"], &[("own", &["own-worker"])]);
    off(Some(Arc::new(stored)), world.data()).settle_opening(&world.memory, &world.search).await;
    let left = ["worker heron", "aged heron", "swept heron", "unowned heron", "back heron", "later heron"];
    assert_eq!(world.remembered().await, left, "what went by age stays, and so does one that is listed");

    std::fs::write(&log, "[2026-12-02T00:00:00.000Z] [session-close] owner=cli agent=lead reason=desktop-session-delete lifeMs=1 id=later\n").unwrap();
    off(listing(&[]), world.data()).settle_opening(&world.memory, &world.search).await;
    assert_eq!(world.remembered().await, left, "the log is read once: later deletes are in memory's own account");
}
