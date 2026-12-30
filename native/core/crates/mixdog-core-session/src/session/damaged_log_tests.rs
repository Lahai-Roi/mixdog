//! A conversation whose stored log a power cut, a lost file or a bad row damaged: what can be read is shown, what cannot is
//! marked as such, and nothing is written over the damage before a person's message has it set aside. Each test damages a copy of a
//! data folder a process that died left.
#![allow(clippy::disallowed_methods, reason = "the tests damage the files of temporary data folders")]

use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mixdog_core_api::call::CallContext;
use mixdog_core_api::ids::{ItemId, ThreadId};
use mixdog_core_api::{CoreError, Reply, ThreadDirectory};
use mixdog_protocol::ThreadItem;
use serde_json::{Value, json};

use super::delete::PurgeHook;
use super::seams::RunOutcome;
use super::testing::{DataDir, Rig, Script};
use super::tests::{real_store_and_index, request, settled_idle, start_thread, turn};
use super::turn_durability_tests::PartialRecovery;
use super::worktree::worktree_tests::copy_dir;
use super::{ItemCommit, RunFactory, SessionDirectory, SessionHandle};

/// The prompt whose turn the process dies in, after its first answer row, with a second answer half streamed.
const DIES: &str = "die here";
const HALF: &str = "half an answer that only the draft holds\n";
/// The prompt whose answer is stored out of line, in the blob store.
const LONG: &str = "a long answer";
/// The answer of [`LONG`] as [`shown`] gives it.
const LONG_ANSWER: &str = "re: a long answer and on and on and on a";
/// What stands where a row, or everything after a point of the log, can no longer be read.
const ROW_GONE: &str = "<history-row-unreadable>";
const TAIL_GONE: &str = "<history-tail-unreadable>";

/// Each run answers `re: <prompt>`, that of [`LONG`] at a length; the one of [`DIES`] commits that row, saves [`HALF`] in its
/// draft, tells `reached` and never ends.
fn answers(reached: Arc<tokio::sync::Notify>) -> Script {
    Arc::new(move |run| {
        let reached = reached.clone();
        Box::pin(async move {
            run.port.input_durable().await.expect("input durable");
            let text = match &run.input.prompt {
                mixdog_protocol::PromptContent::Text(text) => text.clone(),
                mixdog_protocol::PromptContent::Parts(_) => String::new(),
            };
            let length = if text == LONG { " and on".repeat(50 << 10) } else { String::new() };
            let body = json!({ "role": "assistant", "content": format!("re: {text}{length}") });
            let iid = ItemId::from(format!("a-{}", run.turn));
            run.port.commit_item(ItemCommit { iid, role: Some("assistant".into()), model: true, visible: true, body, prompt: None }).await.expect("commit");
            if text == DIES {
                run.port.draft(json!({ "text": HALF, "started": true })).await.expect("drafted");
                reached.notify_one();
                std::future::pending::<()>().await;
            }
            RunOutcome::Completed(Default::default())
        })
    })
}

/// A data folder a process left, and the thread in it.
struct Left {
    dir: DataDir,
    id: ThreadId,
}

impl Left {
    /// The folder of a process that took `prompts` in order and died: in the turn of the last one if that is [`DIES`], else idle.
    async fn after(prompts: &[&str]) -> Self {
        Self::left_by(prompts, false).await
    }

    /// The folder of a process that took `prompts` in order and ended cleanly: its log ends with a checkpoint, and an open reads
    /// nothing before that.
    async fn ended(prompts: &[&str]) -> Self {
        Self::left_by(prompts, true).await
    }

    async fn left_by(prompts: &[&str], cleanly: bool) -> Self {
        let dir = DataDir::default();
        let (store, index) = real_store_and_index(dir.path()).await;
        dir.index(index);
        let rig = Rig::new();
        let reached = Arc::new(tokio::sync::Notify::new());
        rig.set_script(answers(reached.clone()));
        let directory = SessionDirectory::new(rig.deps_on(store));
        let handle = start_thread(&directory).await;
        for (n, prompt) in prompts.iter().enumerate() {
            turn(&handle, prompt, &format!("op-{n}")).await;
            if *prompt == DIES {
                super::testing::awaiting(|| "the draft to be saved".to_owned(), reached.notified()).await;
            } else {
                crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(&handle).then_some(())).await;
            }
        }
        let id = handle.id.clone();
        if cleanly {
            drop(handle);
            directory.shutdown().await;
        }
        dir.close_databases();
        Self { dir, id }
    }

    fn copy(&self) -> Self {
        let dir = DataDir::default();
        copy_dir(self.dir.path(), dir.path());
        Self { dir, id: self.id.clone() }
    }

    fn session(&self) -> PathBuf {
        self.dir.path().join("sessions").join(self.id.as_str())
    }

    fn log(&self) -> PathBuf {
        self.session().join("log.000000")
    }

    /// The byte range of each frame of the log (a frame is one line), its line feed included.
    fn frames(&self) -> Vec<Range<usize>> {
        let bytes = bytes(&self.log());
        let mut from = 0;
        let ends = bytes.iter().enumerate().filter(|(_, byte)| **byte == b'\n').map(|(at, _)| at + 1);
        ends.map(|end| std::mem::replace(&mut from, end)..end).collect()
    }

    /// The place among the frames of the first one whose text holds `needle`.
    fn frame_of(&self, needle: &str) -> usize {
        let bytes = bytes(&self.log());
        let holds = |range: &Range<usize>| String::from_utf8_lossy(&bytes[range.clone()]).contains(needle);
        self.frames().iter().position(holds).unwrap_or_else(|| panic!("a frame holds {needle}"))
    }

    /// Flips one byte in the payload of frame `at`.
    fn damage(&self, at: usize) {
        let mut bytes = bytes(&self.log());
        bytes[self.frames()[at].end - 3] ^= 0x01;
        std::fs::write(self.log(), bytes).expect("the damaged log");
    }

    fn drafts(&self) -> Vec<String> {
        let names = std::fs::read_dir(self.session()).expect("the session's folder").map(|entry| entry.expect("an entry").file_name());
        let mut names: Vec<String> = names.map(|name| name.to_string_lossy().into_owned()).filter(|name| name.starts_with("draft-")).collect();
        names.sort();
        names
    }

    /// The mark of a recovery of the thread's turns.
    fn mark(&self) -> PathBuf {
        super::recovery_mark::dir(self.dir.path(), self.id.as_str()).join("mark.json")
    }

    /// The log files that repairs set aside.
    fn set_aside(&self) -> Vec<PathBuf> {
        let quarantined = self.dir.path().join(mixdog_store::schema::migration::QUARANTINE_DIR).join("session_damage");
        let Ok(repairs) = std::fs::read_dir(quarantined) else { return Vec::new() };
        let files = repairs.flat_map(|repair| std::fs::read_dir(repair.expect("a repair").path()).expect("its folder"));
        files.map(|file| file.expect("a file").path()).filter(|path| path.extension().is_some_and(|extension| extension != "json")).collect()
    }

    /// The damage an open finds in the log, by an index of its own.
    async fn damage_found(&self) -> mixdog_store::log::Damage {
        use mixdog_store::log;
        let (_, index) = real_store_and_index(self.dir.path()).await;
        let (session, blobs, index) = (self.session(), mixdog_store::blobs::BlobStore::new(self.dir.path()), self.dir.index(index));
        let (io, token) = (mixdog_rt::testing::tokens().interactive_io, mixdog_rt::CancellationToken::new());
        let opened = mixdog_core_base::support::on_lane_wait(io, &token, move |lane| log::open_log(lane, &session, &blobs, &index).map(|opened| opened.status));
        let status = opened.await.expect("the job ran").expect("the log opens");
        self.dir.close_databases();
        match status {
            log::LogStatus::Damaged(damage) => damage,
            status => panic!("{status:?}"),
        }
    }

    async fn mark_gone(&self, what: &str) {
        let gone = async {
            while self.mark().exists() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        };
        super::testing::awaiting(|| format!("{what}: the mark to go"), gone).await;
    }

    /// The next process over the folder, with the product's transcript.
    async fn process(&self) -> Process<'_> {
        self.process_over(None).await
    }

    /// [`process`](Self::process) with `runs` in place of the rig's.
    async fn process_over(&self, runs: Option<Arc<dyn RunFactory>>) -> Process<'_> {
        let (store, index) = real_store_and_index(self.dir.path()).await;
        let index = self.dir.index(index);
        let rig = Rig::new();
        rig.set_script(answers(Arc::default()));
        let mut deps = rig.deps_parts(store);
        deps.transcript = Arc::new(super::transcript::RecordTranscript::new());
        if let Some(runs) = runs {
            deps.runs = runs;
        }
        Process { directory: SessionDirectory::new(Arc::new(deps)), left: self, rig, index }
    }
}

struct Process<'a> {
    directory: SessionDirectory,
    left: &'a Left,
    rig: Rig,
    index: mixdog_store::sqlite::SqliteStore,
}

impl Process<'_> {
    async fn open(&self) -> Result<Arc<SessionHandle>, CoreError> {
        super::testing::awaiting(|| "the open to answer".to_owned(), self.directory.open_handle(&self.left.id, &CallContext::internal("test"))).await
    }

    /// The conversation opened, once its recovery settled.
    async fn opened(&self, what: &str) -> Arc<SessionHandle> {
        let handle = self.open().await.unwrap_or_else(|error| panic!("{what}: {error:?}"));
        crate::eventually_on!(&[&handle.cell.stepped], || handle.recovered().then_some(())).await;
        handle
    }

    /// The newest page of the history, as a client lists it.
    async fn page(&self) -> Result<Vec<String>, CoreError> {
        let Reply::Value(page) = self.directory.request(request("thread/items/list", json!({ "threadId": self.left.id }), "op-page")).await? else {
            panic!("a page is a value")
        };
        Ok(shown(&serde_json::from_value::<Vec<ThreadItem>>(page["data"].clone()).expect("the page's items")))
    }

    /// The process ends; its successor opens the same files.
    async fn end(self) {
        self.directory.shutdown().await;
        self.left.dir.close_databases();
    }
}

/// What a person whose message `handle` does not take is told.
async fn refused(handle: &SessionHandle, op: &str) -> String {
    let message = request("turn/start", json!({ "threadId": handle.id, "opId": op, "input": { "prompt": "next" } }), op);
    match mixdog_core_api::ThreadHandle::request(handle, message).await {
        Ok(_) => panic!("{op}: the message was taken"),
        Err(error) => format!("{error:?}"),
    }
}

/// A person sends "next", and its turn ends.
async fn goes_on(handle: &SessionHandle, op: &str) {
    turn(handle, "next", op).await;
    crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(handle).then_some(())).await;
}

/// The window goes on from the rows `before` to [`goes_on`]'s turn, and tells of no damage. What closes a turn the damage cut off,
/// whose draft was gone, may stand between the two.
fn assert_went_on(handle: &SessionHandle, before: &[String], what: &str) {
    let now = window(handle);
    assert!(now.starts_with(before) && now.ends_with(&["next", "re: next"].map(str::to_owned)), "{what}: {before:?} then {now:?}");
    assert!(!now.iter().any(|line| line == TAIL_GONE), "{what}: {now:?}");
}

/// What an open is answered with, by the name a client is told it under.
fn answer(open: Result<Arc<SessionHandle>, CoreError>) -> &'static str {
    match open {
        Ok(_) => "opened",
        Err(CoreError::ThreadNotFound { .. }) => "threadNotFound",
        Err(CoreError::StoreDamaged { .. }) => "storeDamaged",
        Err(CoreError::Internal { .. }) => "internal",
        Err(other) => panic!("{other:?}"),
    }
}

/// What a client is shown, one line a row: the start of a message's text, and the code of a notice.
fn shown<'a>(items: impl IntoIterator<Item = &'a ThreadItem>) -> Vec<String> {
    let line = |item: &ThreadItem| match item {
        ThreadItem::UserMessage { content, .. } => serde_json::to_value(content).expect("content")[0]["text"].as_str().map(str::to_owned),
        ThreadItem::AgentMessage { text, .. } => serde_json::to_value(text).expect("text").as_str().map(str::to_owned),
        ThreadItem::StatusRow { kind, meta, .. } if kind == "notice" => {
            serde_json::to_value(meta).expect("meta")["ext"]["code"].as_str().map(|code| format!("<{code}>"))
        }
        _ => None,
    };
    items.into_iter().filter_map(line).map(|line| line.chars().take(40).collect()).collect()
}

fn window(handle: &SessionHandle) -> Vec<String> {
    shown(handle.cell.view.load_full().items.iter().map(AsRef::as_ref))
}

fn bytes(path: &Path) -> Vec<u8> {
    std::fs::read(path).expect("the file")
}

/// A record is damaged from the start of the turn the process died in on: the conversation opens with what is before it and says
/// that something is missing, the log stays byte for byte what the damage left, and so does the draft of the damaged turn. Nothing
/// is recovered that no log takes, and the open owes no record.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_log_damaged_during_a_turn_opens_and_keeps_what_a_repair_needs() {
    let left = Left::after(&["one", DIES]).await;
    for at in left.frame_of(DIES)..left.frames().len() {
        let damaged = left.copy();
        damaged.damage(at);
        let (log, drafts) = (bytes(&damaged.log()), damaged.drafts());
        assert_eq!(drafts.len(), 1, "the dead turn left its draft");
        let process = damaged.process().await;
        let window = window(&*process.opened(&format!("frame {at}")).await);
        assert!(process.rig.runs.crashed.lock().unwrap().is_empty(), "frame {at}: a run was finalized that no log takes");
        assert!(!damaged.mark().exists(), "frame {at}: a recovery was marked");
        assert_eq!(window[..2], ["one", "re: one"], "frame {at}: {window:?}");
        assert_eq!(window.last().map(String::as_str), Some(TAIL_GONE), "frame {at}: {window:?}");
        assert_eq!(process.page().await.expect("the page"), window, "frame {at}");
        process.end().await;
        assert!(bytes(&damaged.log()) == log, "frame {at}: the log was written");
        assert_eq!(damaged.drafts(), drafts, "frame {at}");
    }
}

/// The next message of a person sets aside what lies behind the damage, wherever in the turn the process died in it is, and the
/// conversation goes on from the last whole record: the damaged bytes are kept as they were, the turn the damage cut off is closed,
/// or its draft kept when its start is among them, and the window, a page, the model context and the next open say the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_sets_the_damaged_part_aside_and_the_conversation_goes_on() {
    let left = Left::after(&["one", DIES]).await;
    for at in left.frame_of(DIES)..left.frames().len() {
        let what = format!("frame {at}");
        let damaged = left.copy();
        let start = damaged.frames()[at].start;
        damaged.damage(at);
        let (log, draft) = (bytes(&damaged.log()), damaged.drafts().remove(0));
        let process = damaged.process().await;
        let handle = process.opened(&what).await;
        let mut said = window(&handle);
        assert_eq!(said.pop().as_deref(), Some(TAIL_GONE), "{what}");
        // Read before the repair: nothing kept of the context outlives it.
        let _ = handle.model_messages(None).await;
        goes_on(&handle, "op-next").await;
        said.extend(["next", "re: next"].map(str::to_owned));
        assert_eq!(window(&handle), said, "{what}");
        assert_eq!(process.page().await.expect("the page"), said, "{what}");
        let context = handle.model_messages(None).await.expect("the context");
        let answers: Vec<&str> = context.iter().filter(|message| message["role"] == "assistant").filter_map(|message| message["content"].as_str()).collect();
        let shown: Vec<&str> = said.iter().map(String::as_str).filter(|line| line.starts_with("re: ")).collect();
        assert_eq!(answers, shown, "{what}");

        let aside = damaged.set_aside();
        assert_eq!(aside.len(), 1, "{what}: {aside:?}");
        let cut = bytes(&aside[0]);
        assert!(log.ends_with(&cut) && log.len() - cut.len() <= start, "{what}: the damaged bytes are kept");
        let repaired = bytes(&damaged.log());
        assert!(repaired.starts_with(&log[..log.len() - cut.len()]), "{what}: the whole records stay as they were");
        assert!(String::from_utf8_lossy(&repaired).contains("repairCutOrdinal"), "{what}: the log says it was repaired");
        let recovered = process.rig.runs.crashed.lock().unwrap().len();
        let kept = damaged.mark().with_file_name(&draft);
        assert_eq!(kept.exists(), recovered == 0, "{what}: {recovered} recovered");
        assert!(recovered == 1 || bytes(&kept) == bytes(&left.session().join(&draft)), "{what}: the draft no record names is kept");
        goes_on(&handle, "op-again").await;
        said.extend(["next", "re: next"].map(str::to_owned));
        drop(handle);
        process.end().await;
        assert!(damaged.drafts().is_empty(), "{what}: every turn is closed");

        let process = damaged.process().await;
        assert_eq!(window(&*process.opened(&what).await), said, "{what}");
        assert_eq!(process.page().await.expect("the page"), said, "{what}");
        process.end().await;
        assert_eq!(damaged.set_aside(), aside, "{what}: one repair");
    }
}

/// A log that lost a body it needs is not cut, whether or not it is damaged as well: a message is refused with the log as it was,
/// and is taken once the file is back, which is when a damaged one is repaired.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_does_not_cut_a_log_that_lost_a_body() {
    let left = Left::after(&["one"]).await;
    let process = left.process().await;
    let handle = process.opened("before the settings").await;
    store_large_settings(&handle).await;
    turn(&handle, "two", "op-two").await;
    crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(&handle).then_some(())).await;
    left.dir.close_databases();
    drop((handle, process));
    for cut in [false, true] {
        let dead = left.copy();
        if cut {
            dead.damage(dead.frame_of("re: two"));
        }
        let settings = large_files(&dead.dir.path().join("blobs"));
        assert_eq!(settings.len(), 1, "{settings:?}");
        let away = dead.dir.path().join("away");
        std::fs::rename(&settings[0], &away).expect("the settings go");
        let log = bytes(&dead.log());
        let process = dead.process().await;
        let handle = process.opened("the settings gone").await;
        refused(&handle, "op-refused").await;
        drop(handle);
        process.end().await;
        assert!(bytes(&dead.log()) == log, "damaged {cut}: the log was written");
        assert!(dead.set_aside().is_empty(), "damaged {cut}");

        std::fs::rename(&away, &settings[0]).expect("the settings are back");
        let process = dead.process().await;
        let handle = process.opened("the settings back").await;
        let mut said = window(&handle);
        if cut {
            assert_eq!(said.pop().as_deref(), Some(TAIL_GONE));
        }
        goes_on(&handle, "op-next").await;
        assert_went_on(&handle, &said, &format!("damaged {cut}"));
        drop(handle);
        process.end().await;
        assert_eq!(dead.set_aside().len(), usize::from(cut), "damaged {cut}");
    }
}

/// A conversation that goes on from another one reads its records up to where it began: a damaged one it reads is not cut under it,
/// were it the last of them, and one it does not read is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_does_not_cut_a_record_another_conversation_reads() {
    let left = Left::after(&["one"]).await;
    let probe = left.copy();
    probe.damage(probe.frame_of("re: one"));
    let damaged = probe.damage_found().await.ordinal;
    for past in 0..=2 {
        let (base, child) = (left.copy(), ThreadId::from("sess_child_of_base"));
        let process = base.process().await;
        let handle = process.opened("the base").await;
        // The child's first record takes the ordinal its base's records end before.
        let heir = child_of(&base, &handle, child.clone(), damaged + past).await;
        base.dir.close_databases();
        drop((heir, handle, process));
        let base = base.copy();
        base.damage(base.frame_of("re: one"));
        let (log, drafts) = (bytes(&base.log()), base.drafts());
        let process = base.process().await;
        let handle = process.opened("the damaged base").await;
        let listed = async {
            while process.index.owes_projection() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        };
        super::testing::awaiting(|| "the index to be whole".to_owned(), listed).await;
        if past == 0 {
            goes_on(&handle, "op-next").await;
            let opened = process.directory.open_handle(&child, &CallContext::internal("test")).await.expect("the child");
            assert_eq!(window(&opened), ["one"], "the child reads what it did");
        } else {
            let told = refused(&handle, "op-refused").await;
            assert!(told.contains("another conversation"), "past {past}: {told}");
        }
        drop(handle);
        process.end().await;
        assert_eq!(base.set_aside().len(), usize::from(past == 0), "past {past}");
        assert!(past == 0 || (bytes(&base.log()) == log && base.drafts() == drafts), "past {past}: the conversation's files changed");
    }
}

/// The log changes after the conversation was opened on its damage: nothing of what stands there now is cut or written, by the
/// message or by the end of the process, whether it ends whole or torn where the damage was, or holds more behind it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_does_not_cut_a_log_that_changed_since_it_was_opened() {
    let left = Left::after(&["one", DIES]).await;
    left.damage(left.frame_of(DIES));
    let from = left.copy().damage_found().await.offset as usize;
    for what in ["whole", "torn", "longer"] {
        let damaged = left.copy();
        let process = damaged.process().await;
        let handle = process.opened(what).await;
        let mut log = bytes(&damaged.log());
        match what {
            "whole" => log.truncate(from),
            "torn" => log.truncate(from + 20),
            _ => log.extend(b"more"),
        }
        std::fs::write(damaged.log(), &log).expect("the changed log");
        for op in ["op-first", "op-second"] {
            let told = refused(&handle, op).await;
            assert!(told.contains("changed after"), "{what}, {op}: {told}");
        }
        drop(handle);
        process.end().await;
        assert!(bytes(&damaged.log()) == log, "{what}: the log was written");
        assert!(damaged.set_aside().is_empty(), "{what}");
        assert_eq!(damaged.drafts(), left.drafts(), "{what}");
    }
}

/// The damaged bytes cannot be set aside: the log keeps them, the index goes on saying that it is damaged, and once they can the
/// message is taken and the index says that it is whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repair_that_cannot_keep_the_damaged_bytes_leaves_the_log_damaged() {
    let left = Left::after(&["one", DIES]).await;
    left.damage(left.frame_of("re: die here"));
    let (log, drafts) = (bytes(&left.log()), left.drafts());
    let process = left.process().await;
    let handle = process.opened("the damaged log").await;
    let mut said = window(&handle);
    assert_eq!(said.pop().as_deref(), Some(TAIL_GONE));
    // A file in place of the folder the bytes go to.
    let blocked = left.dir.path().join(mixdog_store::schema::migration::QUARANTINE_DIR);
    std::fs::write(&blocked, b"").expect("in the way");
    refused(&handle, "op-refused").await;
    assert!(bytes(&left.log()) == log, "the log was cut");
    assert_eq!(left.drafts(), drafts);
    let (status, damage) = process.index.status_of(left.id.as_str()).await.expect("the row");
    assert!(status == "damaged" && damage.is_some(), "{status}, {damage:?}");
    std::fs::rename(&blocked, left.dir.path().join("away")).expect("out of the way");
    goes_on(&handle, "op-next").await;
    assert_went_on(&handle, &said, "the bytes set aside");
    assert_eq!(left.set_aside().len(), 1);
    process.page().await.expect("the page");
    assert_eq!(process.index.status_of(left.id.as_str()).await.expect("the row"), ("ok".to_owned(), None));
    drop(handle);
    process.end().await;
}

/// What reaches the conversation while its log is repaired waits for the repair and the recovery behind it: the turn the damage cut
/// off is closed in the log before anything newer, and a second message waiting for the same repair is told that it is done.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_comes_during_a_repair_is_written_behind_the_recovered_turn() {
    use super::actor::Inbox;
    let left = Left::after(&["one", DIES]).await;
    left.damage(left.frame_of("re: die here"));
    let process = left.process().await;
    let handle = process.opened("the damaged log").await;
    let (release, held) = std::sync::mpsc::channel();
    super::durability::REPAIR_HOLDS.lock().unwrap().push((left.id.clone(), held));
    let meanwhile = async {
        let cut = async {
            while !String::from_utf8_lossy(&bytes(&left.log())).contains("repairCutOrdinal") {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        };
        super::testing::awaiting(|| "the log to be repaired".to_owned(), cut).await;
        let patch = mixdog_core_api::call::CoreRequest {
            method: mixdog_core_api::ids::Method("thread/header/patch"),
            params: json!({ "threadId": left.id, "set": { "note": "sent meanwhile" } }),
            op: None,
            ctx: CallContext::internal("test"),
        };
        let (tx, mut second) = tokio::sync::oneshot::channel();
        handle.inbox.send(Inbox::Repair { tx }).await.expect("the inbox takes it");
        let letting_go = async {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            assert!(second.try_recv().is_err(), "the second message was answered before the repair ended");
            drop(release);
            second.await.expect("the actor answers").expect("the log is repaired");
        };
        let (patched, ()) = tokio::join!(mixdog_core_api::ThreadHandle::request(&*handle, patch), letting_go);
        patched.expect("the settings are stored");
    };
    tokio::join!(goes_on(&handle, "op-next"), meanwhile);
    crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(&handle).then_some(())).await;
    let closed = left.frame_of("\"interrupted\"");
    for newer in ["sent meanwhile", "re: next"] {
        assert!(closed < left.frame_of(newer), "{newer} was written before the turn the damage cut off was closed");
    }
    assert_eq!(left.set_aside().len(), 1);
    drop(handle);
    process.end().await;
}

/// Another program holds the damaged log while the message comes: nothing is cut, and the message sent once it is free is taken.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repair_that_cannot_read_the_log_is_asked_again() {
    let left = Left::after(&["one", "two"]).await.copy();
    left.damage(left.frame_of("re: two"));
    let log = bytes(&left.log());
    let process = left.process().await;
    let handle = process.opened("the damaged log").await;
    let mut said = window(&handle);
    assert_eq!(said.pop().as_deref(), Some(TAIL_GONE));
    let held = hold(&left.log());
    refused(&handle, "op-held").await;
    drop(held);
    assert!(bytes(&left.log()) == log, "the log was written");
    assert!(left.set_aside().is_empty());
    goes_on(&handle, "op-next").await;
    assert_went_on(&handle, &said, "the log free again");
    assert_eq!(left.set_aside().len(), 1);
    drop(handle);
    process.end().await;
}

/// A power cut in the middle of the last records, at any byte: a file that ends there, or one whose bytes from there on never
/// reached the disk (they read as zeros). The conversation opens with every whole record, its dead turn is closed, and the next
/// open reads the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_log_cut_at_any_byte_of_its_last_records_opens_with_the_whole_ones() {
    use futures::StreamExt;
    let left = Left::after(&["one", DIES]).await;
    let (whole, frames) = (bytes(&left.log()), left.frames());
    // The prompt and its turn's start are one group, stored whole or not at all: the answer's record follows it.
    let Range { start: started, end: answered } = frames[left.frame_of("re: die here")].clone();
    let mut positions = std::collections::BTreeSet::new();
    for frame in &frames[frames.len() - 2..] {
        for cut in [
            frame.start,
            (frame.start + 1).min(frame.end - 1),
            (frame.start + 4).min(frame.end - 1),
            (frame.start + 8).min(frame.end - 1),
            frame.start + (frame.end - frame.start) / 2,
            frame.end.saturating_sub(4).max(frame.start),
            frame.end.saturating_sub(1).max(frame.start),
        ] {
            positions.insert(cut);
        }
    }
    let cuts = positions.into_iter().flat_map(|cut| [(cut, false), (cut, true)]);
    let (left, whole) = (&left, &whole);
    let case = |(cut, zeros): (usize, bool)| async move {
        let what = format!("cut at {cut} of {}, zeros {zeros}", whole.len());
        let damaged = left.copy();
        let mut log = whole[..cut].to_vec();
        if zeros {
            log.resize(whole.len(), 0);
        }
        std::fs::write(damaged.log(), log).expect("the cut log");
        // The index is told of a record once the log has it on disk, so it holds none the cut took: it is built again.
        std::fs::remove_dir_all(damaged.dir.path().join("index")).expect("the index goes");
        let mut before = None;
        for _ in 0..2 {
            let process = damaged.process().await;
            let window = window(&*process.opened(&what).await);
            process.end().await;
            let mut said = vec!["one", "re: one"];
            said.extend((cut >= started).then_some(DIES));
            said.extend((cut >= answered).then_some("re: die here"));
            assert_eq!(window[..said.len()], said, "{what}: {window:?}");
            assert!(!window.iter().any(|line| line.starts_with('<')), "{what}: nothing was lost: {window:?}");
            assert!(before.as_ref().is_none_or(|before| *before == window), "{what}: {before:?} then {window:?}");
            before = Some(window);
        }
        assert!(damaged.drafts().is_empty(), "{what}: the dead turn is closed");
    };
    futures::stream::iter(cuts).for_each_concurrent(8, case).await;
}

/// One row that cannot be read, its record damaged or its body's file gone, is marked in its place; every other row is shown, in
/// the window and on a page, and the row is back once its file is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_row_that_cannot_be_read_is_marked_and_the_others_are_shown() {
    let left = Left::ended(&["one", LONG, "two"]).await;
    let whole = ["one", "re: one", LONG, LONG_ANSWER, "two", "re: two"];
    for (gone, at) in [("a record", 1), ("a file", 3)] {
        let damaged = left.copy();
        let (blobs, away) = (damaged.dir.path().join("blobs"), damaged.dir.path().join("away"));
        if gone == "a file" {
            std::fs::rename(&blobs, &away).expect("the bodies go");
        } else {
            damaged.damage(damaged.frame_of("re: one"));
        }
        let mut marked = whole;
        marked[at] = ROW_GONE;
        let log = bytes(&damaged.log());
        let process = damaged.process().await;
        assert_eq!(window(&*process.opened(gone).await), marked, "{gone}");
        assert_eq!(process.page().await.expect("the page"), marked, "{gone}");
        process.end().await;
        assert!(bytes(&damaged.log()).starts_with(&log), "{gone}: the damaged log was written over");
        if gone == "a file" {
            let _ = std::fs::rename(&blobs, damaged.dir.path().join("made since"));
            std::fs::rename(&away, &blobs).expect("the bodies are back");
            let process = damaged.process().await;
            assert_eq!(window(&*process.opened("the bodies back").await), whole);
            process.end().await;
        }
    }
}

/// A log that cannot be opened says whether asking again can help: a log that holds no conversation never will be one, and only a
/// conversation that is not there is told gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_log_that_cannot_be_opened_is_told_damaged_or_gone() {
    let left = Left::after(&["one"]).await;
    for (what, expected) in [("nothing", "opened"), ("the folder gone", "threadNotFound"), ("every byte zero", "storeDamaged"), ("no byte", "storeDamaged")] {
        let damaged = left.copy();
        let len = bytes(&damaged.log()).len();
        match what {
            "the folder gone" => std::fs::rename(damaged.session(), damaged.dir.path().join("away")).expect("the folder goes"),
            "every byte zero" => std::fs::write(damaged.log(), vec![0; len]).expect("the damaged log"),
            "no byte" => std::fs::write(damaged.log(), b"").expect("the damaged log"),
            _ => {}
        }
        let process = damaged.process().await;
        assert_eq!(answer(process.open().await), expected, "{what}");
        process.end().await;
        if expected == "storeDamaged" {
            assert!(bytes(&damaged.log()).iter().all(|byte| *byte == 0), "{what}: the log was written");
        }
    }
}

/// Gives the conversation settings too large for its log: they are stored beside it.
async fn store_large_settings(handle: &SessionHandle) {
    let patch = mixdog_core_api::call::CoreRequest {
        method: mixdog_core_api::ids::Method("thread/header/patch"),
        params: json!({ "threadId": handle.id, "set": { "note": "x".repeat(300 << 10) } }),
        op: None,
        ctx: CallContext::internal("test"),
    };
    mixdog_core_api::ThreadHandle::request(handle, patch).await.expect("the settings are stored");
}

/// The file of settings the process died with is gone, its log whole: the log takes no write before the file is back, so nothing is
/// recovered over it and the draft of the dead turn stays. With the file back the turn is recovered.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_log_whose_settings_are_lost_opens_and_keeps_the_draft_until_they_are_back() {
    let left = Left::after(&["one"]).await;
    let process = left.process().await;
    let handle = process.opened("before the settings").await;
    store_large_settings(&handle).await;
    turn(&handle, DIES, "op-dies").await;
    let drafted = async {
        let holds_half = |draft: &String| std::fs::read_to_string(left.session().join(draft)).is_ok_and(|text| text.contains(HALF.trim_end()));
        while !left.drafts().iter().any(holds_half) {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    super::testing::awaiting(|| "the draft to be saved".to_owned(), drafted).await;
    left.dir.close_databases();
    drop((handle, process));

    let dead = left.copy();
    let settings = large_files(&dead.dir.path().join("blobs"));
    assert_eq!(settings.len(), 1, "{settings:?}");
    let away = dead.dir.path().join("away");
    std::fs::rename(&settings[0], &away).expect("the settings go");
    let (log, drafts) = (bytes(&dead.log()), dead.drafts());
    let process = dead.process().await;
    let window = window(&*process.opened("the settings gone").await);
    assert_eq!(window[..4], ["one", "re: one", DIES, "re: die here"], "{window:?}");
    assert!(process.rig.runs.crashed.lock().unwrap().is_empty(), "a run was finalized that no log takes");
    assert!(!dead.mark().exists(), "a recovery was marked");
    process.end().await;
    assert!(bytes(&dead.log()) == log, "the log was written");
    assert_eq!(dead.drafts(), drafts);

    std::fs::rename(&away, &settings[0]).expect("the settings are back");
    let process = dead.process().await;
    process.opened("the settings back").await;
    assert_eq!(process.rig.runs.crashed.lock().unwrap().len(), 1, "the dead turn is recovered");
    process.end().await;
    assert!(dead.drafts().is_empty(), "the dead turn is closed");
}

/// The files under `under` too large to be anything but a body stored out of line.
fn large_files(under: &Path) -> Vec<PathBuf> {
    let paths = std::fs::read_dir(under).expect("the folder").map(|entry| entry.expect("an entry").path());
    paths
        .flat_map(|path| match std::fs::metadata(&path).expect("the entry") {
            meta if meta.is_dir() => large_files(&path),
            meta => (meta.len() > 256 << 10).then_some(path).into_iter().collect(),
        })
        .collect()
}

/// `path` held as another program does that lets nobody else read it, until the file is dropped.
#[cfg(windows)]
#[allow(clippy::disallowed_types, reason = "the test holds a file as another program does")]
fn hold(path: &Path) -> std::fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).share_mode(0).open(path).expect("held")
}

/// The settings of the conversation are too large for its log and stored beside it, once as the log's last record and once in the
/// checkpoint a clean end wrote: while another program holds their file the open is to be asked again, and is never told damaged.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settings_another_program_holds_are_asked_again_and_not_told_damaged() {
    let left = Left::after(&["one"]).await;
    let process = left.process().await;
    let handle = process.opened("before the settings").await;
    store_large_settings(&handle).await;
    left.dir.close_databases();
    drop((handle, process));
    let in_the_log = left.copy();
    let process = left.process().await;
    process.opened("to end it cleanly").await;
    process.end().await;
    for (what, folder) in [("the last record", in_the_log), ("the checkpoint", left)] {
        let mut answers = Vec::new();
        for path in large_files(&folder.dir.path().join("blobs")) {
            let process = folder.process().await;
            let held = hold(&path);
            answers.push(answer(process.open().await));
            drop(held);
            assert_eq!(window(&*process.opened("free again").await), ["one", "re: one"], "{what}");
            process.end().await;
        }
        assert!(answers.contains(&"internal"), "{what}: the open reads the settings: {answers:?}");
        assert!(!answers.contains(&"storeDamaged"), "{what}: {answers:?}");
    }
}

/// Another program holds a file of the conversation for a moment: the open and the page are to be asked again, nothing is shown as
/// damaged, and once the file is free everything is there.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_another_program_holds_is_asked_again_and_not_told_damaged() {
    let left = Left::after(&["one", LONG]).await;
    for of_log in [true, false] {
        let damaged = left.copy();
        let process = damaged.process().await;
        let path = if of_log { damaged.log() } else { large_files(&damaged.dir.path().join("blobs")).remove(0) };
        let held = hold(&path);
        assert_eq!(answer(process.open().await), "internal", "log {of_log}");
        assert!(matches!(process.page().await, Err(CoreError::Internal { .. })), "log {of_log}");
        drop(held);
        assert_eq!(window(&*process.opened("free again").await), ["one", "re: one", LONG, LONG_ANSWER], "log {of_log}");
        process.end().await;
    }
}

/// The conversation `child`, made to continue the records of `base`, which `handle` holds, before the ordinal `end`.
async fn child_of(base: &Left, handle: &SessionHandle, child: ThreadId, end: u64) -> Arc<SessionHandle> {
    use mixdog_store::schema::record::Base;
    let spec = super::directory::CreateSpec {
        id: Some(child),
        header: Default::default(),
        base: Some(Base {
            session: base.id.as_str().to_owned().try_into().expect("an id"),
            log_id: handle.log_id.as_ref().to_owned().try_into().expect("a log id"),
            end_ordinal_exclusive: end,
            cut: None,
        }),
        op: None,
        op_audience: None,
        method: mixdog_core_api::ids::Method("thread/start"),
        params: Value::Null,
        seed: None,
        settings: None,
        starting: None,
    };
    let heir = handle.directory.upgrade().expect("the directory").create(spec).await.expect("the child");
    crate::eventually_on!(&[&heir.cell.stepped], || settled_idle(&heir).then_some(())).await;
    heir
}

/// A conversation continuing another one's log, whose folder is gone: damaged, not gone, and it is back once the folder is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_conversation_whose_base_is_gone_is_told_damaged() {
    // A copy: the first process still holds its log open, and Windows moves no folder with an open file in it.
    let base = Left::after(&["one"]).await.copy();
    let child = ThreadId::from("sess_child_of_base");
    let process = base.process().await;
    let handle = process.opened("the base").await;
    drop((child_of(&base, &handle, child.clone(), base.frames().len() as u64).await, handle));
    process.end().await;
    let sessions = base.dir.path().join("sessions");
    let left = Left { id: child, dir: base.dir };
    std::fs::rename(sessions.join(base.id.as_str()), sessions.join("away")).expect("the base goes");
    let process = left.process().await;
    assert_eq!(answer(process.open().await), "storeDamaged");
    std::fs::rename(sessions.join("away"), sessions.join(base.id.as_str())).expect("the base is back");
    assert_eq!(window(&*process.opened("the base back").await), ["one", "re: one"]);
    process.end().await;
}

/// Recovers a turn as [`PartialRecovery`] does and keeps what the mark on disk said meanwhile. `panics`: after a panic, which a
/// test's process outlives.
struct Marked {
    mark: PathBuf,
    panics: bool,
    said: std::sync::Mutex<Option<Value>>,
}

impl Marked {
    fn over(left: &Left, panics: bool) -> Arc<Self> {
        Arc::new(Self { mark: left.mark(), panics, said: Default::default() })
    }

    fn said(&self) -> Option<Value> {
        self.said.lock().expect("what the mark said").take()
    }
}

impl RunFactory for Marked {
    fn start(&self, run: super::seams::RunStart) -> std::pin::Pin<Box<dyn Future<Output = RunOutcome> + Send>> {
        PartialRecovery.start(run)
    }

    fn crashed(&self, run: super::CrashedRun) -> super::CrashedRows {
        if self.panics {
            let told: std::thread::Result<()> = std::panic::catch_unwind(|| panic!("a draft that cannot be recovered"));
            assert!(told.is_err());
        }
        *self.said.lock().expect("what the mark said") = Some(serde_json::from_slice(&bytes(&self.mark)).expect("a recovery is marked"));
        PartialRecovery.crashed(run)
    }
}

/// The recovery of a turn ends the core again and again, by a panic or without a word: the draft outlives as many deaths as a power
/// cut may cause, then the conversation opens without it and says so once, with the draft kept as it was for a repair.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_recovery_that_keeps_ending_the_core_is_left_out_and_its_draft_is_kept() {
    let left = Left::after(&["one", DIES]).await;
    let draft = left.drafts().remove(0);
    let (recovered, left_out) = (["one", "re: one", DIES, "re: die here", HALF.trim_end()], ["one", "re: one", DIES, "re: die here", "<recovery-left-out>"]);
    let write_mark = |of: &Left, mark: &Value| {
        std::fs::create_dir_all(of.mark().parent().expect("its folder")).expect("the folder of the mark");
        std::fs::write(of.mark(), mark.to_string()).expect("the mark");
    };
    for (panics, deaths) in [(true, 2), (false, 3)] {
        let dead = left.copy();
        for death in 1..=deaths {
            let what = format!("panics {panics}, death {death}");
            let dying = dead.copy();
            let runs = Marked::over(&dying, panics);
            let process = dying.process_over(Some(runs.clone())).await;
            assert_eq!(window(&*process.opened(&what).await), recovered, "{what}");
            dying.mark_gone(&what).await;
            process.end().await;
            // The death: the folder as the recovery found it, with the mark it stood under, of a process that is no more.
            let mut mark = runs.said().expect("the recovery ran");
            assert_eq!(mark["starts"], death, "{what}");
            assert_eq!(mark["panicked"] == true, panics, "{what}");
            mark["boot"] = json!("of a dead process");
            write_mark(&dead, &mark);
        }
        for open in ["the open that leaves it out", "the open after"] {
            let what = format!("panics {panics}, {open}");
            let runs = Marked::over(&dead, panics);
            let process = dead.process_over(Some(runs.clone())).await;
            let handle = process.opened(&what).await;
            crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(&handle).then_some(())).await;
            assert_eq!(window(&handle), left_out, "{what}");
            assert_eq!(process.page().await.expect("the page"), left_out, "{what}");
            dead.mark_gone(&what).await;
            process.end().await;
            assert_eq!(runs.said(), None, "{what}: the draft was recovered");
        }
        assert!(dead.drafts().is_empty(), "panics {panics}: the draft is out of the session's folder");
        let kept = bytes(&dead.mark().with_file_name(&draft));
        assert!(kept == bytes(&left.session().join(&draft)), "panics {panics}: the draft is kept as it was");
        let data = || dead.dir.path().to_path_buf();
        let hooks = super::purge::FileHooks::new(super::purge::FileOwners {
            data_dir: data(),
            mixdog_home: data(),
            maintenance: mixdog_rt::testing::tokens().maintenance_io,
            read_state: Arc::new(mixdog_tools::fs::ReadState::new(None)),
            memory: None,
            transcripts: None,
        });
        hooks.compaction_archive.purge(dead.id.as_str(), &[]).await;
        assert!(!dead.mark().parent().expect("its folder").exists(), "panics {panics}: the user's delete takes the kept draft along");
    }

    // What a mark says of other turns is not said of these.
    write_mark(&left, &json!({ "boot": "of a dead process", "starts": 9, "panicked": true, "runs": ["another turn"] }));
    let process = left.process_over(Some(Marked::over(&left, false))).await;
    assert_eq!(window(&*process.opened("a mark of another turn").await), recovered);
    process.end().await;
}

/// A recovery that cannot be marked, the mark there unreadable for a moment or the disk taking none, does not run: the open is to be
/// asked again, with the log and the draft as they were, and recovers once it can be marked.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_recovery_that_cannot_be_marked_waits_for_an_open_that_can() {
    let left = Left::after(&["one", DIES]).await;
    for unreadable in [true, false] {
        let dead = left.copy();
        let (log, drafts) = (bytes(&dead.log()), dead.drafts());
        // Neither a folder in place of the mark nor a file in place of its folder's parent can be read or written as what it is.
        let blocked = if unreadable { dead.mark() } else { dead.dir.path().join("session-recovery") };
        std::fs::create_dir_all(blocked.parent().expect("its folder")).expect("the folder");
        if unreadable {
            std::fs::create_dir(&blocked).expect("in the way");
        } else {
            std::fs::write(&blocked, b"").expect("in the way");
        }
        let runs = Marked::over(&dead, false);
        let process = dead.process_over(Some(runs.clone())).await;
        assert_eq!(answer(process.open().await), "internal", "unreadable {unreadable}");
        assert_eq!(runs.said(), None, "unreadable {unreadable}: a recovery ran unmarked");
        assert!(bytes(&dead.log()) == log, "unreadable {unreadable}: the log was written");
        assert_eq!(dead.drafts(), drafts, "unreadable {unreadable}");
        std::fs::rename(&blocked, dead.dir.path().join("away")).expect("out of the way");
        assert_eq!(window(&*process.opened("it can be marked").await), ["one", "re: one", DIES, "re: die here", HALF.trim_end()], "unreadable {unreadable}");
        assert!(runs.said().is_some(), "unreadable {unreadable}");
        process.end().await;
    }
}
