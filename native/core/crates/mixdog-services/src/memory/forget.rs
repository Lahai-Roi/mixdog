//! A conversation the user deleted leaves memory: its rows and its sub-agent sessions', what was summarised from them alone, and
//! its search copy.
//!
//! That memory owes it is written to `<data>/memory-forget.json` before the delete lands and struck out once the database
//! confirmed it, so a runtime that is off, failing or killed in between settles it at its next opening. While anything is owed no
//! past conversation is read (`Forgetting::before_read`). Only the user's own delete comes here: what retention removes by age stays
//! remembered.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use mixdog_rt::DurabilityIo;
use serde_json::{Map, Value, json};

use crate::lane::io_in_lane;
use crate::memory::error::Result;
use crate::memory::ingest::{SessionIngest, ordinals};
use crate::memory::pg::db::{Db, transaction};
use crate::memory::schema::{get_meta, set_meta};
use crate::memory::session_search::db::SessionSearchDb;
use crate::memory::session_search::ingest::{SessionSearchIngest, StoredSessions};
use crate::memory::transcript::TranscriptIngest;
use crate::model_install::fsio;

const FILE_NAME: &str = "memory-forget.json";
const CLOSE_LOG: &str = "tool-events.log";
/// Set once the deletes made before this file existed were taken from the close log.
const PAST_DELETES_KEY: &str = "state.past_deletes_forgotten";

/// How far the delete of a conversation has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// This process is carrying it out: how it ends is told.
    Running,
    /// Asked for, and how it ended is not told: the session store knows whether it landed.
    Unsure,
    /// Landed.
    Deleted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Owed {
    stage: Stage,
    /// The sub-agent sessions under the conversation: they are forgotten with it. `None` while the session store has not told them.
    agents: Option<Vec<String>>,
}

impl Owed {
    fn deleted() -> Self {
        Self { stage: Stage::Deleted, agents: None }
    }

    fn stored(&self) -> Value {
        json!({ "stage": if self.stage == Stage::Deleted { "deleted" } else { "asked" }, "agents": self.agents })
    }

    fn of(stored: &Value) -> Self {
        let agents = stored.get("agents").and_then(Value::as_array);
        let agents = agents.map(|agents| agents.iter().filter_map(Value::as_str).map(str::to_owned).collect());
        let deleted = stored.get("stage").and_then(Value::as_str) == Some("deleted");
        Self { stage: if deleted { Stage::Deleted } else { Stage::Unsure }, agents }
    }
}

fn sessions_of(file: Option<&Value>) -> Map<String, Value> {
    file.and_then(|file| file.get("sessions")).and_then(Value::as_object).cloned().unwrap_or_default()
}

type Debts = BTreeMap<String, Owed>;

fn lock(debts: &Mutex<Debts>) -> std::sync::MutexGuard<'_, Debts> {
    debts.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether `session` is one memory was told to forget: nothing of it is stored again, whatever still sends it (a transcript
/// file that could not be removed, a close ingest that ends after the delete, a backfill).
pub(crate) async fn is_forgotten(db: &Db, session: &str) -> Result<bool> {
    Ok(db.query_opt("SELECT 1 FROM forgotten_sessions WHERE session_id = $1", &[&session]).await?.is_some())
}

/// Removes every row of `session` and every summary made of its rows alone, and records it as forgotten, in one transaction
/// flushed before it is answered. A summary that also covers another conversation stays with that one.
pub(crate) async fn forget_rows(db: &Db, session: &str) -> Result<()> {
    transaction(db, async |tx| {
        tx.batch_execute("SET LOCAL synchronous_commit = on; SET LOCAL lock_timeout = 0").await?;
        tx.execute("INSERT INTO forgotten_sessions(session_id) VALUES ($1) ON CONFLICT DO NOTHING", &[&session]).await?;
        // A cycle storing a summary of them is waited for; one that comes later finds no row to put it on.
        tx.query("SELECT id FROM entries WHERE session_id = $1 ORDER BY id FOR UPDATE", &[&session]).await?;
        // A summary row that is itself no message of a conversation (`session_id` null).
        tx.execute(
            "DELETE FROM entries r
             WHERE r.id IN (SELECT chunk_root FROM entries WHERE session_id = $1)
               AND r.session_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM entries m WHERE m.chunk_root = r.id AND m.id <> r.id AND m.session_id IS DISTINCT FROM $1)",
            &[&session],
        )
        .await?;
        tx.execute("DELETE FROM entries WHERE session_id = $1", &[&session]).await?;
        tx.execute("DELETE FROM meta WHERE key = $1", &[&ordinals::meta_key(session)]).await?;
        Ok(())
    })
    .await
}

/// The conversations the close log says the user deleted: closed first by a user's delete, and no agent's session (those go
/// by age). One closed for another reason first was swept later, under the same reason text.
fn user_deletes(log: &str) -> Vec<String> {
    let mut first: BTreeMap<&str, bool> = BTreeMap::new();
    for line in log.lines() {
        let Some((_, close)) = line.split_once("[session-close] owner=") else { continue };
        let Some((owner, rest)) = close.split_once(" agent=") else { continue };
        let Some((_, rest)) = rest.split_once(" reason=") else { continue };
        let Some((reason, rest)) = rest.split_once(' ') else { continue };
        let Some((_, id)) = rest.rsplit_once("id=") else { continue };
        let by_user = reason == "desktop-session-delete" && !matches!(owner, "agent" | "-");
        first.entry(id.trim()).or_insert(by_user);
    }
    first.into_iter().filter(|(id, by_user)| *by_user && !id.is_empty()).map(|(id, _)| id.to_owned()).collect()
}

/// What the user's deletes leave memory to forget. One per memory stack; its work is the stack's.
pub struct Forgetting {
    db: Db,
    search: Arc<SessionSearchIngest>,
    ingest: SessionIngest,
    transcripts: Arc<TranscriptIngest>,
    /// The session store, which tells how a delete ended that nobody told and what sub-agent sessions it took along; none in a
    /// process beside the one that carries them out.
    stored: Option<Arc<dyn StoredSessions>>,
    data_dir: PathBuf,
    lane: DurabilityIo,
    /// What is owed, as the file keeps it from its first read on; what this process's deletes owe is here even when the file
    /// refuses it.
    debts: Arc<Mutex<Debts>>,
    /// The file was read into `debts`.
    loaded: AtomicBool,
    /// The database was opened in this process. A delete never opens it: the opening settles what is owed.
    opened: AtomicBool,
}

impl Forgetting {
    pub(crate) fn new(
        db: Db,
        search: Arc<SessionSearchIngest>,
        ingest: SessionIngest,
        transcripts: Arc<TranscriptIngest>,
        stored: Option<Arc<dyn StoredSessions>>,
        data_dir: PathBuf,
        lane: DurabilityIo,
    ) -> Arc<Self> {
        let (loaded, opened) = (AtomicBool::new(false), AtomicBool::new(false));
        Arc::new(Self { db, search, ingest, transcripts, stored, data_dir, lane, debts: Arc::default(), loaded, opened })
    }

    /// Changes the file's sessions with `edit`, which says whether it changed any.
    async fn write(&self, edit: impl FnOnce(&mut Map<String, Value>) -> bool + Send + 'static) -> std::io::Result<()> {
        let path = self.data_dir.join(FILE_NAME);
        io_in_lane(self.lane, move |lane| {
            let change = |current: Option<Value>| {
                let mut sessions = sessions_of(current.as_ref());
                let changed = edit(&mut sessions);
                Ok::<_, std::convert::Infallible>(changed.then(|| json!({ "version": 1, "sessions": sessions })))
            };
            let done = mixdog_statefile::update_json(lane, &path, change, &mixdog_statefile::Opts::default());
            done.map(drop).map_err(|error| std::io::Error::other(error.to_string()))
        })
        .await
    }

    /// Writes what `sessions` owe to the file.
    async fn record(&self, sessions: &[String]) -> std::io::Result<()> {
        let owed: Vec<(String, Value)> = {
            let debts = lock(&self.debts);
            sessions.iter().filter_map(|id| debts.get(id).map(|owed| (id.clone(), owed.stored()))).collect()
        };
        self.write(move |file| {
            let any = !owed.is_empty();
            file.extend(owed);
            any
        })
        .await
    }

    /// Strikes `session` out of the file, unless a newer delete of it owes again. One left there is settled or struck out by the
    /// next process.
    async fn strike(&self, session: &str) {
        let (debts, id) = (self.debts.clone(), session.to_owned());
        if let Err(error) = self.write(move |file| !lock(&debts).contains_key(&id) && file.shift_remove(&id).is_some()).await {
            tracing::warn!(%error, session, "a settled delete is still recorded for memory");
        }
    }

    async fn load(&self) -> std::io::Result<()> {
        if self.loaded.load(Ordering::Acquire) {
            return Ok(());
        }
        let path = self.data_dir.join(FILE_NAME);
        let file = io_in_lane(self.lane, move |lane| mixdog_statefile::read_json(lane, &path, None, &mixdog_statefile::Opts::default())).await?;
        let mut debts = lock(&self.debts);
        for (id, stored) in sessions_of(file.as_ref()) {
            let owed = Owed::of(&stored);
            // What only the session store can settle is left to the process that has it.
            if self.stored.is_some() || (owed.stage == Stage::Deleted && owed.agents.is_some()) {
                debts.entry(id).or_insert(owed);
            }
        }
        self.loaded.store(true, Ordering::Release);
        Ok(())
    }

    /// The user's delete of `session` is about to land; its sub-agent sessions are read while they are still found under it. A
    /// record that cannot be written never stops the delete.
    pub async fn asked(&self, session: &str) {
        let agents = match self.agents_below(&[session.to_owned()]).await {
            Ok(below) => below.into_iter().next(),
            Err(error) => {
                tracing::warn!(error = %error.message(), session, "the sub-agent sessions of a deleted conversation are unknown; they are asked for again before memory is read");
                None
            }
        };
        lock(&self.debts).insert(session.to_owned(), Owed { stage: Stage::Running, agents });
        if let Err(error) = self.record(&[session.to_owned()]).await {
            tracing::warn!(%error, session, "a delete is not recorded for memory: a crash now would leave the conversation remembered");
        }
    }

    /// The delete did not land: the conversation stays, and memory with it.
    pub async fn kept(&self, session: &str) {
        lock(&self.debts).remove(session);
        self.strike(session).await;
    }

    /// The delete landed and the rest of the conversation is still being removed: from here on memory quotes none of it.
    pub fn landed(&self, session: &str) {
        self.told(session, Stage::Deleted);
    }

    /// Nobody can say how the delete ended: the session store is asked before memory is read next.
    pub fn unsure(&self, session: &str) {
        self.told(session, Stage::Unsure);
    }

    fn told(&self, session: &str, stage: Stage) {
        if let Some(owed) = lock(&self.debts).get_mut(session).filter(|owed| owed.stage == Stage::Running) {
            owed.stage = stage;
        }
    }

    /// The delete landed: recorded before this returns, then memory forgets the conversation as work of its owner. What cannot be
    /// done now stays owed.
    pub async fn deleted(self: &Arc<Self>, session: &str) {
        lock(&self.debts).entry(session.to_owned()).or_insert_with(Owed::deleted).stage = Stage::Deleted;
        if let Err(error) = self.record(&[session.to_owned()]).await {
            tracing::warn!(%error, session, "a landed delete is not recorded for memory: a crash before it is settled leaves that to the session store");
        }
        if self.opened.load(Ordering::Acquire) {
            let this = self.clone();
            let _owned = self.db.scope().spawn("services.memory.forget", async move {
                if let Err(error) = this.settle(None).await {
                    tracing::warn!(error = %error.message(), "a deleted conversation is not forgotten yet; the next read of memory does it first");
                }
            });
        }
    }

    /// The sessions memory still has to forget: none of them is quoted.
    pub fn withheld(&self) -> Vec<String> {
        let debts = lock(&self.debts);
        let owed = debts.iter().filter(|(_, owed)| owed.stage != Stage::Running);
        owed.flat_map(|(id, owed)| std::iter::once(id).chain(owed.agents.iter().flatten())).cloned().collect()
    }

    /// Awaited by every read of past conversations: what is owed is settled first, and a read that would quote a deleted
    /// conversation is refused.
    pub(crate) async fn before_read(&self) -> Result<()> {
        if self.loaded.load(Ordering::Acquire) && self.withheld().is_empty() {
            return Ok(());
        }
        self.settle(None).await
    }

    /// [`Self::before_read`] for a read that can leave conversations out: those that could not be settled now. An error while not
    /// even they are all known.
    pub(crate) async fn left_out(&self) -> Result<Vec<String>> {
        if let Err(error) = self.before_read().await {
            let known = |owed: &Owed| owed.stage == Stage::Running || owed.agents.is_some();
            if !self.loaded.load(Ordering::Acquire) || !lock(&self.debts).values().all(known) {
                return Err(error);
            }
            tracing::warn!(error = %error.message(), "deleted conversations are not forgotten yet; they are left out");
        }
        Ok(self.withheld())
    }

    /// Settles what is owed over the handles of an opening nobody uses yet, the deletes made before memory kept account of them
    /// among it. What fails stays owed, and is settled before the first read.
    pub(crate) async fn settle_opening(&self, memory: &Db, search: &Db) {
        self.opened.store(true, Ordering::Release);
        if let Err(error) = self.take_past_deletes(memory).await {
            tracing::warn!(error = %error.message(), "the deletes of earlier versions are not known to memory yet; its next opening asks again");
        }
        if let Err(error) = self.settle(Some((memory, search))).await {
            tracing::warn!(error = %error.message(), "deleted conversations are not forgotten yet");
        }
    }

    /// Forgets every conversation whose delete landed; the first failure is told once all were tried. `opening`: the handles of the
    /// opening under way, which waits for this.
    async fn settle(&self, opening: Option<(&Db, &Db)>) -> Result<()> {
        self.load().await?;
        let mut outcome = self.decide_unsure().await;
        outcome = outcome.and(self.find_agents().await);
        let deleted: Vec<(String, Vec<String>)> = {
            let debts = lock(&self.debts);
            let deleted = debts.iter().filter(|(_, owed)| owed.stage == Stage::Deleted);
            deleted.filter_map(|(id, owed)| Some((id.clone(), owed.agents.clone()?))).collect()
        };
        for (id, agents) in deleted {
            match self.forget(&id, &agents, opening).await {
                Ok(()) => {
                    lock(&self.debts).remove(&id);
                    self.strike(&id).await;
                }
                Err(error) => outcome = outcome.and(Err(error)),
            }
        }
        outcome
    }

    /// Asks the session store how the deletes ended that nobody told of.
    async fn decide_unsure(&self) -> Result<()> {
        let unsure: Vec<String> = lock(&self.debts).iter().filter(|(_, owed)| owed.stage == Stage::Unsure).map(|(id, _)| id.clone()).collect();
        let Some(stored) = self.stored.as_ref().filter(|_| !unsure.is_empty()) else { return Ok(()) };
        let listed: HashSet<String> = stored.session_ids().await?.into_iter().collect();
        for id in unsure {
            let stays = listed.contains(&id);
            {
                let mut debts = lock(&self.debts);
                // One the user asked to delete again meanwhile is that delete's to end.
                let Some(owed) = debts.get_mut(&id).filter(|owed| owed.stage == Stage::Unsure) else { continue };
                if stays {
                    debts.remove(&id);
                } else {
                    owed.stage = Stage::Deleted;
                }
            }
            if stays {
                self.strike(&id).await;
            }
        }
        Ok(())
    }

    /// Asks the session store for the sub-agent sessions of the deleted conversations it has not told yet.
    async fn find_agents(&self) -> Result<()> {
        let untold = |(id, owed): (&String, &Owed)| (owed.stage == Stage::Deleted && owed.agents.is_none()).then(|| id.clone());
        let untold: Vec<String> = lock(&self.debts).iter().filter_map(untold).collect();
        if untold.is_empty() {
            return Ok(());
        }
        let below = self.agents_below(&untold).await?;
        for (id, agents) in untold.iter().zip(below) {
            if let Some(owed) = lock(&self.debts).get_mut(id).filter(|owed| owed.agents.is_none()) {
                owed.agents = Some(agents);
            }
        }
        Ok(self.record(&untold).await?)
    }

    /// The stored sub-agent sessions under each of `sessions`.
    async fn agents_below(&self, sessions: &[String]) -> Result<Vec<Vec<String>>> {
        match &self.stored {
            Some(stored) => stored.agents_below(sessions).await,
            None => Ok(vec![Vec::new(); sessions.len()]),
        }
    }

    async fn forget(&self, session: &str, agents: &[String], opening: Option<(&Db, &Db)>) -> Result<()> {
        for session in std::iter::once(session).chain(agents.iter().map(String::as_str)) {
            if let Some((memory, search)) = opening {
                forget_rows(memory, session).await?;
                SessionSearchDb::over(search.clone()).delete_session(session).await?;
                continue;
            }
            // No ingest of it is under way while its rows go.
            let _ingest = self.ingest.hold(session).await?;
            let _transcript = self.transcripts.hold(session).await?;
            forget_rows(&self.db, session).await?;
            self.search.invalidate_session(session).await?;
        }
        Ok(())
    }

    /// Takes on, once, the deletes made before memory kept account of them, as far as the close log tells them.
    async fn take_past_deletes(&self, memory: &Db) -> Result<()> {
        let Some(stored) = &self.stored else { return Ok(()) };
        if get_meta(memory, PAST_DELETES_KEY).await?.is_some() {
            return Ok(());
        }
        let past = self.past_deletes().await?;
        if !past.is_empty() {
            self.load().await?;
            let listed: HashSet<String> = stored.session_ids().await?.into_iter().collect();
            let gone: Vec<String> = past.into_iter().filter(|session| !listed.contains(session)).collect();
            for session in &gone {
                lock(&self.debts).entry(session.clone()).or_insert_with(Owed::deleted);
            }
            self.record(&gone).await?;
        }
        set_meta(memory, PAST_DELETES_KEY, &json!(true)).await
    }

    async fn past_deletes(&self) -> std::io::Result<Vec<String>> {
        match fsio::read(self.lane, &self.data_dir.join(CLOSE_LOG)).await {
            Ok(log) => Ok(user_deletes(&String::from_utf8_lossy(&log))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
#[path = "forget_tests.rs"]
#[allow(clippy::disallowed_methods, reason = "test fixtures write temporary files")]
mod tests;
