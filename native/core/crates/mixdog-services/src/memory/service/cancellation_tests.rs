//! Action dispatch cancellation without a PostgreSQL server, model, profile or network.
use super::*;
use crate::memory::ingest::embed_flush::RawEmbedFlush;
use crate::memory::pg::db::Schema;
use crate::memory::recall::period::Clock;
use crate::memory::recall::{QueryEmbedder, RecallDeps};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

struct WaitingEmbedder {
    entered: Arc<Notify>,
    cancelled: Arc<AtomicUsize>,
}

struct NoSession;

#[async_trait]
impl SessionSource for NoSession {
    async fn session(&self, _: Option<&str>) -> Option<SessionData> {
        None
    }
    async fn current_cwd(&self, _: Option<&str>) -> Option<String> {
        None
    }
    async fn profile_title(&self) -> String {
        String::new()
    }
}

struct OwnCallers;

#[async_trait]
impl MemoryCallers for OwnCallers {
    async fn memory_caller(&self, _: &ThreadId) -> Value {
        Value::Null
    }
    async fn runtime_owner(&self, thread: &ThreadId) -> String {
        thread.as_str().to_owned()
    }
}

struct CancelledModule(Arc<Notify>);

#[tokio::test]
async fn memory_control_reports_caller_cancellation_instead_of_an_error_string_reply() {
    let entered = Arc::new(Notify::new());
    let service = MemoryService::new(Arc::new(CancelledModule(entered.clone())), Arc::new(NoSession), Arc::new(OwnCallers));
    let cancel = CancellationToken::new();
    let args = json!({"args": {"action": "search", "query": "restart"}});
    let (reply, ()) = tokio::join!(service.memory_control(&args, &cancel), async {
        entered.notified().await;
        cancel.cancel();
    },);
    assert!(matches!(reply, Err(CoreError::Cancelled { .. })), "{reply:?}");
}

/// A caller that cancels a memory change once it is committed is told that it was saved: told otherwise, it would make it again. Here
/// the cancel falls while the snapshot is written, whose file another process holds.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "integration: needs a bundled Postgres runtime (MIXDOG_PG_RUNTIME)"]
async fn a_change_saved_before_the_callers_cancel_is_reported_as_saved() {
    let pg = crate::memory::tests::support::TestPg::start().await;
    let db = pg.db(Schema::Memory).await;
    crate::memory::schema::ensure_memory_schema(&db, 384, &Value::Null).await.expect("schema");
    let lane = mixdog_rt::testing::tokens().durability_io;
    let recall = Recall::new(RecallDeps {
        db: db.clone(),
        clock: Arc::new(|| Clock { now_ms: 1_700_000_000_000, zone: chrono_tz::UTC }),
        embedder: None,
        session_cwd: None,
        lane,
        estimate_tokens: Arc::new(mixdog_js::token_estimate::estimate_tokens),
        trace: None,
    });
    let ingest = SessionIngest::new(db.clone(), Arc::new(RawEmbedFlush::new(db.clone(), None)), None, Arc::new(|| 1_700_000_000_000), lane);
    let memory = Arc::new(LocalMemory::new(db.clone(), pg.dir.path().to_owned(), recall, ingest, lane));
    let service = MemoryService::new(memory, Arc::new(NoSession), Arc::new(OwnCallers));
    let snapshot_lock = pg.dir.path().join("core-memory.json.lock");
    let (taken, held) = tokio::sync::oneshot::channel();
    let hold = mixdog_statefile::hold_lock(&snapshot_lock, &mixdog_statefile::LockOpts::default(), move |outcome| {
        let _ = taken.send(outcome);
    });
    held.await.expect("the holder").expect("the snapshot's lock");

    let cancel = CancellationToken::new();
    let args = json!({ "args": { "action": "core", "op": "add", "summary": "a standing rule" } });
    let (reply, ()) = tokio::join!(service.memory_control(&args, &cancel), async {
        let saved = async { while db.query("SELECT id FROM core_entries", &[]).await.expect("entries").is_empty() {} };
        tokio::time::timeout(std::time::Duration::from_secs(20), saved).await.expect("the change is committed");
        cancel.cancel();
        hold.release_and_wait();
    });
    let reply = reply.expect("the change is answered, not its cancel");
    assert!(reply.as_str().is_some_and(|text| text.starts_with("core added (project=COMMON id=1 ")), "{reply}");

    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(matches!(service.memory_control(&args, &cancelled).await, Err(CoreError::Cancelled { .. })), "one cancelled before is not made");
}

#[async_trait]
impl QueryEmbedder for WaitingEmbedder {
    async fn query_vector(&self, _: &str, cancel: &CancellationToken) -> crate::memory::error::Result<Option<Vec<f32>>> {
        self.entered.notify_one();
        cancel.cancelled().await;
        self.cancelled.fetch_add(1, Ordering::SeqCst);
        Err(crate::memory::recall::aborted())
    }
}

fn memory(entered: Arc<Notify>, cancelled: Arc<AtomicUsize>, db_calls: Arc<AtomicUsize>) -> LocalMemory {
    // Any accidental SQL is counted and fails locally, never opening a socket.
    let db = Db::deferred(
        Schema::Memory,
        Arc::new(move || {
            db_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err(crate::memory::error::MemoryError::rejected("unexpected database access")) })
        }),
        Arc::new(|| None),
    );
    let lane = mixdog_rt::testing::tokens().durability_io;
    let recall = Recall::new(RecallDeps {
        db: db.clone(),
        clock: Arc::new(|| Clock { now_ms: 1_700_000_000_000, zone: chrono_tz::UTC }),
        embedder: Some(Arc::new(WaitingEmbedder { entered, cancelled })),
        session_cwd: None,
        lane,
        estimate_tokens: Arc::new(mixdog_js::token_estimate::estimate_tokens),
        trace: None,
    });
    let ingest = SessionIngest::new(db.clone(), Arc::new(RawEmbedFlush::new(db.clone(), None)), None, Arc::new(|| 1_700_000_000_000), lane);
    LocalMemory::new(db, PathBuf::new(), recall, ingest, lane)
}
#[tokio::test]
async fn action_search_cancellation_reaches_the_inflight_embedder_without_starting_sql() {
    for query in [json!("restart"), json!(["restart", "snapshot"])] {
        let entered = Arc::new(Notify::new());
        let cancelled = Arc::new(AtomicUsize::new(0));
        let db_calls = Arc::new(AtomicUsize::new(0));
        let memory = memory(entered.clone(), cancelled.clone(), db_calls.clone());
        let cancel = CancellationToken::new();
        let args = json!({"action": "search", "query": query});
        let work = async {
            let (reply, ()) = tokio::join!(memory.memory_reply_cancellable(&args, &cancel), async {
                entered.notified().await;
                cancel.cancel();
            },);
            reply
        };
        let reply = tokio::time::timeout(std::time::Duration::from_secs(2), work)
            .await
            .expect("action search must settle on caller cancellation, without releasing the embedding otherwise");
        assert!(reply.is_error && reply.text.contains("aborted"), "{reply:?}");
        assert!(cancelled.load(Ordering::SeqCst) > 0, "the in-flight embedding did not observe cancellation");
        assert_eq!(db_calls.load(Ordering::SeqCst), 0, "cancelled search must not start its hybrid SQL");
    }
}

#[tokio::test]
async fn an_already_cancelled_core_mutation_never_reaches_the_database() {
    let db_calls = Arc::new(AtomicUsize::new(0));
    let memory = memory(Arc::new(Notify::new()), Arc::new(AtomicUsize::new(0)), db_calls.clone());
    let cancel = CancellationToken::new();
    cancel.cancel();
    let reply =
        memory.memory_reply_cancellable(&json!({"action": "core", "op": "add", "element": "preference", "summary": "must not be stored"}), &cancel).await;
    assert!(reply.is_error && reply.text.contains("aborted"), "{reply:?}");
    assert_eq!(db_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn an_ingest_database_failure_is_an_error_reply() {
    let memory = memory(Arc::new(Notify::new()), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let reply = memory.memory_reply(&json!({"action":"ingest_session","sessionId":"session-test","messages":[]})).await;
    assert!(reply.is_error && reply.text.contains("unexpected database access"), "{reply:?}");
}

#[async_trait]
impl MemoryModule for CancelledModule {
    async fn memory(&self, _: Value) -> String {
        panic!("uncancellable entry must not run")
    }
    async fn memory_cancellable(&self, _: Value, cancel: &CancellationToken) -> String {
        self.0.notify_one();
        cancel.cancelled().await;
        "memory failed: This operation was aborted".into()
    }
    async fn recall(&self, _: Value, _: &CancellationToken) -> String {
        panic!("not a recall")
    }
}
