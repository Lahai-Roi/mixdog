//! Jobs another runtime ran: recovered, reconciled and unknown records.

use super::*;

/// The ownership record and logs of a job another runtime ran, as it left them in `rig`'s log folder.
fn kept_job(rig: &Rig, id: &str, record: serde_json::Value, stdout: &str) {
    let jobs = rig.dir.path().join("l");
    std::fs::create_dir_all(jobs.join(id).parent().unwrap()).unwrap();
    std::fs::write(jobs.join(format!("{id}.owner.json")), record.to_string()).unwrap();
    std::fs::write(jobs.join(format!("{id}.stdout.log")), stdout).unwrap();
    std::fs::write(jobs.join(format!("{id}.stderr.log")), "").unwrap();
}

fn rig_with_kept_jobs() -> Rig {
    let rig = rig();
    let gone = std::process::id().wrapping_add(1);
    let (started, finished) = (golden_ms(), golden_ms() + 2000);
    kept_job(
        &rig,
        "task-done",
        serde_json::json!({"pid": gone, "state": "finished", "background": true, "ownerSessionId": "t", "command": "echo DONE", "cwd": "/w",
            "startedAtMs": started, "status": "completed", "exitCode": 0, "timedOut": false, "signal": null, "error": null, "finishedAtMs": finished}),
        "DONE\n",
    );
    kept_job(
        &rig,
        "task-live",
        serde_json::json!({"pid": gone, "state": "running", "background": true, "ownerSessionId": "t", "command": "sleep 9", "cwd": "/w", "startedAtMs": started}),
        "",
    );
    kept_job(&rig, "task-fg", serde_json::json!({"pid": gone, "state": "finished"}), "FG\n");
    rig
}

#[tokio::test]
async fn an_ended_job_another_runtime_ran_reads_as_recovered_and_cannot_be_cancelled() {
    let rig = rig_with_kept_jobs();
    let c = ctx(&rig, "c1");
    let read = body(rig.task.call(&c, serde_json::json!({"action": "read", "task_id": "task-done"})).await);
    assert!(
        read.starts_with("background task\ntask_id: task-done\nsurface: shell\nstatus: completed\nexit_code: 0\nstarted: 2026-01-02T03:04:05.678Z\nfinished: 2026-01-02T03:04:07.678Z\nrecovered: true\nlogs: "),
        "{read}"
    );
    assert!(read.contains("task-done.{stdout,stderr}.log\n\n[stdout]\nDONE"), "{read}");
    assert_eq!(body(rig.task.call(&c, serde_json::json!({"action": "cancel", "task_id": "task-done"})).await), "Error: task already completed: task-done");
}

/// The short id is made from the job's own, so it still names the job after a restart, and on another PC.
#[tokio::test]
async fn a_recovered_job_answers_to_its_short_id() {
    let rig = rig_with_kept_jobs();
    let note = "<task-notification>\n<task-id>task-done</task-id>\n<status>completed</status>\n<summary>Shell task \"x\"</summary>\n</task-notification>";
    let short = mixdog_protocol::short_note::short_note(note).unwrap();
    let id = short.strip_prefix("<task id=\"").and_then(|rest| rest.split_once('"')).unwrap().0;
    assert!(id.starts_with('b') && id.len() == 7, "{id}");
    let read = body(rig.task.call(&ctx(&rig, "c1"), serde_json::json!({"action": "read", "task_id": id})).await);
    assert!(read.starts_with("background task\ntask_id: task-done\n") && read.contains("DONE"), "{read}");
}

#[tokio::test]
async fn a_job_another_runtime_left_running_can_be_neither_read_nor_controlled() {
    let rig = rig_with_kept_jobs();
    let c = ctx(&rig, "c1");
    assert_eq!(
        body(rig.task.call(&c, serde_json::json!({"action": "read", "task_id": "task-live"})).await),
        "Error: task state is unavailable after restart: task-live"
    );
    assert_eq!(
        body(rig.task.call(&c, serde_json::json!({"action": "cancel", "task_id": "task-live"})).await),
        "Error: task process control is unavailable after restart: task-live"
    );
    let control = ShellControl::new(rig.runtime.clone(), rig.manager.clone());
    assert_eq!(
        control.stop_job(&ThreadId::from("t"), "task-live").await,
        serde_json::json!({ "stopped": false, "error": "task process control is unavailable after restart: task-live" })
    );
}

/// What an earlier runtime may have left running keeps its session's TEMP: every record that does not say the tree is gone.
#[tokio::test]
async fn the_commands_an_earlier_runtime_may_have_left_are_told_with_their_owner() {
    let rig = rig();
    let record = |pid: u32, gone: serde_json::Value| serde_json::json!({"pid": pid, "ownerSessionId": "t", "state": "finished", "processTreeGone": gone});
    kept_job(&rig, "task-gone", record(11, true.into()), "");
    kept_job(&rig, "task-left", record(12, false.into()), "");
    kept_job(&rig, "task-cut", serde_json::json!({"pid": 13, "ownerSessionId": "u"}), "");
    let mut left = rig.runtime.earlier_commands(&CancellationToken::new()).await.expect("the records read");
    left.sort_by_key(|(_, pid)| *pid);
    assert_eq!(left, [(ThreadId::from("t"), 12), (ThreadId::from("u"), 13)]);
}

#[tokio::test]
async fn a_foreground_record_and_another_threads_job_are_unknown() {
    let rig = rig_with_kept_jobs();
    let c = ctx(&rig, "c1");
    assert_eq!(body(rig.task.call(&c, serde_json::json!({"action": "read", "task_id": "task-fg"})).await), "Error: task not found: task-fg");
    let mut other = ctx(&rig, "c2");
    other.thread_id = ThreadId::from("other");
    assert_eq!(body(rig.task.call(&other, serde_json::json!({"action": "read", "task_id": "task-done"})).await), "Error: task not found: task-done");
}

#[tokio::test]
async fn the_list_shows_the_threads_recovered_jobs() {
    let rig = rig_with_kept_jobs();
    let record = |command: &str, description: serde_json::Value| serde_json::json!({"pid": 1, "state": "running", "background": true, "ownerSessionId": "t", "command": command, "description": description, "cwd": "/w", "startedAtMs": golden_ms()});
    let script = "python3 - <<'EOF'\nprint(1)\nEOF";
    kept_job(&rig, "task-said", record(script, "Read the usage table".into()), "");
    kept_job(&rig, "task-script", record(script, JsonValue::Null), "");
    let c = ctx(&rig, "c1");
    let listed = body(rig.task.call(&c, serde_json::json!({"action": "list"})).await);
    let mut lines: Vec<&str> = listed.lines().collect();
    lines[2..].sort_unstable();
    assert_eq!(
        lines,
        [
            "background tasks: 0",
            "[recovered shell tasks]",
            "- task-done shell completed recovered=true label=echo DONE",
            "- task-live shell state-unavailable recovered=true label=sleep 9",
            "- task-said shell state-unavailable recovered=true label=Read the usage table",
            "- task-script shell state-unavailable recovered=true label=python3 -",
        ]
    );
}

#[tokio::test]
async fn a_background_job_a_gone_runtime_left_running_ends_as_failed_and_its_owner_is_told() {
    let told = Arc::new(Told::default());
    let rig = rig_full(Arc::new(OsPromptElevation), Some(told.clone()));
    let (gone, live) = (std::process::id().wrapping_add(1), std::process::id().wrapping_add(2));
    let running = |pid: u32, command: &str| serde_json::json!({"pid": pid, "state": "running", "background": true, "ownerSessionId": "t", "command": command, "cwd": "/w", "startedAtMs": golden_ms()});
    kept_job(&rig, "task-lost", running(gone, "ping -n 300 host"), "Reply from host\n");
    kept_job(&rig, "task-elsewhere", running(live, "sleep 9"), "");
    kept_job(&rig, "task-fg", serde_json::json!({"pid": gone, "state": "running"}), "");
    let started: Arc<dyn Fn(u32) -> Option<u64> + Send + Sync> = Arc::new(move |pid: u32| (pid == live).then_some(0));

    rig.runtime.reconcile_lost_jobs(started.clone()).await;
    let notices = told.0.lock().unwrap().clone();
    assert_eq!(notices.len(), 1, "{notices:?}");
    let (owner, what, text) = &notices[0];
    assert_eq!((owner.as_str(), what.as_str()), ("t", "shell/task-lost/failed"));
    assert!(
        text.starts_with("<task-notification>\n<task-id>task-lost</task-id>\n<status>failed</status>\n<summary>Shell task \"ping -n 300 host\"</summary>"),
        "{text}"
    );
    assert!(text.contains("[stdout]\nReply from host"), "{text}");
    assert!(
        text.ends_with("<error>daemon restarted while this shell task was running; its outcome was lost. Re-run the command if the result is still needed.</error>\n</task-notification>"),
        "{text}"
    );
    let read = body(rig.task.call(&ctx(&rig, "c1"), serde_json::json!({"action": "read", "task_id": "task-lost"})).await);
    assert!(
        read.contains("\nstatus: failed\n")
            && read.contains("\nerror: daemon restarted while this shell task was running;")
            && read.contains("\nrecovered: true\n"),
        "{read}"
    );
    assert_eq!(
        body(rig.task.call(&ctx(&rig, "c2"), serde_json::json!({"action": "read", "task_id": "task-elsewhere"})).await),
        "Error: task state is unavailable after restart: task-elsewhere"
    );

    rig.runtime.reconcile_lost_jobs(started).await;
    assert_eq!(told.0.lock().unwrap().len(), 1, "an ended job is told once");
}

/// The pid of a lost job may name another process by the next start (after a reboot, or on a busy computer): one that started after
/// the job's record was last written is none of the job's, whose owner is told. The record needs no field for it, so one an
/// earlier version wrote is judged alike; a process that started before, or whose start cannot be read, counts as the job's.
#[tokio::test]
async fn a_pid_another_process_took_over_since_is_no_running_job() {
    let told = Arc::new(Told::default());
    let rig = rig_full(Arc::new(OsPromptElevation), Some(told.clone()));
    for (id, pid) in [("task-reused", 11), ("task-lives", 12), ("task-unreadable", 13)] {
        kept_job(
            &rig,
            id,
            serde_json::json!({"pid": pid, "state": "running", "background": true, "ownerSessionId": "t", "command": "sleep 9", "cwd": "/w", "startedAtMs": golden_ms()}),
            "",
        );
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    rig.runtime
        .reconcile_lost_jobs(Arc::new(move |pid: u32| match pid {
            11 => Some(now + 60_000),
            12 => Some(now - 60_000),
            13 => Some(0),
            _ => None,
        }))
        .await;
    let told_of: Vec<String> = told.0.lock().unwrap().iter().map(|(_, what, _)| what.clone()).collect();
    assert_eq!(told_of, ["shell/task-reused/failed"]);
    let mut held = rig.runtime.held_by(&ThreadId::from("t")).await.unwrap();
    held.sort();
    assert_eq!(held, ["task-lives", "task-reused", "task-unreadable"], "the ended one still answers a read, the others' completions are still to come");
    let read = body(rig.task.call(&ctx(&rig, "r"), serde_json::json!({"action": "read", "task_id": "task-reused"})).await);
    assert!(read.contains("\nstatus: failed\n"), "{read}");
}

/// A task id once was `task-` and the call id as it stood: a session's own mark in it (`~1` after a compaction), and what its
/// provider put there. Each record written under such an id is found after a restart, told of once, and read by that id; the
/// ones whose names Windows takes for a stream (`:`) or a folder (`/`) are in no listing and are found by the work they hold.
#[tokio::test]
async fn a_job_left_running_is_told_of_whatever_its_call_id_holds() {
    use mixdog_core_api::work_provenance::WorkProvenance;

    let told = Arc::new(Told::default());
    let rig = rig_full(Arc::new(OsPromptElevation), Some(told.clone()));
    let ids = ["task-call_0~1", "task-call_0~3.2", "task-c~~1", "task-functions.shell:0", "task-functions.read/0"];
    let store = mixdog_store::work_provenance::WorkProvenanceStore::open;
    let (path, durability) = (rig.dir.path().join("work-provenance.json"), mixdog_rt::testing::tokens().durability_io);
    let earlier = store(path.clone(), durability).await.unwrap();
    let gone = std::process::id().wrapping_add(1);
    for id in ids {
        drop(earlier.admit(left_shell(id, "shell-bg")).await.unwrap());
        kept_job(
            &rig,
            id,
            serde_json::json!({"pid": gone, "state": "running", "background": true, "ownerSessionId": "t", "command": "sleep 9", "cwd": "/w", "startedAtMs": golden_ms()}),
            "seen\n",
        );
    }
    drop(earlier);
    rig.runtime.set_provenance(store(path, durability).await.unwrap());
    rig.runtime.reconcile_lost_jobs(Arc::new(|_| None)).await;
    let mut told_of: Vec<String> = told.0.lock().unwrap().iter().map(|(_, what, _)| what.clone()).collect();
    told_of.sort();
    let mut wanted = ids.map(|id| format!("shell/{id}/failed"));
    wanted.sort();
    assert_eq!(told_of, wanted);
    for id in ids {
        let read = body(rig.task.call(&ctx(&rig, "r"), serde_json::json!({"action": "read", "task_id": id})).await);
        assert!(read.contains("\nstatus: failed\n") && read.contains("[stdout]\nseen"), "{id}: {read}");
    }
    rig.runtime.reconcile_lost_jobs(Arc::new(|_| None)).await;
    assert_eq!(told.0.lock().unwrap().len(), ids.len(), "each is told of once");
    // An id that reaches outside the folder names no job.
    std::fs::write(rig.dir.path().join("task-x.owner.json"), "{}").unwrap();
    for id in ["task-a/../../task-x", "task-", "../task-x", "note"] {
        let read = body(rig.task.call(&ctx(&rig, "r"), serde_json::json!({"action": "read", "task_id": id})).await);
        assert_eq!(read, format!("Error: task not found: {id}"));
    }
}

/// The work record an earlier runtime left of the shell job `task`.
fn left_shell(task: &str, operation: &str) -> mixdog_core_api::work_provenance::LaunchProvenance {
    mixdog_core_api::work_provenance::LaunchProvenance {
        task_id: task.into(),
        kind: mixdog_core_api::work_provenance::WorkKind::ShellJob,
        origin_thread: "t".into(),
        turn_id: Some("turn-1".into()),
        tool_call_id: None,
        parent_task_id: None,
        operation: Some(operation.into()),
        label: None,
        worker_session_id: None,
        worker_turn_id: None,
        queued_id: None,
        owns_worker_session: false,
        promoted: false,
        has_survivors: false,
        host_pid: 0,
        runtime_id: String::new(),
        state: mixdog_core_api::work_provenance::WorkState::Admitted,
        admitted_at_ms: 1_000,
        settled_at_ms: None,
        completion_qid: None,
    }
}

/// Two conversations whose providers number their calls alike (`call_0`): each has its own task, logs and process, and
/// neither reads, stops or replaces the other's.
#[tokio::test]
async fn two_conversations_with_the_same_call_id_share_no_task() {
    let rig = rig();
    let mut config = rig.runtime.config.clone_for_test();
    config.task_id = task_id_of;
    let runtime = ExecRuntime::new(config);
    let (shell, task) = (ShellTool::new(runtime.clone()), TaskTool::new(runtime.clone()));
    let mut started = Vec::new();
    for thread in ["t", "other"] {
        let mut c = ctx(&rig, "functions.shell:0");
        c.thread_id = ThreadId::from(thread);
        let out = shell.call(&c, serde_json::json!({"command": "sleep 100", "background": true})).await.unwrap();
        let id = out.meta.unwrap()["executionId"].as_str().unwrap().to_owned();
        assert!(id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "a legal file name: {id}");
        started.push((c, id));
    }
    let [(mine, first), (theirs, second)] = <[_; 2]>::try_from(started).ok().unwrap();
    assert_ne!(first, second);
    let (a, b) = (runtime.get(&mine.thread_id, &first).unwrap(), runtime.get(&theirs.thread_id, &second).unwrap());
    assert_ne!((&a.handle, &a.stdout_log), (&b.handle, &b.stdout_log));
    assert_ne!(a.handle, b.handle);
    for action in ["read", "cancel"] {
        let refused = body(task.call(&theirs, serde_json::json!({"action": action, "task_id": first})).await);
        assert_eq!(refused, format!("Error: task not found: {first}"));
    }
    body(task.call(&theirs, serde_json::json!({"action": "cancel", "task_id": second})).await);
    b.settled().await;
    assert!(a.is_running() && !b.is_running(), "stopping one leaves the other");
    body(task.call(&mine, serde_json::json!({"action": "cancel", "task_id": first})).await);
}

/// Every shell job an earlier runtime left holds its launcher's turn loop until the restart's reconcile has decided it: a lost
/// one is told and let go, and one that waited for capacity and never started (no record of a process) is let go too. One still
/// alive holds on until a later probe finds its process gone: its owner is told as of a lost one, once, and then it is let go.
#[tokio::test]
async fn the_restart_reconcile_holds_a_shell_job_an_earlier_runtime_left_while_its_process_lives() {
    use mixdog_core_api::work_provenance::WorkProvenance;

    let told = Arc::new(Told::default());
    let rig = rig_full(Arc::new(OsPromptElevation), Some(told.clone()));
    let durability = mixdog_rt::testing::tokens().durability_io;
    let path = rig.dir.path().join("work-provenance.json");
    let earlier = mixdog_store::work_provenance::WorkProvenanceStore::open(path.clone(), durability).await.unwrap();
    for (task, operation) in [("task-lost", "shell"), ("task-elsewhere", "shell"), ("task-waiting", "shell-queued")] {
        drop(earlier.admit(left_shell(task, operation)).await.unwrap());
    }
    drop(earlier);
    let provenance = mixdog_store::work_provenance::WorkProvenanceStore::open(path, durability).await.unwrap();
    rig.runtime.set_provenance(provenance.clone());
    let holding = || provenance.holding("t").into_iter().map(|held| held.work.task_id).collect::<Vec<_>>();
    assert_eq!(holding(), ["task-lost", "task-elsewhere", "task-waiting"]);

    let (gone, live) = (std::process::id().wrapping_add(1), std::process::id().wrapping_add(2));
    let running = |pid: u32| serde_json::json!({"pid": pid, "state": "running", "background": true, "ownerSessionId": "t", "command": "sleep 9", "cwd": "/w", "startedAtMs": golden_ms()});
    kept_job(&rig, "task-lost", running(gone), "");
    kept_job(&rig, "task-elsewhere", running(live), "");
    let elsewhere = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let probe = elsewhere.clone();
    let released = Arc::new(tokio::sync::Notify::new());
    let tell = released.clone();
    provenance.on_release(Arc::new(move |_: &[String], _: u64| tell.notify_one()));
    rig.runtime.reconcile_lost_jobs(Arc::new(move |pid: u32| (pid == live && probe.load(std::sync::atomic::Ordering::SeqCst)).then_some(0))).await;
    assert_eq!(told.0.lock().unwrap().len(), 1, "the lost one is told");
    assert_eq!(holding(), ["task-elsewhere"], "the one still alive holds on");
    let owner = ThreadId::from("t");
    assert_eq!(
        rig.runtime.held_by(&owner).await,
        Some(vec!["task-lost".to_owned(), "task-elsewhere".to_owned()]),
        "the lost one still answers a read, the other's completion is still to come"
    );

    elsewhere.store(false, std::sync::atomic::Ordering::SeqCst);
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_millis(5_000)).await;
    while !holding().is_empty() {
        released.notified().await;
    }
    assert_eq!(provenance.released_at("task-elsewhere"), Some(golden_ms()), "let go of when a probe found its process gone");
    let told_of = || told.0.lock().unwrap().iter().map(|(owner, what, _)| format!("{owner} {what}")).collect::<Vec<_>>();
    let both = ["t shell/task-lost/failed", "t shell/task-elsewhere/failed"];
    assert_eq!(told_of(), both, "told before it was let go of");
    let text = told.0.lock().unwrap()[1].2.clone();
    assert!(text.contains("<summary>Shell task \"sleep 9\"</summary>") && text.contains("its outcome was lost"), "{text}");
    let read = body(rig.task.call(&ctx(&rig, "c1"), serde_json::json!({"action": "read", "task_id": "task-elsewhere"})).await);
    assert!(read.contains("\nstatus: failed\n"), "{read}");
    let mut held = rig.runtime.held_by(&owner).await.expect("every record settled");
    held.sort();
    assert_eq!(held, ["task-elsewhere", "task-lost"], "a read still answers for the ended ones");
    rig.runtime.reconcile_lost_jobs(Arc::new(|_: u32| None)).await;
    assert_eq!(told_of(), both, "its record says it ended: a later pass tells nothing");
}

/// A session lets go of a completion's receipt once no producer holds the execution, and the shell runtime lists what it
/// holds only when no record an earlier runtime left can still be told: a record that could not be read may be of a
/// running job, and the next start tells its owner. Listed regardless, the owner dropped the receipt of a completion
/// that start delivers again.
#[tokio::test]
async fn the_jobs_held_are_not_listed_while_a_record_an_earlier_runtime_left_could_not_be_read() {
    let rig = rig_full(Arc::new(OsPromptElevation), Some(Arc::new(Told::default())));
    let owner = ThreadId::from("t");
    let asked = {
        let (runtime, owner) = (rig.runtime.clone(), owner.clone());
        tokio::spawn(async move { runtime.held_by(&owner).await })
    };
    tokio::task::yield_now().await;
    assert!(!asked.is_finished(), "asked before the start's pass ended, the answer waits for it");
    // A record that is there and cannot be read as a file; and one a kill cut short, which is read and is no record.
    let unreadable = rig.dir.path().join("l").join("task-unreadable.owner.json");
    std::fs::create_dir_all(&unreadable).unwrap();
    std::fs::write(rig.dir.path().join("l").join("task-cut.owner.json"), r#"{"pid": 7, "state": "runn"#).unwrap();
    let started: Arc<dyn Fn(u32) -> Option<u64> + Send + Sync> = Arc::new(|_: u32| None);
    rig.runtime.reconcile_lost_jobs(started.clone()).await;
    assert_eq!(asked.await.unwrap(), None, "a record was not read: this runtime does not list what it holds");
    assert_eq!(rig.runtime.held_by(&owner).await, None, "and answers so at once from then on");

    std::fs::remove_dir(&unreadable).unwrap();
    rig.runtime.reconcile_lost_jobs(started).await;
    assert_eq!(rig.runtime.held_by(&owner).await, Some(Vec::new()), "every record read and settled; the cut one is none");
}
