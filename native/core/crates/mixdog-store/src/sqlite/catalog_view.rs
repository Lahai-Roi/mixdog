//! Event-driven compact in-memory projection of the `sessions` catalog, worker index, and
//! retention/sweep metadata, validated against external writers via the writer connection's
//! `PRAGMA data_version` (immune to clock jumps, second processes, and v1.5.8 writes).

use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::Arc;
use std::sync::RwLock;

use rusqlite::Connection;
use rusqlite::OptionalExtension;
use serde_json::Map;
use serde_json::Value;

use super::DbError;
use super::lead::LeadFilter;
use super::lead::LeadRow;
use super::listing::SweepSession;
use super::withheld;
use crate::archive_state::ArchiveSnapshot;
use crate::summary::get;
use crate::worker::IndexedSession;

const FLAG_DELETED: u32 = 1 << 0;
const FLAG_CLOSED: u32 = 1 << 1;
const FLAG_WITHHELD: u32 = 1 << 2;
const FLAG_ARCHIVED: u32 = 1 << 3;
const FLAG_AGENT_ONLY: u32 = 1 << 4;
const FLAG_HAS_LOG_ID: u32 = 1 << 5;
const FLAG_HAS_WORKER: u32 = 1 << 6;
const FLAG_WORKER_NON_OBJECT: u32 = 1 << 7;
const FLAG_WORKER_LEAD_POOL: u32 = 1 << 8;
const FLAG_WORKER_PROVABLY_INACTIVE: u32 = 1 << 9;
const FLAG_WORKER_UNWINDING_CANCEL: u32 = 1 << 10;
const FLAG_WORKER_AWAITING_USER: u32 = 1 << 11;
const FLAG_WORKER_RESTART_FAILURE: u32 = 1 << 12;
const FLAG_WORKER_RESTART_NOTIFIED: u32 = 1 << 13;
const FLAG_WORKER_OWNER_NON_STRING: u32 = 1 << 14;
const FLAG_LEAD_VISIBLE: u32 = 1 << 15;
const FLAG_UNSETTLED: u32 = 1 << 16;
const FLAG_BAD_SUMMARY: u32 = 1 << 17;

/// One slot in a [`CatalogState::worker_index_read`] delta answer, preserving exact `indexed_since` order.
pub(crate) enum DeltaSlot {
    Hot(IndexedSession),
    Cold(String),
}

pub(crate) enum CatalogWorkerRead {
    Ready(crate::worker::WorkerIndexRead),
    DeltaWithCold { generation: u64, revision: u64, slots: Vec<DeltaSlot> },
    FallbackFull,
}

const LOAD_SQL: &str = "SELECT id, deleted, dirty, status, log_id, newest_file_no, activity, created_at, archived,
    visibility, summary, worker, worker_tag, user_name, listed, worker_rev,
    EXISTS (SELECT 1 FROM withheld_sessions w WHERE w.id = sessions.id),
    coalesce((SELECT state FROM message_views v WHERE v.session = sessions.id ORDER BY valid_from DESC LIMIT 1), '') = 'pending'
    FROM sessions";

const ROW_BY_ID_SQL: &str = "SELECT id, deleted, dirty, status, log_id, newest_file_no, activity, created_at, archived,
    visibility, summary, worker, worker_tag, user_name, listed, worker_rev,
    EXISTS (SELECT 1 FROM withheld_sessions w WHERE w.id = sessions.id),
    coalesce((SELECT state FROM message_views v WHERE v.session = sessions.id ORDER BY valid_from DESC LIMIT 1), '') = 'pending'
    FROM sessions WHERE id = ?1";

#[derive(Default)]
struct Interner {
    strings: Vec<Box<str>>,
    index: HashMap<Box<str>, u32>,
}

impl Interner {
    fn new() -> Self {
        let mut s = Self::default();
        s.intern("");
        s
    }

    fn intern(&mut self, text: &str) -> u32 {
        if let Some(&idx) = self.index.get(text) {
            return idx;
        }
        let idx = self.strings.len() as u32;
        let owned: Box<str> = text.into();
        self.index.insert(owned.clone(), idx);
        self.strings.push(owned);
        idx
    }

    fn get(&self, idx: u32) -> &str {
        self.strings.get(idx as usize).map_or("", Box::as_ref)
    }
}

/// Purged entries kept in place before the view is packed ([`CatalogState::pack`]): below it a purge costs only its own slot.
const PACK_PURGED: usize = 128;

/// Appends `bytes` to `arena`; where they start.
fn arena_put(arena: &mut Vec<u8>, bytes: &[u8]) -> u32 {
    let at = arena.len() as u32;
    arena.extend_from_slice(bytes);
    at
}

/// Compact per-session catalog entry (~168 B inline + ~12 B in `id_arena` + ~24 B in `log_id_arena`).
#[derive(Clone, Copy)]
struct CatalogEntry {
    id_off: u32,
    id_len: u16,
    log_id_off: u32,
    log_id_len: u16,
    /// 0 = unavailable to listed_many (dirty/damaged/withheld/pending/deleted), 1 = available with NULL listed, 2 = available with JSON listed.
    listed_state: u8,
    removed: bool,
    flags: u32,
    newest_file_no: u32,
    owner: u32,
    status: u32,
    agent: u32,
    visibility: u32,
    session_visibility: u32,
    task_origin: u32,
    owner_session_id: u32,
    parent_session_id: u32,
    worker_owner_session_id: u32,
    message_count: u64,
    worker_rev: u64,
    activity: f64,
    created_at: f64,
    updated_at: f64,
    last_used_at: f64,
    last_heartbeat_at: f64,
    created_at_summary: f64,
    archived_at: f64,
    storage_size: u64,
    storage_mtime_ms: i64,
    worker_runtime_pid: u64,
}

impl CatalogEntry {
    fn has(&self, flag: u32) -> bool {
        (self.flags & flag) != 0
    }

    fn listed(&self) -> bool {
        !self.removed && !self.has(FLAG_DELETED) && self.has(FLAG_HAS_LOG_ID)
    }

    fn listed_worker(&self) -> bool {
        self.listed() && self.has(FLAG_HAS_WORKER)
    }

    fn listed_agent_only(&self) -> bool {
        self.listed() && self.has(FLAG_AGENT_ONLY)
    }
}

struct LeadCached {
    summary: String,
    user_name: Option<String>,
}

/// Cached full row metadata for sessions modified in this run so `worker_index_since`
/// and worker queries never read back self-written rows from SQLite.
struct HotWorker {
    log_id: String,
    worker: Option<String>,
    summary: String,
    withheld: bool,
}

/// Compressed cold `worker`/`summary` JSON slices packed into shared 128 KiB zstd slabs at load.
#[derive(Default)]
struct ColdWorker {
    worker: Option<crate::compact_json::SlabRow>,
    summary: Option<crate::compact_json::SlabRow>,
}

/// The rows `packer` was given, each session's under its slot.
fn cold_rows(packer: crate::compact_json::SlabPacker<(usize, bool)>) -> HashMap<usize, ColdWorker> {
    let mut rows: HashMap<usize, ColdWorker> = HashMap::new();
    for ((slot, is_summary), slab) in packer.finish() {
        let row = rows.entry(slot).or_default();
        if is_summary {
            row.summary = Some(slab);
        } else {
            row.worker = Some(slab);
        }
    }
    rows
}

pub(crate) struct CatalogState {
    pub(crate) loaded: bool,
    pub(crate) writer_data_version: i64,
    pub(crate) commit_gen: u64,
    worker_gen: u64,
    worker_rev: u64,
    worker_floor: u64,
    worker_removed: Vec<(String, u64)>,
    interner: Interner,
    id_arena: Vec<u8>,
    log_id_arena: Vec<u8>,
    entries: Vec<CatalogEntry>,
    by_id: HashMap<Box<str>, usize>,
    summary_id_overrides: HashMap<usize, Box<str>>,
    /// Only non-agent-only lead-visible rows (~100 ordinary sessions; 0 B for finished workers).
    lead_rows: HashMap<usize, LeadCached>,
    /// Only worker/agent-only rows modified by our writer in this run (~15-30 sessions).
    hot_workers: HashMap<usize, HotWorker>,
    /// Bulk-loaded listed worker/agent-only payloads in shared zstd slabs (~100 B/worker).
    cold_workers: HashMap<usize, ColdWorker>,
}

impl Default for CatalogState {
    fn default() -> Self {
        Self {
            loaded: false,
            writer_data_version: -1,
            commit_gen: 0,
            worker_gen: 0,
            worker_rev: 0,
            worker_floor: 0,
            worker_removed: Vec::new(),
            interner: Interner::new(),
            id_arena: Vec::new(),
            log_id_arena: Vec::new(),
            entries: Vec::new(),
            by_id: HashMap::new(),
            summary_id_overrides: HashMap::new(),
            lead_rows: HashMap::new(),
            hot_workers: HashMap::new(),
            cold_workers: HashMap::new(),
        }
    }
}

pub(crate) type SharedCatalog = Arc<RwLock<CatalogState>>;

fn is_terminal_word(s: &str) -> bool {
    matches!(
        s,
        "idle" | "completed" | "complete" | "done" | "success" | "failed" | "fail" | "error" | "cancelled" | "canceled" | "killed" | "closed" | "timeout"
    )
}

fn json_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn positive_f64(row: &Map<String, Value>, key: &str) -> f64 {
    get(row, key).and_then(Value::as_f64).filter(|n| *n > 0.0).unwrap_or(0.0)
}

fn parse_worker_flags(worker_str: &str, interner: &mut Interner) -> (u32, u64, u32) {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(worker_str) else {
        return (FLAG_WORKER_NON_OBJECT, u64::MAX, 0);
    };
    let mut flags = 0u32;
    if map.get("agent").and_then(Value::as_str).is_some_and(|s| s.trim().eq_ignore_ascii_case("lead")) {
        flags |= FLAG_WORKER_LEAD_POOL;
    }
    let status_lower = map.get("status").and_then(Value::as_str).map(str::to_lowercase).unwrap_or_default();
    let stage_lower = map.get("stage").and_then(Value::as_str).map(str::to_lowercase).unwrap_or_default();
    let status_empty = map.get("status").is_none_or(|v| v.is_null() || v.as_str() == Some(""));
    let stage_empty = map.get("stage").is_none_or(|v| v.is_null() || v.as_str() == Some(""));
    if is_terminal_word(&status_lower) || (status_empty && (stage_empty || is_terminal_word(&stage_lower))) {
        flags |= FLAG_WORKER_PROVABLY_INACTIVE;
    }
    if matches!(status_lower.as_str(), "cancelled" | "canceled" | "killed") && stage_lower == "cancelling" {
        flags |= FLAG_WORKER_UNWINDING_CANCEL;
    }
    if json_truthy(map.get("awaitingUser")) {
        flags |= FLAG_WORKER_AWAITING_USER;
    }
    if map.get("status").and_then(Value::as_str) == Some("failed") && map.get("failureReason").and_then(Value::as_str) == Some("process-restart") {
        flags |= FLAG_WORKER_RESTART_FAILURE;
    }
    if json_truthy(map.get("restartNotified")) {
        flags |= FLAG_WORKER_RESTART_NOTIFIED;
    }
    let runtime_pid = match map.get("runtimePid") {
        None | Some(Value::Null) => 0,
        Some(Value::String(s)) if s.is_empty() => 0,
        Some(Value::Bool(false)) => 0,
        Some(Value::Number(n)) => match n.as_f64() {
            Some(v) if v <= 0.0 || v.is_nan() => 0,
            Some(v) if v.fract() == 0.0 && v <= ((1u64 << 53) as f64) => v as u64,
            _ => u64::MAX,
        },
        Some(_) => u64::MAX,
    };
    let worker_owner = match map.get("ownerSessionId") {
        None | Some(Value::Null) => 0,
        Some(Value::String(s)) => interner.intern(s),
        Some(_) => {
            flags |= FLAG_WORKER_OWNER_NON_STRING;
            0
        }
    };
    (flags, runtime_pid, worker_owner)
}

fn foreign_runtime_pid(runtime_pid: u64, own_pid: Option<u64>) -> bool {
    if runtime_pid == 0 {
        return false;
    }
    if runtime_pid == u64::MAX {
        return true;
    }
    match own_pid {
        Some(own) => runtime_pid != own,
        None => true,
    }
}

fn extract_archived_at(listed_json: Option<&str>, summary_row: &Map<String, Value>) -> f64 {
    if let Some(listed) = listed_json
        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(listed)
        && let Some(v) = map.get("archivedAt").and_then(Value::as_f64)
    {
        return v;
    }
    get(summary_row, "archivedAt").and_then(Value::as_f64).unwrap_or(f64::NAN)
}

pub(crate) struct RawSessionRow {
    pub(crate) id: String,
    pub(crate) deleted: bool,
    pub(crate) dirty: bool,
    pub(crate) status: String,
    pub(crate) log_id: String,
    pub(crate) newest_file_no: u32,
    pub(crate) activity: f64,
    pub(crate) created_at: Option<f64>,
    pub(crate) archived: bool,
    pub(crate) visibility: Option<String>,
    pub(crate) summary: String,
    pub(crate) worker: Option<String>,
    pub(crate) worker_tag: Option<String>,
    pub(crate) user_name: Option<String>,
    pub(crate) listed: Option<String>,
    pub(crate) worker_rev: u64,
    pub(crate) withheld: bool,
    pub(crate) pending_view: bool,
}

fn decode_raw_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawSessionRow> {
    Ok(RawSessionRow {
        id: r.get(0)?,
        deleted: r.get(1)?,
        dirty: r.get(2)?,
        status: r.get(3)?,
        log_id: r.get(4)?,
        newest_file_no: r.get(5)?,
        activity: r.get(6)?,
        created_at: r.get(7)?,
        archived: r.get(8)?,
        visibility: r.get(9)?,
        summary: r.get(10)?,
        worker: r.get(11)?,
        worker_tag: r.get(12)?,
        user_name: r.get(13)?,
        listed: r.get(14)?,
        worker_rev: r.get::<_, i64>(15)? as u64,
        withheld: r.get(16)?,
        pending_view: r.get(17)?,
    })
}

impl CatalogState {
    fn entry_id(&self, entry: &CatalogEntry) -> &str {
        let start = entry.id_off as usize;
        let end = start + entry.id_len as usize;
        std::str::from_utf8(&self.id_arena[start..end]).unwrap_or("")
    }

    fn entry_log_id(&self, entry: &CatalogEntry) -> &str {
        let start = entry.log_id_off as usize;
        let end = start + entry.log_id_len as usize;
        std::str::from_utf8(&self.log_id_arena[start..end]).unwrap_or("")
    }

    fn summary_id<'a>(&'a self, slot: usize, entry: &'a CatalogEntry) -> &'a str {
        if let Some(ov) = self.summary_id_overrides.get(&slot) {
            return ov;
        }
        self.entry_id(entry)
    }

    fn ingest_raw(
        &mut self,
        raw: RawSessionRow,
        cache_hot_worker: bool,
        mut cold_packer: Option<&mut crate::compact_json::SlabPacker<(usize, bool)>>,
    ) -> Result<(), DbError> {
        let mut flags = 0u32;
        if raw.deleted {
            flags |= FLAG_DELETED;
        }
        if !raw.log_id.is_empty() {
            flags |= FLAG_HAS_LOG_ID;
        }
        if raw.withheld {
            flags |= FLAG_WITHHELD;
        }
        if raw.archived {
            flags |= FLAG_ARCHIVED;
        }
        if raw.visibility.as_deref() == Some("agent-only") {
            flags |= FLAG_AGENT_ONLY;
        }
        if raw.worker_tag.is_some() {
            flags |= FLAG_HAS_WORKER;
        }
        if raw.dirty || raw.status != "ok" || raw.log_id == super::PENDING_LOG_ID {
            flags |= FLAG_UNSETTLED;
        }

        let is_listed = !raw.deleted && !raw.log_id.is_empty();
        let mut summary_row = match serde_json::from_str::<Value>(&raw.summary) {
            Ok(Value::Object(map)) => map,
            _ => {
                flags |= FLAG_BAD_SUMMARY;
                Map::new()
            }
        };
        if raw.withheld {
            super::lead::withhold(true, &mut summary_row);
        }
        if get(&summary_row, "closed") == Some(&Value::Bool(true)) {
            flags |= FLAG_CLOSED;
        }
        let lead_visible = !raw.deleted && super::lead::is_lead_visible_row(&summary_row);
        if lead_visible {
            flags |= FLAG_LEAD_VISIBLE;
        }

        let (w_flags, worker_runtime_pid, worker_owner_session_id) = match raw.worker.as_deref() {
            Some(w) if raw.worker_tag.is_some() => parse_worker_flags(w, &mut self.interner),
            _ => (0, 0, 0),
        };
        flags |= w_flags;

        let text_field = |key: &str| get(&summary_row, key).and_then(Value::as_str).unwrap_or_default();
        let owner = self.interner.intern(text_field("owner"));
        let status = self.interner.intern(text_field("status"));
        let agent = self.interner.intern(text_field("agent"));
        let visibility = self.interner.intern(text_field("visibility"));
        let session_visibility = self.interner.intern(text_field("sessionVisibility"));
        let task_origin = self.interner.intern(text_field("taskOrigin"));
        let owner_session_id = self.interner.intern(text_field("ownerSessionId"));
        let parent_session_id = self.interner.intern(text_field("parentSessionId"));

        let message_count = get(&summary_row, "messageCount").and_then(Value::as_u64).unwrap_or(0);
        let updated_at = positive_f64(&summary_row, "updatedAt");
        let last_used_at = positive_f64(&summary_row, "lastUsedAt");
        let last_heartbeat_at = positive_f64(&summary_row, "lastHeartbeatAt");
        let created_at_summary = positive_f64(&summary_row, "createdAt");
        let archived_at = extract_archived_at(raw.listed.as_deref(), &summary_row);
        let storage_size = get(&summary_row, "storageSize").and_then(Value::as_u64).unwrap_or(u64::MAX);
        let storage_mtime_ms = get(&summary_row, "storageMtimeMs").and_then(Value::as_i64).unwrap_or(i64::MIN);
        let summary_id = get(&summary_row, "id").and_then(Value::as_str).unwrap_or_default();
        let summary_agent_only = get(&summary_row, "visibility").and_then(Value::as_str).map(mixdog_js::js_trim) == Some("agent-only");

        let slot = if let Some(&existing) = self.by_id.get(raw.id.as_str()) {
            existing
        } else {
            let off = self.id_arena.len() as u32;
            let len = u16::try_from(raw.id.len()).unwrap_or(u16::MAX);
            self.id_arena.extend_from_slice(&raw.id.as_bytes()[..len as usize]);
            let slot = self.entries.len();
            self.entries.push(CatalogEntry {
                id_off: off,
                id_len: len,
                log_id_off: 0,
                log_id_len: 0,
                listed_state: 0,
                removed: false,
                flags: 0,
                newest_file_no: 0,
                owner: 0,
                status: 0,
                agent: 0,
                visibility: 0,
                session_visibility: 0,
                task_origin: 0,
                owner_session_id: 0,
                parent_session_id: 0,
                worker_owner_session_id: 0,
                message_count: 0,
                worker_rev: 0,
                activity: 0.0,
                created_at: f64::NAN,
                updated_at: 0.0,
                last_used_at: 0.0,
                last_heartbeat_at: 0.0,
                created_at_summary: 0.0,
                archived_at: f64::NAN,
                storage_size: u64::MAX,
                storage_mtime_ms: i64::MIN,
                worker_runtime_pid: 0,
            });
            self.by_id.insert(raw.id.clone().into_boxed_str(), slot);
            slot
        };

        let listed_state = if !is_listed || raw.dirty || raw.status != "ok" || raw.withheld || raw.pending_view {
            0
        } else if raw.listed.is_some() {
            2
        } else {
            1
        };

        let cur_log_id = {
            let e = &self.entries[slot];
            let s = e.log_id_off as usize;
            &self.log_id_arena[s..s + e.log_id_len as usize]
        };
        if cur_log_id != raw.log_id.as_bytes() {
            let loff = self.log_id_arena.len() as u32;
            let llen = u16::try_from(raw.log_id.len()).unwrap_or(u16::MAX);
            self.log_id_arena.extend_from_slice(&raw.log_id.as_bytes()[..llen as usize]);
            self.entries[slot].log_id_off = loff;
            self.entries[slot].log_id_len = llen;
        }

        let existing = &mut self.entries[slot];
        existing.flags = flags;
        existing.newest_file_no = raw.newest_file_no;
        existing.owner = owner;
        existing.status = status;
        existing.agent = agent;
        existing.visibility = visibility;
        existing.session_visibility = session_visibility;
        existing.task_origin = task_origin;
        existing.owner_session_id = owner_session_id;
        existing.parent_session_id = parent_session_id;
        existing.worker_owner_session_id = worker_owner_session_id;
        existing.message_count = message_count;
        existing.worker_rev = raw.worker_rev;
        existing.activity = raw.activity;
        existing.created_at = raw.created_at.unwrap_or(f64::NAN);
        existing.updated_at = updated_at;
        existing.last_used_at = last_used_at;
        existing.last_heartbeat_at = last_heartbeat_at;
        existing.created_at_summary = created_at_summary;
        existing.archived_at = archived_at;
        existing.storage_size = storage_size;
        existing.storage_mtime_ms = storage_mtime_ms;
        existing.worker_runtime_pid = worker_runtime_pid;
        existing.listed_state = listed_state;
        existing.removed = false;

        if summary_id != raw.id {
            self.summary_id_overrides.insert(slot, summary_id.into());
        } else {
            self.summary_id_overrides.remove(&slot);
        }

        // Cache full summary only for non-agent-only lead-visible rows (exact match with auto_retention::is_agent_session).
        if lead_visible && !summary_agent_only {
            self.lead_rows.insert(slot, LeadCached { summary: raw.summary.clone(), user_name: raw.user_name });
        } else {
            self.lead_rows.remove(&slot);
        }

        let is_worker_or_agent = is_listed && (raw.worker_tag.is_some() || raw.visibility.as_deref() == Some("agent-only"));
        if cache_hot_worker {
            self.cold_workers.remove(&slot);
            if is_worker_or_agent {
                self.hot_workers.insert(slot, HotWorker { log_id: raw.log_id, worker: raw.worker, summary: raw.summary, withheld: raw.withheld });
            } else {
                self.hot_workers.remove(&slot);
            }
        } else {
            self.hot_workers.remove(&slot);
            if is_worker_or_agent && let Some(packer) = cold_packer.as_deref_mut() {
                if raw.worker_tag.is_some()
                    && let Some(w) = raw.worker.as_deref()
                {
                    packer.push_bytes((slot, false), w.as_bytes());
                }
                if raw.visibility.as_deref() == Some("agent-only") {
                    packer.push_bytes((slot, true), raw.summary.as_bytes());
                }
            }
        }
        Ok(())
    }

    /// Loads a fresh snapshot of the catalog from a read connection inside one snapshot transaction.
    pub(crate) fn load_from(c: &Connection, writer_data_version: i64, commit_gen: u64) -> Result<Self, DbError> {
        let own = super::read_snapshot(c)?;
        let tx: &Connection = own.as_deref().unwrap_or(c);
        let mut state = Self { loaded: true, writer_data_version, commit_gen, ..Self::default() };
        let (rev, floor, worker_gen) =
            tx.query_row(crate::worker::REVISION_SQL, [], |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64)))?;
        state.worker_rev = rev;
        state.worker_floor = floor;
        state.worker_gen = worker_gen;
        {
            let mut stmt = tx.prepare_cached("SELECT id, rev FROM worker_removed")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64)))?;
            state.worker_removed = rows.collect::<Result<_, _>>()?;
        }
        let mut cold_packer: crate::compact_json::SlabPacker<(usize, bool)> = crate::compact_json::SlabPacker::default();
        {
            let mut stmt = tx.prepare_cached(LOAD_SQL)?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let raw = decode_raw_row(r)?;
                state.ingest_raw(raw, false, Some(&mut cold_packer))?;
            }
        }
        state.cold_workers = cold_rows(cold_packer);
        state.entries.shrink_to_fit();
        state.id_arena.shrink_to_fit();
        state.log_id_arena.shrink_to_fit();
        state.by_id.shrink_to_fit();
        state.cold_workers.shrink_to_fit();
        if let Some(own) = own {
            own.commit()?;
        }
        let _ = c.execute_batch("PRAGMA shrink_memory;");
        Ok(state)
    }

    /// Applies rows directly from the writer's in-memory commit state without reading SQLite back.
    pub(crate) fn apply_direct(&mut self, rows: Vec<RawSessionRow>, worker_meta: Option<(u64, u64, u64)>, commit_gen: u64) {
        self.commit_gen = commit_gen;
        if !self.loaded {
            return;
        }
        if let Some((rev, floor, worker_gen)) = worker_meta {
            self.worker_rev = rev;
            self.worker_floor = floor;
            self.worker_gen = worker_gen;
        }
        for raw in rows {
            if self.worker_rev < raw.worker_rev {
                self.worker_rev = raw.worker_rev;
            }
            if self.ingest_raw(raw, true, None).is_err() {
                self.loaded = false;
                return;
            }
        }
    }

    /// Refreshes a small set of sessions written by `Writer` on its own connection (0 disk I/O).
    pub(crate) fn refresh_ids(&mut self, c: &Connection, ids: &[String], commit_gen: u64) {
        self.commit_gen = commit_gen;
        if !self.loaded {
            return;
        }
        let Ok((rev, floor, worker_gen)) =
            c.query_row(crate::worker::REVISION_SQL, [], |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64)))
        else {
            self.loaded = false;
            return;
        };
        let prev_floor = self.worker_floor;
        self.worker_rev = rev;
        self.worker_floor = floor;
        self.worker_gen = worker_gen;
        let Ok(mut stmt) = c.prepare_cached(ROW_BY_ID_SQL) else {
            self.loaded = false;
            return;
        };
        let mut any_purged = false;
        for id in ids {
            match stmt.query_row([id.as_str()], decode_raw_row).optional() {
                Ok(Some(raw)) => {
                    if self.ingest_raw(raw, true, None).is_err() {
                        self.loaded = false;
                        return;
                    }
                }
                Ok(None) => {
                    any_purged = true;
                    if let Some(slot) = self.by_id.remove(id.as_str()) {
                        self.entries[slot].removed = true;
                        self.lead_rows.remove(&slot);
                        self.hot_workers.remove(&slot);
                        self.cold_workers.remove(&slot);
                        self.summary_id_overrides.remove(&slot);
                    }
                }
                Err(_) => {
                    self.loaded = false;
                    return;
                }
            }
        }
        if any_purged || prev_floor != floor {
            if let Ok(mut rm) = c.prepare_cached("SELECT id, rev FROM worker_removed")
                && let Ok(rows) = rm.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64)))
                && let Ok(list) = rows.collect::<Result<Vec<_>, _>>()
            {
                self.worker_removed = list;
            } else {
                self.loaded = false;
            }
        }
        if any_purged && self.loaded {
            self.pack_purged();
        }
    }

    /// Packs the view once its purged entries are both many and at least half as many as the live ones, so what create and
    /// purge leave behind stays within a factor of the live catalog, and each packing is paid for by the purges before it.
    fn pack_purged(&mut self) {
        let purged = self.entries.len() - self.by_id.len();
        if purged >= PACK_PURGED && purged * 2 >= self.by_id.len() {
            self.pack();
        }
    }

    /// The live entries alone, in their order, with only the texts they name and the cold rows of their own.
    fn pack(&mut self) {
        let (mut ids, mut log_ids, mut interner) = (Vec::new(), Vec::new(), Interner::new());
        let mut entries = Vec::with_capacity(self.by_id.len());
        let mut moved: Vec<Option<usize>> = vec![None; self.entries.len()];
        for (slot, entry) in self.entries.iter().enumerate().filter(|(_, entry)| !entry.removed) {
            let mut kept = *entry;
            kept.id_off = arena_put(&mut ids, &self.id_arena[entry.id_off as usize..][..entry.id_len as usize]);
            kept.log_id_off = arena_put(&mut log_ids, &self.log_id_arena[entry.log_id_off as usize..][..entry.log_id_len as usize]);
            for text in [
                &mut kept.owner,
                &mut kept.status,
                &mut kept.agent,
                &mut kept.visibility,
                &mut kept.session_visibility,
                &mut kept.task_origin,
                &mut kept.owner_session_id,
                &mut kept.parent_session_id,
                &mut kept.worker_owner_session_id,
            ] {
                *text = interner.intern(self.interner.get(*text));
            }
            moved[slot] = Some(entries.len());
            entries.push(kept);
        }
        fn remap<V>(rows: &mut HashMap<usize, V>, moved: &[Option<usize>]) {
            *rows = std::mem::take(rows).into_iter().filter_map(|(slot, row)| moved[slot].map(|at| (at, row))).collect();
        }
        remap(&mut self.summary_id_overrides, &moved);
        remap(&mut self.lead_rows, &moved);
        remap(&mut self.hot_workers, &moved);
        // A page lives as long as one row in it: the live rows move to pages of their own, in the order they were packed, which
        // reads each old page once.
        let mut packer = crate::compact_json::SlabPacker::default();
        {
            let mut cold: Vec<(usize, &ColdWorker)> = self.cold_workers.iter().filter_map(|(slot, row)| moved[*slot].map(|at| (at, row))).collect();
            cold.sort_unstable_by_key(|(at, _)| *at);
            let mut reader = crate::compact_json::SlabReader::default();
            for (at, row) in cold {
                for (is_summary, slab) in [(false, &row.worker), (true, &row.summary)] {
                    if let Some(slab) = slab {
                        packer.push_bytes((at, is_summary), reader.bytes(slab));
                    }
                }
            }
        }
        self.cold_workers = cold_rows(packer);
        for slot in self.by_id.values_mut() {
            *slot = moved[*slot].expect("an id names a live entry");
        }
        self.by_id.shrink_to_fit();
        (self.entries, self.id_arena, self.log_id_arena, self.interner) = (entries, ids, log_ids, interner);
    }

    pub(crate) fn invalidate(&mut self, commit_gen: u64) {
        self.commit_gen = commit_gen;
        self.loaded = false;
        self.entries.clear();
        self.entries.shrink_to_fit();
        self.by_id.clear();
        self.by_id.shrink_to_fit();
        self.id_arena.clear();
        self.id_arena.shrink_to_fit();
        self.log_id_arena.clear();
        self.log_id_arena.shrink_to_fit();
        self.summary_id_overrides.clear();
        self.lead_rows.clear();
        self.hot_workers.clear();
        self.cold_workers.clear();
        self.cold_workers.shrink_to_fit();
        self.worker_removed.clear();
        self.interner = Interner::new();
    }

    fn decode_worker_map<'a>(&'a self, slot: usize, e: &CatalogEntry, reader: &mut crate::compact_json::SlabReader<'a>) -> Option<Map<String, Value>> {
        if let Some(hw) = self.hot_workers.get(&slot) {
            let worker_str = hw.worker.as_deref()?;
            let mut map = serde_json::from_str::<Map<String, Value>>(worker_str).ok()?;
            if hw.withheld {
                withheld::keep_structural(&mut map);
            }
            return Some(map);
        }
        if let Some(cw) = self.cold_workers.get(&slot) {
            let slab = cw.worker.as_ref()?;
            let mut map = serde_json::from_str::<Map<String, Value>>(slab.as_str_with(reader)).ok()?;
            if e.has(FLAG_WITHHELD) {
                withheld::keep_structural(&mut map);
            }
            return Some(map);
        }
        None
    }

    /// Candidate session ids for `settlement_worker_maps(dead_only, own_pid)` in `created_at DESC, id` order.
    /// Answers both hot and cold slab-cached workers from memory with 0 SQLite reads.
    pub(crate) fn settlement_candidates(&self, dead_only: bool, own_pid: Option<u64>) -> (Vec<(String, Option<f64>, Map<String, Value>)>, Vec<String>) {
        let mut hot = Vec::new();
        let mut cold = Vec::new();
        let mut reader = crate::compact_json::SlabReader::default();
        for (slot, e) in self.entries.iter().enumerate() {
            if !e.listed_worker() {
                continue;
            }
            let withheld = e.has(FLAG_WITHHELD);
            let non_obj = e.has(FLAG_WORKER_NON_OBJECT);
            let inactive = e.has(FLAG_WORKER_PROVABLY_INACTIVE);
            let unwinding = e.has(FLAG_WORKER_UNWINDING_CANCEL);
            let awaiting = e.has(FLAG_WORKER_AWAITING_USER);
            let foreign_pid = foreign_runtime_pid(e.worker_runtime_pid, own_pid);
            let matches = if dead_only {
                !withheld && (non_obj || unwinding || ((!inactive || awaiting) && foreign_pid))
            } else {
                non_obj || !inactive || (!withheld && (unwinding || (awaiting && foreign_pid)))
            };
            if !matches {
                continue;
            }
            let id = self.entry_id(e);
            if let Some(map) = self.decode_worker_map(slot, e, &mut reader) {
                let created = (!e.created_at.is_nan()).then_some(e.created_at);
                hot.push((id.to_owned(), created, map));
            } else {
                cold.push(id.to_owned());
            }
        }
        (hot, cold)
    }

    /// Candidate session ids for `restart_failure_worker_maps(unnotified_only)`.
    pub(crate) fn restart_failure_candidates(&self, unnotified_only: bool) -> (Vec<(String, Option<f64>, Map<String, Value>)>, Vec<String>) {
        let mut hot = Vec::new();
        let mut cold = Vec::new();
        let mut reader = crate::compact_json::SlabReader::default();
        for (slot, e) in self.entries.iter().enumerate() {
            if !e.listed_worker() || e.has(FLAG_WITHHELD) {
                continue;
            }
            let non_obj = e.has(FLAG_WORKER_NON_OBJECT);
            let restart_fail = e.has(FLAG_WORKER_RESTART_FAILURE);
            let owner_present = e.worker_owner_session_id != 0 || e.has(FLAG_WORKER_OWNER_NON_STRING);
            let notified = e.has(FLAG_WORKER_RESTART_NOTIFIED);
            let matches = if unnotified_only { non_obj || (restart_fail && owner_present && !notified) } else { non_obj || restart_fail };
            if !matches {
                continue;
            }
            let id = self.entry_id(e);
            if let Some(map) = self.decode_worker_map(slot, e, &mut reader) {
                let created = (!e.created_at.is_nan()).then_some(e.created_at);
                hot.push((id.to_owned(), created, map));
            } else {
                cold.push(id.to_owned());
            }
        }
        (hot, cold)
    }

    /// Candidate session ids for `owner_notice_worker_maps(owner)`.
    pub(crate) fn owner_notice_candidates(&self, owner: &str) -> (Vec<(String, Option<f64>, Map<String, Value>)>, Vec<String>) {
        let mut hot = Vec::new();
        let mut cold = Vec::new();
        let mut reader = crate::compact_json::SlabReader::default();
        for (slot, e) in self.entries.iter().enumerate() {
            if !e.listed_worker() {
                continue;
            }
            let non_obj = e.has(FLAG_WORKER_NON_OBJECT);
            let withheld = e.has(FLAG_WITHHELD);
            let notified = e.has(FLAG_WORKER_RESTART_NOTIFIED);
            let matches = if owner.is_empty() {
                non_obj || withheld || !notified
            } else {
                let owner_match =
                    e.has(FLAG_WORKER_OWNER_NON_STRING) || (e.worker_owner_session_id != 0 && self.interner.get(e.worker_owner_session_id).contains(owner));
                non_obj || (owner_match && (withheld || !notified))
            };
            if !matches {
                continue;
            }
            let id = self.entry_id(e);
            if let Some(map) = self.decode_worker_map(slot, e, &mut reader) {
                let created = (!e.created_at.is_nan()).then_some(e.created_at);
                hot.push((id.to_owned(), created, map));
            } else {
                cold.push(id.to_owned());
            }
        }
        (hot, cold)
    }

    /// Evaluates `worker_index_since(since, also)` against the in-memory view, serving both full loads
    /// (`since == None` or out-of-window) and incremental deltas from hot/cold slabs without SQLite reads.
    pub(crate) fn worker_index_read(&self, since: Option<(u64, u64)>, also: &[String]) -> CatalogWorkerRead {
        let full = since.is_none_or(|(held_gen, held_rev)| held_gen != self.worker_gen || held_rev > self.worker_rev || held_rev < self.worker_floor);
        let mut reader = crate::compact_json::SlabReader::default();
        if full {
            let mut sessions = Vec::with_capacity(self.cold_workers.len() + self.hot_workers.len());
            for (slot, e) in self.entries.iter().enumerate() {
                if !e.listed() || !(e.has(FLAG_HAS_WORKER) || e.has(FLAG_AGENT_ONLY)) {
                    continue;
                }
                let id = self.entry_id(e);
                match self.indexed_slot(slot, e, id, &mut reader) {
                    DeltaSlot::Hot(session) => sessions.push(session),
                    DeltaSlot::Cold(_) => return CatalogWorkerRead::FallbackFull,
                }
            }
            return CatalogWorkerRead::Ready(crate::worker::WorkerIndexRead { revision: self.worker_rev, generation: self.worker_gen, full: true, sessions });
        }
        let (_, held_rev) = since.expect("checked above");
        let mut slots: Vec<DeltaSlot> = Vec::new();
        let mut at: HashMap<&str, usize> = HashMap::new();
        let mut has_cold = false;
        let gone = |id: String| DeltaSlot::Hot(IndexedSession { session: id, created_at: None, worker: None, log_id: None, agent: None });

        for (rem_id, rem_rev) in &self.worker_removed {
            if *rem_rev > held_rev {
                if let Some(&idx) = at.get(rem_id.as_str()) {
                    slots[idx] = gone(rem_id.clone());
                } else {
                    at.insert(rem_id.as_str(), slots.len());
                    slots.push(gone(rem_id.clone()));
                }
            }
        }
        for (slot, e) in self.entries.iter().enumerate() {
            if e.removed || e.worker_rev <= held_rev {
                continue;
            }
            let id = self.entry_id(e);
            let item = self.indexed_slot(slot, e, id, &mut reader);
            if matches!(item, DeltaSlot::Cold(_)) {
                has_cold = true;
            }
            if let Some(&idx) = at.get(id) {
                slots[idx] = item;
            } else {
                at.insert(id, slots.len());
                slots.push(item);
            }
        }
        for id in also {
            if at.contains_key(id.as_str()) {
                continue;
            }
            let item = if let Some(&slot) = self.by_id.get(id.as_str()) {
                let e = &self.entries[slot];
                if !e.removed { self.indexed_slot(slot, e, id.as_str(), &mut reader) } else { gone(id.clone()) }
            } else {
                gone(id.clone())
            };
            if matches!(item, DeltaSlot::Cold(_)) {
                has_cold = true;
            }
            at.insert(id.as_str(), slots.len());
            slots.push(item);
        }
        if !has_cold {
            let sessions = slots
                .into_iter()
                .map(|slot| match slot {
                    DeltaSlot::Hot(session) => session,
                    DeltaSlot::Cold(_) => unreachable!(),
                })
                .collect();
            return CatalogWorkerRead::Ready(crate::worker::WorkerIndexRead { revision: self.worker_rev, generation: self.worker_gen, full: false, sessions });
        }
        CatalogWorkerRead::DeltaWithCold { generation: self.worker_gen, revision: self.worker_rev, slots }
    }

    fn indexed_slot<'a>(&'a self, slot: usize, e: &CatalogEntry, id: &str, reader: &mut crate::compact_json::SlabReader<'a>) -> DeltaSlot {
        let created = (!e.created_at.is_nan()).then_some(e.created_at);
        if !e.listed() {
            return DeltaSlot::Hot(IndexedSession { session: id.to_owned(), created_at: created, worker: None, log_id: None, agent: None });
        }
        let has_worker = e.has(FLAG_HAS_WORKER);
        let has_agent_only = e.has(FLAG_AGENT_ONLY);
        let withheld = e.has(FLAG_WITHHELD);
        if let Some(hw) = self.hot_workers.get(&slot) {
            let worker = if has_worker {
                let Some(worker_str) = hw.worker.as_deref() else {
                    return DeltaSlot::Cold(id.to_owned());
                };
                let Ok(mut map) = serde_json::from_str::<Map<String, Value>>(worker_str) else {
                    return DeltaSlot::Cold(id.to_owned());
                };
                if hw.withheld {
                    withheld::keep_structural(&mut map);
                }
                Some(map)
            } else {
                None
            };
            let agent = if has_agent_only {
                let summary = if hw.withheld { withheld::blank_summary(&hw.summary) } else { hw.summary.clone() };
                Some((e.activity, summary))
            } else {
                None
            };
            return DeltaSlot::Hot(IndexedSession { session: id.to_owned(), created_at: created, worker, log_id: Some(hw.log_id.clone()), agent });
        }
        if let Some(cw) = self.cold_workers.get(&slot) {
            let worker = if has_worker {
                let Some(slab) = cw.worker.as_ref() else {
                    return DeltaSlot::Cold(id.to_owned());
                };
                let Ok(mut map) = serde_json::from_str::<Map<String, Value>>(slab.as_str_with(reader)) else {
                    return DeltaSlot::Cold(id.to_owned());
                };
                if withheld {
                    withheld::keep_structural(&mut map);
                }
                Some(map)
            } else {
                None
            };
            let agent = if has_agent_only {
                let Some(slab) = cw.summary.as_ref() else {
                    return DeltaSlot::Cold(id.to_owned());
                };
                let raw_summary = slab.as_str_with(reader);
                let summary = if withheld { withheld::blank_summary(raw_summary) } else { raw_summary.to_owned() };
                Some((e.activity, summary))
            } else {
                None
            };
            return DeltaSlot::Hot(IndexedSession {
                session: id.to_owned(),
                created_at: created,
                worker,
                log_id: Some(self.entry_log_id(e).to_owned()),
                agent,
            });
        }
        if !has_worker && !has_agent_only {
            return DeltaSlot::Hot(IndexedSession {
                session: id.to_owned(),
                created_at: created,
                worker: None,
                log_id: Some(self.entry_log_id(e).to_owned()),
                agent: None,
            });
        }
        DeltaSlot::Cold(id.to_owned())
    }

    /// All listed session IDs in catalog order (`activity DESC, id ASC`) without touching SQLite.
    pub(crate) fn sweep_session_ids(&self) -> Result<Vec<String>, DbError> {
        let mut rows: Vec<(f64, &str, &str)> = Vec::new();
        for (slot, e) in self.entries.iter().enumerate() {
            if !e.listed() {
                continue;
            }
            if e.has(FLAG_BAD_SUMMARY) {
                return Err(DbError::Sqlite(rusqlite::Error::InvalidColumnType(0, "summary".into(), rusqlite::types::Type::Text)));
            }
            rows.push((e.activity, self.entry_id(e), self.summary_id(slot, e)));
        }
        rows.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
        Ok(rows.into_iter().map(|(_, _, sid)| sid.to_owned()).collect())
    }

    /// Compact sweep descriptors in catalog order (`activity DESC, id ASC`), along with `newest_file_no`
    /// and a flag telling whether `stat()` can affect `session_sweep::verdict`.
    pub(crate) fn sweep_descriptors(&self) -> Result<Vec<(SweepSession, u32, bool)>, DbError> {
        let mut slots: Vec<(f64, &str, usize)> = Vec::new();
        for (slot, e) in self.entries.iter().enumerate() {
            if !e.listed() {
                continue;
            }
            if e.has(FLAG_BAD_SUMMARY) {
                return Err(DbError::Sqlite(rusqlite::Error::InvalidColumnType(0, "summary".into(), rusqlite::types::Type::Text)));
            }
            slots.push((e.activity, self.entry_id(e), slot));
        }
        slots.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
        Ok(slots
            .into_iter()
            .map(|(_, _, slot)| {
                let e = &self.entries[slot];
                let id = self.summary_id(slot, e).to_owned();
                let owner = self.interner.get(e.owner).to_owned();
                let status = self.interner.get(e.status).to_owned();
                let closed = e.has(FLAG_CLOSED);
                let turn = [e.last_used_at, e.updated_at, e.created_at_summary].into_iter().find(|n| *n > 0.0).unwrap_or(0.0);
                let activity = turn.max(e.last_heartbeat_at) as i64;
                // Only closed, ownerless, zero-message, or unsettled/pending rows can change sweep outcome from log stat.
                let needs_stat = closed || status == "closed" || owner.is_empty() || e.message_count == 0 || e.has(FLAG_UNSETTLED);
                let row = SweepSession {
                    id,
                    owner,
                    status,
                    closed,
                    updated_at: e.updated_at as i64,
                    last_heartbeat_at: e.last_heartbeat_at as i64,
                    created_at: e.created_at_summary as i64,
                    activity,
                    message_count: e.message_count,
                    record: super::listing::RecordStamp::At(e.updated_at as i64),
                };
                (row, e.newest_file_no, needs_stat)
            })
            .collect())
    }

    /// Compact retention headers for all listed agent-only sessions (0 SQLite pages, 0 JSON parsing!).
    pub(crate) fn agent_only_retention_rows(&self) -> Vec<(String, Map<String, Value>)> {
        let mut slots: Vec<(f64, &str, usize)> =
            self.entries.iter().enumerate().filter(|(_, e)| e.listed_agent_only()).map(|(slot, e)| (e.activity, self.entry_id(e), slot)).collect();
        slots.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
        slots
            .into_iter()
            .map(|(_, _, slot)| {
                let e = &self.entries[slot];
                let id = self.summary_id(slot, e).to_owned();
                let mut map = Map::new();
                map.insert("id".into(), Value::String(id.clone()));
                let mut put_str = |k: &str, idx: u32| {
                    let s = self.interner.get(idx);
                    if !s.is_empty() {
                        map.insert(k.into(), Value::String(s.to_owned()));
                    }
                };
                put_str("owner", e.owner);
                put_str("agent", e.agent);
                put_str("visibility", e.visibility);
                put_str("sessionVisibility", e.session_visibility);
                put_str("taskOrigin", e.task_origin);
                put_str("ownerSessionId", e.owner_session_id);
                put_str("parentSessionId", e.parent_session_id);
                if e.updated_at > 0.0 {
                    map.insert("updatedAt".into(), serde_json::json!(e.updated_at as i64));
                }
                if e.last_used_at > 0.0 {
                    map.insert("lastUsedAt".into(), serde_json::json!(e.last_used_at as i64));
                }
                if e.created_at_summary > 0.0 {
                    map.insert("createdAt".into(), serde_json::json!(e.created_at_summary as i64));
                }
                if e.last_heartbeat_at > 0.0 {
                    map.insert("lastHeartbeatAt".into(), serde_json::json!(e.last_heartbeat_at as i64));
                }
                if !e.archived_at.is_nan() {
                    map.insert("archivedAt".into(), serde_json::json!(e.archived_at as i64));
                }
                if e.storage_size != u64::MAX {
                    map.insert("storageSize".into(), Value::from(e.storage_size));
                }
                if e.storage_mtime_ms != i64::MIN {
                    map.insert("storageMtimeMs".into(), Value::from(e.storage_mtime_ms));
                }
                (id, map)
            })
            .collect()
    }

    /// All non-agent-only lead-visible rows, ordered by `(activity DESC, id ASC)`, with archive resolved.
    pub(crate) fn non_agent_lead_rows(&self, archive: Option<&ArchiveSnapshot>, filter: &LeadFilter) -> Result<Vec<LeadRow>, DbError> {
        let mut slots: Vec<(f64, &str, usize)> = self
            .lead_rows
            .keys()
            .filter_map(|&slot| {
                let e = &self.entries[slot];
                if e.removed || e.has(FLAG_DELETED) || !e.has(FLAG_LEAD_VISIBLE) {
                    return None;
                }
                Some((e.activity, self.entry_id(e), slot))
            })
            .collect();
        slots.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
        let mut out = Vec::with_capacity(slots.len());
        for (_, _, slot) in slots {
            let e = &self.entries[slot];
            let cached = &self.lead_rows[&slot];
            let withheld = e.has(FLAG_WITHHELD);
            let row = super::lead::list_row_pub(&cached.summary, withheld)?;
            let id = get(&row, "id").and_then(Value::as_str).unwrap_or_default();
            let archived = super::lead::resolved_archived_pub(archive, id, e.has(FLAG_ARCHIVED));
            let listed = LeadRow { row, archived, user_name: cached.user_name.clone().filter(|_| !withheld) };
            if super::lead::is_lead_visible_row(&listed.row) && filter.keeps_pub(&listed) {
                out.push(listed);
            }
        }
        Ok(out)
    }

    /// Exact `listed_many` answer when the caller only requests `["archivedAt"]` (0 SQLite pages).
    pub(crate) fn listed_archived_at_many(&self, ids: &[String], unavailable: &HashSet<String>) -> Vec<Option<Option<Map<String, Value>>>> {
        ids.iter()
            .map(|id| {
                if unavailable.contains(id.as_str()) {
                    return None;
                }
                let &slot = self.by_id.get(id.as_str())?;
                let e = &self.entries[slot];
                if e.removed {
                    return None;
                }
                match e.listed_state {
                    0 => None,
                    1 => Some(None),
                    _ => {
                        let mut map = Map::new();
                        if !e.archived_at.is_nan() {
                            if e.archived_at.fract() == 0.0 {
                                map.insert("archivedAt".into(), serde_json::json!(e.archived_at as i64));
                            } else {
                                map.insert("archivedAt".into(), serde_json::json!(e.archived_at));
                            }
                        }
                        Some(Some(map))
                    }
                }
            })
            .collect()
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods, reason = "the tests lay out and read their files with blocking calls on the test thread")]
mod tests {
    use std::path::Path;

    use mixdog_rt::CancellationToken;
    use mixdog_rt::LaneToken;
    use serde_json::json;

    use super::*;
    use crate::sqlite::DirtyMark;
    use crate::sqlite::INDEX_FILE;
    use crate::sqlite::SqliteStore;
    use crate::summary::CatalogHead;

    async fn open_index(data: &Path) -> SqliteStore {
        let tokens = mixdog_rt::testing::tokens();
        let at = data.to_path_buf();
        tokens
            .maintenance_io
            .submit(&CancellationToken::new(), move |lane| SqliteStore::open(lane, tokens.sqlite_writer_thread, tokens.interactive_io, &at))
            .expect("lane")
            .await
            .expect("job")
            .expect("open")
    }

    fn head_of(id: &str, log_id: &str, value: Value) -> CatalogHead {
        let mut header = value.as_object().expect("object").clone();
        header.insert("id".into(), json!(id));
        CatalogHead { session: id.into(), log_id: log_id.into(), base_session: None, header: header.into() }
    }

    #[test]
    fn interner_handles_over_65535_strings_without_truncation() {
        let mut interner = Interner::new();
        for i in 0..70_000usize {
            let idx = interner.intern(&format!("sess_{i:06}"));
            assert_ne!(idx, 0);
        }
        let owner_idx = interner.intern("user");
        let status_idx = interner.intern("closed");
        assert!(owner_idx > u16::MAX as u32);
        assert_eq!(interner.get(owner_idx), "user");
        assert_eq!(interner.get(status_idx), "closed");
    }

    /// A listed agent-only worker, naming texts of its own.
    fn worker_row(id: &str) -> RawSessionRow {
        let owner = format!("owner_{id}");
        let summary = json!({ "id": id, "owner": "agent", "visibility": "agent-only", "ownerSessionId": owner, "updatedAt": 1, "messageCount": 1 });
        RawSessionRow {
            id: id.to_owned(),
            deleted: false,
            dirty: false,
            status: "ok".to_owned(),
            log_id: format!("log_{id}"),
            newest_file_no: 3,
            activity: 1.0,
            created_at: Some(1.0),
            archived: false,
            visibility: Some("agent-only".to_owned()),
            summary: summary.to_string(),
            worker: Some(json!({ "tag": id, "sessionId": id, "ownerSessionId": owner, "status": "idle" }).to_string()),
            worker_tag: Some(id.to_owned()),
            user_name: None,
            listed: Some("{}".to_owned()),
            worker_rev: 1,
            withheld: false,
            pending_view: false,
        }
    }

    /// Sessions created and purged one after another leave the view no larger than the live ones and a bounded rest, and its
    /// answers for the live ones as they were.
    #[test]
    fn purged_sessions_do_not_grow_the_view() {
        let conn = Connection::open_in_memory().expect("sqlite");
        conn.execute_batch(crate::schema::sql::INDEX_DDL).expect("ddl");
        conn.execute_batch(crate::sqlite::WITHHELD_DDL).expect("ddl");
        let mut view = CatalogState::load_from(&conn, 0, 0).expect("the view");
        let live: Vec<String> = (0..10).map(|i| format!("sess_live_{i}")).collect();
        view.apply_direct(live.iter().take(5).map(|id| worker_row(id)).collect(), None, 1);
        let mut largest = (0, 0, 0, 0);
        for i in 0..2_000 {
            let id = format!("sess_gone_{i}");
            view.apply_direct(vec![worker_row(&id)], None, 1);
            view.refresh_ids(&conn, &[id], 1);
            if i == 600 {
                view.apply_direct(live.iter().skip(5).map(|id| worker_row(id)).collect(), None, 1);
            }
            assert!(view.loaded);
            largest = (
                largest.0.max(view.entries.len()),
                largest.1.max(view.id_arena.len()),
                largest.2.max(view.log_id_arena.len()),
                largest.3.max(view.interner.strings.len()),
            );
        }
        let bound = live.len() + PACK_PURGED;
        assert!(largest.0 <= bound && largest.1 <= bound * 20 && largest.2 <= bound * 20 && largest.3 <= bound + 10, "{largest:?} for {bound} entries");
        assert_eq!(view.sweep_session_ids().expect("the ids"), live);
        let CatalogWorkerRead::Ready(read) = view.worker_index_read(None, &[]) else { panic!("answered from the view") };
        let workers: Vec<_> = read.sessions.iter().map(|s| (s.session.clone(), s.log_id.clone(), s.worker.clone().map(Value::Object))).collect();
        let expected: Vec<_> = live
            .iter()
            .map(|id| {
                (id.clone(), Some(format!("log_{id}")), Some(json!({ "tag": id, "sessionId": id, "ownerSessionId": format!("owner_{id}"), "status": "idle" })))
            })
            .collect();
        assert_eq!(workers, expected);
        let (owned, _) = view.owner_notice_candidates("owner_sess_live_7");
        assert_eq!(owned.iter().map(|(id, ..)| id.as_str()).collect::<Vec<_>>(), ["sess_live_7"]);

        // The rows a load packed: once most of them are purged, the pages hold what a load of the rest packs, and no more.
        let mut conn = conn;
        let stored: Vec<String> = (0..1_200).map(|i| format!("sess_cold_{i}")).collect();
        let tx = conn.transaction().expect("transaction");
        for id in &stored {
            let worker = json!({ "tag": id, "sessionId": id, "agent": "worker", "status": "idle" });
            let head =
                head_of(id, &format!("log_{id}"), json!({ "visibility": "agent-only", "owner": "user", "status": "idle", "createdAt": 1, "worker": worker }));
            let row = crate::summary::catalog_row(&head, &crate::summary::MessageStats::default(), 1.0);
            crate::sqlite::catalog::write_row(&tx, &row, DirtyMark::Clear, &Default::default()).expect("a row");
        }
        tx.commit().expect("commit");
        let held = |view: &CatalogState| -> usize {
            let rows = view.cold_workers.values().flat_map(|row| [&row.worker, &row.summary]).flatten();
            let pages: HashMap<usize, usize> = rows.map(crate::compact_json::SlabRow::page).collect();
            pages.values().sum()
        };
        let answered = |view: &CatalogState| {
            let CatalogWorkerRead::Ready(read) = view.worker_index_read(None, &[]) else { panic!("answered from the view") };
            read.sessions
        };
        let mut view = CatalogState::load_from(&conn, 0, 0).expect("the view");
        let whole = held(&view);
        let gone: Vec<String> = stored.iter().enumerate().filter(|(i, _)| i % 10 != 0).map(|(_, id)| id.clone()).collect();
        for id in &gone {
            conn.execute("DELETE FROM sessions WHERE id = ?1", [id]).expect("purged");
        }
        view.refresh_ids(&conn, &gone, 1);
        assert!(view.loaded);
        let loaded = CatalogState::load_from(&conn, 0, 1).expect("the view");
        assert_eq!(held(&view), held(&loaded), "of {whole} bytes before the purge");
        assert!(held(&view) < whole);
        assert_eq!(answered(&view).len(), stored.len() - gone.len());
        assert_eq!(answered(&view), answered(&loaded));
    }

    /// A view that must be loaded again is not packed first.
    #[test]
    fn a_view_to_be_loaded_again_is_not_packed() {
        let conn = Connection::open_in_memory().expect("sqlite");
        conn.execute_batch(crate::schema::sql::INDEX_DDL).expect("ddl");
        conn.execute_batch(crate::sqlite::WITHHELD_DDL).expect("ddl");
        let mut view = CatalogState::load_from(&conn, 0, 0).expect("the view");
        let ids: Vec<String> = (0..PACK_PURGED).map(|i| format!("sess_gone_{i}")).collect();
        view.apply_direct(ids.iter().map(|id| worker_row(id)).collect(), None, 1);
        conn.execute_batch("DROP TABLE worker_removed").expect("nothing answers for the removals");
        view.refresh_ids(&conn, &ids, 1);
        assert!(!view.loaded);
        assert_eq!(view.entries.len(), PACK_PURGED);
    }

    /// The delete mark is written past the row writer, by a statement whose trigger takes a worker revision: the next worker row
    /// written takes a later one, and a reader at the mark's revision is told of it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_worker_written_after_a_delete_mark_has_a_later_revision() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data = dir.path();
        let index = open_index(data).await;
        let worker = |id: &str, status: &str| {
            let worker = json!({ "tag": id, "sessionId": id, "agent": "worker", "status": status });
            head_of(id, &format!("log_{id}"), json!({ "visibility": "agent-only", "owner": "user", "status": "idle", "createdAt": 1, "worker": worker }))
        };
        for (id, status) in [("sess_marked", "idle"), ("sess_kept", "idle"), ("sess_kept", "running")] {
            index.upsert(worker(id, status), DirtyMark::Clear).await.expect("upsert");
        }
        let before = index.worker_index_since(None, Vec::new()).await.expect("before the mark");

        index.mark_deleted("sess_marked").await.expect("marked");
        let marked = index.worker_index_since(Some((before.generation, before.revision)), Vec::new()).await.expect("the mark");
        assert!(marked.revision > before.revision);
        assert_eq!(marked.sessions.iter().map(|s| (s.session.as_str(), s.worker.is_some())).collect::<Vec<_>>(), [("sess_marked", false)]);

        index.upsert(worker("sess_kept", "completed"), DirtyMark::Clear).await.expect("upsert");
        let after = index.worker_index_since(Some((marked.generation, marked.revision)), Vec::new()).await.expect("the write");
        assert!(!after.full && after.revision > marked.revision);
        assert_eq!(after.sessions.iter().map(|s| s.session.as_str()).collect::<Vec<_>>(), ["sess_kept"]);
        assert_eq!(after.sessions[0].worker.as_ref().and_then(|w| w.get("status")).and_then(Value::as_str), Some("completed"));
        index.close();

        let conn = Connection::open(data.join(INDEX_FILE)).expect("sqlite");
        let revision = |id: &str| -> i64 { conn.query_row("SELECT worker_rev FROM sessions WHERE id = ?1", [id], |r| r.get(0)).expect("the row") };
        assert_eq!((revision("sess_marked") as u64, revision("sess_kept") as u64), (marked.revision, after.revision));
    }

    /// An upgrade that ends between its drops and its last create leaves the triggers it found.
    #[test]
    fn a_trigger_upgrade_cut_short_leaves_the_triggers_it_found() {
        use crate::sqlite::open::WORKER_REV_TRIGGERS_DDL;
        use crate::sqlite::open::replace_triggers;
        let conn = Connection::open_in_memory().expect("sqlite");
        conn.execute_batch(crate::schema::sql::INDEX_DDL).expect("ddl");
        let triggers = || -> Vec<(String, String)> {
            conn.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'worker_rev_%' ORDER BY name")
                .expect("prepare")
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .expect("query")
                .collect::<rusqlite::Result<_>>()
                .expect("rows")
        };
        let found = triggers();
        assert_eq!(found.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), ["worker_rev_delete", "worker_rev_insert", "worker_rev_update"]);
        let cut = WORKER_REV_TRIGGERS_DDL.replace("CREATE TRIGGER worker_rev_update", "CREATE TRIGGER worker_rev_update cut");
        assert!(replace_triggers(&conn, &cut).is_err());
        assert!(conn.is_autocommit(), "the transaction is over");
        assert_eq!(triggers(), found);
        replace_triggers(&conn, WORKER_REV_TRIGGERS_DDL).expect("upgraded");
        assert_eq!(triggers().len(), 3);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn catalog_view_matches_sql_and_invalidates_on_external_v158_writes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data = tmp.path();
        let index = open_index(data).await;

        let now = 1_800_000_000_000i64;
        let old = now - 10 * 24 * 60 * 60 * 1000;
        let rows = [
            (
                "sess_open_owned",
                "log_1",
                json!({
                    "owner": "user", "status": "idle", "createdAt": old, "updatedAt": old, "lastUsedAt": old,
                    "messageCount": 4, "title": "Ordinary chat",
                    "desktopSession": { "classification": "task", "projectPath": "/p" }
                }),
            ),
            ("sess_blank", "log_2", json!({ "owner": "user", "status": "idle", "createdAt": old, "updatedAt": old, "messageCount": 0 })),
            ("sess_ownerless", "log_3", json!({ "owner": 1, "status": "idle", "createdAt": old, "updatedAt": old, "messageCount": 2 })),
            ("sess_tomb", "log_4", json!({ "owner": "user", "status": "closed", "closed": true, "createdAt": old, "updatedAt": old, "messageCount": 1 })),
            (
                "sess_worker_active",
                "log_5",
                json!({
                    "owner": "agent", "agent": "worker", "visibility": "agent-only",
                    "ownerSessionId": "sess_open_owned", "parentSessionId": "sess_open_owned",
                    "createdAt": old, "updatedAt": old, "lastUsedAt": old, "messageCount": 2,
                    "worker": {
                        "tag": "w-act", "sessionId": "sess_worker_active", "agent": "worker",
                        "ownerSessionId": "sess_open_owned", "status": "running", "stage": "streaming", "runtimePid": 99999
                    }
                }),
            ),
            (
                "sess_worker_restart",
                "log_6",
                json!({
                    "owner": "agent", "agent": "worker", "visibility": "agent-only",
                    "ownerSessionId": "sess_open_owned", "parentSessionId": "sess_open_owned",
                    "createdAt": old + 1, "updatedAt": old + 1, "lastUsedAt": old + 1, "messageCount": 2,
                    "worker": {
                        "tag": "w-rst", "sessionId": "sess_worker_restart", "agent": "worker",
                        "ownerSessionId": "sess_open_owned", "status": "failed", "stage": "failed",
                        "failureReason": "process-restart", "restartNotified": false
                    }
                }),
            ),
        ];
        for (id, log_id, hdr) in rows {
            index.upsert(head_of(id, log_id, hdr), DirtyMark::Clear).await.expect("upsert");
            let sdir = data.join("sessions").join(id);
            std::fs::create_dir_all(&sdir).expect("mkdir");
            std::fs::write(sdir.join(crate::log::log_name(0)), b"").expect("log");
        }

        // Prime CatalogView and verify exact equivalence with direct SQL queries.
        let direct_ids: Vec<String> = index
            .list_sessions(true, None, None)
            .await
            .expect("list")
            .into_iter()
            .filter_map(|l| l.row.get("id").and_then(Value::as_str).map(str::to_owned))
            .collect();
        assert_eq!(index.sweep_session_ids().await.expect("sweep_ids"), direct_ids);

        let full_sweep = index.sweep_sessions(data.join("sessions")).await.expect("full sweep");
        let fast_sweep = index.sweep_sessions_for_sweep(data.join("sessions")).await.expect("fast sweep");
        assert_eq!(fast_sweep.len(), full_sweep.len());
        for (fast, full) in fast_sweep.iter().zip(&full_sweep) {
            assert_eq!(fast.id, full.id);
            assert_eq!(fast.owner, full.owner);
            assert_eq!(fast.status, full.status);
            assert_eq!(fast.closed, full.closed);
            assert_eq!(fast.message_count, full.message_count);
            if fast.closed || fast.status == "closed" || fast.owner.is_empty() || fast.message_count == 0 {
                assert_eq!(fast.record, full.record);
            }
        }

        let agent_rows = index.agent_only_retention_rows().await.expect("agent_only_retention_rows");
        let agent_ids: Vec<&str> = agent_rows.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(agent_ids, vec!["sess_worker_restart", "sess_worker_active"]);

        let lead_rows = index.non_agent_lead_rows(LeadFilter::default()).await.expect("non_agent_lead_rows");
        let lead_page = index.lead_page(None, LeadFilter::default(), 100).await.expect("lead_page");
        let expected_leads: Vec<String> = lead_page
            .rows
            .iter()
            .filter(|r| r.row.get("visibility").and_then(Value::as_str) != Some("agent-only"))
            .filter_map(|r| r.row.get("id").and_then(Value::as_str).map(str::to_owned))
            .collect();
        let actual_leads: Vec<String> = lead_rows.iter().filter_map(|r| r.row.get("id").and_then(Value::as_str).map(str::to_owned)).collect();
        assert_eq!(actual_leads, expected_leads);

        let restart_maps = index.restart_failure_worker_maps(true).await.expect("restart maps");
        assert_eq!(restart_maps.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), vec!["sess_worker_restart"]);
        let settle_maps = index.settlement_worker_maps(true, 1).await.expect("settle maps");
        assert_eq!(settle_maps.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), vec!["sess_worker_active"]);

        // Simulate an older v1.5.8 process writing directly to index/store.sqlite after ours has run.
        let ext_head = head_of(
            "sess_v158_ext",
            "log_ext",
            json!({
                "owner": "user", "status": "closed", "closed": true,
                "createdAt": old, "updatedAt": old, "lastUsedAt": old, "messageCount": 1
            }),
        );
        index.upsert_session_elsewhere(ext_head);
        let external = Connection::open(data.join(INDEX_FILE)).expect("external sqlite");
        let ext_worker = json!({
            "tag": "w-act", "sessionId": "sess_worker_active", "agent": "worker",
            "ownerSessionId": "sess_open_owned", "status": "failed", "stage": "failed",
            "failureReason": "process-restart", "restartNotified": false
        })
        .to_string();
        external.execute("UPDATE sessions SET worker = ?1 WHERE id = 'sess_worker_active'", [ext_worker]).expect("external worker update");
        drop(external);

        // PRAGMA data_version invalidates CatalogView immediately on the very next read.
        let after_ids = index.sweep_session_ids().await.expect("after external insert");
        assert!(after_ids.iter().any(|id| id == "sess_v158_ext"), "external v1.5.8 row must be visible immediately");
        let after_restart = index.restart_failure_worker_maps(true).await.expect("after external worker update");
        let after_restart_ids: HashSet<&str> = after_restart.iter().map(|(id, _)| id.as_str()).collect();
        assert!(after_restart_ids.contains("sess_worker_active"));
        assert!(after_restart_ids.contains("sess_worker_restart"));

        // Reopen with a fresh SqliteStore to confirm schema/data remains clean without rebuild.
        index.close();
        let reopened = open_index(data).await;
        assert!(!reopened.rebuilding());
        assert!(reopened.sweep_session_ids().await.expect("reopen ids").iter().any(|id| id == "sess_v158_ext"));
        reopened.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn writer_hot_state_syncs_after_external_v158_write_and_guarded_triggers_upgrade_in_place() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data = dir.path();
        let db_path = data.join(INDEX_FILE);
        std::fs::create_dir_all(db_path.parent().unwrap()).expect("mkdir");

        // Seed an index with pre-upgrade unguarded v1.5.8 worker_rev triggers.
        {
            let conn = Connection::open(&db_path).expect("seed");
            conn.execute_batch(crate::schema::sql::INDEX_DDL).expect("ddl");
            conn.execute_batch(
                "DROP TRIGGER worker_rev_insert;
                 DROP TRIGGER worker_rev_update;
                 CREATE TRIGGER worker_rev_insert AFTER INSERT ON sessions
                     WHEN NEW.worker IS NOT NULL OR NEW.visibility IS 'agent-only'
                 BEGIN
                     UPDATE worker_revision SET rev = rev + 1;
                     UPDATE sessions SET worker_rev = (SELECT rev FROM worker_revision) WHERE sid = NEW.sid;
                 END;
                 CREATE TRIGGER worker_rev_update
                     AFTER UPDATE OF worker, deleted, log_id, created_at, activity, visibility, summary ON sessions
                     WHEN ((NEW.worker IS NOT NULL OR OLD.worker IS NOT NULL)
                           AND (NEW.worker IS NOT OLD.worker OR NEW.deleted IS NOT OLD.deleted OR NEW.log_id IS NOT OLD.log_id
                                OR NEW.created_at IS NOT OLD.created_at))
                       OR ((NEW.visibility IS 'agent-only' OR OLD.visibility IS 'agent-only')
                           AND (NEW.visibility IS NOT OLD.visibility OR NEW.summary IS NOT OLD.summary OR NEW.activity IS NOT OLD.activity
                                OR NEW.deleted IS NOT OLD.deleted OR NEW.log_id IS NOT OLD.log_id))
                 BEGIN
                     UPDATE worker_revision SET rev = rev + 1;
                     UPDATE sessions SET worker_rev = (SELECT rev FROM worker_revision) WHERE sid = NEW.sid;
                 END;",
            )
            .expect("old unguarded triggers");
        }

        let index = open_index(data).await;
        assert!(!index.rebuilding(), "guarded trigger upgrade must happen in-place without rebuild");

        let now = 1_760_000_000_000.0_f64;
        // 1. Insert worker via our WriterHotState: must bump worker_rev by exactly 1 (no double trigger).
        index
            .upsert(
                head_of(
                    "sess_hot_w1",
                    "log_hw1",
                    json!({
                        "visibility": "agent-only", "owner": "user", "status": "idle",
                        "createdAt": now, "updatedAt": now, "lastUsedAt": now,
                        "worker": { "tag": "w-hot", "sessionId": "sess_hot_w1", "agent": "worker", "status": "idle" }
                    }),
                ),
                DirtyMark::Clear,
            )
            .await
            .expect("insert w1");

        let snap0 = index.worker_index_since(None, Vec::new()).await.expect("snap0");
        assert_eq!(snap0.revision, 1, "single-pass insert must advance worker_revision by 1");
        assert!(index.shared.catalog.read().unwrap().loaded, "CatalogView must be loaded after initial read");

        // 2. Repeated update via WriterHotState + apply_direct: stays loaded, bumps worker_rev by exactly 1.
        index
            .upsert(
                head_of(
                    "sess_hot_w1",
                    "log_hw1",
                    json!({
                        "visibility": "agent-only", "owner": "user", "status": "idle",
                        "createdAt": now, "updatedAt": now + 1000.0, "lastUsedAt": now + 1000.0,
                        "worker": { "tag": "w-hot", "sessionId": "sess_hot_w1", "agent": "worker", "status": "running" }
                    }),
                ),
                DirtyMark::Clear,
            )
            .await
            .expect("update w1");
        assert!(index.shared.catalog.read().unwrap().loaded, "normal write must not invalidate CatalogView");
        let snap1 = index.worker_index_since(Some((snap0.generation, snap0.revision)), Vec::new()).await.expect("snap1");
        assert!(!snap1.full);
        assert_eq!(snap1.revision, 2, "single-pass hot update must advance worker_revision by 1");
        assert_eq!(snap1.sessions.len(), 1);
        assert_eq!(snap1.sessions[0].session, "sess_hot_w1");
        assert_eq!(snap1.sessions[0].worker.as_ref().and_then(|w| w.get("status")).and_then(Value::as_str), Some("running"));

        // 3. External v1.5.8 connection writes without touching `worker_rev`: guarded triggers must still fire.
        {
            let ext = Connection::open(&db_path).expect("ext");
            let ext_worker = json!({
                "tag": "w-hot", "sessionId": "sess_hot_w1", "agent": "worker", "status": "completed", "fromV158": true
            })
            .to_string();
            ext.execute("UPDATE sessions SET worker = ?1, updated_at = ?2 WHERE id = 'sess_hot_w1'", rusqlite::params![ext_worker, now + 2000.0])
                .expect("ext update");
            let ext_rev: i64 = ext.query_row("SELECT worker_rev FROM sessions WHERE id = 'sess_hot_w1'", [], |r| r.get(0)).expect("ext rev");
            assert_eq!(ext_rev, 3, "guarded trigger must still fire for external v1.5.8 UPDATE");
        }

        // Next read sees external change immediately; next writer upsert invalidates WriterHotState via data_version.
        let snap2 = index.worker_index_since(Some((snap1.generation, snap1.revision)), Vec::new()).await.expect("snap2");
        assert_eq!(snap2.revision, 3);
        assert!(
            snap2
                .sessions
                .iter()
                .any(|s| s.session == "sess_hot_w1" && s.worker.as_ref().and_then(|w| w.get("fromV158")).and_then(Value::as_bool) == Some(true))
        );

        // Writing back the pre-v1.5.8 payload must NOT be skipped as unchanged (WriterHotState must have cleared).
        index
            .upsert(
                head_of(
                    "sess_hot_w1",
                    "log_hw1",
                    json!({
                        "visibility": "agent-only", "owner": "user", "status": "idle",
                        "createdAt": now, "updatedAt": now + 1000.0, "lastUsedAt": now + 1000.0,
                        "worker": { "tag": "w-hot", "sessionId": "sess_hot_w1", "agent": "worker", "status": "running" }
                    }),
                ),
                DirtyMark::Clear,
            )
            .await
            .expect("overwrite after v158");
        let snap3 = index.worker_index_since(Some((snap2.generation, snap2.revision)), Vec::new()).await.expect("snap3");
        assert_eq!(snap3.revision, 4, "writer must detect external change and not skip write against stale hot cache");
        assert!(snap3.sessions.iter().any(|s| s.session == "sess_hot_w1" && s.worker.as_ref().is_some_and(|w| !w.contains_key("fromV158"))));
        index.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn writer_hot_state_clears_on_transaction_rollback() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data = dir.path();
        let index = open_index(data).await;
        let now = 1_760_000_000_000.0_f64;

        index
            .upsert(
                head_of(
                    "sess_rb_1",
                    "log_rb1",
                    json!({
                        "visibility": "agent-only", "owner": "user", "status": "idle",
                        "createdAt": now, "updatedAt": now, "lastUsedAt": now,
                        "worker": { "tag": "w-rb", "sessionId": "sess_rb_1", "agent": "worker", "status": "idle" }
                    }),
                ),
                DirtyMark::Clear,
            )
            .await
            .expect("initial upsert");

        // Inject a commit fault so the write mutates WriterHotState inside the tx and then rolls back.
        crate::sqlite::reconcile_seam::fail_append(data, crate::sqlite::reconcile_seam::AppendFault::Commit);
        let rolled_back_head = head_of(
            "sess_rb_1",
            "log_rb1",
            json!({
                "visibility": "agent-only", "owner": "user", "status": "idle",
                "createdAt": now, "updatedAt": now + 5000.0, "lastUsedAt": now + 5000.0,
                "worker": { "tag": "w-rb", "sessionId": "sess_rb_1", "agent": "worker", "status": "running" }
            }),
        );
        assert!(index.upsert(rolled_back_head.clone(), DirtyMark::Clear).await.is_err(), "injected commit fault must fail");

        // Retry the exact same head: if WriterHotState had kept the rolled-back state, it would falsely skip the UPDATE!
        index.upsert(rolled_back_head, DirtyMark::Clear).await.expect("retry after rollback must succeed");
        let rows = index.worker_maps().await.expect("worker_maps");
        let (_, map) = rows.iter().find(|(id, _)| id == "sess_rb_1").expect("row present");
        assert_eq!(map.get("status").and_then(Value::as_str), Some("running"), "retried write must land on disk after rollback");
        index.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn purge_rows_crash_between_commits_recovers_cleanly_at_boot() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data = dir.path();
        std::fs::create_dir_all(data.join("sessions")).expect("sessions dir");
        let index = open_index(data).await;
        let now = 1_760_000_000_000.0_f64;

        index
            .upsert(
                head_of(
                    "sess_crash_purge",
                    "log_cp1",
                    json!({
                        "owner": "user", "status": "idle", "createdAt": now, "updatedAt": now, "lastUsedAt": now
                    }),
                ),
                DirtyMark::Clear,
            )
            .await
            .expect("insert");
        index.close();

        // Simulate a crash right after purge_children_slice committed (child rows gone, session dir unlinked)
        // and right before the autocommit `DELETE FROM sessions` executed.
        {
            let conn = Connection::open(data.join(INDEX_FILE)).expect("sqlite");
            conn.execute("UPDATE sessions SET deleted = 1 WHERE id = 'sess_crash_purge'", []).expect("mark deleted");
            conn.execute("DELETE FROM acp_sessions WHERE session = 'sess_crash_purge'", []).expect("del acp");
        }

        // Reopening runs boot_purge and removes the orphaned childless deleted row without rebuild.
        let reopened = open_index(data).await;
        assert!(!reopened.rebuilding(), "boot recovery after mid-purge crash must not trigger rebuild");
        let remaining = reopened.sweep_session_ids().await.expect("sweep ids");
        assert!(!remaining.iter().any(|id| id == "sess_crash_purge"));
        reopened.close();

        let conn = Connection::open(data.join(INDEX_FILE)).expect("verify sqlite");
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM sessions WHERE id = 'sess_crash_purge'", [], |r| r.get(0)).expect("count");
        assert_eq!(count, 0, "boot_purge must finish deleting the orphaned childless sessions row");
    }
}
