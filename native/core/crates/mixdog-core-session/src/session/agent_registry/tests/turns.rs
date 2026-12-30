//! Turn starts, ends, closes and aborts on a worker's row and session record.

use super::*;

/// `ask-turn-settle.mjs:137-139` stamps every completed turn; a turn start lifts the owner's release (`worker-index.mjs:59`).
#[tokio::test(start_paused = true)]
async fn a_completed_turn_stamps_the_session_and_a_turn_start_lifts_the_release() {
    use std::sync::atomic::AtomicUsize;

    use crate::eventually_on;
    use crate::session::seams::RunOutcome;
    use crate::session::tests::turn;

    let runs = Arc::new(AtomicUsize::new(0));
    let counter = runs.clone();
    let world = turn_world(Arc::new(move |run| {
        let first = counter.fetch_add(1, Ordering::SeqCst) == 0;
        Box::pin(async move {
            if !first {
                run.cancel.cancelled().await;
                return RunOutcome::Interrupted;
            }
            RunOutcome::Completed(Default::default())
        })
    }))
    .await;
    let TurnWorld { handle, id, registry, rig, .. } = &world;

    turn(handle, "one", "op-1").await;
    let stamped = eventually_on!(&[&handle.cell.stepped], || {
        let header = handle.cell.header.load_full();
        header.contains_key("lastTurnCompletedAt").then(|| (*header).clone())
    })
    .await;
    assert_eq!(stamped["closeProvenance"], json!(1));
    assert!(stamped["lastTurnCompletedAt"].is_number());

    registry.mark_released(std::slice::from_ref(id));
    assert!(rig.store.map(id).is_some_and(|m| m.contains_key("releasedAt")));
    turn(handle, "two", "op-2").await;
    eventually_on!(&[&handle.cell.stepped], || handle.cell.run.load().is_some().then_some(())).await;
    assert!(rig.store.map(id).is_none(), "the turn start lifted the release");
    assert_eq!(runs.load(Ordering::SeqCst), 2);
}

/// An owner close (`bumpSessionGenerationAttempt` with `ownerClose`) stamps the session durably, then cancels its running turn,
/// leaving it open.
#[tokio::test(start_paused = true)]
async fn an_owner_close_stamps_the_session_and_cancels_its_running_turn() {
    use mixdog_agent::agent_tool::host::Sessions;

    use crate::eventually_on;
    use crate::session::seams::RunOutcome;
    use crate::session::tests::idle;
    use crate::session::tests::turn;

    let world = turn_world(Arc::new(|run| {
        Box::pin(async move {
            run.cancel.cancelled().await;
            RunOutcome::Interrupted
        })
    }))
    .await;
    let TurnWorld { handle, id, .. } = &world;
    turn(handle, "work", "op-1").await;
    eventually_on!(&[&handle.cell.stepped], || handle.cell.run.load().is_some().then_some(())).await;

    let statusline = Arc::new(Statusline::default());
    let shells = Arc::new(ClosedShells::default());
    let sessions = sessions_over(&world, statusline.clone(), shells.clone());
    let options = mixdog_agent::agent_tool::host::CloseOptions { tombstone: false, owner_close: true };
    assert!(sessions.close_session(id, "cli-agent-close", options).await);
    assert_eq!(
        world._srig.side.forgets.lock().unwrap().last(),
        Some(&(id.clone(), crate::session::turn_ops::SideEnd::Detach)),
        "the agent close is a detach: the warm chain ends, its touch stays"
    );
    // `cancelOwnedShellTrees(id)` (`session-close.mjs:184`).
    assert_eq!(*shells.0.lock().unwrap(), [id.clone()]);
    eventually_on!(&[&handle.cell.stepped], || idle(handle).then_some(())).await;
    let header = handle.cell.header.load_full();
    assert_eq!(header["ownerClosedAt"], json!(NOW));
    assert_eq!(header["detachedReason"], json!("cli-agent-close"));
    assert!(header["generation"].as_f64().is_some_and(|generation| generation >= 1.0), "the close moves the generation on (`lifecycle-barriers.mjs:272`)");
    assert_ne!(header.get("closed"), Some(&json!(true)), "the session stays open");
    sessions.clear_statusline_route(id);
    assert_eq!(*statusline.0.lock().unwrap(), [id.clone()]);
}

/// A worker cancelled mid-turn: a scan reads `cancelling` only while the turn unwinds. The turn's end confirms the cancel, and
/// a scan that rebuilds the row after the owner's release still reads it confirmed, with its finish.
#[tokio::test(start_paused = true)]
async fn a_scan_after_a_cancelled_workers_release_reads_the_cancel_confirmed() {
    use crate::session::seams::RunOutcome;
    use crate::session::tests::{settled_idle, turn};
    use mixdog_agent::agent_tool::host::{CloseOptions, Registry, Sessions};

    let unwound = Arc::new(tokio::sync::Notify::new());
    let gate = unwound.clone();
    let world = turn_world(Arc::new(move |run| {
        let gate = gate.clone();
        Box::pin(async move {
            run.cancel.cancelled().await;
            gate.notified().await;
            RunOutcome::Interrupted
        })
    }))
    .await;
    let TurnWorld { handle, id, registry, rig, .. } = &world;
    rig.store.write(id, Some(worker_row(id, "w1", json!({ "status": "running", "stage": "tool_running" }))));
    registry.reload().await.unwrap();
    let scanned = async || {
        let session = registry.session_of(id).await.expect("the session");
        let mut st = registry.lock();
        assert!(registry.scan_upsert(&mut st, &session, "w1", &HashMap::new()));
        drop(st);
        rig.store.map(id).expect("the row")
    };
    let shown = |row: &Row| (clean(row.get("status")), clean(row.get("stage")), stamp_ms(row.get("finishedAt")) > 0.0);

    turn(handle, "work", "op-1").await;
    crate::eventually_on!(&[&handle.cell.stepped], || handle.cell.run.load().is_some().then_some(())).await;
    let sessions = sessions_over(&world, Arc::new(Statusline::default()), Arc::new(ClosedShells::default()));
    assert!(sessions.close_session(id, "cli-agent-close", CloseOptions { tombstone: false, owner_close: true }).await);
    handle.cell.progress.send_modify(|progress| progress.cancelling());
    assert_eq!(shown(&scanned().await), ("cancelled".into(), "cancelling".into(), false), "still unwinding: not confirmed");

    unwound.notify_one();
    crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(handle).then_some(())).await;
    assert_eq!(handle.runtime_stage(), None, "the unwound turn leaves no runtime entry");
    let confirmed = ("cancelled".to_owned(), "cancelled".to_owned(), true);
    assert_eq!(shown(&rig.store.map(id).expect("the row")), confirmed, "the turn's end confirms the cancel");

    registry.release_closed_at(&lead("lead-a"), Some("w1"), id, &[], None);
    assert!(rig.store.map(id).is_some_and(|map| map.contains_key("releasedAt") && !map.contains_key("sessionId")), "the release takes the row");
    assert_eq!(shown(&scanned().await), confirmed, "the rebuilt row stays confirmed");

    // A later turn no listener saw start, in the same millisecond: the row still holds the first turn's cancel, which does not
    // confirm this one's.
    turn(handle, "more", "op-2").await;
    crate::eventually_on!(&[&handle.cell.stepped], || handle.cell.run.load().is_some().then_some(())).await;
    assert!(sessions.close_session(id, "cli-agent-close", CloseOptions { tombstone: false, owner_close: true }).await);
    handle.cell.progress.send_modify(|progress| progress.cancelling());
    assert_eq!(shown(&scanned().await), ("cancelled".into(), "cancelling".into(), false), "the second turn is still unwinding");

    unwound.notify_one();
    crate::eventually_on!(&[&handle.cell.stepped], || settled_idle(handle).then_some(())).await;
    assert_eq!(shown(&scanned().await), confirmed, "the second turn's end confirms its cancel");
}

/// A row whose cancel is confirmed keeps its stage and its finish when a scan runs before the runtime stage left `cancelling`.
#[tokio::test]
async fn a_late_cancelling_stage_does_not_reopen_a_confirmed_cancel() {
    struct Unwinding;
    impl LiveSessions for Unwinding {
        fn loaded(&self) -> Vec<String> {
            Vec::new()
        }
        fn header(&self, _: &str) -> Option<Row> {
            None
        }
        fn running(&self, _: &str) -> bool {
            false
        }
        fn has_live_work(&self, _: &str) -> bool {
            false
        }
        fn runtime_stage(&self, _: &str) -> Option<String> {
            Some("cancelling".into())
        }
        fn while_idle(&self, _: &str, at: &mut dyn FnMut() -> bool) -> bool {
            at()
        }
    }
    let rig = Rig::new();
    let header = session("s-a", "a", &at(NOW - HOUR), json!({ "status": "cancelled", "lastUsedAt": at(NOW) }));
    let row = worker_row("s-a", "a", json!({ "status": "cancelled", "stage": "cancelled", "finishedAt": at(NOW - 1_000), "updatedAt": at(NOW - 1_000) }));
    rig.store.write("s-a", Some(row));
    let registry = AgentRegistry::new(rig.store.clone(), Arc::new(Unwinding), Arc::new(Hour), rig.clock.clone());
    registry.reload().await.unwrap();
    {
        let mut st = registry.lock();
        assert!(registry.scan_upsert(&mut st, &header, "a", &HashMap::new()));
    }
    let stored = rig.store.map("s-a").expect("the row");
    assert_eq!((&stored["stage"], &stored["finishedAt"]), (&json!("cancelled"), &json!(at(NOW - 1_000))));
}
/// `abortSessionTurn(id, reason)` for a session no outer turn holds.
#[tokio::test(start_paused = true)]
async fn an_abort_of_a_running_turn_ends_it_with_the_abort_text() {
    use crate::eventually_on;
    use crate::session::seams::RunOutcome;
    use crate::session::tests::idle;
    use crate::session::tests::turn;

    let aborted: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
    let seen = aborted.clone();
    let world = turn_world(Arc::new(move |run| {
        let seen = seen.clone();
        Box::pin(async move {
            run.cancel.cancelled().await;
            *seen.lock().unwrap() = Some(run.signal.reason());
            RunOutcome::Interrupted
        })
    }))
    .await;
    let TurnWorld { handle, id, directory, .. } = &world;
    turn(handle, "again", "op-2").await;
    eventually_on!(&[&handle.cell.stepped], || handle.cell.run.load().is_some().then_some(())).await;
    assert!(directory.abort_session_turn(&handle.id, "login-required"));
    eventually_on!(&[&handle.cell.stepped], || idle(handle).then_some(())).await;
    assert_eq!(aborted.lock().unwrap().as_deref(), Some(format!("Session \"{id}\" closed: abortSessionTurn (reason=login-required)").as_str()));
    assert!(!directory.abort_session_turn(&mixdog_core_api::ids::ThreadId::from("sess_none"), "x"));
}

/// The commands a session has running are shown to its lead, and looked after by the check-ins, as left ones once no turn of the
/// agent runs.
#[tokio::test(start_paused = true)]
async fn an_agents_commands_are_left_only_while_no_turn_of_it_runs() {
    use mixdog_agent::agent_tool::views::Workers;

    use crate::eventually_on;
    use crate::session::seams::RunOutcome;
    use crate::session::tests::idle;
    use crate::session::tests::turn;

    struct OneJobEach;
    #[async_trait]
    impl mixdog_core_run::run_host::progress::WaitedJobs for OneJobEach {
        fn silence(&self, _: &[String], _: i64) -> Option<mixdog_agent::agent_tool::progress::ToolSilence> {
            None
        }
        async fn commands_of(&self, sessions: &[String]) -> Vec<Vec<String>> {
            sessions.iter().map(|session| vec![format!("task-1 of {session}")]).collect()
        }
    }
    let release = Arc::new(tokio::sync::Notify::new());
    let gate = release.clone();
    let world = turn_world(Arc::new(move |_| {
        let gate = gate.clone();
        Box::pin(async move {
            gate.notified().await;
            RunOutcome::Completed(Default::default())
        })
    }))
    .await;
    let TurnWorld { handle, id, directory, registry, rig, .. } = &world;
    let threads = Arc::new(crate::session::thread_state::SessionThreads::new(directory.clone()));
    let workers = super::super::workers::AgentWorkers::new(directory.clone(), threads.clone(), registry.clone(), Arc::new(OneJobEach), rig.clock.clone());
    let sessions = ["sess_other".to_owned(), id.clone()];
    let left = async || {
        let commands = workers.left_commands(&sessions).await;
        assert_eq!(commands[0], ["task-1 of sess_other"]);
        (commands[1].len(), world._srig.wakes.agent_left(&handle.id))
    };
    assert_eq!(left().await, (1, false), "a person's own session");
    ThreadState::patch_header(&*threads, &handle.id, obj(json!({ "owner": "agent" })), Vec::new()).await.expect("the header patch");
    assert_eq!(left().await, (1, true));
    turn(handle, "work", "op-1").await;
    eventually_on!(&[&handle.cell.stepped], || handle.cell.run.load().is_some().then_some(())).await;
    assert_eq!(left().await, (0, false), "its turn looks after them");
    release.notify_one();
    eventually_on!(&[&handle.cell.stepped], || idle(handle).then_some(())).await;
    assert_eq!(left().await, (1, true));
}
