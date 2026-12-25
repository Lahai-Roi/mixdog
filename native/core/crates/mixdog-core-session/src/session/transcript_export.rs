use std::collections::HashMap;
use std::hash::DefaultHasher;
use std::hash::Hash;
use std::hash::Hasher;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::SystemTime;

use async_trait::async_trait;
use mixdog_core_api::CoreError;
use mixdog_core_api::ids::ThreadId;
use mixdog_core_base::support::io_failure;
use mixdog_core_base::support::on_lane;
use mixdog_core_base::support::write_atomic;
use mixdog_mcp::hook_bus::TranscriptExport;
use mixdog_rt::CancellationToken;
use mixdog_rt::MaintenanceIo;
use mixdog_store::schema::record::Header;
use serde_json::Value;
use serde_json::json;

use super::SessionLanes;
use super::delete::is_session_id;
use super::run::read_context;
use super::seams::ExportDelta;
use super::seams::ThreadStore;

/// `SESSION_LOG_SUFFIX`.
const LOG_SUFFIX: &str = ".log.jsonl";
const COMPACTED_LEN_PREFIX: &str = "{\"t\":\"compacted\",\"s\":1,\"len\":";

/// `<data>/sessions/<id>.log.jsonl`: the file a session's export is written to and delete
/// removes.
pub fn export_path(data_dir: &Path, id: &str) -> PathBuf {
    data_dir.join("sessions").join(format!("{id}{LOG_SUFFIX}"))
}

fn render_session_line(log_id: &str, id: &str, header: &Header) -> String {
    let session = json!({
        "t": "session", "s": 0, "v": 1, "logId": log_id, "id": id, "prev": null, "legacy": null, "header": header,
    });
    mixdog_js::json_stringify(&session)
}

fn render_pre_stringified(line0: &str, messages: &[String]) -> String {
    format!("{line0}\n{COMPACTED_LEN_PREFIX}{},\"messages\":[{}]}}\n", messages.len(), messages.join(","))
}

fn hash_str(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// The log's base form for `messages`: `encodeSessionRecord` and `encodeCompacted(1, …)`, every
/// message as `JSON.stringify` writes it.
pub fn render(log_id: &str, id: &str, header: &Header, messages: &[Value]) -> String {
    let line0 = render_session_line(log_id, id, header);
    let messages: Vec<String> = messages.iter().map(mixdog_js::json_stringify).collect();
    render_pre_stringified(&line0, &messages)
}

/// The exports of the sessions the thread store holds.
pub struct TranscriptFiles {
    data_dir: PathBuf,
    store: Arc<dyn ThreadStore>,
    lanes: SessionLanes,
    writes: MaintenanceIo,
    written: Arc<Written>,
}

/// The export file last written for a session: a content the session still has is not written again.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ExportFileState {
    /// The live export's revision the file holds ([`ThreadStore::export_delta`]); 0 for a content read from the store.
    rev: u64,
    hash: u64,
    len: u64,
}

#[derive(Default)]
struct Written {
    exports: Mutex<HashMap<String, ExportFileState>>,
    /// Taken on the write lane around compare, write and record, so the record always describes
    /// the write that landed last.
    serial: Mutex<()>,
}

impl Written {
    fn exports(&self) -> std::sync::MutexGuard<'_, HashMap<String, ExportFileState>> {
        self.exports.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl TranscriptFiles {
    pub fn new(data_dir: &Path, store: Arc<dyn ThreadStore>, lanes: SessionLanes, writes: MaintenanceIo) -> Self {
        Self { data_dir: data_dir.to_owned(), store, lanes, writes, written: Arc::default() }
    }

    /// Cold-reads the stored session's log id, header, model context and active segment stamp; `None` for an unknown session.
    async fn read_cold(&self, thread: &ThreadId) -> Result<Option<(String, Header, Vec<String>, Option<(u32, u64, Option<SystemTime>)>)>, CoreError> {
        let token = CancellationToken::new();
        self.store.unheld(thread).await;
        let (store, id) = (self.store.clone(), thread.clone());
        let (header, log_id, file_stamp) = match on_lane(self.lanes.io, &token, move |lane| store.read_header_and_log_id(lane, &id)).await? {
            Ok(read) => read,
            Err(CoreError::ThreadNotFound { .. }) => return Ok(None),
            Err(error) => return Err(error),
        };
        let rows = read_context(&self.store, &self.lanes, thread).await?;
        let messages = rows
            .into_iter()
            .map(|(_, mut message)| {
                mixdog_agent::interrupt::without_recovery_mark(&mut message);
                mixdog_js::json_stringify(&message)
            })
            .collect();
        Ok(Some((log_id, header, messages, file_stamp)))
    }

    /// Puts the whole export in place at once, unless the file last written holds these bytes.
    async fn write_full(&self, id: &str, rev: u64, log_id: &str, header: &Header, messages: &[String]) -> Result<bool, CoreError> {
        let text = render_pre_stringified(&render_session_line(log_id, id, header), messages);
        let hash = hash_str(&text);
        let (path, written, id) = (export_path(&self.data_dir, id), self.written.clone(), id.to_owned());
        on_lane(self.writes, &CancellationToken::new(), move |lane| {
            let _serial = written.serial.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let len = text.len() as u64;
            let same_content = written.exports().get(&id).is_some_and(|e| e.hash == hash && e.len == len);
            if same_content
                && let Ok(meta) = mixdog_statefile::metadata(lane, &path)
                && meta.len() == len
            {
                written.exports().insert(id, ExportFileState { rev, hash, len });
                return Ok(());
            }
            // Nothing is known of the file until the write is done: one that fails is not taken for what was there before.
            written.exports().remove(&id);
            write_atomic(lane, &path, text.as_bytes(), false)?;
            written.exports().insert(id, ExportFileState { rev, hash, len });
            Ok(())
        })
        .await?
        .map_err(|failure| io_failure("session", &failure))?;
        Ok(true)
    }

    /// Whether the file written at `rev` is still there at its length, and no other write replaced it.
    async fn intact(&self, id: &str, rev: u64) -> Result<bool, CoreError> {
        let (path, written, id) = (export_path(&self.data_dir, id), self.written.clone(), id.to_owned());
        on_lane(self.writes, &CancellationToken::new(), move |lane| {
            let _serial = written.serial.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(held) = written.exports().get(&id).filter(|held| held.rev == rev).cloned() else {
                return false;
            };
            let intact = mixdog_statefile::metadata(lane, &path).is_ok_and(|meta| meta.len() == held.len);
            if !intact {
                written.exports().remove(&id);
            }
            intact
        })
        .await
    }

    async fn live(&self, thread: &ThreadId, known: Option<u64>) -> Result<Option<ExportDelta>, CoreError> {
        let (store, id) = (self.store.clone(), thread.clone());
        on_lane(self.lanes.io, &CancellationToken::new(), move |lane| store.export_delta(lane, &id, known)).await?
    }

    /// Writes the export unless the file last written holds it unchanged; false when the session has no model context to
    /// export.
    async fn refresh(&self, id: &str) -> Result<bool, CoreError> {
        let thread = ThreadId::from(id);
        self.store.unheld(&thread).await;
        let known = self.written.exports().get(id).map(|held| held.rev).filter(|rev| *rev > 0);
        let mut live = self.live(&thread, known).await?;
        if let Some(ExportDelta::Unchanged { rev }) = live {
            if self.intact(id, rev).await? {
                return Ok(true);
            }
            live = self.live(&thread, None).await?;
        }
        match live {
            Some(ExportDelta::Missing) => {
                self.written.exports().remove(id);
                return Ok(false);
            }
            Some(ExportDelta::Empty) => return Ok(false),
            Some(ExportDelta::Full { rev, log_id, header, messages }) => return self.write_full(id, rev, &log_id, &header, &messages).await,
            Some(ExportDelta::Unchanged { .. }) | None => {}
        }

        // Cold read (first export of a session or after rewind/compaction/amend/external log write).
        let epoch_before = mixdog_store::log_epoch::settled(id);
        let Some((log_id, header, messages, file_stamp)) = self.read_cold(&thread).await? else {
            self.written.exports().remove(id);
            return Ok(false);
        };
        if messages.is_empty() {
            return Ok(false);
        }
        let rev =
            epoch_before.and_then(|epoch| self.store.seed_export(&thread, epoch, log_id.clone(), header.clone(), messages.clone(), file_stamp)).unwrap_or(0);
        self.write_full(id, rev, &log_id, &header, &messages).await
    }
}

#[async_trait]
impl TranscriptExport for TranscriptFiles {
    async fn transcript_path(&self, session_id: &str) -> Value {
        if !is_session_id(session_id) {
            return Value::Null;
        }
        let exported = self.refresh(session_id).await.unwrap_or_else(|error| {
            tracing::warn!(?error, session_id, "hook transcript export failed");
            false
        });
        let shown = if exported { export_path(&self.data_dir, session_id) } else { self.data_dir.join("sessions").join(format!("{session_id}.json")) };
        json!(shown.to_string_lossy())
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, reason = "the tests lay out and read their files with blocking calls on the test thread")]
mod tests {
    use super::*;

    #[test]
    fn a_session_without_messages_renders_an_empty_base() {
        let header: Header = [("id".to_owned(), json!("sess_a"))].into_iter().collect();
        assert_eq!(
            render("0123456789abcdef01234567", "sess_a", &header, &[]),
            "{\"t\":\"session\",\"s\":0,\"v\":1,\"logId\":\"0123456789abcdef01234567\",\"id\":\"sess_a\",\"prev\":null,\"legacy\":null,\"header\":{\"id\":\"sess_a\"}}\n{\"t\":\"compacted\",\"s\":1,\"len\":0,\"messages\":[]}\n"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn live_export_matches_full_render_byte_for_byte_and_recovers_external_edits_and_failed_writes() {
        use mixdog_core_api::CallContext;
        use mixdog_core_api::CoreRequest;
        use mixdog_core_api::ThreadHandle;
        use mixdog_core_api::ids::Method;
        use mixdog_rt::LaneToken;
        use mixdog_store::sqlite::SqliteStore;

        let tmp = tempfile::tempdir().expect("tempdir");
        let data = tmp.path();
        let tokens = mixdog_rt::testing::tokens();
        let root = data.to_path_buf();
        let index = tokens
            .maintenance_io
            .submit(&CancellationToken::new(), move |lane| SqliteStore::open(lane, tokens.sqlite_writer_thread, tokens.interactive_io, &root))
            .expect("lane")
            .await
            .expect("job")
            .expect("open");
        let store = Arc::new(
            super::super::store::StoreThreads::over_data_dir(
                data,
                index.clone(),
                Arc::new(mixdog_core_api::domain::mock::MockOwnership::default()),
                tokens.maintenance_io,
            )
            .await
            .expect("store threads"),
        );
        let rig = super::super::testing::Rig::new();
        rig.set_script(super::super::tests::echo());
        let dir = super::super::SessionDirectory::new(rig.deps_on(store.clone()));
        let tid = ThreadId::from("sess_exp_inc");
        dir.create_with_id(
            tid.clone(),
            [
                ("id".into(), json!("sess_exp_inc")),
                ("provider".into(), json!(super::super::tests::ROUTE_PROVIDER)),
                ("model".into(), json!(super::super::tests::ROUTE_MODEL)),
            ]
            .into_iter()
            .collect(),
            json!({}),
        )
        .await
        .expect("create");
        let handle = dir.handle(&tid).expect("loaded");

        let lanes = SessionLanes { cpu: tokens.cpu_interactive, io: tokens.interactive_io, durability: tokens.durability_io };
        let exporter = TranscriptFiles::new(data, store.clone(), lanes.clone(), tokens.maintenance_io);
        let path = export_path(data, "sess_exp_inc");

        let turn = async |turn_i: usize| {
            let op = format!("op-exp-{turn_i}");
            let req = CoreRequest {
                method: Method("turn/start"),
                params: json!({ "threadId": "sess_exp_inc", "opId": op, "input": { "prompt": format!("msg-{turn_i}") } }),
                op: Some(mixdog_core_api::ids::OpId::from(op)),
                ctx: CallContext::internal("test"),
            };
            let _ = handle.request(req).await.expect("turn/start");
            loop {
                if super::super::tests::settled_idle(&handle) && !handle.turn_busy() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        };
        let held = || exporter.written.exports().get("sess_exp_inc").cloned();
        let stamp = || std::fs::metadata(&path).and_then(|meta| meta.modified()).expect("the export's stamp");
        let mut newest = 0;

        for turn_i in 0..6usize {
            turn(turn_i).await;
            assert_eq!(exporter.transcript_path("sess_exp_inc").await, json!(path.to_string_lossy()));

            // Each changed content has a revision of its own, and an unchanged one is not written again.
            let (written, written_at) = (held().expect("recorded"), stamp());
            assert!(written.rev > newest, "turn {turn_i}: revision {} after {newest}", written.rev);
            newest = written.rev;
            assert_eq!(exporter.transcript_path("sess_exp_inc").await, json!(path.to_string_lossy()));
            assert_eq!((held(), stamp()), (Some(written), written_at), "an unchanged export was written again");

            // Verify exported bytes are byte-for-byte identical to a fresh cold render.
            let actual = std::fs::read_to_string(&path).expect("export bytes");
            let (log_id, header, msgs, _) = exporter.read_cold(&tid).await.expect("cold").expect("some");
            let expected = render_pre_stringified(&render_session_line(&log_id, "sess_exp_inc", &header), &msgs);
            assert_eq!(actual, expected, "mismatch after turn {turn_i}");
        }

        // External corruption of the export file is detected via metadata check and repaired cleanly.
        std::fs::write(&path, b"corrupt").expect("corrupt");
        assert_eq!(exporter.transcript_path("sess_exp_inc").await, json!(path.to_string_lossy()));
        let repaired = std::fs::read_to_string(&path).expect("repaired");
        let (log_id, header, msgs, _) = exporter.read_cold(&tid).await.expect("cold").expect("some");
        assert_eq!(repaired, render_pre_stringified(&render_session_line(&log_id, "sess_exp_inc", &header), &msgs));

        // A write that fails leaves nothing recorded: the next ask, of a session unchanged since, writes the export whole.
        turn(6).await;
        std::fs::remove_file(&path).expect("remove");
        std::fs::create_dir(&path).expect("a folder in its place");
        std::fs::write(path.join("held"), b"").expect("a folder nothing replaces");
        assert_ne!(exporter.transcript_path("sess_exp_inc").await, json!(path.to_string_lossy()), "the write cannot land");
        assert_eq!(held(), None, "a failed write was recorded");
        std::fs::remove_dir_all(&path).expect("remove the folder");
        assert_eq!(exporter.transcript_path("sess_exp_inc").await, json!(path.to_string_lossy()));
        let (log_id, header, msgs, _) = exporter.read_cold(&tid).await.expect("cold").expect("some");
        assert_eq!(
            std::fs::read_to_string(&path).expect("export after a failed write"),
            render_pre_stringified(&render_session_line(&log_id, "sess_exp_inc", &header), &msgs)
        );
        newest = held().expect("recorded").rev;

        // Unloading evicts LiveExport and LiveContext cleanly; cold read afterwards still matches exact transcript.
        let before_unload = read_context(&(store.clone() as Arc<dyn ThreadStore>), &lanes, &tid).await.expect("cached read");
        assert_eq!(before_unload.len(), 14);

        // Simulate a second process appending a valid Item record directly to the open session log while
        // LiveContext and LiveExport are cached: file-stamp validation must invalidate both caches immediately.
        {
            let sess_dir = data.join("sessions").join("sess_exp_inc");
            let blobs = mixdog_store::blobs::BlobStore::new(data);
            let ext_item: mixdog_store::schema::record::Record = serde_json::from_value(json!({
                "k": "item",
                "iid": "ext-item-1",
                "role": "user",
                "form": "message",
                "model": true,
                "visible": true,
                "refs": [],
                "body": { "inline": { "role": "user", "content": "external-process-append" } }
            }))
            .expect("ext item");
            let encoded = mixdog_store::encode::encode_record(ext_item).expect("encode ext");
            let ext_index = index.clone();
            let ack = tokens
                .durability_io
                .submit(&CancellationToken::new(), move |lane| {
                    let opened = mixdog_store::log::open_log(lane, &sess_dir, &blobs, &ext_index).expect("ext open");
                    let deps = mixdog_store::log::WriterDeps {
                        io: Arc::new(mixdog_store::log::OsIo),
                        blobs,
                        ownership: Arc::new(mixdog_core_api::domain::mock::MockOwnership::default()),
                        index: Arc::new(ext_index),
                    };
                    let mut ext_writer = mixdog_store::log::LogWriter::open(lane, opened, deps).expect("ext writer");
                    ext_writer.append_barrier(lane, vec![encoded]).expect("ext append")
                })
                .expect("lane")
                .await
                .expect("join");
            index.project(ack.projection).await.expect("ext project");
            let after_ext_ctx = read_context(&(store.clone() as Arc<dyn ThreadStore>), &lanes, &tid).await.expect("ctx after ext");
            assert_eq!(after_ext_ctx.len(), 15, "LiveContext must invalidate on external log append");
            assert_eq!(after_ext_ctx.last().and_then(|(_, v)| v.get("content").and_then(Value::as_str)), Some("external-process-append"));
            assert_eq!(exporter.transcript_path("sess_exp_inc").await, json!(path.to_string_lossy()));
            let after_ext_file = std::fs::read_to_string(&path).expect("export after ext");
            assert!(after_ext_file.contains("external-process-append"), "LiveExport must invalidate on external log append");
            let reseeded = held().expect("recorded").rev;
            assert!(reseeded == 0 || reseeded > newest, "revision {reseeded} was given before");
        }

        dir.release(&tid).await;
        dir.unload_settled(&tid).await;
        let after_unload = read_context(&(store.clone() as Arc<dyn ThreadStore>), &lanes, &tid).await.expect("cold read");
        assert_eq!(after_unload.len(), 15, "cold read after unload must preserve externally appended context row");
        dir.shutdown().await;
        index.close();
    }
}
