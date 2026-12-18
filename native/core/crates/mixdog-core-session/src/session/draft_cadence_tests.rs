//! #573: the write load of one streamed turn through the session actor and the real on-disk store, its text drafted at Node's
//! 150 ms and at the run host's 1 s: the draft file's, the log's and the usage books' writes, printed as `#573-measure` lines.
//! The counters are the process's; nextest runs each test in a process of its own, so the figures are this turn's.
#![allow(clippy::disallowed_methods, reason = "test oracle: looks for the session's draft files on disk")]

use std::sync::Arc;
use std::sync::atomic::Ordering::SeqCst;

use mixdog_core_api::ids::ItemId;
use mixdog_store::log::WriteCounts;
use serde_json::json;

use super::RunOutcome;
use super::SessionDirectory;
use super::run::ItemCommit;
use super::run::UsageReport;
use super::testing::Rig;
use super::tests::caught_up;
use super::tests::idle;
use super::tests::start_thread;
use super::tests::turn;

/// Text deltas of the reply, this far apart: about ten seconds of a reply streaming thirty deltas a second.
const DELTAS: u64 = 300;
const GAP_MS: u64 = 33;
/// A context reading every this many deltas (about two seconds).
const READING_EVERY: u64 = 60;

/// An agent's context reading between model calls, which the session puts behind the usage books' debounce.
fn reading(tokens: u64) -> UsageReport {
    UsageReport {
        iteration: 1,
        usage: mixdog_core_api::domain::provider::Usage { raw: Some(json!({ "context_only": true, "context_tokens": tokens })), ..Default::default() },
        model: "m".into(),
        requested_model: "m".into(),
        delta_tool_calls: 0,
        request_ms: 0,
        delta_prompt: 0,
        send_tools: Arc::from(Vec::new()),
        reasoning_tokens: None,
        reasoning_tokens_complete: false,
        outgoing: Arc::from(Vec::new()),
        sent_at_ms: 0,
        input_excludes_cache: false,
        tail_book: None,
    }
}

/// The run streams its reply as the run host drafts it at the cadence its prompt names in milliseconds: the first delta at
/// once, then what streamed in each cadence window as the window ends; then the reply's save: the text still waiting, the
/// seal, the row.
fn streamed_turn() -> super::testing::Script {
    Arc::new(|run| {
        Box::pin(async move {
            run.port.input_durable().await.expect("input durable");
            let every_ms: u64 = match &run.input.prompt {
                mixdog_protocol::PromptContent::Text(text) => text.parse().expect("a cadence"),
                mixdog_protocol::PromptContent::Parts(_) => panic!("a text prompt"),
            };
            let (mut text, mut waiting) = (String::new(), String::new());
            let mut window: Option<u64> = None;
            for n in 0..DELTAS {
                let this = n * GAP_MS / every_ms;
                if window.is_some_and(|window| window != this) && !waiting.is_empty() {
                    let _ = run.port.draft(json!({ "text": std::mem::take(&mut waiting) })).await;
                }
                let delta = format!("token{n} ");
                text.push_str(&delta);
                waiting.push_str(&delta);
                if window.is_none() {
                    let _ = run.port.draft(json!({ "text": std::mem::take(&mut waiting) })).await;
                }
                window = Some(this);
                if n % READING_EVERY == 0 {
                    let _ = run.port.usage(reading(1_000 + n)).await;
                }
            }
            if !waiting.is_empty() {
                let _ = run.port.draft(json!({ "text": waiting })).await;
            }
            let row = json!({ "role": "assistant", "content": text });
            let _ = run.port.draft(json!({ "sealed": row.clone() })).await;
            let item = ItemCommit { iid: ItemId::from(format!("a-{}", run.turn)), role: Some("assistant".into()), model: true, visible: true, body: row, prompt: None };
            run.port.commit_item(item).await.expect("the reply's row");
            RunOutcome::Completed(Default::default())
        })
    })
}

/// The draft files under `dir`.
fn drafts_on_disk(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| {
            let path = entry.path();
            if path.is_dir() { drafts_on_disk(&path) } else { usize::from(entry.file_name().to_str().and_then(mixdog_store::draft_file::rid_of).is_some()) }
        })
        .sum()
}

#[derive(Debug)]
struct Load {
    draft: WriteCounts,
    log: WriteCounts,
    /// The usage header changes put behind the debounce, and the meta records the debounced saves wrote.
    usage: (u64, u64),
}

fn counted() -> Load {
    Load { draft: mixdog_store::draft_file::write_counts(), log: mixdog_store::log::write_counts(), usage: super::actor::usage_save_counts() }
}

/// One turn at `every_ms`, from its start until its draft file is gone and nothing it wrote is unacknowledged.
async fn measured_turn(handle: &super::SessionHandle, data: &std::path::Path, every_ms: u64) -> Load {
    let before = counted();
    turn(handle, &every_ms.to_string(), &format!("op-{every_ms}")).await;
    crate::eventually_on!(&[&handle.cell.stepped], || {
        (idle(handle) && !handle.turn_busy() && handle.cell.unacked.load(SeqCst) == 0 && drafts_on_disk(data) == 0).then_some(())
    })
    .await;
    caught_up(handle).await;
    let after = counted();
    let load = Load {
        draft: after.draft.since(before.draft),
        log: after.log.since(before.log),
        usage: (after.usage.0.saturating_sub(before.usage.0), after.usage.1.saturating_sub(before.usage.1)),
    };
    println!(
        "#573-measure session cadence_ms={every_ms} deltas={DELTAS} span_ms={} draft_fsyncs={} draft_bytes={} log_fsyncs={} log_bytes={} usage_deferred={} usage_saved={}",
        (DELTAS - 1) * GAP_MS,
        load.draft.fsyncs,
        load.draft.bytes,
        load.log.fsyncs,
        load.log.bytes,
        load.usage.0,
        load.usage.1,
    );
    load
}

/// A streamed turn's write load at Node's 150 ms draft cadence and at the run host's 1 s, through the session actor's draft
/// queue and the real store: the draft file takes several times fewer fsyncs; the log and the usage books are told apart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn draft_cadence_a_streamed_turn_measures_its_draft_log_and_usage_writes() {
    use mixdog_core_api::domain::mock::MockOwnership;
    let data = super::testing::DataDir::default();
    let tokens = mixdog_rt::testing::tokens();
    let root = data.path().to_path_buf();
    let index = mixdog_rt::LaneToken::submit(tokens.maintenance_io, &mixdog_rt::CancellationToken::new(), move |lane| {
        mixdog_store::sqlite::SqliteStore::open(lane, tokens.sqlite_writer_thread, tokens.interactive_io, &root)
    })
    .expect("lane")
    .await
    .expect("job ran")
    .expect("index");
    let index = data.index(index);
    let threads =
        Arc::new(super::StoreThreads::over_data_dir(data.path(), index, Arc::new(MockOwnership::default()), tokens.maintenance_io).await.expect("the thread store"));
    let rig = Rig::new();
    rig.set_script(streamed_turn());
    let directory = SessionDirectory::new(Arc::new(rig.deps_parts(threads.clone())));
    let handle = start_thread(&directory).await;
    let node = measured_turn(&handle, data.path(), 150).await;
    let now = measured_turn(&handle, data.path(), 1_000).await;
    let readings = DELTAS.div_ceil(READING_EVERY);
    for load in [&node, &now] {
        // Process-wide counts: at least this turn's.
        assert!(load.usage.0 >= readings, "each reading is put behind the debounce: {load:?}");
        assert!(load.log.fsyncs > 0, "the turn's records are written: {load:?}");
    }
    // The opening body, the text, the seal, the committed mark and the removal: about 71 at 150 ms, 15 at 1 s.
    assert!(now.draft.fsyncs * 3 <= node.draft.fsyncs, "1 s: {now:?}; 150 ms: {node:?}");
    directory.shutdown().await;
}
