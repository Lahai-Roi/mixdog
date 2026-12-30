//! How each store statement of schedules-db.mjs changes a stored row. Every `ScheduleStore`
//! applies these, so the in-memory and the durable store cannot disagree on a rule.

use serde_json::Value;

use super::model::{PAUSE_AFTER_FAILURES, Schedule, ScheduleStatus};
use super::store::Ts;

/// Claims one slot: only an active, enabled row whose last claimed slot is older takes it.
/// An interval's slot is not before the due one.
/// `started_at` is set for a run (not for a skipped slot's cursor move).
pub fn claim(s: &mut Schedule, scheduled_at: Ts, started_at: Option<Ts>, next: Option<Ts>) -> bool {
    if s.status != ScheduleStatus::Active
        || !s.enabled
        || s.last_scheduled_at.is_some_and(|t| t >= scheduled_at)
        || s.interval_due().is_some_and(|due| scheduled_at < due)
    {
        return false;
    }
    s.last_scheduled_at = Some(scheduled_at);
    if let Some(started) = started_at {
        s.last_started_at = Some(started);
        s.last_fired_at = Some(started);
    }
    s.next_fire_at = next;
    true
}

pub fn success(s: &mut Schedule, at: Ts) {
    s.last_success_at = Some(at);
    s.consecutive_failures = 0;
}

/// One more failure in a row; the one reaching the pause limit switches the row off.
pub fn failure(s: &mut Schedule, at: Ts) {
    s.last_failed_at = Some(at);
    s.consecutive_failures += 1;
    s.enabled = s.enabled && s.consecutive_failures < PAUSE_AFTER_FAILURES;
}

/// Claims the one run of a one-shot due at `when_at`. The claim finishes the row, so neither a restart nor a failed run brings
/// it back; a save made after it is a new row state with a run of its own. `started_at` is None when the time is used up
/// without a run: the row then names that time as missed, in the same write.
pub fn claim_one_shot(s: &mut Schedule, when_at: Ts, started_at: Option<Ts>) -> bool {
    if !armed(s) || s.when_at != Some(when_at) {
        return false;
    }
    let unfired = s.last_fired_at.is_none();
    s.status = ScheduleStatus::Done;
    s.next_fire_at = None;
    if unfired {
        if started_at.is_some() {
            s.last_started_at = started_at;
            s.last_fired_at = started_at;
        } else {
            let due = s.due_at().unwrap_or(when_at);
            missed(s, due, 1, None);
        }
    }
    unfired
}

/// The outcome of the one-shot run claimed at `started_at`; a row saved again since then is not that run's row.
pub fn settle_one_shot(s: &mut Schedule, started_at: Ts, at: Ts, ok: bool) {
    if s.last_started_at != Some(started_at) {
        return;
    }
    if ok { success(s, at) } else { failure(s, at) }
}

/// `count` slots passed without a run, the latest at `at`. Slots missed in a row are one record: a run in between starts the
/// next one. A slot that was claimed or recorded meanwhile is left as it is.
pub fn missed(s: &mut Schedule, at: Ts, count: u32, next: Option<Ts>) {
    if [s.last_scheduled_at, s.last_missed_at].into_iter().flatten().any(|settled| settled >= at) {
        return;
    }
    let ran = [s.last_fired_at, s.last_success_at, s.last_failed_at].into_iter().flatten().max();
    let in_a_row = s.last_missed_at.is_some_and(|last| ran.is_none_or(|ran| ran <= last));
    s.missed_count = if in_a_row { s.missed_count.saturating_add(count) } else { count };
    s.last_missed_at = Some(at);
    s.next_fire_at = next;
}

/// Whether the worker arms the row: switched on and not finished. A finished one-shot keeps its switch on and never fires
/// again, so it is not due; the worker's start decision and its arming both read this.
pub fn armed(s: &Schedule) -> bool {
    s.enabled && s.status != ScheduleStatus::Done
}

/// Moves an interval past the slots that went by while it was not to run: they are no missed runs.
fn pass_elapsed(s: &mut Schedule, now: Ts) {
    if let Some(slot) = s.interval_elapsed(now) {
        s.last_scheduled_at = Some(slot);
        s.next_fire_at = s.interval_due();
    }
}

/// An interval saved with the timing `old` has keeps its rhythm and what was put off; a new timing counts from its first run.
fn set_rhythm(row: &mut Schedule, old: Option<&Schedule>, now: Ts) {
    if row.interval().is_none() {
        return;
    }
    let same = old.filter(|o| o.interval() == row.interval());
    row.last_scheduled_at = same.and_then(|o| o.last_scheduled_at);
    if let Some(o) = same {
        (row.last_fired_at, row.deferred_until, row.skipped_until) = (o.last_fired_at, o.deferred_until, o.skipped_until);
    }
    row.next_fire_at = row.interval_due();
    if !same.is_some_and(|o| o.enabled) {
        pass_elapsed(row, now);
    }
}

/// A save: the row `def` describes. A redefinition clears the stale runtime state and
/// reactivates, so the re-registered schedule is due again; undelivered results and an unchanged interval's
/// rhythm survive.
pub fn redefined(def: &Schedule, existing: Option<&Schedule>, now: Ts) -> Schedule {
    let mut row = Schedule {
        name: def.name.clone(),
        description: def.description.clone(),
        when_at: def.when_at,
        when_cron: def.when_cron.clone(),
        every_minutes: def.every_minutes,
        first_at: def.first_at,
        timezone: def.timezone.clone(),
        cwd: def.cwd.clone(),
        attachments: def.attachments.clone(),
        delivery: def.delivery.clone(),
        prompt: def.prompt.clone(),
        enabled: def.enabled,
        status: ScheduleStatus::Active,
        next_fire_at: def.next_fire_at,
        owner_agent_id: owner_of(def),
        executor_agent_id: def.executor_agent_id.clone().filter(|e| !e.is_empty()),
        result_delivery: existing.and_then(|e| e.result_delivery.clone()),
        created_at: existing.and_then(|e| e.created_at).or(Some(now)),
        saved_at: Some(now),
        updated_at: Some(now),
        ..Schedule::default()
    };
    set_rhythm(&mut row, existing, now);
    row
}

fn owner_of(def: &Schedule) -> String {
    if def.owner_agent_id.is_empty() { "lead".into() } else { def.owner_agent_id.clone() }
}

/// The row after moving `old` to `def.name` with the edited settings. Run history, status and
/// the next-fire cursor stay; when `timing_changed` the row is re-armed the way a
/// redefinition arms it.
pub fn renamed(old: &Schedule, def: &Schedule, timing_changed: bool, now: Ts) -> Schedule {
    let mut row = Schedule {
        name: def.name.clone(),
        description: def.description.clone(),
        when_at: def.when_at,
        when_cron: def.when_cron.clone(),
        every_minutes: def.every_minutes,
        first_at: def.first_at,
        timezone: def.timezone.clone(),
        cwd: def.cwd.clone(),
        attachments: def.attachments.clone(),
        prompt: def.prompt.clone(),
        enabled: def.enabled,
        owner_agent_id: owner_of(def),
        executor_agent_id: def.executor_agent_id.clone().filter(|e| !e.is_empty()),
        saved_at: Some(now),
        updated_at: Some(now),
        ..old.clone()
    };
    if row.enabled && !old.enabled && row.when_cron.is_some() {
        row.next_fire_at = None;
    }
    if timing_changed {
        row.next_fire_at = def.when_at;
        row.status = ScheduleStatus::Active;
        row.deferred_until = None;
        row.skipped_until = None;
        row.last_fired_at = None;
        row.last_scheduled_at = None;
    }
    set_rhythm(&mut row, Some(old), now);
    row
}

/// Switching a schedule back on clears its failure streak, and moves a recurring one past the slots that went by while it was
/// off: they were not missed.
pub fn enabled(s: &mut Schedule, on: bool, now: Ts) {
    if on && !s.enabled {
        if s.when_cron.is_some() {
            s.next_fire_at = None;
        }
        pass_elapsed(s, now);
    }
    s.enabled = on;
    if on {
        s.consecutive_failures = 0;
    }
}

/// Sets (`entry`) or clears (None) the undelivered result of run `run_id`.
pub fn delivery(s: &mut Schedule, run_id: &str, entry: Option<Value>) {
    let mut map = match s.result_delivery.take() {
        Some(Value::Object(map)) => map,
        _ => Default::default(),
    };
    match entry {
        Some(entry) => {
            map.insert(run_id.to_string(), entry);
        }
        None => {
            map.shift_remove(run_id);
        }
    }
    s.result_delivery = (!map.is_empty()).then_some(Value::Object(map));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> Ts {
        s.parse().unwrap()
    }

    fn row() -> Schedule {
        Schedule { name: "a".into(), prompt: "p".into(), when_cron: Some("0 9 * * *".into()), ..Default::default() }
    }

    #[test]
    fn redefinition_clears_runtime_state_but_keeps_undelivered_results() {
        let mut old = row();
        old.consecutive_failures = 3;
        old.status = ScheduleStatus::Done;
        old.last_success_at = Some(at("2025-01-01T00:00:00Z"));
        old.created_at = Some(at("2024-01-01T00:00:00Z"));
        delivery(&mut old, "r1", Some(serde_json::json!({"state":"pending"})));
        let now = at("2025-02-01T00:00:00Z");
        let fresh = redefined(&row(), Some(&old), now);
        assert_eq!((fresh.consecutive_failures, fresh.status, fresh.last_success_at), (0, ScheduleStatus::Active, None));
        assert_eq!(fresh.created_at, old.created_at);
        assert_eq!(fresh.result_delivery, old.result_delivery);
        assert_eq!(redefined(&row(), None, now).created_at, Some(now));
    }

    #[test]
    fn rename_keeps_history_unless_timing_changed() {
        let mut old = row();
        old.last_success_at = Some(at("2025-01-01T00:00:00Z"));
        old.last_scheduled_at = Some(at("2025-01-01T09:00:00Z"));
        old.next_fire_at = Some(at("2025-01-02T09:00:00Z"));
        let mut def = row();
        def.name = "b".into();
        let kept = renamed(&old, &def, false, at("2025-01-01T12:00:00Z"));
        assert_eq!((kept.name.as_str(), kept.last_scheduled_at, kept.next_fire_at), ("b", old.last_scheduled_at, old.next_fire_at));
        let rearmed = renamed(&old, &def, true, at("2025-01-01T12:00:00Z"));
        assert_eq!((rearmed.last_scheduled_at, rearmed.last_success_at), (None, old.last_success_at));
    }

    /// A rename that switches the schedule back on starts it afresh too: the slots it slept through were not missed.
    #[test]
    fn a_rename_that_switches_a_recurring_schedule_back_on_forgets_the_slots_that_passed_while_it_was_off() {
        let old = Schedule { enabled: false, next_fire_at: Some(at("2025-01-02T09:00:00Z")), ..row() };
        let (now, def) = (at("2025-01-09T12:00:00Z"), Schedule { name: "b".into(), ..row() });
        assert_eq!(renamed(&old, &def, false, now).next_fire_at, None);
        let still_off = Schedule { enabled: false, ..def.clone() };
        assert_eq!(renamed(&old, &still_off, false, now).next_fire_at, old.next_fire_at);
        let once = Schedule { enabled: false, next_fire_at: Some(now), ..one_shot("2025-01-09T12:00:00Z") };
        assert_eq!(renamed(&once, &one_shot("2025-01-09T12:00:00Z"), false, now).next_fire_at, Some(now));
    }

    #[test]
    fn failures_pause_at_the_limit_and_enabling_resets_the_streak() {
        let mut s = row();
        for _ in 0..PAUSE_AFTER_FAILURES {
            failure(&mut s, at("2025-01-01T00:00:00Z"));
        }
        assert!(!s.enabled);
        enabled(&mut s, true, at("2025-01-01T00:00:00Z"));
        assert_eq!((s.enabled, s.consecutive_failures), (true, 0));
    }

    #[test]
    fn claims_are_once_per_slot() {
        let mut s = row();
        let slot = at("2025-01-01T09:00:00Z");
        assert!(claim(&mut s, slot, Some(slot), None));
        assert!(!claim(&mut s, slot, Some(slot), None));
        s.enabled = false;
        assert!(!claim(&mut s, at("2025-01-02T09:00:00Z"), None, None));
    }

    fn one_shot(when: &str) -> Schedule {
        Schedule { name: "once".into(), prompt: "p".into(), when_at: Some(at(when)), ..Default::default() }
    }

    #[test]
    fn a_one_shot_is_claimed_once_and_only_at_the_time_it_holds() {
        let when = at("2025-01-01T09:00:00Z");
        let mut s = one_shot("2025-01-01T09:00:00Z");
        assert!(!claim_one_shot(&mut s, at("2025-01-01T08:00:00Z"), Some(when)), "the row was given another time");
        assert_eq!(s.status, ScheduleStatus::Active);
        assert!(claim_one_shot(&mut s, when, Some(when)));
        assert_eq!((s.status, s.last_fired_at, s.next_fire_at), (ScheduleStatus::Done, Some(when), None));
        assert!(!claim_one_shot(&mut s, when, Some(when)));

        let mut off = one_shot("2025-01-01T09:00:00Z");
        off.enabled = false;
        assert!(!claim_one_shot(&mut off, when, Some(when)));
        // Fired by a core that crashed before it could finish the row.
        let mut fired = one_shot("2025-01-01T09:00:00Z");
        fired.last_fired_at = Some(when);
        assert!(!claim_one_shot(&mut fired, when, Some(when)));
        assert_eq!(fired.status, ScheduleStatus::Done);
    }

    #[test]
    fn a_one_shot_that_is_not_run_is_finished_and_named_missed_in_one_step() {
        let when = at("2025-01-01T09:00:00Z");
        let mut s = one_shot("2025-01-01T09:00:00Z");
        assert!(claim_one_shot(&mut s, when, None));
        assert_eq!((s.status, s.last_missed_at, s.missed_count, s.last_fired_at), (ScheduleStatus::Done, Some(when), 1, None));

        let until = at("2025-01-01T09:30:00Z");
        let mut deferred = Schedule { deferred_until: Some(until), ..one_shot("2025-01-01T09:00:00Z") };
        assert!(claim_one_shot(&mut deferred, when, None));
        assert_eq!(deferred.last_missed_at, Some(until), "its time was the end of the deferral");
    }

    #[test]
    fn a_one_shot_run_settles_only_the_row_it_was_claimed_from() {
        let (when, end) = (at("2025-01-01T09:00:00Z"), at("2025-01-01T09:05:00Z"));
        let mut s = one_shot("2025-01-01T09:00:00Z");
        assert!(claim_one_shot(&mut s, when, Some(when)));
        let mut again = redefined(&one_shot("2025-01-01T10:00:00Z"), Some(&s), at("2025-01-01T09:01:00Z"));
        settle_one_shot(&mut again, when, end, false);
        assert_eq!((again.status, again.consecutive_failures, again.last_failed_at), (ScheduleStatus::Active, 0, None));
        settle_one_shot(&mut s, when, end, false);
        assert_eq!((s.status, s.consecutive_failures, s.last_failed_at), (ScheduleStatus::Done, 1, Some(end)));
    }

    #[test]
    fn slots_missed_in_a_row_are_one_record_and_a_run_starts_the_next() {
        let mut s = row();
        missed(&mut s, at("2025-01-02T09:00:00Z"), 2, Some(at("2025-01-03T09:00:00Z")));
        missed(&mut s, at("2025-01-03T09:00:00Z"), 1, Some(at("2025-01-04T09:00:00Z")));
        assert_eq!((s.last_missed_at, s.missed_count, s.next_fire_at), (Some(at("2025-01-03T09:00:00Z")), 3, Some(at("2025-01-04T09:00:00Z"))));
        let ran = at("2025-01-04T09:00:00Z");
        assert!(claim(&mut s, ran, Some(ran), None));
        missed(&mut s, ran, 1, None);
        assert_eq!(s.missed_count, 3, "a claimed slot was not missed");
        missed(&mut s, at("2025-01-05T09:00:00Z"), 1, None);
        assert_eq!((s.last_missed_at, s.missed_count), (Some(at("2025-01-05T09:00:00Z")), 1));
    }

    #[test]
    fn switching_a_recurring_schedule_back_on_forgets_the_slots_that_passed_while_it_was_off() {
        let on_at = at("2025-01-09T12:00:00Z");
        let mut s = row();
        s.next_fire_at = Some(at("2025-01-02T09:00:00Z"));
        enabled(&mut s, true, on_at);
        assert!(s.next_fire_at.is_some(), "it was on already");
        enabled(&mut s, false, on_at);
        enabled(&mut s, true, on_at);
        assert_eq!(s.next_fire_at, None);
        let mut once = one_shot("2025-01-01T09:00:00Z");
        (once.enabled, once.next_fire_at) = (false, once.when_at);
        enabled(&mut once, true, on_at);
        assert_eq!(once.next_fire_at, once.when_at);
    }

    fn every_305(first: &str) -> Schedule {
        Schedule { name: "limit".into(), prompt: "p".into(), every_minutes: Some(305), first_at: Some(at(first)), ..Default::default() }
    }

    #[test]
    fn an_interval_keeps_its_rhythm_unless_its_timing_changes() {
        let mut old = redefined(&every_305("2025-01-01T15:00:00Z"), None, at("2025-01-01T14:20:00Z"));
        assert_eq!(old.next_fire_at, Some(at("2025-01-01T15:00:00Z")));
        // A run at 03:00 moved the rhythm off the grid of the first run.
        let ran = at("2025-01-02T03:00:00Z");
        assert!(claim(&mut old, ran, Some(ran), None));
        let now = at("2025-01-02T04:00:00Z");
        let next = Some(at("2025-01-02T08:05:00Z"));
        let mut def = every_305("2025-01-01T15:00:00Z");
        def.prompt = "other text".into();
        assert_eq!(redefined(&def, Some(&old), now).interval_due(), next);
        def.name = "renamed".into();
        assert_eq!(renamed(&old, &def, false, now).interval_due(), next);
        // Off over three slots and on again: the next slot of the same rhythm, no catch-up.
        let mut off = old.clone();
        enabled(&mut off, false, now);
        let mut saved_on = def.clone();
        saved_on.name = off.name.clone();
        let later = at("2025-01-02T19:00:00Z");
        assert_eq!(redefined(&saved_on, Some(&off), later).interval_due(), Some(at("2025-01-02T23:20:00Z")));
        enabled(&mut off, true, later);
        assert_eq!((off.interval_due(), off.next_fire_at), (Some(at("2025-01-02T23:20:00Z")), Some(at("2025-01-02T23:20:00Z"))));
        // A run missed while it was on stays due when it is switched on once more.
        let mut on = old.clone();
        enabled(&mut on, true, later);
        assert_eq!(on.interval_due(), next);
        // A new interval or first run counts from the first run, the past slots not run.
        def.every_minutes = Some(60);
        for row in [redefined(&def, Some(&old), now), renamed(&old, &def, true, now)] {
            assert_eq!(row.interval_due(), Some(at("2025-01-02T05:00:00Z")));
        }
        def.first_at = Some(at("2025-01-03T00:30:00Z"));
        assert_eq!(redefined(&def, Some(&old), now).interval_due(), def.first_at);
    }

    #[test]
    fn an_interval_slot_before_the_due_one_is_not_claimed() {
        let mut s = every_305("2025-01-01T15:00:00Z");
        assert!(!claim(&mut s, at("2025-01-01T14:59:00Z"), None, None));
        let late = at("2025-01-02T03:00:00Z");
        assert!(claim(&mut s, late, Some(late), None));
        assert!(!claim(&mut s, at("2025-01-02T03:00:01Z"), None, None), "a second late arm of the same missed slot");
        assert!(claim(&mut s, at("2025-01-02T08:05:00Z"), None, None));
    }
}
