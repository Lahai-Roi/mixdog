//! The core-memory block against the golden recorded from the previous product
//! (`benchmarks/rust-core/recorders/record-core-memory-context.mjs`): snapshot files of every
//! shape, project markers, agents, the byte budget and the opt-out switch. Needs no Postgres.

#![allow(clippy::disallowed_methods, reason = "the test builds its files on the test thread")]

use std::sync::Arc;

use super::{CoreMemoryContext, MAX_BYTES, core_memory_block, left_out, left_out_note, left_out_text};
use crate::memory::core::snapshot::{Snapshot, SnapshotEntry};

fn note(id: i64, project: Option<&str>, agent: Option<&str>, text: String) -> SnapshotEntry {
    SnapshotEntry { id, index_revision: None, summary: text, project_id: project.map(str::to_owned), agent_id: agent.map(str::to_owned), updated_at: 0 }
}

/// About `bytes` of words no other entry holds.
fn words(name: &str, bytes: usize) -> String {
    format!("{name} ").repeat(bytes / (name.len() + 1)).trim_end().to_owned()
}

fn snapshot(curated: Vec<SnapshotEntry>) -> Snapshot {
    Snapshot { version: 1, revision: 1, updated_at: 0, curated }
}

/// The common entries alone nearly fill the budget: what is left of the project's and the agent's is named, the block stays within
/// its budget, and each entry is either there in full or named.
#[test]
fn an_entry_that_does_not_fit_is_named_never_dropped_silently() {
    let mut curated: Vec<SnapshotEntry> = (1..=3).map(|id| note(id, None, None, words(&format!("common{id}"), 10_000))).collect();
    curated.extend((1..=4).map(|id| note(id, Some("alpha"), None, words(&format!("프로젝트{id}"), 1_500))));
    curated.push(note(1, Some("beta"), None, "another project's".into()));
    curated.extend((1..=2).map(|id| note(id, None, Some("mixy"), format!("own note {id}"))));
    let snapshot = snapshot(curated);
    let payload = crate::memory::core::snapshot::session_payload(&snapshot, Some("alpha"), "mixy");
    let (text, missing) = core_memory_block(&payload.user_entries);
    assert!(text.len() <= MAX_BYTES, "{}", text.len());
    assert!(!text.contains('\u{FFFD}') && !text.contains("another project's"));
    let named: Vec<(i64, Option<&str>, Option<&str>)> =
        missing.iter().map(|entry| (entry.id, entry.project_id.as_deref(), entry.agent_id.as_deref())).collect();
    assert_eq!(named, [(2, Some("alpha"), None), (3, Some("alpha"), None), (4, Some("alpha"), None), (1, None, Some("mixy")), (2, None, Some("mixy"))]);
    for entry in &payload.user_entries {
        assert_ne!(text.contains(&format!("- {}\n", entry.summary)), missing.contains(entry), "{:?} {}", entry.project_id, entry.id);
    }
    let last = text.lines().last().unwrap();
    assert_eq!(
        last,
        "- Standing memory is over its 32 KB limit. Conversations do not carry these in full: project=alpha id=2-4; agent=mixy id=1-2. \
         Read them with the memory tool (op=list) when they may matter."
    );
    assert!(text.contains("- 프로젝트2 ") && text.contains("프로젝트2 ...\n"), "the first of them is there as far as it fits");
    assert_eq!(left_out(&snapshot, Some("alpha"), "mixy").len(), 5);
    assert_eq!(left_out_text(&snapshot, None, ""), None, "the common entries fit a session without a project");
}

#[test]
fn entries_that_fit_are_carried_as_they_are_and_nothing_is_said() {
    let entries = [note(1, None, None, " one\n two ".into()), note(2, None, None, "ONE two".into()), note(3, None, None, "three".into())];
    let (text, missing) = core_memory_block(&entries.iter().collect::<Vec<_>>());
    assert_eq!((text.as_str(), missing.len()), ("- one two\n- three", 0));
}

#[test]
fn one_entry_longer_than_the_whole_budget_is_cut_and_named() {
    let entry = note(7, None, None, words("long", 50_000));
    let (text, missing) = core_memory_block(&[&entry]);
    assert!(text.len() <= MAX_BYTES && text.len() > MAX_BYTES - 200, "{}", text.len());
    assert!(text.starts_with("- long long") && text.contains("project=COMMON id=7."));
    assert_eq!(missing, [&entry]);
}

#[test]
fn addresses_are_told_as_runs_per_pool() {
    let entries: Vec<SnapshotEntry> = [3, 4, 5, 9, 11, 12].map(|id| note(id, Some("alpha"), None, String::new())).into();
    let told = left_out_note(&entries.iter().collect::<Vec<_>>());
    assert!(told.ends_with("in full: project=alpha id=3-5,9,11-12."), "{told}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_snapshot_rewritten_after_the_first_load_is_read_again() {
    let root = tempfile::tempdir().expect("temp dir");
    let lane = mixdog_rt::testing::tokens().durability_io;
    let context = CoreMemoryContext::new(lane, root.path().to_owned(), Arc::new(|| false));
    let cwd = root.path().to_str().expect("utf-8 path");
    assert_eq!(context.load(cwd, "").await, "");
    let entry = |summary: &str| {
        serde_json::json!({ "version": 1, "revision": 1, "updatedAt": 0, "curated": [
            { "id": 1, "indexRevision": null, "summary": summary, "projectId": null, "agentId": null, "updatedAt": 0 }
        ] })
        .to_string()
    };
    std::fs::write(root.path().join("core-memory.json"), entry("first")).expect("snapshot");
    assert_eq!(context.load(cwd, "").await, "- first");
    std::fs::write(root.path().join("core-memory.json"), entry("second")).expect("snapshot");
    assert_eq!(context.load(cwd, "").await, "- second");
}
