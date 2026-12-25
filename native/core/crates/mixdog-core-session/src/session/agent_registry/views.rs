//! The registry's reads of the worker index as shared views that follow each write
//! (`row-reads.mjs` keeps its projections on the store's arrays the same way).
//!
//! A status signal makes every loaded thread re-read its agents. A read hands out the views kept,
//! and a write changes only what depends on the row it wrote:
//!
//! - each session's row and stored tombstone, as readers see them, are kept per session
//!   ([`Derived`]); a write recomputes the written session's alone;
//! - a scope's rows ([`ScopeView`]) are kept per scope key and take the written row out or in;
//! - the tombstone list, the owners recovered for legacy tombstones and the newest tombstone of
//!   each key ([`Tombs`]) are rebuilt when a tombstone changed (a reap, a consumed tag);
//! - what a refresh's unbinding pass and a listing's tag pass read of a tag's session
//!   ([`TagFacts`]) is kept while nothing it was read from changed; a loaded session's live state
//!   counts as changed when its stamp (`LiveSessions::stamp`) did, and one that gives no stamp is
//!   read again by every re-read.
//!
//! Every view belongs to one window of the clock (`State::window_at`): a release marker or a
//! tombstone that ends, or a tombstone stamped in the future, starts the views over.

use std::borrow::Cow;
use std::cell::RefMut;
use std::cmp::Ordering;
use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::Arc;

use mixdog_agent::agent_tool::scope::Scope;
use mixdog_agent::agent_tool::scope::clean;
use mixdog_store::compact_json::CompactRow;
use mixdog_store::compact_json::SlabPacker;
use mixdog_store::compact_json::SlabReader;
use mixdog_store::compact_json::SlabRow;
use serde_json::Value;

use super::State;
use super::Window;
use super::identity;
use super::is_legacy;
use super::restart::is_unnotified_restart_failure;
use super::rows::*;

/// A clock instant as a key.
#[derive(Clone, Copy, Debug)]
pub struct Ms(pub f64);

impl PartialEq for Ms {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for Ms {}

impl PartialOrd for Ms {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Ms {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

// ---- the maps and the tags ------------------------------------------------------------------

/// A session's place in an order the store lists (the worker maps: newest session first; the agent-only sessions: newest
/// activity first).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Place {
    /// The `n`th of a listing that names no order of its own; a session this process wrote that the store does not list yet
    /// goes in front of every other, the newest write first (negative).
    At(i64),
    /// By a stamp, newest first (none last), then by session id: the store's `ORDER BY stamp DESC, id`.
    Stamped(Reverse<Option<Ms>>, Arc<str>),
    /// A kept map (a deleted session's), after the index's, in the order it was kept.
    Kept(u64),
}

impl Place {
    pub fn stamped(stamp: Option<f64>, id: &str) -> Self {
        Place::Stamped(Reverse(stamp.map(Ms)), Arc::from(id))
    }
}

/// Borrowed-or-decoded option view of a worker map (`State::map`), preserving `.cloned()` and
/// `.is_some_and(...)` ergonomics for callers and existing tests.
pub(super) struct MapOpt<'a>(Option<Cow<'a, Row>>);

impl<'a> MapOpt<'a> {
    pub(super) fn from_cow(row: Option<Cow<'a, Row>>) -> Self {
        Self(row)
    }

    pub(super) fn is_some(&self) -> bool {
        self.0.is_some()
    }

    pub(super) fn is_none(&self) -> bool {
        self.0.is_none()
    }

    pub(super) fn cloned(self) -> Option<Row> {
        self.0.map(Cow::into_owned)
    }

    pub(super) fn is_some_and(self, f: impl FnOnce(&Row) -> bool) -> bool {
        self.0.as_deref().is_some_and(f)
    }

    pub(super) fn map<U>(self, f: impl FnOnce(&Row) -> U) -> Option<U> {
        self.0.as_deref().map(f)
    }

    pub(super) fn and_then<U>(self, f: impl FnOnce(&Row) -> Option<U>) -> Option<U> {
        self.0.as_deref().and_then(f)
    }

    pub(super) fn filter(self, f: impl FnOnce(&Row) -> bool) -> Self {
        match self.0 {
            Some(row) if f(&row) => Self(Some(row)),
            _ => Self(None),
        }
    }

    pub(super) fn eq_row(&self, other: Option<&Row>) -> bool {
        self.0.as_deref() == other
    }

    #[cfg(any(test, feature = "test-support"))]
    #[cfg_attr(not(test), allow(dead_code, reason = "used by this crate's unit tests"))]
    pub(super) fn expect(self, msg: &str) -> Cow<'a, Row> {
        self.0.expect(msg)
    }
}

/// The worker maps in index order (newest session first), each found by its session at once.
/// Bulk-loaded maps are stored in shared 128 KiB zstd slabs so finished workers keep ~80 B heap each.
#[derive(Default)]
pub(super) struct Maps {
    by_id: HashMap<String, (Place, CompactRow, bool)>,
    order: BTreeMap<Place, String>,
    /// The order key of the last session added in front.
    front: i64,
}

impl Maps {
    /// The maps at the places given; the first of a session counts.
    pub(super) fn from_entries(maps: Vec<(String, Place, Row)>, front: i64) -> Self {
        let mut out = Maps { front, ..Maps::default() };
        let mut packer: SlabPacker<(String, Place, bool)> = SlabPacker::with_capacity(maps.len());
        let mut seen_ids = HashSet::with_capacity(maps.len());
        for (id, place, map) in maps {
            if seen_ids.contains(&id) || out.order.contains_key(&place) {
                continue;
            }
            seen_ids.insert(id.clone());
            let has_sid = !clean(map.get("sessionId")).is_empty();
            out.order.insert(place.clone(), id.clone());
            packer.push((id, place, has_sid), &map);
        }
        for ((id, place, has_sid), slab) in packer.finish() {
            out.by_id.insert(id, (place, CompactRow::cold(slab), has_sid));
        }
        #[cfg(any(test, feature = "test-support"))]
        work::note(|c| c.maps_rebuilt += out.len());
        out
    }

    pub(super) fn front(&self) -> i64 {
        self.front
    }

    /// Whether a session is at `place`.
    pub(super) fn holds(&self, place: &Place) -> bool {
        self.order.contains_key(place)
    }

    pub(super) fn get(&self, id: &str) -> Option<Cow<'_, Row>> {
        self.by_id.get(id).map(|(_, map, _)| map.to_cow())
    }

    /// The session's place in the order.
    pub(super) fn key(&self, id: &str) -> Option<&Place> {
        self.by_id.get(id).map(|(key, _, _)| key)
    }

    pub(super) fn matches_entry(&self, id: &str, place: &Place, map: &Row) -> bool {
        self.by_id.get(id).is_some_and(|(held, row, _)| held == place && row.to_cow().as_ref() == map)
    }

    /// The session's map at `place` (moved there when it was elsewhere).
    pub(super) fn place(&mut self, id: &str, place: Place, map: Row) {
        if let Some((held, _, _)) = self.by_id.remove(id) {
            self.order.remove(&held);
        }
        let has_sid = !clean(map.get("sessionId")).is_empty();
        let stored = if is_terminal_row(&map) { CompactRow::cold(SlabRow::pack_one(&map)) } else { CompactRow::hot(map) };
        self.order.insert(place.clone(), id.to_owned());
        self.by_id.insert(id.to_owned(), (place, stored, has_sid));
    }

    pub(super) fn len(&self) -> usize {
        self.by_id.len()
    }

    /// Session ids in index order without decompressing maps.
    pub(super) fn ids(&self) -> impl Iterator<Item = &String> + '_ {
        self.order.values()
    }

    /// Session ids whose map carries a non-empty `sessionId`, without decompressing maps.
    pub(super) fn wanted_ids(&self) -> impl Iterator<Item = &String> + '_ {
        self.by_id.iter().filter(|(_, (_, _, has_sid))| *has_sid).map(|(id, _)| id)
    }

    /// `(session, map)` in index order, reusing decompressed slab pages sequentially.
    pub(super) fn iter(&self) -> impl Iterator<Item = (&String, Row)> + '_ {
        let mut reader = SlabReader::default();
        self.order.values().map(move |id| (id, self.by_id[id].1.decode_with(&mut reader).into_owned()))
    }

    /// The session's map replaced in place, removed, or added in front.
    pub(super) fn set(&mut self, id: &str, map: Option<Row>) {
        match map {
            Some(map) => {
                let has_sid = !clean(map.get("sessionId")).is_empty();
                let stored = if is_terminal_row(&map) { CompactRow::cold(SlabRow::pack_one(&map)) } else { CompactRow::hot(map) };
                match self.by_id.get_mut(id) {
                    Some(entry) => {
                        entry.1 = stored;
                        entry.2 = has_sid;
                    }
                    None => {
                        self.front -= 1;
                        let key = Place::At(self.front);
                        self.order.insert(key.clone(), id.to_owned());
                        self.by_id.insert(id.to_owned(), (key, stored, has_sid));
                    }
                }
            }
            None => {
                if let Some((key, _, _)) = self.by_id.remove(id) {
                    self.order.remove(&key);
                }
            }
        }
    }

    /// The same sessions at the same places with the same maps.
    pub(super) fn same_as(&self, other: &Maps) -> bool {
        if self.len() != other.len() {
            return false;
        }
        let mut r_a = SlabReader::default();
        let mut r_b = SlabReader::default();
        self.order.iter().zip(other.order.iter()).all(|((pa, a), (pb, b))| {
            #[cfg(any(test, feature = "test-support"))]
            work::note(|c| c.maps_compared += 1);
            if pa != pb || a != b {
                return false;
            }
            let ma = &self.by_id[a].1;
            let mb = &other.by_id[b].1;
            match (ma, mb) {
                (CompactRow::Cold(sa), CompactRow::Cold(sb)) if sa.same_slice(sb) => true,
                _ => ma.decode_with(&mut r_a).as_ref() == mb.decode_with(&mut r_b).as_ref(),
            }
        })
    }

    /// The same sessions at the same places.
    pub(super) fn same_order(&self, other: &Maps) -> bool {
        self.len() == other.len() && self.order.iter().zip(other.order.iter()).all(|(a, b)| a == b)
    }
}

/// `tags` (tag → session) in insertion order, with the tags each session holds.
#[derive(Default)]
pub(super) struct Tags {
    by_tag: HashMap<String, (u64, String)>,
    order: BTreeMap<u64, String>,
    next: u64,
    by_session: HashMap<String, BTreeSet<u64>>,
}

impl Tags {
    pub(super) fn get(&self, tag: &str) -> Option<&String> {
        self.by_tag.get(tag).map(|(_, session)| session)
    }

    pub(super) fn order_of(&self, tag: &str) -> Option<u64> {
        self.by_tag.get(tag).map(|(at, _)| *at)
    }

    /// `(tag, session)` in insertion order.
    pub(super) fn iter(&self) -> impl Iterator<Item = (&String, &String)> + '_ {
        self.order.values().map(move |tag| (tag, &self.by_tag[tag].1))
    }

    /// The tags `session` holds, in insertion order.
    pub(super) fn of_session(&self, session: &str) -> Vec<String> {
        self.by_session.get(session).map(|at| at.iter().map(|at| self.order[at].clone()).collect()).unwrap_or_default()
    }

    /// The tag bound to `session` first.
    pub(super) fn first_of(&self, session: &str) -> Option<&String> {
        self.by_session.get(session)?.first().map(|at| &self.order[at])
    }

    /// The tag's session set (in place when bound); whether it changed.
    pub(super) fn set(&mut self, tag: &str, session: &str) -> bool {
        if let Some((at, bound)) = self.by_tag.get_mut(tag) {
            if *bound == session {
                return false;
            }
            let (at, old) = (*at, std::mem::replace(bound, session.to_owned()));
            self.unlink(&old, at);
            self.by_session.entry(session.to_owned()).or_default().insert(at);
            return true;
        }
        let at = self.next;
        self.next += 1;
        self.order.insert(at, tag.to_owned());
        self.by_tag.insert(tag.to_owned(), (at, session.to_owned()));
        self.by_session.entry(session.to_owned()).or_default().insert(at);
        true
    }

    /// The tag unbound; its session when it was bound.
    pub(super) fn remove(&mut self, tag: &str) -> Option<String> {
        let (at, session) = self.by_tag.remove(tag)?;
        self.order.remove(&at);
        self.unlink(&session, at);
        Some(session)
    }

    fn unlink(&mut self, session: &str, at: u64) {
        if let Some(held) = self.by_session.get_mut(session) {
            held.remove(&at);
            if held.is_empty() {
                self.by_session.remove(session);
            }
        }
    }
}

// ---- the views ------------------------------------------------------------------------------

/// A session whose derived row changed: its id, the row before and the row after.
type Moved = (String, Option<Derived>, Option<Derived>);

/// A session's row and stored tombstone as readers see them in the views' window.
#[derive(Clone, PartialEq)]
pub(super) struct Derived {
    /// The session's place in the index order.
    key: Place,
    row: Option<CompactRow>,
    tombstone: Option<CompactRow>,
}

/// The tombstone reads: the stored tombstones (newest first, capped), with the owners recovered so
/// far, and the newest of each key.
struct Tombs {
    stored: Arc<Vec<Row>>,
    tombstones: Arc<Vec<Row>>,
    index: Arc<HashMap<String, Row>>,
}

/// A scope's row as a listing reads it: the row, its tag and the session it stands for
/// (`workerRowToSession`).
#[derive(Clone)]
pub(super) struct Listed {
    pub(super) row: Arc<Row>,
    pub(super) tag: String,
    pub(super) session: Arc<Row>,
}

const ENTRY_ACTIVE: u8 = 1 << 0;
const ENTRY_TERMINAL: u8 = 1 << 1;
const ENTRY_LEAD_POOL: u8 = 1 << 2;
const ENTRY_UNNOTIFIED_RESTART: u8 = 1 << 3;

/// Compact per-entry state kept inside [`ScopeView`]: shares `CompactRow` with [`Derived`]
/// without pinning parsed `Arc<Row>` / `row_to_session` maps for finished workers.
#[derive(Clone)]
struct ScopeEntry {
    row: CompactRow,
    tag: String,
    session_id: String,
    provider: Box<str>,
    settling: Option<Ms>,
    deadline_time: f64,
    reap_at: f64,
    flags: u8,
}

impl ScopeEntry {
    fn from_decoded(row: &CompactRow, decoded: &Row) -> Self {
        #[cfg(any(test, feature = "test-support"))]
        work::note(|c| c.rows_visited += 1);
        let tag = clean(decoded.get("tag"));
        let session_id = clean(decoded.get("sessionId"));
        let terminal = is_terminal_row(decoded);
        let settling = if terminal { settling_from(decoded) } else { None };
        let mut flags = 0u8;
        if listed_active_row(decoded) {
            flags |= ENTRY_ACTIVE;
        }
        if terminal {
            flags |= ENTRY_TERMINAL;
            if is_unnotified_restart_failure(decoded) {
                flags |= ENTRY_UNNOTIFIED_RESTART;
            }
        }
        if is_lead_pool_agent(decoded.get("agent")) {
            flags |= ENTRY_LEAD_POOL;
        }
        let deadline_time = if terminal { session_activity_at(decoded) } else { worker_row_time(decoded) };
        let reap_at = if terminal { stamp_ms(decoded.get("reapAt")) } else { 0.0 };
        let provider = if terminal && reap_at > 0.0 { Box::from("") } else { clean(decoded.get("provider")).into_boxed_str() };
        Self { row: row.clone(), tag, session_id, provider, settling, deadline_time, reap_at, flags }
    }

    fn of(row: &CompactRow) -> Self {
        let decoded = row.to_cow();
        Self::from_decoded(row, &decoded)
    }

    #[inline]
    fn active(&self) -> bool {
        (self.flags & ENTRY_ACTIVE) != 0
    }

    #[inline]
    fn terminal(&self) -> bool {
        (self.flags & ENTRY_TERMINAL) != 0
    }

    /// Exact equivalent of [`AgentRegistry::next_stale_row_deadline`]'s per-row calculation without decoding slabs.
    fn next_deadline(&self, reap_ms: &dyn Fn(&str) -> f64) -> Option<f64> {
        if (self.flags & ENTRY_LEAD_POOL) != 0 {
            return None;
        }
        if self.terminal() {
            if (self.flags & ENTRY_UNNOTIFIED_RESTART) != 0 {
                return None;
            }
            if self.deadline_time <= 0.0 {
                return Some(f64::INFINITY);
            }
            let floor = self.deadline_time + SETTLED_ROW_RETENTION_MS;
            if self.reap_at > 0.0 {
                return Some(floor.max(self.reap_at));
            }
            let end = self.deadline_time + reap_ms(&self.provider);
            Some(if end.is_nan() { f64::INFINITY } else { floor.max(end) })
        } else {
            if self.deadline_time <= 0.0 {
                return Some(0.0);
            }
            Some(self.deadline_time + reap_ms(&self.provider))
        }
    }

    fn to_listed<'a>(&'a self, reader: &mut SlabReader<'a>) -> Listed {
        let row = self.decode_row(reader);
        let session = Arc::new(row_to_session(&row));
        Listed { row, tag: self.tag.clone(), session }
    }

    fn decode_row<'a>(&'a self, reader: &mut SlabReader<'a>) -> Arc<Row> {
        match &self.row {
            CompactRow::Hot(arc) => arc.clone(),
            CompactRow::Cold(slab) => Arc::new(slab.decode_with(reader)),
        }
    }
}

/// Exact equivalent of `listed_active(&row_to_session(row))` without allocating a `Row`.
fn listed_active_row(row: &Row) -> bool {
    let text = |key: &str| row.get(key).filter(|v| truthy(Some(v))).map(mixdog_js::value_to_string);
    let status = text("status").unwrap_or_else(|| "idle".to_owned());
    let stage = text("stage").unwrap_or_else(|| status.clone());
    mixdog_agent::agent_tool::views::is_active_worker(&status, &stage)
}

/// `readWorkerRows(context)`: the rows of one scope no tombstone blocks, in index order.
#[derive(Clone, Default)]
pub(super) struct RowsView(Arc<Vec<Listed>>);

impl RowsView {
    pub(super) fn iter(&self) -> impl Iterator<Item = &Row> + '_ {
        self.0.iter().map(|listed| &*listed.row)
    }

    pub(super) fn listed(&self) -> impl Iterator<Item = &Listed> + '_ {
        self.0.iter()
    }
}

/// A copy of every row, for a reader that keeps them.
impl IntoIterator for RowsView {
    type Item = Row;
    type IntoIter = std::vec::IntoIter<Row>;

    fn into_iter(self) -> Self::IntoIter {
        #[cfg(any(test, feature = "test-support"))]
        work::note(|c| c.rows_copied += self.0.len());
        self.0.iter().map(|listed| (*listed.row).clone()).collect::<Vec<_>>().into_iter()
    }
}

/// The instant a settled row can first be past its retention (`pastSettledRetention` needs a day
/// since it settled), a millisecond early so rounding never hides one.
fn settling_from(row: &Row) -> Option<Ms> {
    let settled = session_activity_at(row);
    if settled > 0.0 { Some(Ms(settled + SETTLED_ROW_RETENTION_MS - 1.0)) } else { None }
}

/// One scope's rows, with what a refresh and the status read look at in them kept apart.
struct ScopeView {
    scope: Scope,
    entries: BTreeMap<Place, ScopeEntry>,
    /// The rows not settled: a refresh checks each for staleness.
    working: BTreeSet<Place>,
    /// The settled rows, by the instant each can first be stale.
    settling: BTreeSet<(Ms, Place)>,
    /// The rows the agent status lists.
    active: BTreeSet<Place>,
    /// The tags whose rows changed since the scope's rows were last bound.
    rebind: BTreeSet<String>,
    /// The scope's rows of each tag, so a bind finds the rows of the tags that changed without a walk of the rest.
    by_tag: HashMap<String, BTreeSet<Place>>,
    /// The tag generation right after the scope's rows were last bound.
    bound: Option<u64>,
}

impl ScopeView {
    fn new(scope: Scope) -> Self {
        ScopeView {
            scope,
            entries: BTreeMap::new(),
            working: BTreeSet::new(),
            settling: BTreeSet::new(),
            active: BTreeSet::new(),
            rebind: BTreeSet::new(),
            by_tag: HashMap::new(),
            bound: None,
        }
    }

    fn insert(&mut self, key: Place, entry: ScopeEntry) {
        if entry.terminal() {
            if let Some(from) = entry.settling {
                self.settling.insert((from, key.clone()));
            }
        } else {
            self.working.insert(key.clone());
        }
        if entry.active() {
            self.active.insert(key.clone());
        }
        self.rebind.insert(entry.tag.clone());
        self.by_tag.entry(entry.tag.clone()).or_default().insert(key.clone());
        self.entries.insert(key, entry);
    }

    fn remove(&mut self, key: &Place) {
        let Some(entry) = self.entries.remove(key) else { return };
        self.working.remove(key);
        if let Some(from) = entry.settling {
            self.settling.remove(&(from, key.clone()));
        }
        self.active.remove(key);
        if let Some(keys) = self.by_tag.get_mut(&entry.tag) {
            keys.remove(key);
            if keys.is_empty() {
                self.by_tag.remove(&entry.tag);
            }
        }
        self.rebind.insert(entry.tag);
    }

    fn materialize_rows(&self) -> RowsView {
        let mut reader = SlabReader::default();
        let out: Vec<Listed> = self.entries.values().map(|e| e.to_listed(&mut reader)).collect();
        RowsView(Arc::new(out))
    }
}

/// The scope key: what `rowMatchesContext` reads of a scope.
fn scope_key(scope: &Scope) -> String {
    match (&scope.caller_session_id, scope.host_pid) {
        (Some(caller), _) => format!("s\0{caller}"),
        (None, Some(pid)) => format!("p\0{pid}"),
        (None, None) => "*".to_owned(),
    }
}

/// A scope view is rebuilt when a reader meets a new scope; past this many the kept ones go.
const SCOPED_VIEWS_MAX: usize = 256;

/// `tombstoneBlocksWork(row, findTagTombstone(row, index, tag))`.
pub(super) fn blocked(row: &Row, index: &HashMap<String, Row>) -> bool {
    let tag = clean(either(row, "tag", "agentTag"));
    blocks_work(row, find_tombstone(row, index, &tag))
}

/// The owner a caller scope must name to see a row or a session (`Scope::owns`).
pub(super) fn owner_key(row: &Row) -> String {
    let owner = owner_of(row);
    let held = if clean_str(&owner.parent_session_id).is_empty() { owner.owner_session_id } else { owner.parent_session_id };
    clean_str(&held)
}

fn clean_str(value: &str) -> String {
    mixdog_agent::agent_tool::scope::clean_str(value)
}

/// What a refresh's unbinding pass and a listing's tag pass read of a bound tag's session:
/// `getLiveSession` (`None`: none, or closed) and the scan guard (`tombstoneBlocksScan`).
#[derive(Clone)]
pub(super) struct Facts {
    pub(super) session: Option<Arc<Row>>,
    pub(super) blocks: bool,
}

impl Facts {
    /// The unbinding pass lets the tag go.
    pub(super) fn unbinds(&self) -> bool {
        self.session.is_none() || self.blocks
    }
}

/// The session a memo's facts were read with. A loaded session is kept as the published header it was read from, held
/// weakly, never as a row: a memo outlives neither that header nor the session's stay in memory, and keeps no copy of it (a
/// worker's header carries its whole tool list), the registry's overlay included, which is derived again from the header
/// when the facts are taken. A row read from the index is held as read.
#[derive(Clone)]
enum KeptSession {
    None,
    Read(CompactRow),
    Published(super::Published),
}

/// [`Facts`] as a memo keeps them.
#[derive(Clone)]
struct KeptFacts {
    session: KeptSession,
    blocks: bool,
}

impl KeptFacts {
    fn of(st: &State, session_id: &str, facts: &Facts, published: Option<super::Published>) -> Self {
        let session = match (&facts.session, published) {
            (None, _) => KeptSession::None,
            (Some(_), Some(published)) => KeptSession::Published(published),
            (Some(row), None) => {
                // Reuse the already-compressed `st.held` slab handle whenever unchanged to keep 0 extra heap.
                let compact = st
                    .held
                    .get_compact(session_id)
                    .flatten()
                    .filter(|held| held.to_cow().as_ref() == row.as_ref())
                    .unwrap_or_else(|| CompactRow::cold(SlabRow::pack_one(row)));
                KeptSession::Read(compact)
            }
        };
        Self { session, blocks: facts.blocks }
    }

    /// As [`Facts::unbinds`] of the facts read.
    fn unbinds(&self) -> bool {
        matches!(self.session, KeptSession::None) || self.blocks
    }

    /// The facts as read of `session`; `None` once the published header they were read from is gone (the session published
    /// another or left memory), so they are read again.
    fn facts(&self, registry: &super::AgentRegistry, st: &State, session: &str) -> Option<Facts> {
        let row = match &self.session {
            KeptSession::None => None,
            KeptSession::Read(row) => Some(row.to_arc()),
            KeptSession::Published(published) => {
                let header = published.header.upgrade()?;
                Some(if published.overlay { Arc::new(registry.overlaid(st, session, &header)) } else { header })
            }
        };
        Some(Facts { session: row, blocks: self.blocks })
    }
}

/// The facts of a tag whose session is not loaded, while nothing they were read from changed.
struct Memo {
    session_id: String,
    facts: KeptFacts,
    /// The clock instants the facts hold for: `from <= now < until`.
    from: f64,
    until: f64,
    /// The owner of the unblocked row `(tag, session)`, when there is one: a refresh of that
    /// owner keeps the tag bound whatever its session reads (`indexedKeys`).
    guard: Option<String>,
    /// The owner whose listing may add the session (`agentSessionEntries` `add`), when its row
    /// does not list it already.
    lists_for: Option<String>,
}

/// The kept facts of the bound tags whose sessions are not loaded.
#[derive(Default)]
pub(super) struct TagFacts {
    /// Every bound tag was looked at once since the views were made.
    ready: bool,
    memo: HashMap<String, Memo>,
    /// Tags to look at again: no memo, or an input of theirs changed.
    stale: HashSet<String>,
    /// Memos that end with the clock: their `until`, with the tag.
    ends: BTreeSet<(Ms, String)>,
    /// The tags whose memo unbinds, by the owner whose refresh keeps them (`None`: none does).
    unbind: HashMap<Option<String>, BTreeSet<String>>,
    /// The tags a listing of an owner may add.
    lists: HashMap<String, BTreeSet<String>>,
    /// The tags whose memo was read from a loaded session's published header.
    published: HashSet<String>,
    /// The sessions loaded at the last pass, and its clock.
    loaded: HashSet<String>,
    last_now: f64,
    /// The stamp of each loaded session at the last pass: its memos hold while it is the same.
    stamps: HashMap<String, super::LiveStamp>,
}

impl TagFacts {
    fn forget(&mut self, tag: &str) {
        let Some(memo) = self.memo.remove(tag) else { return };
        self.published.remove(tag);
        if memo.until.is_finite() {
            self.ends.remove(&(Ms(memo.until), tag.to_owned()));
        }
        if memo.facts.unbinds()
            && let Some(set) = self.unbind.get_mut(&memo.guard)
        {
            set.remove(tag);
            if set.is_empty() {
                self.unbind.remove(&memo.guard);
            }
        }
        if let Some(owner) = &memo.lists_for
            && let Some(set) = self.lists.get_mut(owner)
        {
            set.remove(tag);
            if set.is_empty() {
                self.lists.remove(owner);
            }
        }
    }

    /// The tag is read again at the next pass.
    pub(super) fn touch(&mut self, tag: &str) {
        self.forget(tag);
        if self.ready {
            self.stale.insert(tag.to_owned());
        }
    }

    /// The tag is no longer bound.
    pub(super) fn drop_tag(&mut self, tag: &str) {
        self.forget(tag);
        self.stale.remove(tag);
    }

    fn keep(&mut self, tag: &str, memo: Memo) {
        if memo.until.is_finite() {
            self.ends.insert((Ms(memo.until), tag.to_owned()));
        }
        if memo.facts.unbinds() {
            self.unbind.entry(memo.guard.clone()).or_default().insert(tag.to_owned());
        }
        if let Some(owner) = &memo.lists_for {
            self.lists.entry(owner.clone()).or_default().insert(tag.to_owned());
        }
        if matches!(memo.facts.session, KeptSession::Published(_)) {
            self.published.insert(tag.to_owned());
        }
        self.memo.insert(tag.to_owned(), memo);
    }
}

/// The views of the index the reads hand out, for one window of the clock.
#[derive(Default)]
pub(super) struct Views {
    /// The epoch and the window the views belong to; `None`: none made yet.
    window: Option<(u64, Window)>,
    /// Sessions written since the views were brought up to date, in write order.
    dirty: Vec<String>,
    dirty_set: HashSet<String>,
    derived: HashMap<String, Derived>,
    tombs: Option<Tombs>,
    scoped: HashMap<String, ScopeView>,
    /// Every legacy tombstone of the index has its owner looked up (`resolve_owners`).
    pub(super) owners_resolved: bool,
    pub(super) facts: TagFacts,
}

impl Views {
    /// The view of scope goes; the next read of the scope makes it again.
    pub(super) fn forget_scope(&mut self, scope: &Scope) {
        self.scoped.remove(&scope_key(scope));
    }

    /// Whether readers see a worker row of `session`.
    pub(super) fn reads_worker(&self, session: &str) -> bool {
        self.derived.get(session).is_some_and(|derived| derived.row.is_some())
    }

    #[cfg(any(test, feature = "test-support"))]
    #[cfg_attr(not(test), allow(dead_code, reason = "used by this crate's unit tests"))]
    pub(super) fn scopes_held(&self) -> usize {
        self.scoped.len()
    }

    /// A session was written: its row and tombstone are read again before the next read.
    pub(super) fn touched(&mut self, session: &str) {
        if self.dirty_set.insert(session.to_owned()) {
            self.dirty.push(session.to_owned());
        }
    }
}

impl State {
    /// The views for `now`: started over when the epoch moved or `now` left their window, else
    /// brought up to date with the sessions written since.
    pub(super) fn views(&self, now: f64) -> RefMut<'_, Views> {
        let mut views = self.views.borrow_mut();
        if !views.window.is_some_and(|(epoch, window)| epoch == self.epoch && window.holds(now)) {
            *views = Views { window: Some((self.epoch, self.window_at(now))), ..Views::default() };
            let mut row_packer: SlabPacker<String> = SlabPacker::with_capacity(self.maps.len());
            let mut tomb_packer: SlabPacker<String> = SlabPacker::default();
            for (id, map) in self.maps.iter() {
                let (row, tombstone) = super::read_map(id, &map, now);
                let key = self.maps.key(id).cloned().unwrap_or(Place::At(0));
                let hot_row = match row {
                    Some(r) if is_terminal_row(&r) => {
                        row_packer.push(id.clone(), &r);
                        None
                    }
                    Some(r) => Some(CompactRow::hot(r)),
                    None => None,
                };
                if let Some(t) = tombstone {
                    tomb_packer.push(id.clone(), &t);
                }
                views.derived.insert(id.clone(), Derived { key, row: hot_row, tombstone: None });
            }
            for (id, slab) in row_packer.finish() {
                if let Some(d) = views.derived.get_mut(&id) {
                    d.row = Some(CompactRow::cold(slab));
                }
            }
            for (id, slab) in tomb_packer.finish() {
                if let Some(d) = views.derived.get_mut(&id) {
                    d.tombstone = Some(CompactRow::cold(slab));
                }
            }
        } else if !views.dirty.is_empty() {
            self.catch_up(&mut views, now);
        }
        views
    }

    fn derive(&self, id: &str, map: &Row, now: f64) -> Derived {
        let (row, tombstone) = super::read_map(id, map, now);
        let row = row.map(|r| if is_terminal_row(&r) { CompactRow::cold(SlabRow::pack_one(&r)) } else { CompactRow::hot(r) });
        let tombstone = tombstone.map(|t| CompactRow::cold(SlabRow::pack_one(&t)));
        Derived { key: self.maps.key(id).cloned().unwrap_or(Place::At(0)), row, tombstone }
    }

    /// The written sessions read again: a changed tombstone rebuilds the tombstone reads (and the
    /// scope views, whose rows it may block), a changed row moves in or out of each scope view.
    fn catch_up(&self, views: &mut Views, now: f64) {
        let dirty = std::mem::take(&mut views.dirty);
        views.dirty_set.clear();
        let Some((epoch, mut window)) = views.window else { return };
        let (tombstones_changed, moved) = self.rederive(views, &mut window, dirty, now);
        views.window = Some((epoch, window));
        if tombstones_changed {
            views.tombs = None;
            views.scoped.clear();
            views.owners_resolved = false;
            views.facts.ready = false;
            return;
        }
        for (id, _, _) in &moved {
            for tag in self.tags.of_session(id) {
                views.facts.touch(&tag);
            }
        }
        // With no tombstone reads made there is no scope view either.
        let Some(index) = views.tombs.as_ref().map(|t| t.index.clone()) else { return };
        Self::rescope(views, &index, moved);
    }

    /// Reads the written sessions again into `views.derived`: whether a tombstone changed, and the sessions whose row did.
    fn rederive(&self, views: &mut Views, window: &mut Window, dirty: Vec<String>, now: f64) -> (bool, Vec<Moved>) {
        let mut tombstones_changed = false;
        let mut moved = Vec::new();
        for id in dirty {
            let next = self.maps.get(&id).map(|map| {
                constrain(window, &map, now);
                self.derive(&id, &map, now)
            });
            let prev = views.derived.remove(&id);
            if let Some(next) = &next {
                views.derived.insert(id.clone(), next.clone());
            }
            let tombstone = |d: &Option<Derived>| d.as_ref().and_then(|d| d.tombstone.clone().map(|t| (d.key.clone(), t)));
            tombstones_changed |= tombstone(&prev) != tombstone(&next);
            let row = |d: &Option<Derived>| d.as_ref().and_then(|d| d.row.clone().map(|row| (d.key.clone(), row)));
            if row(&prev) != row(&next) {
                moved.push((id, prev, next));
            }
        }
        (tombstones_changed, moved)
    }

    /// Takes each moved row out of every scope view and puts it in where it matches the scope.
    fn rescope(views: &mut Views, index: &HashMap<String, Row>, moved: Vec<Moved>) {
        for (_, prev, next) in moved {
            let row = next.as_ref().and_then(|d| d.row.clone().map(|row| (d.key.clone(), row)));
            let listed = row.as_ref().filter(|(_, row)| !blocked(&row.to_cow(), index)).map(|(key, row)| (key.clone(), ScopeEntry::of(row)));
            for view in views.scoped.values_mut() {
                if let Some(prev) = &prev {
                    view.remove(&prev.key);
                }
                if let Some((key, entry)) = &listed {
                    #[cfg(any(test, feature = "test-support"))]
                    work::note(|c| c.rows_scoped += 1);
                    if matches_scope(&entry.row.to_cow(), &view.scope) {
                        view.insert(key.clone(), entry.clone());
                    }
                }
            }
        }
    }

    fn tombs<'a>(&self, views: &'a mut Views) -> &'a Tombs {
        if views.tombs.is_none() {
            let mut reader = SlabReader::default();
            let rows: Vec<Row> = self
                .maps
                .ids()
                .filter_map(|id| views.derived.get(id).and_then(|d| d.tombstone.as_ref()).map(|t| t.decode_with(&mut reader).into_owned()))
                .collect();
            let stored = order_tombstones(rows);
            let tombstones: Vec<Row> = stored
                .iter()
                .map(|row| match self.owners.get(&identity(row)) {
                    Some(Some(fields)) if is_legacy(row) => {
                        let mut out = row.clone();
                        out.extend(fields.clone());
                        out
                    }
                    _ => row.clone(),
                })
                .collect();
            let mut index = HashMap::new();
            for row in &tombstones {
                index.entry(tombstone_key(row)).or_insert_with(|| row.clone());
            }
            #[cfg(any(test, feature = "test-support"))]
            work::note(|c| c.tombstones_copied += stored.len() + tombstones.len() + index.len());
            views.tombs = Some(Tombs { stored: Arc::new(stored), tombstones: Arc::new(tombstones), index: Arc::new(index) });
        }
        views.tombs.as_ref().expect("built above")
    }

    /// The stored tombstones, newest first and capped (`store.readTombstones`).
    pub(super) fn stored_tombstones(&self, now: f64) -> Arc<Vec<Row>> {
        let mut views = self.views(now);
        self.tombs(&mut views).stored.clone()
    }

    /// `readAllTagTombstones`: legacy tombstones with the owner resolved so far.
    pub(super) fn tombstones(&self, now: f64) -> Arc<Vec<Row>> {
        let mut views = self.views(now);
        self.tombs(&mut views).tombstones.clone()
    }

    /// `tagTombstoneIndex`: the newest tombstone of each key.
    pub(super) fn tombstone_index(&self, now: f64) -> Arc<HashMap<String, Row>> {
        let mut views = self.views(now);
        self.tombs(&mut views).index.clone()
    }

    /// The scope's view, made when a reader first meets the scope.
    fn scope_view<'a>(&self, views: &'a mut Views, scope: &Scope) -> &'a mut ScopeView {
        let key = scope_key(scope);
        if !views.scoped.contains_key(&key) {
            let index = self.tombs(views).index.clone();
            let mut view = ScopeView::new(scope.clone());
            let mut reader = SlabReader::default();
            for id in self.maps.ids() {
                let Some(derived) = views.derived.get(id) else { continue };
                let Some(row_compact) = &derived.row else { continue };
                #[cfg(any(test, feature = "test-support"))]
                work::note(|c| c.rows_scoped += 1);
                let decoded = row_compact.decode_with(&mut reader);
                if matches_scope(&decoded, scope) && !blocked(&decoded, &index) {
                    view.insert(derived.key.clone(), ScopeEntry::from_decoded(row_compact, &decoded));
                }
            }
            if views.scoped.len() >= SCOPED_VIEWS_MAX {
                views.scoped.clear();
            }
            views.scoped.insert(key.clone(), view);
        }
        views.scoped.get_mut(&key).expect("made above")
    }

    /// `readWorkerRows(context)`: a row a tombstone still blocks never reads as work.
    pub(super) fn rows(&self, scope: &Scope, now: f64) -> RowsView {
        let mut views = self.views(now);
        self.scope_view(&mut views, scope).materialize_rows()
    }

    /// Zero-allocation exact equivalent of scanning `self.rows(&Scope::default(), now)` for `next_stale_row_deadline`.
    pub(super) fn next_stale_row_deadline(&self, reap_ms: &dyn Fn(&str) -> f64, since: f64, now: f64) -> f64 {
        let mut views = self.views(now);
        let view = self.scope_view(&mut views, &Scope::default());
        let mut next = f64::INFINITY;
        for entry in view.entries.values() {
            if let Some(due) = entry.next_deadline(reap_ms)
                && due > since
                && due < next
            {
                next = due;
            }
        }
        next
    }

    /// The session's row, when no tombstone blocks it (the one row of `rows(all)` it can have).
    pub(super) fn indexed_row(&self, session: &str, now: f64) -> Option<Arc<Row>> {
        let mut views = self.views(now);
        let row = views.derived.get(session)?.row.as_ref()?.to_arc();
        let index = self.tombs(&mut views).index.clone();
        (!blocked(&row, &index)).then_some(row)
    }

    /// The rows of the scope a refresh checks for staleness (`transitionStaleNonterminalRows`):
    /// every row not settled, and every settled row a day past its settling; in index order.
    pub(super) fn stale_candidates(&self, scope: &Scope, now: f64) -> Vec<Arc<Row>> {
        let mut views = self.views(now);
        let view = self.scope_view(&mut views, scope);
        let mut keys: Vec<&Place> = view.working.iter().collect();
        keys.extend(view.settling.iter().take_while(|(from, _)| *from <= Ms(now)).map(|(_, key)| key));
        keys.sort_unstable();
        let mut reader = SlabReader::default();
        keys.into_iter()
            .filter_map(|key| view.entries.get(key))
            .map(|e| match &e.row {
                CompactRow::Hot(arc) => arc.clone(),
                CompactRow::Cold(slab) => Arc::new(slab.decode_with(&mut reader)),
            })
            .collect()
    }

    /// The scope's rows a refresh binds (`refreshTagsFromIndex`): all of them the first time, and
    /// while no tag changed since, only those whose tag had a row change (binding the rest again
    /// changes nothing).
    pub(super) fn rows_to_bind(&self, scope: &Scope, now: f64) -> Vec<Arc<Row>> {
        let mut views = self.views(now);
        let generation = self.tag_generation;
        let view = self.scope_view(&mut views, scope);
        let all = view.bound != Some(generation);
        let rebind = std::mem::take(&mut view.rebind);
        let mut reader = SlabReader::default();
        if all {
            return view
                .entries
                .values()
                .map(|entry| {
                    #[cfg(any(test, feature = "test-support"))]
                    work::note(|c| c.rows_visited += 1);
                    entry.decode_row(&mut reader)
                })
                .collect();
        }
        // The rows of different tags are different rows: sorting the keys gives index order.
        let mut keys: Vec<&Place> = rebind.iter().filter_map(|tag| view.by_tag.get(tag)).flatten().collect();
        keys.sort_unstable();
        keys.into_iter()
            .filter_map(|key| view.entries.get(key))
            .map(|entry| {
                #[cfg(any(test, feature = "test-support"))]
                work::note(|c| c.rows_visited += 1);
                entry.decode_row(&mut reader)
            })
            .collect()
    }

    /// The scope's rows were bound: the tags stand as they did after it.
    pub(super) fn bound(&self, scope: &Scope, now: f64) {
        let mut views = self.views(now);
        let generation = self.tag_generation;
        self.scope_view(&mut views, scope).bound = Some(generation);
    }

    /// Whether the scope's rows hold `(tag, session)` (`indexedKeys`).
    pub(super) fn holds_key(&self, scope: &Scope, tag: &str, session: &str, now: f64) -> bool {
        let Some(key) = self.maps.key(session).cloned() else { return false };
        let mut views = self.views(now);
        let view = self.scope_view(&mut views, scope);
        view.entries.get(&key).is_some_and(|entry| entry.tag == tag && entry.session_id == session)
    }

    /// Whether the scope lists `session` from its rows (`agentSessionEntries` `seen`).
    pub(super) fn lists_row(&self, scope: &Scope, session: &str, now: f64) -> bool {
        let Some(key) = self.maps.key(session).cloned() else { return false };
        let mut views = self.views(now);
        self.scope_view(&mut views, scope).entries.contains_key(&key)
    }

    /// The scope's rows the agent status lists, in index order.
    pub(super) fn active_listed(&self, scope: &Scope, now: f64) -> Vec<Listed> {
        let mut views = self.views(now);
        let view = self.scope_view(&mut views, scope);
        let mut reader = SlabReader::default();
        view.active.iter().filter_map(|key| view.entries.get(key)).map(|e| e.to_listed(&mut reader)).collect()
    }
}

/// The window narrowed by one session's map: its release marker, and its tombstone (`window_at`).
pub(super) fn constrain(w: &mut Window, map: &Row, now: f64) {
    let ends = |end: f64, w: &mut Window, from: Option<f64>| {
        if now <= end {
            w.upto = w.upto.min(end);
            if let Some(from) = from {
                w.from = w.from.max(from);
            }
        } else {
            w.after = w.after.max(end);
        }
    };
    let released = stamp_ms(map.get("releasedAt"));
    if released > 0.0 {
        ends(released + TAG_TOMBSTONE_TTL_MS, w, None);
    }
    let Some(tombstone) = map.get("tombstone").and_then(Value::as_object) else { return };
    let reaped = mixdog_js::time::date_parse(&clean(tombstone.get("reapedAt")));
    if reaped.is_nan() || reaped == 0.0 || clean(tombstone.get("tag")).is_empty() {
        return;
    }
    if reaped > now {
        (w.from, w.upto) = (now, now);
    } else {
        ends(reaped + TAG_TOMBSTONE_TTL_MS, w, Some(reaped));
    }
}

// ---- the tag facts --------------------------------------------------------------------------

/// What the two tag passes of a read need: the loaded sessions that give no stamp (each pass reads them), every stale memo
/// of the others read again.
pub(super) struct TagPass {
    pub(super) unstamped: HashSet<String>,
    /// The one reading of this pass for each tag whose kept facts it read or read again, by tag, with the session it was
    /// read for: what the pass selects tags by (the memos' `lists_for` and unbinding) and the rows it answers come from this
    /// reading, held strongly until the pass ends, whatever the session publishes meanwhile.
    held: HashMap<String, (String, Facts)>,
}

impl super::AgentRegistry {
    /// `getLiveSession` and the scan guard for a bound tag, read now.
    pub(super) fn tag_facts(&self, st: &State, tag: &str, session: &str, now: f64) -> Facts {
        self.read_tag_facts(st, tag, session, now).0
    }

    /// [`Self::tag_facts`], and the published header a loaded session was read from.
    fn read_tag_facts(&self, st: &State, tag: &str, session: &str, now: f64) -> (Facts, Option<super::Published>) {
        #[cfg(any(test, feature = "test-support"))]
        work::note(|c| c.tags_visited += 1);
        let found = self.shared_live_session(st, session);
        let blocks = found.as_ref().is_some_and(|read| {
            let index = st.tombstone_index(now);
            self.blocks_scan(st, &read.row, tag, &index)
        });
        match found {
            Some(read) => (Facts { session: Some(read.row), blocks }, read.published),
            None => (Facts { session: None, blocks }, None),
        }
    }

    /// Brings the kept facts up to date for a read at `now`: the loaded sessions are listed, and
    /// every tag whose memo an input of has changed (or that has none) is read again. A loaded
    /// session's live state is an input: its memos hold while its stamp is the one they were read
    /// at; a loaded session that gives no stamp is read by each pass that needs it.
    pub(super) fn tag_pass(&self, st: &State, now: f64) -> TagPass {
        let loaded: HashSet<String> = self.live.loaded().into_iter().collect();
        let mut views = st.views(now);
        let facts = &mut views.facts;
        if !facts.ready || now < facts.last_now {
            let stale: Vec<String> = st.tags.iter().map(|(tag, _)| tag.clone()).collect();
            *facts = TagFacts { ready: true, ..TagFacts::default() };
            facts.stale.extend(stale);
        }
        facts.last_now = now;
        while facts.ends.first().is_some_and(|(until, _)| until.0 <= now) {
            let (_, tag) = facts.ends.pop_first().expect("checked above");
            facts.forget(&tag);
            facts.stale.insert(tag);
        }
        let unloaded: Vec<String> = facts.loaded.difference(&loaded).cloned().collect();
        for session in unloaded {
            facts.stamps.remove(&session);
            for tag in st.tags.of_session(&session) {
                facts.touch(&tag);
            }
        }
        facts.loaded.clone_from(&loaded);
        let mut unstamped = HashSet::new();
        for session in &loaded {
            #[cfg(any(test, feature = "test-support"))]
            work::note(|c| c.stamps_taken += 1);
            let Some(stamp) = self.live.stamp(session) else {
                facts.stamps.remove(session);
                unstamped.insert(session.clone());
                continue;
            };
            if facts.stamps.get(session) != Some(&stamp) {
                for tag in st.tags.of_session(session) {
                    facts.touch(&tag);
                }
                facts.stamps.insert(session.clone(), stamp);
            }
        }
        let mut stale: Vec<String> = facts.stale.drain().collect();
        stale.retain(|tag| st.tags.get(tag).is_some_and(|session| !unstamped.contains(session)));
        // The kept facts read from a published header that this pass does not read again: the header is taken now, once, and
        // held by the pass. One whose header is already gone is read again with the stale ones.
        let rereads: HashSet<&String> = stale.iter().collect();
        let kept: Vec<(String, String, KeptFacts)> = facts
            .published
            .iter()
            .filter(|tag| !rereads.contains(tag))
            .filter_map(|tag| facts.memo.get(tag).map(|memo| (tag.clone(), memo.session_id.clone(), memo.facts.clone())))
            .collect();
        drop(views);
        let mut held = HashMap::new();
        for (tag, session, kept) in kept {
            match kept.facts(self, st, &session) {
                Some(read) => {
                    held.insert(tag, (session, read));
                }
                None => stale.push(tag),
            }
        }
        let memos: Vec<(String, Memo)> = stale
            .into_iter()
            .map(|tag| {
                let session = st.tags.get(&tag).cloned().unwrap_or_default();
                let (memo, read) = self.memo(st, &tag, &session, now);
                held.insert(tag.clone(), (session, read));
                (tag, memo)
            })
            .collect();
        let mut views = st.views(now);
        for (tag, memo) in memos {
            views.facts.forget(&tag);
            views.facts.keep(&tag, memo);
        }
        TagPass { unstamped, held }
    }

    /// The facts of a tag whose session is not loaded, and how long they hold; with the facts as read.
    fn memo(&self, st: &State, tag: &str, session: &str, now: f64) -> (Memo, Facts) {
        let (facts, published) = self.read_tag_facts(st, tag, session, now);
        let (from, until) = match facts.session.as_deref() {
            // A settled session ages out a day after it settled at the earliest (the configured
            // reap window can only make it later); one not settled only when its record changes.
            Some(found) if !facts.blocks => (f64::NEG_INFINITY, settling_from(found).map_or(f64::INFINITY, |from| from.0)),
            // An aged-out session is read again at every pass: the reap window is configuration.
            Some(found) if self.scan_is_terminal(found) && past_settled_retention(&self.reap_ms(), found, now) => (now, now),
            // A tombstone's guard, or a missing session, holds until what it was read from changes.
            _ => (f64::NEG_INFINITY, f64::INFINITY),
        };
        let row = st.indexed_row(session, now);
        let guard = row.as_ref().filter(|row| clean(row.get("tag")) == tag && clean(row.get("sessionId")) == session).map(|row| owner_key(row));
        let lists_for = facts.session.as_ref().filter(|_| !facts.blocks).and_then(|found| {
            let listed_tag = Some(agent_tag_of(found)).filter(|t| !t.is_empty()).unwrap_or_else(|| clean_str(tag));
            if listed_tag.is_empty() || clean(found.get("id")).is_empty() || is_lead_pool_agent(found.get("agent")) {
                return None;
            }
            let owner = owner_key(found);
            // The owner's listing already lists the session from its row.
            let hidden = row.as_ref().is_some_and(|row| owner_key(row) == owner);
            (!hidden).then_some(owner)
        });
        let memo = Memo { session_id: session.to_owned(), facts: KeptFacts::of(st, session, &facts, published), from, until, guard, lists_for };
        (memo, facts)
    }

    /// The facts of a bound tag at `now`: this pass's reading, kept, or read now for a loaded session that gives no stamp.
    pub(super) fn facts_of(&self, st: &State, pass: &TagPass, tag: &str, session: &str, now: f64) -> Facts {
        if !pass.unstamped.contains(session) {
            if let Some((_, read)) = pass.held.get(tag).filter(|(read_for, _)| read_for == session) {
                return read.clone();
            }
            // A memo the pass holds no reading of keeps its row strongly: it reads the same every time.
            let kept = st.views(now).facts.memo.get(tag).filter(|m| m.session_id == session && m.from <= now && now < m.until).map(|m| m.facts.clone());
            if let Some(read) = kept.and_then(|kept| kept.facts(self, st, session)) {
                return read;
            }
        }
        self.tag_facts(st, tag, session, now)
    }

    /// The session a listing of `scope` may add for a bound tag (`agentSessionEntries`' tag pass): the
    /// tag's live session when the scan guard lets it through. A loaded session read now that the
    /// scope does not list is not guarded (`add` would drop it anyway).
    pub(super) fn listing_session(&self, st: &State, pass: &TagPass, tag: &str, session: &str, scope: &Scope, now: f64) -> Option<Arc<Row>> {
        if pass.unstamped.contains(session) {
            #[cfg(any(test, feature = "test-support"))]
            work::note(|c| c.tags_visited += 1);
            let found = self.live_session_row(st, session)?;
            if !matches_scope(&found, scope) {
                return None;
            }
            let index = st.tombstone_index(now);
            return (!self.blocks_scan(st, &found, tag, &index)).then_some(found);
        }
        let facts = self.facts_of(st, pass, tag, session, now);
        facts.session.filter(|_| !facts.blocks)
    }

    /// The tags a refresh of `scope` may unbind, in tag order: those whose kept facts unbind and no
    /// row of the scope keeps, and the tags of the loaded sessions read now.
    pub(super) fn unbind_candidates(&self, st: &State, pass: &TagPass, scope: &Scope, now: f64) -> Vec<String> {
        let mut out: BTreeMap<u64, String> = BTreeMap::new();
        {
            let views = st.views(now);
            for (guard, tags) in &views.facts.unbind {
                // A caller scope keeps the tags its own rows hold; every other scope reads its keys.
                if scope.caller_session_id.is_some() && guard.is_some() && guard.as_deref() == scope.caller_session_id.as_deref() {
                    continue;
                }
                for tag in tags {
                    if let Some(at) = st.tags.order_of(tag) {
                        out.insert(at, tag.clone());
                    }
                }
            }
        }
        for session in &pass.unstamped {
            for tag in st.tags.of_session(session) {
                if let Some(at) = st.tags.order_of(&tag) {
                    out.insert(at, tag);
                }
            }
        }
        out.into_values().collect()
    }

    /// The tags a listing of a caller scope may add from the tag maps, in tag order: those whose
    /// kept facts list them for the caller, and the tags of the loaded sessions read now.
    pub(super) fn listing_candidates(&self, st: &State, pass: &TagPass, caller: &str, now: f64) -> Vec<String> {
        let mut out: BTreeMap<u64, String> = BTreeMap::new();
        {
            let views = st.views(now);
            for tag in views.facts.lists.get(caller).into_iter().flatten() {
                if let Some(at) = st.tags.order_of(tag) {
                    out.insert(at, tag.clone());
                }
            }
        }
        for session in &pass.unstamped {
            for tag in st.tags.of_session(session) {
                if let Some(at) = st.tags.order_of(&tag) {
                    out.insert(at, tag);
                }
            }
        }
        out.into_values().collect()
    }
}

#[cfg(test)]
mod deadline_equivalence_tests {
    use super::*;
    use serde_json::json;

    /// A map whose place another session holds is left out, and does not bar the session's next one.
    #[test]
    fn a_session_barred_from_one_place_is_taken_at_its_next() {
        let map = |tag: &str| json!({ "tag": tag }).as_object().cloned().unwrap();
        let entries = vec![
            ("sess_a".to_owned(), Place::At(0), map("a")),
            ("sess_b".to_owned(), Place::At(0), map("b-barred")),
            ("sess_b".to_owned(), Place::At(1), map("b")),
            ("sess_b".to_owned(), Place::At(2), map("b-again")),
        ];
        let maps = Maps::from_entries(entries, 0);
        let held: Vec<(String, Row)> = maps.iter().map(|(id, map)| (id.clone(), map)).collect();
        assert_eq!(held, [("sess_a".to_owned(), map("a")), ("sess_b".to_owned(), map("b"))]);
    }

    #[test]
    fn next_stale_row_deadline_matches_full_row_scan_across_all_row_kinds() {
        let mut st = State::default();
        let now = 1_760_000_000_000.0_f64;
        let mk = |v: Value| v.as_object().cloned().unwrap();
        let rows = vec![
            (
                "sess_term_reap".to_owned(),
                Place::At(0),
                mk(json!({
                    "tag": "w-term-reap", "sessionId": "sess_term_reap", "agent": "worker",
                    "status": "completed", "stage": "completed", "provider": "openai",
                    "updatedAt": "2025-10-01T00:00:00.000Z", "reapAt": "2025-10-10T00:00:00.000Z"
                })),
            ),
            (
                "sess_term_prov".to_owned(),
                Place::At(1),
                mk(json!({
                    "tag": "w-term-prov", "sessionId": "sess_term_prov", "agent": "worker",
                    "status": "failed", "stage": "failed", "provider": "custom-slow",
                    "finishedAt": "2025-10-02T00:00:00.000Z"
                })),
            ),
            (
                "sess_term_nan".to_owned(),
                Place::At(2),
                mk(json!({
                    "tag": "w-term-nan", "sessionId": "sess_term_nan", "agent": "worker",
                    "status": "idle", "stage": "idle", "provider": "nan-prov",
                    "updatedAt": "2025-10-02T00:00:00.000Z"
                })),
            ),
            (
                "sess_restart_unnotified".to_owned(),
                Place::At(3),
                mk(json!({
                    "tag": "w-restart", "sessionId": "sess_restart_unnotified", "agent": "worker",
                    "ownerSessionId": "sess_owner_1", "status": "failed", "stage": "failed",
                    "failureReason": "process-restart", "updatedAt": "2025-10-01T00:00:00.000Z"
                })),
            ),
            (
                "sess_running".to_owned(),
                Place::At(4),
                mk(json!({
                    "tag": "w-run", "sessionId": "sess_running", "agent": "worker",
                    "status": "running", "stage": "running", "provider": "openai",
                    "updatedAt": "2025-10-05T12:00:00.000Z"
                })),
            ),
            (
                "sess_running_zero".to_owned(),
                Place::At(5),
                mk(json!({
                    "tag": "w-run-zero", "sessionId": "sess_running_zero", "agent": "worker",
                    "status": "running", "stage": "running", "provider": "openai"
                })),
            ),
            (
                "sess_lead".to_owned(),
                Place::At(6),
                mk(json!({
                    "tag": "w-lead", "sessionId": "sess_lead", "agent": "lead",
                    "status": "running", "stage": "running", "updatedAt": "2025-10-01T00:00:00.000Z"
                })),
            ),
        ];
        st.maps = Maps::from_entries(rows, 0);
        st.epoch += 1;

        let reap = |provider: &str| match provider {
            "custom-slow" => 72.0 * 3_600_000.0,
            "nan-prov" => f64::NAN,
            _ => 3_600_000.0,
        };
        let brute_force = |since: f64| {
            let mut next = f64::INFINITY;
            for row in st.rows(&Scope::default(), now) {
                if is_lead_pool_agent(row.get("agent")) {
                    continue;
                }
                let due = if is_terminal_row(&row) {
                    if is_unnotified_restart_failure(&row) {
                        continue;
                    }
                    settled_retention_deadline(&reap, &row)
                } else {
                    nonterminal_reap_deadline(&reap, &row)
                };
                if due > since && due < next {
                    next = due;
                }
            }
            next
        };

        let probes = [-1.0, 0.0, 1_759_276_800_000.0, 1_759_665_600_000.0, 1_759_669_200_000.0, 1_759_669_200_001.0, 1_760_054_400_000.0, now * 2.0];
        for since in probes {
            let expected = brute_force(since);
            let actual = st.next_stale_row_deadline(&reap, since, now);
            assert_eq!(actual.to_bits(), expected.to_bits(), "mismatch at since={since}: actual={actual}, expected={expected}");
        }
    }
}
