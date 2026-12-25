//! Writer-side hot state validated at each transaction start via `PRAGMA data_version`.
//! Eliminates read-back SELECTs and no-op sidecar probes for active sessions while staying
//! 100% consistent across external/v1.5.8 writers and transaction rollbacks.

use std::collections::HashMap;
use std::collections::HashSet;
use std::collections::VecDeque;

use rusqlite::Transaction;

use super::CatalogRow;
use super::Folds;
use super::apply::CursorPatch;
use super::catalog_view::RawSessionRow;
use crate::message_state::StatsRows;
use crate::schema::checkpoint::FramePos;

const HOT_SESSION_CAP: usize = 64;

#[inline]
pub(super) fn sql_f64_eq(a: f64, b: f64) -> bool {
    a == b || (a.is_nan() && b.is_nan())
}

#[inline]
pub(super) fn opt_f64_eq(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => sql_f64_eq(x, y),
        _ => false,
    }
}

#[derive(Clone)]
pub(super) struct CachedRow {
    pub(super) dirty: bool,
    pub(super) deleted: bool,
    pub(super) status: String,
    pub(super) log_id: String,
    pub(super) newest_file_no: u32,
    pub(super) worker_rev: u64,
    pub(super) withheld: bool,
    pub(super) row: CatalogRow,
    pub(super) folds: Folds,
}

impl CachedRow {
    /// Exact SQLite `IS NOT` diff vector matching `catalog::ROW_COLUMNS` index-for-index.
    pub(super) fn diff_columns(&self, row: &CatalogRow, folds: &Folds) -> [bool; 31] {
        let old = &self.row;
        let old_f = &self.folds;
        let ow = old.worker.as_ref();
        let nw = row.worker.as_ref();
        let oa = old.agent_tag.as_ref();
        let na = row.agent_tag.as_ref();
        [
            !sql_f64_eq(old.activity, row.activity),
            !opt_f64_eq(old.created_at, row.created_at),
            !opt_f64_eq(old.updated_at, row.updated_at),
            old.closed != row.closed,
            !opt_f64_eq(old.archived_at, row.archived_at),
            old.cwd != row.cwd,
            old.visibility != row.visibility,
            old.owner_session_id != row.owner_session_id,
            old.parent_session_id != row.parent_session_id,
            old.agent != row.agent,
            old.source_type != row.source_type,
            old.classification != row.classification,
            old.archived != row.archived,
            old_f.title_kind != folds.title_kind,
            old_f.title != folds.title,
            old_f.preview != folds.preview,
            old_f.cwd != folds.cwd,
            old_f.project != folds.project,
            old_f.id != folds.id,
            old_f.model != folds.model,
            old_f.source != folds.source,
            old.summary != row.summary,
            old.title != row.title,
            ow.map(|w| w.map.as_str()) != nw.map(|w| w.map.as_str()),
            ow.map(|w| w.tag.as_str()) != nw.map(|w| w.tag.as_str()),
            ow.and_then(|w| w.owner.as_deref()) != nw.and_then(|w| w.owner.as_deref()),
            ow.and_then(|w| w.host_pid) != nw.and_then(|w| w.host_pid),
            oa.map(|t| t.tag.as_str()) != na.map(|t| t.tag.as_str()),
            oa.map(|t| t.owner.as_str()) != na.map(|t| t.owner.as_str()),
            old.user_name != row.user_name,
            old.listed != row.listed,
        ]
    }

    pub(super) fn to_raw(&self, pending_view: bool) -> RawSessionRow {
        RawSessionRow {
            id: self.row.id.clone(),
            deleted: self.deleted,
            dirty: self.dirty,
            status: self.status.clone(),
            log_id: self.log_id.clone(),
            newest_file_no: self.newest_file_no,
            activity: self.row.activity,
            created_at: self.row.created_at,
            archived: self.row.archived,
            visibility: self.row.visibility.clone(),
            summary: self.row.summary.clone(),
            worker: self.row.worker.as_ref().map(|w| w.map.clone()),
            worker_tag: self.row.worker.as_ref().map(|w| w.tag.clone()),
            user_name: self.row.user_name.clone(),
            listed: self.row.listed.clone(),
            worker_rev: self.worker_rev,
            withheld: self.withheld,
            pending_view,
        }
    }
}

#[derive(Default)]
pub(super) struct HotSession {
    pub(super) cursor: Option<FramePos>,
    pub(super) epoch: Option<(i64, i64, i64)>,
    pub(super) stats: Option<(bool, StatsRows)>,
    pub(super) row: Option<CachedRow>,
    pub(super) acp: Option<(Option<String>, Option<String>)>,
    pub(super) turn_end_form: Option<(String, i64)>,
}

#[derive(Default)]
pub(super) struct WriterHotState {
    data_version: Option<i64>,
    pub(super) has_pending_views: Option<bool>,
    offload_marks: Option<HashSet<String>>,
    offload_known_null: Option<HashSet<String>>,
    archived_agents: Option<HashSet<String>>,
    auto_delete_cp: Option<HashSet<String>>,
    worker_meta: Option<(u64, u64, u64)>,
    sessions: HashMap<String, HotSession>,
    order: VecDeque<String>,
}

impl WriterHotState {
    pub(super) fn with_pending_views(data_version: i64, views: bool) -> Self {
        Self { data_version: Some(data_version), has_pending_views: Some(views), ..Self::default() }
    }

    /// Checks `PRAGMA data_version` inside an active write transaction; clears all cached state
    /// if any external connection/process committed since our last transaction.
    pub(super) fn sync_tx(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<i64> {
        let dv: i64 = tx.pragma_query_value(None, "data_version", |r| r.get(0))?;
        if self.data_version != Some(dv) {
            self.clear();
            self.data_version = Some(dv);
        }
        Ok(dv)
    }

    pub(super) fn clear(&mut self) {
        self.data_version = None;
        self.has_pending_views = None;
        self.offload_marks = None;
        self.offload_known_null = None;
        self.archived_agents = None;
        self.auto_delete_cp = None;
        self.worker_meta = None;
        self.sessions.clear();
        self.order.clear();
    }

    pub(super) fn clear_rows(&mut self) {
        for s in self.sessions.values_mut() {
            s.row = None;
        }
    }

    pub(super) fn clear_acp(&mut self, session: Option<&str>) {
        match session {
            Some(id) => {
                if let Some(s) = self.sessions.get_mut(id) {
                    s.acp = None;
                }
            }
            None => {
                for s in self.sessions.values_mut() {
                    s.acp = None;
                }
            }
        }
    }

    pub(super) fn drop_session(&mut self, id: &str) {
        self.sessions.remove(id);
        self.order.retain(|s| s != id);
    }

    pub(super) fn drop_stats_and_epoch(&mut self, id: &str) {
        if let Some(s) = self.sessions.get_mut(id) {
            s.epoch = None;
            s.stats = None;
            s.turn_end_form = None;
        }
    }

    pub(super) fn invalidate_worker_meta(&mut self) {
        self.worker_meta = None;
    }

    pub(super) fn invalidate_table_sets(&mut self) {
        self.offload_marks = None;
        self.offload_known_null = None;
        self.archived_agents = None;
        self.auto_delete_cp = None;
    }

    pub(super) fn invalidate_offload_known_null(&mut self) {
        self.offload_known_null = None;
    }

    pub(super) fn session_mut(&mut self, id: &str) -> &mut HotSession {
        if !self.sessions.contains_key(id) {
            if self.sessions.len() >= HOT_SESSION_CAP
                && let Some(evicted) = self.order.pop_front()
            {
                self.sessions.remove(&evicted);
            }
            self.order.push_back(id.to_owned());
            self.sessions.insert(id.to_owned(), HotSession::default());
        }
        self.sessions.get_mut(id).expect("inserted above")
    }

    /// `patch` is in the session's row on its own, ahead of the header write that follows it.
    pub(super) fn cursor_flushed(&mut self, id: &str, patch: &CursorPatch) {
        self.session_mut(id).cursor = Some(patch.next());
        self.file_reached(id, patch.max_file_no.max(0) as u32);
    }

    /// The session's row names `file_no` as its newest file, unless a newer one.
    pub(super) fn file_reached(&mut self, id: &str, file_no: u32) {
        if let Some(row) = self.sessions.get_mut(id).and_then(|s| s.row.as_mut()) {
            row.newest_file_no = row.newest_file_no.max(file_no);
        }
    }

    pub(super) fn session(&self, id: &str) -> Option<&HotSession> {
        self.sessions.get(id)
    }

    pub(super) fn ensure_has_pending_views(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<bool> {
        if let Some(v) = self.has_pending_views {
            return Ok(v);
        }
        let v = tx.prepare_cached("SELECT 1 FROM message_views WHERE state = 'pending' LIMIT 1")?.exists([])?;
        self.has_pending_views = Some(v);
        Ok(v)
    }

    pub(super) fn ensure_offload_marks(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<&mut HashSet<String>> {
        if self.offload_marks.is_none() {
            let mut stmt = tx.prepare_cached("SELECT session FROM offload_marks")?;
            let set: HashSet<String> = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            self.offload_marks = Some(set);
        }
        Ok(self.offload_marks.as_mut().expect("loaded"))
    }

    pub(super) fn ensure_offload_known_null(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<&mut HashSet<String>> {
        if self.offload_known_null.is_none() {
            let mut stmt = tx.prepare_cached("SELECT session FROM offload_known WHERE ordinal IS NULL")?;
            let set: HashSet<String> = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            self.offload_known_null = Some(set);
        }
        Ok(self.offload_known_null.as_mut().expect("loaded"))
    }

    pub(super) fn ensure_archived_agents(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<&mut HashSet<String>> {
        if self.archived_agents.is_none() {
            let mut stmt = tx.prepare_cached("SELECT DISTINCT session FROM archived_agents")?;
            let set: HashSet<String> = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            self.archived_agents = Some(set);
        }
        Ok(self.archived_agents.as_mut().expect("loaded"))
    }

    pub(super) fn ensure_auto_delete_cp(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<&mut HashSet<String>> {
        if self.auto_delete_cp.is_none() {
            let mut stmt = tx.prepare_cached("SELECT session FROM auto_delete_checkpoints")?;
            let set: HashSet<String> = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            self.auto_delete_cp = Some(set);
        }
        Ok(self.auto_delete_cp.as_mut().expect("loaded"))
    }

    pub(super) fn bump_worker_revision(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<u64> {
        let rev: i64 = tx.prepare_cached("UPDATE worker_revision SET rev = rev + 1 RETURNING rev")?.query_row([], |r| r.get(0))?;
        let rev = rev as u64;
        if let Some((_, floor, generation)) = self.worker_meta {
            self.worker_meta = Some((rev, floor, generation));
        }
        Ok(rev)
    }

    pub(super) fn ensure_worker_meta(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<(u64, u64, u64)> {
        if let Some(meta) = self.worker_meta {
            return Ok(meta);
        }
        let meta =
            tx.query_row(crate::worker::REVISION_SQL, [], |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64)))?;
        self.worker_meta = Some(meta);
        Ok(meta)
    }

    pub(super) fn worker_meta(&self) -> Option<(u64, u64, u64)> {
        self.worker_meta
    }
}
