use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use chrono_tz::Tz;
use tokio::sync::Notify;

use super::store::Ts;
use super::*;
use crate::channels::running::RunningWork;

fn at(s: &str) -> DateTime<Utc> {
    s.parse().unwrap()
}

struct FixedClock(Mutex<DateTime<Utc>>);
impl Clock for FixedClock {
    fn now(&self) -> DateTime<Utc> {
        *self.0.lock().unwrap()
    }
}

#[derive(Default)]
struct Script {
    runs: AtomicUsize,
    fail: Mutex<bool>,
    gate: Option<Arc<Notify>>,
    started: Notify,
}

#[async_trait]
impl ScheduleRunner for Script {
    async fn run(&self, _s: &Schedule, _prompt: &str) -> Result<RunOutcome, String> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        self.started.notify_one();
        if let Some(gate) = &self.gate {
            gate.notified().await;
        }
        if *self.fail.lock().unwrap() { Err("boom".into()) } else { Ok(RunOutcome::Done) }
    }
}

fn cron_row(name: &str) -> Schedule {
    Schedule { name: name.into(), prompt: "do it".into(), when_cron: Some("0 9 * * *".into()), ..Default::default() }
}

fn one_shot_row(name: &str, when: &str) -> Schedule {
    Schedule { name: name.into(), prompt: "once".into(), when_at: Some(at(when)), ..Default::default() }
}

struct Fixture {
    sched: Scheduler,
    store: Arc<MemoryScheduleStore>,
    runner: Arc<Script>,
    work: RunningWork,
}

fn fixture(rows: Vec<Schedule>, runner: Script) -> Fixture {
    fixture_clock(rows, runner, Arc::new(FixedClock(Mutex::new(at("2025-01-01T09:00:00Z")))))
}

fn fixture_clock(rows: Vec<Schedule>, runner: Script, clock: Arc<dyn Clock>) -> Fixture {
    let store = Arc::new(MemoryScheduleStore::with(rows.clone()));
    let runner = Arc::new(runner);
    let work = RunningWork::new();
    let sched = Scheduler::new(store.clone(), runner.clone(), clock, work.clone(), Tz::UTC, rows);
    Fixture { sched, store, runner, work }
}

#[derive(Default)]
struct StampGate {
    pending: Notify,
    release: Notify,
    released: Notify,
}

struct OneShotStore {
    inner: MemoryScheduleStore,
    next_fire_ack: Option<StampGate>,
    fail_success: bool,
}

impl OneShotStore {
    async fn ack(&self) {
        if let Some(gate) = &self.next_fire_ack {
            gate.pending.notify_one();
            gate.release.notified().await;
            gate.released.notify_one();
        }
    }
}

#[async_trait]
impl ScheduleStore for OneShotStore {
    async fn get(&self, name: &str) -> Result<Option<Schedule>, ScheduleError> {
        self.inner.get(name).await
    }
    async fn list(&self) -> Result<Vec<Schedule>, ScheduleError> {
        self.inner.list().await
    }
    async fn set_next_fire(&self, name: &str, next: Option<Ts>) -> Result<(), ScheduleError> {
        self.inner.set_next_fire(name, next).await?;
        self.ack().await;
        Ok(())
    }
    async fn advance_cursor(&self, name: &str, scheduled_at: Ts, next: Option<Ts>) -> Result<bool, ScheduleError> {
        self.inner.advance_cursor(name, scheduled_at, next).await
    }
    async fn claim_run(&self, name: &str, scheduled_at: Ts, started_at: Ts, next: Option<Ts>) -> Result<bool, ScheduleError> {
        self.inner.claim_run(name, scheduled_at, started_at, next).await
    }
    async fn mark_success(&self, name: &str, at: Ts) -> Result<(), ScheduleError> {
        self.inner.mark_success(name, at).await
    }
    async fn mark_failure(&self, name: &str, at: Ts) -> Result<(), ScheduleError> {
        self.inner.mark_failure(name, at).await
    }
    async fn mark_skipped(&self, name: &str, at: Ts) -> Result<(), ScheduleError> {
        self.inner.mark_skipped(name, at).await
    }
    async fn claim_one_shot(&self, name: &str, when_at: Ts, started_at: Option<Ts>) -> Result<Option<Schedule>, ScheduleError> {
        self.inner.claim_one_shot(name, when_at, started_at).await
    }
    async fn settle_one_shot(&self, name: &str, started_at: Ts, at: Ts, ok: bool) -> Result<(), ScheduleError> {
        if self.fail_success {
            return Err(ScheduleError::Store("success timestamp write failed".into()));
        }
        self.inner.settle_one_shot(name, started_at, at, ok).await
    }
    async fn record_missed(&self, name: &str, at: Ts, count: u32, next: Option<Ts>) -> Result<(), ScheduleError> {
        self.inner.record_missed(name, at, count, next).await?;
        self.ack().await;
        Ok(())
    }
    async fn set_deferred(&self, name: &str, until: Option<Ts>) -> Result<(), ScheduleError> {
        self.inner.set_deferred(name, until).await
    }
    async fn set_skipped_until(&self, name: &str, until: Option<Ts>) -> Result<(), ScheduleError> {
        self.inner.set_skipped_until(name, until).await
    }
}

#[tokio::test]
async fn cron_slot_runs_once_and_stamps_success() {
    let f = fixture(vec![cron_row("daily")], Script::default());
    let slot = at("2025-01-01T09:00:00Z");
    f.sched.fire_cron_slot("daily", slot).await;
    f.sched.fire_cron_slot("daily", slot).await; // duplicate slot
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    let row = f.store.get("daily").await.unwrap().unwrap();
    assert_eq!(row.last_scheduled_at, Some(slot));
    assert!(row.last_success_at.is_some());
    assert_eq!(row.next_fire_at, Some(at("2025-01-02T09:00:00Z")));
    assert_eq!(f.sched.status()[0].running, false);
}

#[tokio::test]
async fn a_cron_whose_time_zone_does_not_parse_is_not_armed() {
    let mut bad = cron_row("bad");
    bad.timezone = Some("Mars/Olympus".into());
    let mut seoul = cron_row("seoul");
    seoul.timezone = Some(" Asia/Seoul ".into());
    let mut blank = cron_row("blank");
    blank.timezone = Some("  ".into());
    // `Intl` accepts any casing of an IANA name, so a stored `utc` or `asia/seoul` is valid and armed.
    let mut lower = cron_row("lower");
    lower.timezone = Some("asia/seoul".into());
    let mut utc = cron_row("utc");
    utc.timezone = Some("utc".into());
    // ... and so does a fixed offset or an ICU legacy id, which Node ran as typed.
    let mut offset = cron_row("offset");
    offset.timezone = Some("+09:00".into());
    let mut legacy = cron_row("legacy");
    legacy.timezone = Some("PST".into());
    assert!(lower.validate().is_ok() && utc.validate().is_ok() && offset.validate().is_ok() && legacy.validate().is_ok());
    let f = fixture(vec![bad, seoul, blank, cron_row("local"), lower, utc, offset, legacy], Script::default());
    f.sched.start();
    assert_eq!(f.sched.armed_names(), ["blank", "legacy", "local", "lower", "offset", "seoul", "utc"].map(String::from).to_vec());
    assert_eq!(f.sched.status().iter().find(|s| s.name == "offset").and_then(|s| s.next_fire.clone()).as_deref(), Some("2025-01-02T00:00:00.000Z"));
    f.sched.stop();
}

#[tokio::test]
async fn failures_count_and_pause_the_schedule_at_the_limit() {
    let f = fixture(vec![cron_row("daily")], Script::default());
    *f.runner.fail.lock().unwrap() = true;
    for day in 1..=5 {
        f.sched.fire_cron_slot("daily", at("2025-01-01T09:00:00Z") + Duration::days(day)).await;
    }
    let row = f.store.get("daily").await.unwrap().unwrap();
    assert_eq!(row.consecutive_failures, 5);
    assert!(!row.enabled);
    // A switched-off row admits no further slot.
    f.sched.fire_cron_slot("daily", at("2025-02-01T09:00:00Z")).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 5);
}

#[tokio::test]
async fn overlapping_fire_is_a_skip_not_a_failure() {
    let gate = Arc::new(Notify::new());
    let f = fixture(vec![cron_row("daily")], Script { gate: Some(gate.clone()), ..Default::default() });
    let first = tokio::spawn({
        let s = f.sched.clone();
        async move { s.fire_cron_slot("daily", at("2025-01-01T09:00:00Z")).await }
    });
    f.runner.started.notified().await;
    assert!(f.sched.status()[0].running);
    f.sched.fire_cron_slot("daily", at("2025-01-02T09:00:00Z")).await;
    let row = f.store.get("daily").await.unwrap().unwrap();
    assert!(row.last_skipped_at.is_some());
    assert_eq!(row.consecutive_failures, 0);
    gate.notify_one();
    first.await.unwrap();
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn one_shot_fires_then_is_done_and_never_refires() {
    let f = fixture(vec![one_shot_row("once", "2025-01-01T08:00:00Z")], Script::default());
    f.sched.fire_one_shot("once").await;
    let row = f.store.get("once").await.unwrap().unwrap();
    assert_eq!(row.status, ScheduleStatus::Done);
    assert!(row.last_fired_at.is_some());
    f.sched.fire_one_shot("once").await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn one_shot_completes_despite_a_failed_success_stamp() {
    let row = one_shot_row("once", "2025-01-01T08:00:00Z");
    let store = Arc::new(OneShotStore { inner: MemoryScheduleStore::with([row.clone()]), next_fire_ack: None, fail_success: true });
    let runner = Arc::new(Script::default());
    let started = at("2025-01-01T09:00:00Z");
    let clock = Arc::new(FixedClock(Mutex::new(started)));
    let sched = Scheduler::new(store.clone(), runner.clone(), clock.clone(), RunningWork::new(), Tz::UTC, vec![row]);
    sched.fire_one_shot("once").await;

    let row = store.get("once").await.unwrap().unwrap();
    assert_eq!(row.status, ScheduleStatus::Done);
    assert_eq!(row.last_fired_at, Some(started));
    assert!(row.last_success_at.is_none());
    assert!(row.last_failed_at.is_none());
    assert_eq!(row.consecutive_failures, 0);

    let recovered = Scheduler::new(store, runner.clone(), clock, RunningWork::new(), Tz::UTC, vec![row]);
    recovered.fire_one_shot("once").await;
    assert_eq!(runner.runs.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_failed_one_shot_is_not_run_again_by_a_later_reload() {
    let f = fixture(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script::default());
    *f.runner.fail.lock().unwrap() = true;
    f.sched.fire_one_shot("once").await;
    let row = f.store.get("once").await.unwrap().unwrap();
    assert_eq!((row.status, row.consecutive_failures), (ScheduleStatus::Done, 1));
    assert!(row.last_failed_at.is_some());
    f.sched.reload_config(vec![row], true);
    mixdog_rt::time::sleep(std::time::Duration::from_secs(120)).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_one_shot_cut_off_by_a_restart_is_not_run_again() {
    let runner = Script { gate: Some(Arc::new(Notify::new())), ..Default::default() };
    let f = fixture(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], runner);
    let run = tokio::spawn({
        let s = f.sched.clone();
        async move { s.fire_one_shot("once").await }
    });
    f.runner.started.notified().await;
    assert!(!f.work.is_idle(), "the run keeps the core up though its row is finished");
    run.abort();
    let _ = run.await;

    let rows = f.store.list().await.unwrap();
    let clock = Arc::new(FixedClock(Mutex::new(at("2025-01-01T09:00:01Z"))));
    let restarted = Scheduler::new(f.store.clone(), f.runner.clone(), clock, RunningWork::new(), Tz::UTC, rows);
    restarted.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(120)).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    restarted.stop();
}

#[tokio::test]
async fn a_one_shot_saved_again_while_it_runs_keeps_its_new_time_whatever_the_run_ends_with() {
    for fail in [false, true] {
        let gate = Arc::new(Notify::new());
        let f = fixture(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script { gate: Some(gate.clone()), ..Default::default() });
        *f.runner.fail.lock().unwrap() = fail;
        let run = tokio::spawn({
            let s = f.sched.clone();
            async move { s.fire_one_shot("once").await }
        });
        f.runner.started.notified().await;
        let next = one_shot_row("once", "2025-01-01T10:00:00Z");
        f.store.upsert(&next).await.unwrap();
        gate.notify_one();
        run.await.unwrap();

        let row = f.store.get("once").await.unwrap().unwrap();
        assert_eq!((row.status, row.when_at, row.consecutive_failures), (ScheduleStatus::Active, next.when_at, 0));
        f.sched.reload_config(vec![row], false);
        gate.notify_one();
        f.sched.fire_one_shot("once").await;
        assert_eq!(f.runner.runs.load(Ordering::SeqCst), 2);
        assert_eq!(f.store.get("once").await.unwrap().unwrap().status, ScheduleStatus::Done);
    }
}

#[tokio::test]
async fn a_one_shot_due_while_its_earlier_run_goes_on_is_missed() {
    let gate = Arc::new(Notify::new());
    let f = fixture(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script { gate: Some(gate.clone()), ..Default::default() });
    let run = tokio::spawn({
        let s = f.sched.clone();
        async move { s.fire_one_shot("once").await }
    });
    f.runner.started.notified().await;
    f.store.upsert(&one_shot_row("once", "2025-01-01T09:01:00Z")).await.unwrap();
    f.sched.reload_config(vec![f.store.get("once").await.unwrap().unwrap()], false);
    f.sched.fire_one_shot("once").await;
    gate.notify_one();
    run.await.unwrap();
    let row = f.store.get("once").await.unwrap().unwrap();
    assert_eq!((row.status, row.last_missed_at, row.missed_count), (ScheduleStatus::Done, Some(at("2025-01-01T09:01:00Z")), 1));
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_one_shot_whose_time_passed_unwatched_is_missed_and_not_run_later() {
    // The PC slept through it.
    let clock = Arc::new(JumpClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now(), jump: Mutex::new(Duration::zero()) });
    let f = fixture_clock(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script::default(), clock.clone());
    f.sched.start();
    tokio::task::yield_now().await;
    *clock.jump.lock().unwrap() = Duration::hours(3);
    mixdog_rt::time::sleep(std::time::Duration::from_secs(120)).await;
    let missed = (ScheduleStatus::Done, Some(at("2025-01-01T09:00:00Z")), 1);
    let row = f.store.get("once").await.unwrap().unwrap();
    assert_eq!((row.status, row.last_missed_at, row.missed_count), missed);
    f.sched.stop();

    // No core was up.
    let off = fixture(vec![one_shot_row("once", "2025-01-01T08:00:00Z")], Script::default());
    off.sched.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(1)).await;
    let row = off.store.get("once").await.unwrap().unwrap();
    assert_eq!((row.status, row.last_missed_at), (ScheduleStatus::Done, Some(at("2025-01-01T08:00:00Z"))));
    off.sched.stop();
    assert_eq!(f.runner.runs.load(Ordering::SeqCst) + off.runner.runs.load(Ordering::SeqCst), 0);
}

#[tokio::test(start_paused = true)]
async fn a_deferred_one_shot_runs_at_the_end_of_the_deferral_over_a_restart_too() {
    let clock = Arc::new(TokioClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now() });
    let f = fixture_clock(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script::default(), clock.clone());
    f.sched.start();
    f.sched.defer("once", 30.0).await.unwrap();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(10 * 60)).await;
    assert_eq!(f.sched.status()[0].next_fire.as_deref(), Some("2025-01-01T09:29:00.000Z"));
    f.sched.stop();

    let restarted = Scheduler::new(f.store.clone(), f.runner.clone(), clock, RunningWork::new(), Tz::UTC, f.store.list().await.unwrap());
    restarted.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(19 * 60)).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    mixdog_rt::time::sleep(std::time::Duration::from_secs(61)).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    restarted.stop();
}

/// The time a deferral took a one-shot off is no time to miss: a sleep over it leaves the one-shot waiting for the new one, which is
/// missed only when that is slept through too.
#[tokio::test(start_paused = true)]
async fn a_sleep_over_the_time_a_one_shot_was_deferred_from_is_not_a_miss() {
    for (slept, runs, missed) in [(Duration::minutes(10), 1, None), (Duration::minutes(40), 0, Some(at("2025-01-01T09:29:00Z")))] {
        let clock = Arc::new(JumpClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now(), jump: Mutex::new(Duration::zero()) });
        let f = fixture_clock(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script::default(), clock.clone());
        f.sched.start();
        tokio::task::yield_now().await;
        f.sched.defer("once", 30.0).await.unwrap();
        assert_eq!(f.sched.status()[0].next_fire.as_deref(), Some("2025-01-01T09:29:00.000Z"), "shown at once");
        *clock.jump.lock().unwrap() = slept;
        mixdog_rt::time::sleep(std::time::Duration::from_secs(120)).await;
        assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
        mixdog_rt::time::sleep(std::time::Duration::from_secs(20 * 60)).await;
        let row = f.store.get("once").await.unwrap().unwrap();
        assert_eq!((f.runner.runs.load(Ordering::SeqCst), row.last_missed_at, row.status), (runs, missed, ScheduleStatus::Done), "slept {slept}");
        f.sched.stop();
    }
}

/// A deferral cut short while the one-shot already waits for its end: the one-shot runs at the new time.
#[tokio::test(start_paused = true)]
async fn a_one_shot_deferred_again_to_an_earlier_time_runs_at_it() {
    let clock = Arc::new(TokioClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now() });
    let f = fixture_clock(vec![one_shot_row("once", "2025-01-01T09:00:00Z")], Script::default(), clock);
    f.sched.start();
    f.sched.defer("once", 60.0).await.unwrap();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(90)).await;
    f.sched.defer("once", 5.5).await.unwrap();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(5 * 60 + 29)).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    mixdog_rt::time::sleep(std::time::Duration::from_secs(2)).await;
    let row = f.store.get("once").await.unwrap().unwrap();
    assert_eq!((f.runner.runs.load(Ordering::SeqCst), row.last_missed_at), (1, None));
    f.sched.stop();
}

#[tokio::test]
async fn changed_row_is_not_fired_from_a_stale_armed_copy() {
    let f = fixture(vec![cron_row("daily")], Script::default());
    let mut edited = cron_row("daily");
    edited.when_cron = Some("0 10 * * *".into());
    f.store.replace(edited);
    f.sched.fire_cron_slot("daily", at("2025-01-01T09:00:00Z")).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn deferred_schedule_skips_and_advances_the_cursor() {
    let f = fixture(vec![cron_row("daily")], Script::default());
    f.sched.defer("daily", 30.0).await.unwrap();
    assert!(f.sched.should_skip("daily"));
    f.sched.fire_cron_slot("daily", at("2025-01-01T09:00:00Z")).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    let row = f.store.get("daily").await.unwrap().unwrap();
    assert_eq!(row.last_scheduled_at, Some(at("2025-01-01T09:00:00Z")));
    assert!(f.sched.defer("daily", 0.0).await.is_err());
}

#[tokio::test]
async fn rename_refused_while_running_and_reload_failure_drops_the_entry() {
    let gate = Arc::new(Notify::new());
    let f = fixture(vec![cron_row("daily")], Script { gate: Some(gate.clone()), ..Default::default() });
    let run = tokio::spawn({
        let s = f.sched.clone();
        async move { s.fire_cron_slot("daily", at("2025-01-01T09:00:00Z")).await }
    });
    f.runner.started.notified().await;
    let refused = f.sched.rename_locked("daily", "nightly", || async { Ok(Some(1)) }, || async { Ok(()) }).await;
    assert_eq!(refused, Err(ScheduleError::RenameRunning { name: "daily".into() }));
    gate.notify_one();
    run.await.unwrap();
    let failed = f.sched.rename_locked("daily", "nightly", || async { Ok(Some(1)) }, || async { Err("no pg".to_string()) }).await;
    assert!(matches!(failed, Err(ScheduleError::RenameReloadFailed { .. })));
    assert!(f.sched.find_schedule("daily").is_none());
    let ok = f.sched.rename_locked("gone", "went", || async { Ok(None::<u8>) }, || async { Ok(()) }).await;
    assert_eq!(ok, Ok(None));
}

#[tokio::test]
async fn armed_schedules_keep_the_core_alive_until_stopped() {
    let f = fixture(vec![cron_row("daily")], Script::default());
    assert!(f.work.is_idle());
    f.sched.start();
    assert_eq!(f.work.count(), 1);
    f.sched.start();
    assert_eq!(f.work.count(), 1);
    f.sched.stop();
    assert!(f.work.is_idle());
    let empty = fixture(vec![], Script::default());
    empty.sched.start();
    assert!(empty.work.is_idle());
}

/// The run has no deadline of its own (an unattended run is ended by the progress watchdog, which
/// the runner sees as an error); what the scheduler guarantees is that the name is released
/// whenever the fire ends, however it ends.
#[tokio::test(start_paused = true)]
async fn an_aborted_fire_releases_its_name() {
    let f = fixture(vec![cron_row("daily")], Script { gate: Some(Arc::new(Notify::new())), ..Default::default() });
    let fire = tokio::spawn({
        let s = f.sched.clone();
        async move { s.fire_cron_slot("daily", at("2025-01-01T09:00:00Z")).await }
    });
    f.runner.started.notified().await;
    assert!(f.sched.status()[0].running);
    fire.abort();
    assert!(fire.await.unwrap_err().is_cancelled());
    assert!(!f.sched.status()[0].running);
}

#[derive(Default)]
struct PromptLog(Mutex<Vec<String>>);

#[async_trait]
impl ScheduleRunner for PromptLog {
    async fn run(&self, _s: &Schedule, prompt: &str) -> Result<RunOutcome, String> {
        self.0.lock().unwrap().push(prompt.to_owned());
        Ok(RunOutcome::Done)
    }
}

/// Time that follows tokio's (pausable) clock.
struct TokioClock {
    base: DateTime<Utc>,
    start: tokio::time::Instant,
}
impl Clock for TokioClock {
    fn now(&self) -> DateTime<Utc> {
        self.base + Duration::from_std(self.start.elapsed()).unwrap()
    }
}
#[tokio::test(start_paused = true)]
async fn armed_cron_fires_on_time() {
    let clock = Arc::new(TokioClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now() });
    let f = fixture_clock(vec![cron_row("daily")], Script::default(), clock);
    f.sched.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(61)).await;
    f.runner.started.notified().await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    f.sched.stop();
}
/// Tokio time plus a settable jump, like a suspend or a forward clock change.
struct JumpClock {
    base: DateTime<Utc>,
    start: tokio::time::Instant,
    jump: Mutex<Duration>,
}
impl Clock for JumpClock {
    fn now(&self) -> DateTime<Utc> {
        self.base + Duration::from_std(self.start.elapsed()).unwrap() + *self.jump.lock().unwrap()
    }
}
#[tokio::test(start_paused = true)]
async fn slots_missed_by_a_clock_jump_are_not_replayed() {
    let clock = Arc::new(JumpClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now(), jump: Mutex::new(Duration::zero()) });
    let f = fixture_clock(vec![cron_row("daily")], Script::default(), clock.clone());
    f.sched.start();
    tokio::task::yield_now().await; // the job is now waiting for the 09:00 slot
    *clock.jump.lock().unwrap() = Duration::days(2) + Duration::minutes(30);
    mixdog_rt::time::sleep(std::time::Duration::from_secs(61)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    // Three slots (Jan 1, 2, 3 at 09:00) elapsed unseen: none of them runs, and the row names them as one record.
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    let row = f.store.get("daily").await.unwrap().unwrap();
    assert_eq!((row.last_missed_at, row.missed_count), (Some(at("2025-01-03T09:00:00Z")), 3));
    assert_eq!(f.sched.status()[0].next_fire.as_deref(), Some("2025-01-04T09:00:00.000Z"), "the shown next fire left the missed slots");
    // The next slot is computed from now and fires once, on time.
    mixdog_rt::time::sleep(std::time::Duration::from_secs(24 * 3600)).await;
    f.runner.started.notified().await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    f.sched.stop();
}
async fn missed_of(f: &Fixture, name: &str) -> (Option<Ts>, u32, Option<Ts>) {
    let row = f.store.get(name).await.unwrap().unwrap();
    (row.last_missed_at, row.missed_count, row.next_fire_at)
}
/// The core was not up for two slots, a reload that follows changes nothing about the record, and a slot the user had skipped is
/// not a missed one.
#[tokio::test(start_paused = true)]
async fn slots_that_passed_while_no_core_was_up_are_recorded_once_at_start() {
    let stale = Schedule { next_fire_at: Some(at("2024-12-31T09:00:00Z")), ..cron_row("daily") };
    let skipped = Schedule { skipped_until: Some(at("2025-01-01T00:00:00Z")), name: "skipped".into(), ..stale.clone() };
    let clock = Arc::new(TokioClock { base: at("2025-01-01T12:00:00Z"), start: tokio::time::Instant::now() });
    let f = fixture_clock(vec![stale.clone(), skipped.clone()], Script::default(), clock);
    let tomorrow = Some(at("2025-01-02T09:00:00Z"));
    f.sched.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(1)).await;
    assert_eq!(missed_of(&f, "daily").await, (Some(at("2025-01-01T09:00:00Z")), 2, tomorrow));
    assert_eq!(missed_of(&f, "skipped").await, (Some(at("2025-01-01T09:00:00Z")), 1, tomorrow));
    // A reload that read the rows before that record was written.
    f.sched.reload_config(vec![stale, skipped], true);
    mixdog_rt::time::sleep(std::time::Duration::from_secs(1)).await;
    assert_eq!(missed_of(&f, "daily").await, (Some(at("2025-01-01T09:00:00Z")), 2, tomorrow));
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    f.sched.stop();
}
/// A daily time sync moves the system clock a few seconds during the day's wait: the slot still fires, at its wall-clock
/// time, and the shown next fire is never left on a slot that has passed.
#[tokio::test(start_paused = true)]
async fn a_clock_corrected_during_the_wait_for_a_slot_still_fires_it_on_time() {
    let clock = Arc::new(JumpClock { base: at("2025-01-01T09:00:30Z"), start: tokio::time::Instant::now(), jump: Mutex::new(Duration::zero()) });
    let f = fixture_clock(vec![cron_row("daily")], Script::default(), clock.clone());
    f.sched.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(12 * 3600)).await;
    *clock.jump.lock().unwrap() = Duration::milliseconds(2_400);
    // The slot of Jan 2 comes 2.4 s sooner than the wait that was begun for it ends.
    let before_slot = at("2025-01-02T09:00:00Z") - clock.now();
    mixdog_rt::time::sleep(before_slot.to_std().unwrap() + std::time::Duration::from_millis(500)).await;
    f.runner.started.notified().await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    assert_eq!(f.sched.status()[0].next_fire.as_deref(), Some("2025-01-03T09:00:00.000Z"));
    f.sched.stop();
}
/// The stored next fire of a missed slot is written without the heartbeat waiting for the write: a store slow to
/// acknowledge it does not carry the beat past the slot that follows.
#[tokio::test(start_paused = true)]
async fn a_slow_write_after_a_missed_slot_does_not_cost_the_next_slot() {
    let row = cron_row("daily");
    let store = Arc::new(OneShotStore { inner: MemoryScheduleStore::with([row.clone()]), next_fire_ack: Some(StampGate::default()), fail_success: false });
    let runner = Arc::new(Script::default());
    let clock = Arc::new(JumpClock { base: at("2025-01-01T08:59:00Z"), start: tokio::time::Instant::now(), jump: Mutex::new(Duration::zero()) });
    let sched = Scheduler::new(store.clone(), runner.clone(), clock.clone(), RunningWork::new(), Tz::UTC, vec![row]);
    sched.start();
    tokio::task::yield_now().await;
    // The PC was away for a day: the beat wakes 45 s before the slot of Jan 2, with that of Jan 1 missed.
    *clock.jump.lock().unwrap() = Duration::days(1) - Duration::seconds(45);
    tokio::time::timeout(std::time::Duration::from_secs(120), runner.started.notified())
        .await
        .expect("the slot of Jan 2 runs while the write is unacknowledged");
    assert_eq!(runner.runs.load(Ordering::SeqCst), 1);
    assert_eq!(store.inner.get("daily").await.unwrap().unwrap().last_scheduled_at, Some(at("2025-01-02T09:00:00Z")));
    sched.stop();
}
#[tokio::test(start_paused = true)]
async fn armed_one_shot_fires_and_completes() {
    let clock = Arc::new(TokioClock { base: at("2025-01-01T08:00:00Z"), start: tokio::time::Instant::now() });
    let f = fixture_clock(vec![one_shot_row("once", "2025-01-01T08:00:10Z")], Script::default(), clock);
    f.sched.start();
    mixdog_rt::time::sleep(std::time::Duration::from_secs(11)).await;
    f.runner.started.notified().await;
    tokio::task::yield_now().await;
    let row = f.store.get("once").await.unwrap().unwrap();
    assert_eq!(row.status, ScheduleStatus::Done);
}

#[tokio::test(start_paused = true)]
async fn a_one_shot_saved_after_its_time_fires_while_next_fire_write_is_pending() {
    let row = Schedule { saved_at: Some(at("2025-01-01T08:00:30Z")), ..one_shot_row("once", "2025-01-01T08:00:00Z") };
    let store = Arc::new(OneShotStore { inner: MemoryScheduleStore::with([row.clone()]), next_fire_ack: Some(StampGate::default()), fail_success: false });
    let runner = Arc::new(Script::default());
    let clock = Arc::new(FixedClock(Mutex::new(at("2025-01-01T09:00:00Z"))));
    let sched = Scheduler::new(store.clone(), runner.clone(), clock, RunningWork::new(), Tz::UTC, vec![row]);
    let gate = store.next_fire_ack.as_ref().unwrap();
    sched.start();
    let wait = std::time::Duration::from_secs(1);
    tokio::time::timeout(wait, gate.pending.notified()).await.expect("the next-fire write should start");
    let ran = tokio::time::timeout(wait, runner.started.notified()).await;
    gate.release.notify_one();
    tokio::time::timeout(wait, gate.released.notified()).await.expect("the next-fire write should return");
    sched.stop();
    ran.expect("the overdue turn should start before the next-fire write returns");
}

fn interval_row(minutes: u32, first: &str) -> Schedule {
    Schedule { name: "limit".into(), prompt: "hi".into(), every_minutes: Some(minutes), first_at: Some(at(first)), ..Default::default() }
}

async fn settle(minutes: i64) {
    mixdog_rt::time::sleep(Duration::minutes(minutes).to_std().unwrap()).await;
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

fn jump_clock(base: &str) -> Arc<JumpClock> {
    Arc::new(JumpClock { base: at(base), start: tokio::time::Instant::now(), jump: Mutex::new(Duration::zero()) })
}

#[tokio::test(start_paused = true)]
async fn an_interval_runs_from_its_first_run_across_midnight() {
    let f = fixture_clock(vec![interval_row(305, "2025-01-01T15:00:00Z")], Script::default(), jump_clock("2025-01-01T14:20:00Z"));
    f.sched.start();
    settle(39).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    for slot in ["2025-01-01T15:00:00Z", "2025-01-01T20:05:00Z", "2025-01-02T01:10:00Z", "2025-01-02T06:15:00Z"] {
        settle(if slot.contains("T15") { 2 } else { 305 }).await;
        assert_eq!(f.store.get("limit").await.unwrap().unwrap().last_scheduled_at, Some(at(slot)));
    }
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 4);
    assert_eq!(f.sched.status()[0].next_fire.as_deref(), Some("2025-01-02T11:20:00.000Z"));
    assert_eq!(f.sched.status()[0].time.as_deref(), Some("every 5h 5m"));
    f.sched.stop();
}

#[tokio::test(start_paused = true)]
async fn an_interval_missed_while_asleep_is_recorded_and_goes_on_at_its_next_slot() {
    let clock = jump_clock("2025-01-01T14:59:00Z");
    let f = fixture_clock(vec![interval_row(305, "2025-01-01T15:00:00Z")], Script::default(), clock.clone());
    f.sched.start();
    settle(2).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1);
    // Three slots pass while the PC sleeps.
    *clock.jump.lock().unwrap() = Duration::hours(17);
    settle(2).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 1, "a missed slot is shown, not run");
    let next = at("2025-01-02T11:20:00Z");
    assert_eq!(missed_of(&f, "limit").await, (Some(at("2025-01-02T06:15:00Z")), 3, Some(next)));
    settle(199).await;
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 2);
    assert_eq!(f.store.get("limit").await.unwrap().unwrap().last_scheduled_at, Some(next));
    f.sched.stop();
}

#[tokio::test(start_paused = true)]
async fn an_interval_missed_while_the_core_was_off_is_recorded_once_and_a_restart_sends_nothing() {
    let missed = Schedule { last_scheduled_at: Some(at("2025-01-01T15:00:00Z")), ..interval_row(305, "2025-01-01T15:00:00Z") };
    let f = fixture_clock(vec![missed.clone()], Script::default(), jump_clock("2025-01-02T08:00:00Z"));
    let recorded = (Some(at("2025-01-02T06:15:00Z")), 3, Some(at("2025-01-02T11:20:00Z")));
    f.sched.start();
    settle(0).await;
    assert_eq!(missed_of(&f, "limit").await, recorded);
    f.sched.restart();
    settle(1).await;
    assert_eq!(missed_of(&f, "limit").await, recorded);
    // A reload of the row as it was read before the missed slots were recorded.
    f.sched.reload_config(vec![missed], true);
    settle(1).await;
    assert_eq!(missed_of(&f, "limit").await, recorded);
    assert_eq!(f.runner.runs.load(Ordering::SeqCst), 0);
    assert_eq!(f.sched.status()[0].next_fire.as_deref(), Some("2025-01-02T11:20:00.000Z"));
    f.sched.stop();
}

async fn prompt_run(row: Schedule, dir: &std::path::Path) -> Vec<String> {
    let name = row.name.clone();
    let store = Arc::new(MemoryScheduleStore::with(vec![row.clone()]));
    let runner = Arc::new(PromptLog::default());
    let clock = Arc::new(FixedClock(Mutex::new(at("2025-01-01T09:00:00Z"))));
    let sched = Scheduler::new(store, runner.clone(), clock, RunningWork::new(), Tz::UTC, vec![row]);
    sched.set_prompts_dir(dir.to_path_buf(), mixdog_rt::testing::tokens().durability_io);
    sched.fire_cron_slot(&name, at("2025-01-01T09:00:00Z")).await;
    // The cron fire is fire-and-forget: wait for the spawned run.
    for _ in 0..200 {
        if !runner.0.lock().unwrap().is_empty() {
            break;
        }
        mixdog_rt::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    runner.0.lock().unwrap().clone()
}
#[tokio::test]
async fn empty_prompt_reads_the_named_file_in_the_prompts_folder() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("daily.md"), "  from the file \n").unwrap();
    let mut row = cron_row("daily");
    row.prompt = String::new();
    assert_eq!(prompt_run(row, dir.path()).await, vec!["from the file".to_string()]);
}
