//! What the agent pool lists: the rows a user sees for working, finished and cancelled agents, their usage
//! counters and the progress of a turn in flight.

use std::sync::Mutex;

use super::*;

const NOW: f64 = 10_000_000.0;

#[derive(Default)]
struct Rig {
    workers: Vec<Value>,
    headers: HashMap<String, Row>,
    running: HashSet<String>,
    awaiting: HashSet<String>,
    entries: HashMap<String, RuntimeEntry>,
    routes: Mutex<HashMap<String, Arc<Row>>>,
    /// The settle identities the store fixed: session to `(turns, identity)`, shared by the rigs of one store.
    settled: Arc<Mutex<HashMap<String, (u64, Value)>>>,
    delivered: HashSet<String>,
    undeliverable: HashSet<String>,
    leads: Vec<Value>,
    /// The ids whose headers were asked for, in order.
    asked: Mutex<Vec<String>>,
    /// The sessions a turn starts on while the headers are read.
    starting: HashSet<String>,
    started: Mutex<HashSet<String>>,
}

#[async_trait]
impl PoolStore for Rig {
    async fn agent_index(&self) -> Option<Value> {
        Some(json!({ "workers": self.workers }))
    }
    async fn lead_index(&self) -> Option<Value> {
        Some(json!({ "workers": self.leads }))
    }
    async fn headers(&self, ids: &[String]) -> Vec<Option<Row>> {
        self.asked.lock().unwrap().extend_from_slice(ids);
        self.started.lock().unwrap().extend(self.starting.iter().cloned());
        ids.iter().map(|id| self.headers.get(id).cloned()).collect()
    }
    async fn settle_identities(&self, fixes: &[SettleFix]) -> Vec<Value> {
        let mut settled = self.settled.lock().unwrap();
        fixes
            .iter()
            .map(|fix| match settled.get(&fix.session_id) {
                Some((turns, identity)) if *turns == fix.turns => identity.clone(),
                _ => {
                    settled.insert(fix.session_id.clone(), (fix.turns, fix.candidate.clone()));
                    fix.candidate.clone()
                }
            })
            .collect()
    }
}

impl PoolLive for Rig {
    fn now(&self) -> f64 {
        NOW
    }
    fn running(&self) -> HashSet<String> {
        self.running.union(&self.started.lock().unwrap()).cloned().collect()
    }
    fn awaiting_shell(&self) -> HashSet<String> {
        self.awaiting.clone()
    }
    fn live_session(&self, _: &str) -> Option<Arc<Row>> {
        None
    }
    fn request_route(&self, id: &str) -> Option<Arc<Row>> {
        self.routes.lock().unwrap().get(id).cloned()
    }
    fn runtime_entry(&self, id: &str) -> Option<RuntimeEntry> {
        self.entries.get(id).cloned()
    }
    fn ledger_tokens(&self, _: &[(String, Vec<String>)]) -> HashMap<String, String> {
        HashMap::new()
    }
    fn stall_warn_ms(&self, _: Option<&str>) -> f64 {
        90_000.0
    }
    fn delivered(&self, id: &str, _: Option<&str>) -> bool {
        self.delivered.contains(id)
    }
    fn undeliverable(&self, id: &str, _: Option<&str>) -> bool {
        self.undeliverable.contains(id)
    }
}

fn object(value: Value) -> Row {
    value.as_object().unwrap().clone()
}

async fn list(rig: Rig) -> Vec<Value> {
    let rig = Arc::new(rig);
    AgentPool::new(rig.clone(), rig).list().await.unwrap()
}

fn worker(id: &str, tag: &str, status: &str) -> Value {
    json!({ "sessionId": id, "tag": tag, "agent": "worker", "status": status, "startedAt": 1_000_000, "ownerSessionId": "owner" })
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap()
}

#[test]
fn usage_counters_sum_what_the_session_recorded_and_ignore_what_it_never_did() {
    assert_eq!(usage_totals(None), (None, None));
    let (usage, calls) = usage_totals(Some(&object(json!({ "totalInputTokens": 10, "totalOutputTokens": 5, "totalToolCalls": 3 }))));
    let usage = usage.unwrap();
    assert_eq!((number(&usage["inputTokens"]), number(&usage["outputTokens"]), number(&usage["totalTokens"])), (10.0, 5.0, 15.0));
    assert_eq!(number(&calls.unwrap()), 3.0);
    // One recorded counter is enough; the other counts as zero.
    let (usage, calls) = usage_totals(Some(&object(json!({ "totalOutputTokens": 7 }))));
    assert_eq!(number(&usage.unwrap()["totalTokens"]), 7.0);
    assert_eq!(calls, None);
    // A counter that is negative or no number was never recorded.
    assert_eq!(usage_totals(Some(&object(json!({ "totalInputTokens": -1, "totalOutputTokens": "9", "totalToolCalls": -2 })))), (None, None));
}

#[tokio::test]
async fn a_stored_row_carries_the_usage_counters_of_its_session_header() {
    let mut rig = Rig::default();
    rig.workers = vec![worker("s1", "a1", "completed"), worker("s2", "a2", "completed")];
    for row in &mut rig.workers {
        row["finishedAt"] = json!(NOW - 1000.0);
    }
    rig.headers.insert("s1".into(), object(json!({ "totalInputTokens": 100, "totalOutputTokens": 20, "totalToolCalls": 4 })));
    let rows = list(rig).await;
    assert_eq!(rows.len(), 2);
    assert_eq!(number(&rows[0]["usage"]["totalTokens"]), 120.0);
    assert_eq!(number(&rows[0]["toolCalls"]), 4.0);
    assert_eq!((&rows[1]["usage"], &rows[1]["toolCalls"]), (&Value::Null, &Value::Null));
}

#[tokio::test]
async fn a_working_agent_shows_running_and_a_finished_one_stays_listed_for_an_hour_only() {
    let mut rig = Rig::default();
    let mut recent = worker("done_recent", "a1", "completed");
    recent["finishedAt"] = json!(NOW - 60_000.0);
    let mut old = worker("done_old", "a2", "completed");
    old["finishedAt"] = json!(NOW - AGENT_PANE_VISIBLE_MS - 1.0);
    rig.workers = vec![worker("busy", "a3", "running"), recent, old];
    rig.running.insert("busy".into());
    let rows = list(rig).await;
    let shown: Vec<(&str, &str)> = rows.iter().map(|row| (row["tag"].as_str().unwrap(), row["status"].as_str().unwrap())).collect();
    assert_eq!(shown, [("a1", "completed"), ("a3", "running")]);
}

/// A settled worker keeps showing when its last turn began (`lastTurnStartedAt`), so its duration can be shown, while
/// `turnStartedAt` stays the live turn's alone; a working row and a start later than the settle show none.
#[tokio::test]
async fn a_settled_worker_shows_its_last_turn_start_and_no_live_turn() {
    let mut done = worker("s_done", "done", "completed");
    done["turnStartedAt"] = json!(NOW - 9_000.0);
    done["finishedAt"] = json!(NOW - 2_000.0);
    let mut failed = worker("s_failed", "failed", "failed");
    failed["turnStartedAt"] = json!(NOW - 8_000.0);
    failed["finishedAt"] = json!(NOW - 3_000.0);
    let mut busy = worker("s_busy", "busy", "running");
    busy["turnStartedAt"] = json!(NOW - 500.0);
    let mut never = worker("s_never", "never", "completed");
    never["finishedAt"] = json!(NOW - 1_000.0);
    let mut rig = Rig::default();
    rig.workers = vec![done, failed, busy, never];
    rig.running.insert("s_busy".into());
    let rows = list(rig).await;
    let by_tag = |tag: &str| rows.iter().find(|row| row["tag"] == tag).unwrap().clone();
    let shown = |tag: &str| {
        let row = by_tag(tag);
        (row["turnStartedAt"].clone(), row["lastTurnStartedAt"].clone())
    };
    assert_eq!(shown("done"), (Value::Null, json!(NOW - 9_000.0)));
    assert_eq!(shown("failed"), (Value::Null, json!(NOW - 8_000.0)));
    assert_eq!(shown("busy"), (json!(NOW - 500.0), Value::Null));
    assert_eq!(shown("never"), (Value::Null, Value::Null));
    assert!(number(&by_tag("done")["settledAt"]) >= NOW - 9_000.0, "the duration runs from the start to the settle");
}

/// Only a settled outcome shows a last turn start: a declared run nothing runs any more (`unknown`) and a cancel not yet
/// confirmed (`cancel-unconfirmed`) show none, whatever settle stamps their rows hold.
#[tokio::test]
async fn a_worker_with_no_settled_outcome_shows_no_last_turn_start() {
    let mut orphan = worker("s_orphan", "orphan", "running");
    orphan["turnStartedAt"] = json!(NOW - 9_000.0);
    orphan["finishedAt"] = json!(NOW - 2_000.0);
    orphan["updatedAt"] = json!(NOW - 1_000.0);
    let mut unconfirmed = worker("s_unconfirmed", "unconfirmed", "cancel-unconfirmed");
    unconfirmed["turnStartedAt"] = json!(NOW - 9_000.0);
    unconfirmed["cancelledAt"] = json!(NOW - 1_000.0);
    unconfirmed["updatedAt"] = json!(NOW - 1_000.0);
    let mut rig = Rig::default();
    rig.workers = vec![orphan, unconfirmed];
    let rows = list(rig).await;
    let by_tag = |tag: &str| rows.iter().find(|row| row["tag"] == tag).unwrap().clone();
    let orphan = by_tag("orphan");
    assert_eq!(orphan["status"], "unknown");
    assert_eq!((&orphan["turnStartedAt"], &orphan["lastTurnStartedAt"], &orphan["settledAt"]), (&Value::Null, &Value::Null, &Value::Null));
    let unconfirmed = by_tag("unconfirmed");
    assert_eq!(unconfirmed["status"], "cancel-unconfirmed");
    assert_eq!(
        (&unconfirmed["turnStartedAt"], &unconfirmed["lastTurnStartedAt"], &unconfirmed["settledAt"]),
        (&Value::Null, &Value::Null, &Value::Null)
    );
}

/// The last turn start is weighed against the settle identity the store keeps, not the one this listing proposed: a start
/// later than the proposal but not than the stored identity (a clock skewed ahead) shows, and one later than the stored
/// identity shows none.
#[tokio::test]
async fn the_last_turn_start_is_weighed_against_the_stored_settle_identity() {
    let listed = |stamps: Value, stored: Value| {
        let mut row = worker("s1", "a1", "completed");
        for (key, value) in stamps.as_object().unwrap() {
            row[key] = value.clone();
        }
        let settled = Arc::new(Mutex::new(HashMap::from([("s1".to_owned(), (1_u64, stored))])));
        let rig = Rig { workers: vec![row], settled, ..Rig::default() };
        async move {
            let rows = list(rig).await;
            (rows[0]["settledAt"].clone(), rows[0]["lastTurnStartedAt"].clone())
        }
    };
    // The turn began after the listing's clock (the proposal is the listing's own time), before the stored identity.
    let ahead = listed(json!({ "startedTurns": 1, "turnStartedAt": NOW + 5_000.0 }), json!(NOW + 6_000.0)).await;
    assert_eq!(ahead, (json!(NOW + 6_000.0), json!(NOW + 5_000.0)));
    // The proposal (its finish) is after the start, the stored identity before it.
    let behind =
        listed(json!({ "startedTurns": 1, "turnStartedAt": NOW - 3_000.0, "finishedAt": NOW - 1_000.0 }), json!(NOW - 8_000.0)).await;
    assert_eq!(behind, (json!(NOW - 8_000.0), Value::Null));
}

/// A purge that purged nothing says whether the agent exists: `purged: false` is also the answer for one deleted before deleted
/// agents were kept.
#[tokio::test]
async fn a_purge_tells_a_restored_agent_from_one_that_is_gone() {
    let (_dir, agents) = crate::agents::tests::writable(json!({})).await;
    agents.save(json!({ "name": "Ann", "body": "Body" }).as_object().unwrap()).await.unwrap();
    agents.delete("ann").await.unwrap();
    agents.restore("ann").await.unwrap();
    assert_eq!(agents.purge_unless_live("ann").await.unwrap(), (json!({ "id": "ann", "purged": false }), true));
    assert_eq!(agents.purge_unless_live("ghost").await.unwrap(), (json!({ "id": "ghost", "purged": false }), false));
    agents.delete("ann").await.unwrap();
    assert_eq!(agents.purge_unless_live("ann").await.unwrap(), (json!({ "id": "ann", "purged": true }), false));
}
