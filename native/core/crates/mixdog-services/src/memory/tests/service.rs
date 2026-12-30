//! The recall composition (which source answers, in which order, with which
//! arguments) against the Node product, and the PG-backed memory module
//! against the recall goldens.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use mixdog_core_api::call::CallContext;
use mixdog_core_api::ids::Method;
use mixdog_core_api::{CoreRequest, DomainService, Reply};
use serde_json::{Value, json};

use crate::memory::core::context::{CoreMemoryContext, left_out, left_out_text};
use crate::memory::core::snapshot::{Snapshot, SnapshotEntry};
use crate::memory::service::{MemoryModule, MemoryService, SessionData, SessionSource};
use crate::memory::tool::MemoryCallers;

#[derive(Default)]
struct FakeMemory {
    calls: Mutex<Vec<Value>>,
    results: Mutex<VecDeque<String>>,
    /// The sessions marked as having loaded the module, in call order.
    noted: Mutex<Vec<String>>,
}

#[async_trait]
impl MemoryModule for FakeMemory {
    async fn memory(&self, args: Value) -> String {
        self.calls.lock().expect("calls").push(json!(["memory", args]));
        "ingest_session: considered=1 inserted=1".into()
    }

    async fn recall(&self, args: Value, _: &tokio_util::sync::CancellationToken) -> String {
        self.calls.lock().expect("calls").push(json!(["recall", args]));
        self.results.lock().expect("results").pop_front().unwrap_or_else(|| "(no results)".into())
    }

    fn note_session_use(&self, thread: &str) {
        self.noted.lock().expect("noted").push(thread.to_owned());
    }
}

struct Sessions {
    session: Option<SessionData>,
    cwd: Option<String>,
    title: String,
}

#[async_trait]
impl SessionSource for Sessions {
    async fn session(&self, _thread_id: Option<&str>) -> Option<SessionData> {
        self.session.clone()
    }

    async fn current_cwd(&self, _thread_id: Option<&str>) -> Option<String> {
        self.cwd.clone()
    }

    async fn profile_title(&self) -> String {
        self.title.clone()
    }
}

/// `worker` works for `sess_1`; every other session is its own.
struct Callers;

#[async_trait]
impl MemoryCallers for Callers {
    async fn memory_caller(&self, _: &mixdog_protocol::ThreadId) -> Value {
        unreachable!("the routes take the caller they are given")
    }
    async fn runtime_owner(&self, thread: &mixdog_protocol::ThreadId) -> String {
        if thread.as_str() == "worker" { "sess_1".to_owned() } else { thread.as_str().to_owned() }
    }
}

fn request(params: Value) -> CoreRequest {
    CoreRequest { method: Method("memory/recall"), params, op: None, ctx: CallContext::internal("test") }
}

async fn ask(service: &MemoryService, params: Value) -> String {
    match service.call(request(params)).await.expect("answers") {
        Reply::Value(Value::String(text)) => text,
        _ => panic!("a recall answers with text"),
    }
}

/// A thread's recall that reaches the memory runtime (`memoryModule()`) marks that session's runtime as holding the
/// module; one its own rows answer, or one that names no thread, marks nothing.
#[tokio::test]
async fn a_recall_that_reaches_the_memory_runtime_marks_its_session() {
    let memory = Arc::new(FakeMemory::default());
    let session = SessionData { id: "sess_1".into(), messages: vec![json!({ "role": "user", "content": "the lighthouse is green" })] };
    let service = MemoryService::new(memory.clone(), Arc::new(Sessions { session: Some(session), cwd: None, title: String::new() }), Arc::new(Callers));
    ask(&service, json!({ "threadId": "sess_1", "query": "lighthouse" })).await;
    assert!(memory.noted.lock().expect("noted").is_empty(), "answered from the session's own rows");
    ask(&service, json!({ "threadId": "sess_1", "query": "harbor" })).await;
    ask(&service, json!({ "query": "harbor" })).await;
    assert_eq!(*memory.noted.lock().expect("noted"), ["sess_1"]);
}

/// A delegated worker's calls run in its owner's runtime: the owner is marked, and the worker's conversation is never stored under
/// the worker's own id, where the delete of the owner's conversation would not find it.
#[tokio::test]
async fn a_workers_recall_and_control_belong_to_its_owner_and_store_nothing_of_the_worker() {
    let memory = Arc::new(FakeMemory::default());
    let worker = SessionData { id: "worker".into(), ..live_session() };
    let service = service_with(&memory, Some(worker), "");
    ask(&service, json!({ "threadId": "worker", "query": "harbor" })).await;
    let seen = calls(&memory);
    assert!(seen.iter().all(|call| call[0] == "recall"), "nothing is ingested: {seen:?}");
    let control = json!({ "threadId": "worker", "args": { "action": "status" } });
    let request = CoreRequest { method: Method("memory/memoryControl"), params: control, op: None, ctx: CallContext::internal("test") };
    assert!(service.call(request).await.is_ok());
    assert_eq!(*memory.noted.lock().expect("noted"), ["sess_1", "sess_1"]);
}

fn service_with(memory: &Arc<FakeMemory>, session: Option<SessionData>, title: &str) -> MemoryService {
    let sessions = Arc::new(Sessions { session, cwd: Some("/work/current".into()), title: title.to_owned() });
    MemoryService::new(memory.clone(), sessions, Arc::new(Callers))
}

fn live_session() -> SessionData {
    SessionData { id: "sess_1".into(), messages: vec![json!({ "role": "user", "content": "the lighthouse is green" })] }
}

fn calls(memory: &FakeMemory) -> Vec<Value> {
    memory.calls.lock().unwrap().clone()
}

#[tokio::test]
async fn a_session_that_does_not_match_is_ingested_then_recalled_scoped_to_itself() {
    let memory = Arc::new(FakeMemory { results: Mutex::new(VecDeque::from(["found in memory".to_owned()])), ..FakeMemory::default() });
    let service = service_with(&memory, Some(live_session()), "");
    assert_eq!(ask(&service, json!({ "query": "harbor", "threadId": "sess_1" })).await, "found in memory");
    assert_eq!(
        calls(&memory),
        [
            json!(["memory", { "action": "ingest_session", "sessionId": "sess_1", "cwd": "/work/current", "messages": live_session().messages }]),
            json!(["recall", {
                "query": "harbor", "cwd": "/work/current", "currentSessionId": "sess_1", "sessionId": "sess_1", "currentSession": true,
                "projectScope": "all", "includeRaw": true, "includeArchived": true
            }]),
        ]
    );
}

#[tokio::test]
async fn an_empty_scoped_answer_falls_back_to_the_unscoped_recall() {
    let memory = Arc::new(FakeMemory::default());
    let service = service_with(&memory, Some(live_session()), "");
    assert_eq!(ask(&service, json!({ "query": "harbor" })).await, "(no results)");
    let seen = calls(&memory);
    assert_eq!(seen.len(), 3, "ingest, the scoped recall, the plain recall: {seen:?}");
    assert_eq!(seen[2], json!(["recall", { "query": "harbor", "cwd": "/work/current", "currentSessionId": "sess_1" }]));
}

/// A memory runtime whose wait for its opening ends with the error it makes.
struct NeverReady(fn() -> crate::memory::error::MemoryError);

#[async_trait]
impl MemoryModule for NeverReady {
    async fn ready(&self) -> Result<(), crate::memory::service::NotReady> {
        Err((self.0)().into())
    }
    async fn memory(&self, _: Value) -> String {
        unreachable!("never reached")
    }
    async fn recall(&self, _: Value, _: &tokio_util::sync::CancellationToken) -> String {
        unreachable!("never reached")
    }
}

/// The code and text of the refusal a call to a memory runtime that is not ready gets.
async fn refusal(not_ready: fn() -> crate::memory::error::MemoryError) -> (Option<String>, Option<String>) {
    let sessions = Arc::new(Sessions { session: None, cwd: None, title: String::new() });
    let service = MemoryService::new(Arc::new(NeverReady(not_ready)), sessions, Arc::new(Callers));
    match service.call(request(json!({ "query": "harbor" }))).await {
        Err(mixdog_core_api::CoreError::DomainError { code, message, .. }) => (code.map(|code| code.to_string()), message.map(|text| text.to_string())),
        other => panic!("a runtime that is not ready refuses with a domain error: {:?}", other.err()),
    }
}

/// A call whose memory runtime failed to open is told the opening's cause under a stable code, and one whose opening still runs at the
/// end of its wait the step it reached and how long it has run, under another.
#[tokio::test]
async fn a_memory_runtime_that_is_not_ready_is_refused_with_its_cause_or_its_step() {
    assert_eq!(
        refusal(|| crate::memory::error::MemoryError::Runtime("initdb failed: the real reason".into())).await,
        (Some("MEMORY_RUNTIME_FAILED".into()), Some("memory runtime did not become ready: postgres runtime: initdb failed: the real reason".into()))
    );
    let recovering = || crate::memory::error::MemoryError::Starting {
        phase: crate::memory::error::OpeningPhase::Recovering,
        elapsed: std::time::Duration::from_millis(95_400),
    };
    assert_eq!(refusal(recovering).await, (Some("MEMORY_RUNTIME_RECOVERING".into()), Some("memory runtime is starting (phase: recovering, 95 s)".into())));
    let unsupported = || crate::memory::error::MemoryError::UnsupportedPath("PostgreSQL cannot use the folder /a$b: rename it.".into());
    assert_eq!(
        refusal(unsupported).await,
        (Some("MEMORY_RUNTIME_UNSUPPORTED_PATH".into()), Some("PostgreSQL cannot use the folder /a$b: rename it.".into())),
        "a folder only the user can change is told as it is, under its own code"
    );
}

fn standing(id: i64, project: Option<&str>, agent: Option<&str>, text: String) -> SnapshotEntry {
    SnapshotEntry { id, index_revision: None, summary: text, project_id: project.map(str::to_owned), agent_id: agent.map(str::to_owned), updated_at: 0 }
}

/// About `bytes` of words no other entry holds.
fn words(name: &str, bytes: usize) -> String {
    format!("{name} ").repeat(bytes / (name.len() + 1)).trim_end().to_owned()
}

/// The standing memory a conversation of project `alpha` and agent `mixy` carries, and the entries it does not carry in full.
async fn carried(curated: Vec<SnapshotEntry>) -> (String, Vec<SnapshotEntry>, Snapshot) {
    let snapshot = Snapshot { version: 1, revision: 1, updated_at: 0, curated };
    let dir = tempfile::tempdir().expect("dir");
    std::fs::write(dir.path().join("core-memory.json"), serde_json::to_string(&snapshot).expect("json")).expect("snapshot");
    let context = CoreMemoryContext::new(mixdog_rt::testing::tokens().durability_io, dir.path().to_owned(), Arc::new(|| false));
    let missing = left_out(&snapshot, Some("alpha"), "mixy").into_iter().cloned().collect();
    (context.load_project("alpha", "mixy").await, missing, snapshot)
}

/// The common entries alone nearly fill the budget: what is left of the project's and the agent's is named, the block stays within
/// its budget, and each entry is either there in full or named.
#[tokio::test]
async fn a_standing_entry_that_does_not_fit_is_named_never_dropped_silently() {
    let mut curated: Vec<SnapshotEntry> = (1..=3).map(|id| standing(id, None, None, words(&format!("common{id}"), 10_000))).collect();
    curated.extend((1..=4).map(|id| standing(id, Some("alpha"), None, words(&format!("프로젝트{id}"), 1_500))));
    curated.push(standing(1, Some("beta"), None, "another project's".into()));
    curated.extend((1..=2).map(|id| standing(id, None, Some("mixy"), format!("own note {id}"))));
    let (text, missing, snapshot) = carried(curated).await;
    assert!(text.len() <= 32 * 1024, "{}", text.len());
    assert!(!text.contains('\u{FFFD}') && !text.contains("another project's"));
    let named: Vec<(i64, Option<&str>, Option<&str>)> =
        missing.iter().map(|entry| (entry.id, entry.project_id.as_deref(), entry.agent_id.as_deref())).collect();
    assert_eq!(named, [(2, Some("alpha"), None), (3, Some("alpha"), None), (4, Some("alpha"), None), (1, None, Some("mixy")), (2, None, Some("mixy"))]);
    for entry in snapshot.curated.iter().filter(|entry| entry.project_id.as_deref() != Some("beta")) {
        assert_ne!(text.contains(&format!("- {}\n", entry.summary)), missing.contains(entry), "{:?} {}", entry.project_id, entry.id);
    }
    assert_eq!(
        text.lines().last().expect("a last line"),
        "- Standing memory is over its 32 KB limit. Conversations do not carry these in full: project=alpha id=2-4; agent=mixy id=1-2. \
         Read them with the memory tool (op=list) when they may matter."
    );
    assert!(text.contains("- 프로젝트2 ") && text.contains("프로젝트2 ...\n"), "the first of them is there as far as it fits");
    assert_eq!(left_out_text(&snapshot, None, ""), None, "the common entries fit a session without a project");
}

#[tokio::test]
async fn standing_entries_that_fit_are_carried_as_they_are_and_nothing_is_said() {
    let entries = vec![standing(1, None, None, " one\n two ".into()), standing(2, None, None, "ONE two".into()), standing(3, None, None, "three".into())];
    let (text, missing, _) = carried(entries).await;
    assert_eq!((text.as_str(), missing.len()), ("- one two\n- three", 0));
}

#[tokio::test]
async fn one_standing_entry_longer_than_the_whole_budget_is_cut_and_named() {
    let entry = standing(7, None, None, words("long", 50_000));
    let (text, missing, _) = carried(vec![entry.clone()]).await;
    assert!(text.len() <= 32 * 1024 && text.len() > 32 * 1024 - 200, "{}", text.len());
    assert!(text.starts_with("- long long") && text.contains("project=COMMON id=7."));
    assert_eq!(missing, [entry]);
}

#[test]
fn standing_entries_left_out_are_told_as_runs_per_pool() {
    let mut curated = vec![standing(1, None, None, words("common", 31_900))];
    curated.extend([3, 4, 5, 9, 11, 12].map(|id| standing(id, Some("alpha"), None, words(&format!("project{id}"), 1_500))));
    let told = left_out_text(&Snapshot { version: 1, revision: 1, updated_at: 0, curated }, Some("alpha"), "").expect("over the limit");
    assert!(told.ends_with("in full: project=alpha id=3-5,9,11-12."), "{told}");
}
