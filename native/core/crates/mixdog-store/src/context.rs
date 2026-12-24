//! The model context of a thread (FORMAT.md §6.4): the lineage's model messages since the
//! newest live compaction, oldest first, each with its live body (an amend's, if any). It
//! is the transcript 1.4.5 replays from its last `compacted` record
//! (`session-log-reader.mjs`: the replacement, then every later message, edits applied).
//!
//! A read is paged and every step is one lane job:
//! 1. `SqliteStore::context_page_on_lane` (interactive I/O): the page's rows from the index
//!    (`message_rows`) and their frames, read and checked; at most `limit` rows and
//!    `PAGE_MAX_BYTES` of frames (at least one row).
//! 2. [`decode_context`] (interactive CPU): the records parsed, inline bodies taken.
//! 3. [`read_context_blobs`] (interactive I/O), only when [`DecodedContext::needs_blobs`]:
//!    the out-of-line bodies.
//! 4. [`finish_context`] (interactive CPU): those bodies parsed; the page's messages.
#![allow(clippy::disallowed_types, reason = "mixdog-store::context reads the sqlite projection")]

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::path::Path;

use mixdog_rt::CpuInteractive;
use mixdog_rt::InLane;
use mixdog_rt::InteractiveIo;
use rusqlite::Connection;
use rusqlite::OptionalExtension;
use rusqlite::params;
use serde_json::Value;

use crate::blobs::BlobError;
use crate::blobs::BlobStore;
use crate::log::CheckedFrame;
use crate::log::FrameReader;
use crate::log::ReadError;
use crate::log::parse_frame_payload;
use crate::schema::blob::BodyBlob;
use crate::schema::blob::Slot;
use crate::schema::checkpoint::FramePos;
use crate::schema::record::Record;
use crate::schema::record::ReplacementEntry;
use crate::sqlite::DbError;
use crate::sqlite::LineageLevel;
use crate::sqlite::PAGE_MAX_BYTES;

/// Where the next page starts. A page read after the thread's history changed (a rewind,
/// or a new model-context start) fails with `DbError::CursorStale`; the read restarts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContextCursor {
    history_rev: u64,
    start: (usize, u64),
    span: usize,
    from: (u64, u32),
}

/// One message of the context: row `iid` at `(ordinal, idx)` of `session` (`idx` is the
/// entry of a `compacted` replacement, else 0); its live body is in the frame at `body`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextRow {
    pub session: String,
    pub ordinal: u64,
    pub idx: u32,
    pub iid: String,
    pub body: FramePos,
    pub frame_len: u64,
}

/// One page as read by step 1: its rows and their frames, checked, not parsed.
#[derive(Debug)]
pub struct ContextPage {
    pub rows: Vec<ContextRow>,
    frames: HashMap<(String, u64), CheckedFrame>,
    pub next: Option<ContextCursor>,
}

/// A message of the context: the 1.4.5 message object (`role`, `content`, …).
#[derive(Debug, Clone, PartialEq)]
pub struct ContextMessage {
    pub iid: String,
    pub body: Value,
}

#[derive(Debug, thiserror::Error)]
pub enum ContextError {
    #[error(transparent)]
    Db(#[from] DbError),
    #[error(transparent)]
    Read(#[from] ReadError),
    #[error(transparent)]
    Blob(#[from] BlobError),
    /// The frame an index row names does not hold that row's body (the index is not the log's projection: rebuild it), or
    /// the body's file is gone or altered. No later read finds it either.
    #[error("context row {iid} at {pos:?}: {reason}")]
    Mismatch { iid: String, pos: FramePos, reason: String },
}

/// One run of rows of one lineage level from ordinal `from`: the live rows (`as_of` `None`),
/// or those below `as_of` as they were then.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Span {
    level: usize,
    from: u64,
    as_of: Option<u64>,
}

/// The newest compaction of the session live now.
pub(crate) const CONTEXT_START_SQL: &str = "SELECT ordinal FROM compactions
     WHERE session = ?1 AND superseded_rev IS NULL ORDER BY ordinal DESC LIMIT 1";

/// The newest compaction of a base below `?2`, live as of `?2`.
pub(crate) const CONTEXT_BASE_START_SQL: &str = "SELECT ordinal FROM compactions
     WHERE session = ?1 AND ordinal < ?2 AND (superseded_rev IS NULL OR superseded_rev >= ?2)
     ORDER BY ordinal DESC LIMIT 1";

/// The session's live rows from `(?2, ?3)`, in context order.
pub(crate) const CONTEXT_LIVE_SQL: &str = "SELECT ordinal, idx, ver, iid, file_no, frame_offset, frame_len
     FROM message_rows INDEXED BY message_rows_live
     WHERE session = ?1 AND live = 1 AND (ordinal, idx) >= (?2, ?3) ORDER BY ordinal, idx LIMIT ?4";

/// A base's row versions from `(?2, ?3)` below `?4`, current as of `?4`, in context order;
/// the newest version of a row is its last.
pub(crate) const CONTEXT_BASE_SQL: &str = "SELECT ordinal, idx, ver, iid, file_no, frame_offset, frame_len
     FROM message_rows WHERE session = ?1 AND (ordinal, idx) >= (?2, ?3) AND ordinal < ?4 AND ver < ?4
       AND (superseded_rev IS NULL OR superseded_rev >= ?4) ORDER BY ordinal, idx, ver LIMIT ?5";

/// The newest version of one base row as of `?4`.
pub(crate) const CONTEXT_BASE_ROW_SQL: &str = "SELECT ordinal, idx, ver, iid, file_no, frame_offset, frame_len
     FROM message_rows WHERE session = ?1 AND ordinal = ?2 AND idx = ?3 AND ver < ?4
       AND (superseded_rev IS NULL OR superseded_rev >= ?4) ORDER BY ver DESC LIMIT 1";

fn plan(c: &Connection, lineage: &[LineageLevel], cut: Option<u64>) -> Result<Vec<Span>, DbError> {
    let mut spans = Vec::new();
    for (level, l) in lineage.iter().enumerate() {
        let (start, as_of) = if level == 0 {
            let start: Option<i64> = c.prepare_cached(CONTEXT_START_SQL)?.query_row([&l.session], |r| r.get(0)).optional()?;
            (start, None)
        } else {
            let bound = l.end.unwrap_or(u64::MAX).min(cut.unwrap_or(u64::MAX));
            let start: Option<i64> = c.prepare_cached(CONTEXT_BASE_START_SQL)?.query_row(params![l.session, sql_ordinal(bound)], |r| r.get(0)).optional()?;
            (start, Some(bound))
        };
        spans.push(Span { level, from: start.map_or(0, |s| s as u64), as_of });
        if start.is_some() {
            break;
        }
    }
    spans.reverse();
    Ok(spans)
}

fn sql_ordinal(o: u64) -> i64 {
    o.min(i64::MAX as u64) as i64
}

/// `(ordinal, idx, ver, iid, file_no, frame_offset, frame_len)`.
type RawRow = (i64, i64, i64, String, u32, i64, i64);

fn raw(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawRow> {
    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
}

/// Up to `want` rows of one span from `from`, each at its newest version as of `as_of` (none: live), and whether the span may hold more.
fn fetch_span(tx: &Connection, session: &str, as_of: Option<u64>, from: (u64, u32), want: usize) -> Result<(Vec<RawRow>, bool), DbError> {
    let Some(as_of) = as_of else {
        let rows: Vec<RawRow> =
            tx.prepare_cached(CONTEXT_LIVE_SQL)?.query_map(params![session, from.0 as i64, from.1, want as i64], raw)?.collect::<Result<_, _>>()?;
        let more = rows.len() == want;
        return Ok((rows, more));
    };
    let fetched: Vec<RawRow> = tx
        .prepare_cached(CONTEXT_BASE_SQL)?
        .query_map(params![session, from.0 as i64, from.1, sql_ordinal(as_of), want as i64], raw)?
        .collect::<Result<_, _>>()?;
    let more = fetched.len() == want;
    let mut latest: Vec<RawRow> = Vec::new();
    for v in fetched {
        match latest.last_mut() {
            Some(last) if (last.0, last.1) == (v.0, v.1) => *last = v,
            _ => latest.push(v),
        }
    }
    if more && let Some(last) = latest.last_mut() {
        *last = tx.prepare_cached(CONTEXT_BASE_ROW_SQL)?.query_row(params![session, last.0, last.1, sql_ordinal(as_of)], raw)?;
    }
    Ok((latest, more))
}

/// Step 1's index part: the rows of one page and the next cursor, in one read snapshot.
pub(crate) fn rows_on(
    c: &Connection,
    lineage: &[LineageLevel],
    cut: Option<u64>,
    cursor: Option<ContextCursor>,
    limit: usize,
) -> Result<(Vec<ContextRow>, Option<ContextCursor>), DbError> {
    let own = crate::sqlite::read_snapshot(c)?;
    let tx: &Connection = own.as_deref().unwrap_or(c);
    let rev: i64 = tx.prepare_cached("SELECT history_rev FROM sessions WHERE id = ?1")?.query_row([&lineage[0].session], |r| r.get(0)).optional()?.unwrap_or(0);
    let spans = plan(tx, lineage, cut)?;
    let first = &spans[0];
    let start = (first.level, first.from);
    let mut cur = match cursor {
        Some(c) if c.history_rev != rev as u64 || c.start != start => return Err(DbError::CursorStale),
        Some(c) => c,
        None => ContextCursor { history_rev: rev as u64, start, span: 0, from: (first.from, 0) },
    };
    let limit = limit.max(1);
    let mut out: Vec<ContextRow> = Vec::new();
    let mut bytes = 0u64;
    let mut seen: std::collections::HashSet<(usize, i64)> = std::collections::HashSet::new();
    'spans: while cur.span < spans.len() && out.len() < limit {
        let span = &spans[cur.span];
        let session = &lineage[span.level].session;
        let want = limit - out.len();
        let (rows, more) = fetch_span(tx, session, span.as_of, cur.from, want)?;
        for (ordinal, idx, ver, iid, file_no, offset, len) in rows {
            let key = (span.level, ver);
            let cost = if seen.contains(&key) { 0 } else { len as u64 };
            if !out.is_empty() && bytes + cost > PAGE_MAX_BYTES {
                break 'spans;
            }
            bytes += cost;
            seen.insert(key);
            out.push(ContextRow {
                session: session.clone(),
                ordinal: ordinal as u64,
                idx: idx as u32,
                iid,
                body: FramePos { ordinal: ver as u64, file_no, offset: offset as u64 },
                frame_len: len as u64,
            });
            cur.from = (ordinal as u64, idx as u32 + 1);
        }
        if !more {
            // The span is exhausted: the next starts at its floor.
            cur.span += 1;
            if let Some(next) = spans.get(cur.span) {
                cur.from = (next.from, 0);
            }
        }
    }
    let next = (cur.span < spans.len()).then_some(cur);
    Ok((out, next))
}

/// Step 1's frame part: each distinct frame of `rows` read and checked.
pub(crate) fn read_frames(
    lane: &InLane<InteractiveIo>,
    sessions: &Path,
    rows: Vec<ContextRow>,
    next: Option<ContextCursor>,
) -> Result<ContextPage, ContextError> {
    let mut frames = HashMap::new();
    let mut reader = FrameReader::default();
    for row in &rows {
        if let Entry::Vacant(entry) = frames.entry((row.session.clone(), row.body.ordinal)) {
            let frame = reader.checked(lane, &sessions.join(&row.session), row.body, row.frame_len).map_err(|error| match error {
                ReadError::Io(gone) if gone.source.kind() == std::io::ErrorKind::NotFound => {
                    ContextError::Mismatch { iid: row.iid.clone(), pos: row.body, reason: gone.to_string() }
                }
                error => error.into(),
            })?;
            entry.insert(frame);
        }
    }
    Ok(ContextPage { rows, frames, next })
}

/// A page after step 2: the bodies, some waiting for their out-of-line bytes.
#[derive(Debug)]
pub struct DecodedContext {
    messages: Vec<(String, FramePos, Pending)>,
    pub next: Option<ContextCursor>,
}

#[derive(Clone, Debug)]
enum Pending {
    Body(Value),
    /// An out-of-line item or amend body.
    Blob(BodyBlob),
    /// Entry `idx` of an out-of-line replacement.
    Entry(BodyBlob, u32),
}

impl DecodedContext {
    /// Whether step 3 is needed.
    pub fn needs_blobs(&self) -> bool {
        self.messages.iter().any(|(_, _, p)| !matches!(p, Pending::Body(_)))
    }

    fn blobs(&self) -> impl Iterator<Item = (&str, FramePos, &BodyBlob)> {
        self.messages.iter().filter_map(|(iid, pos, p)| match p {
            Pending::Body(_) => None,
            Pending::Blob(b) | Pending::Entry(b, _) => Some((iid.as_str(), *pos, b)),
        })
    }

    fn ordered_replacement(&self) -> bool {
        let mut entries = self.messages.iter().filter_map(|(_, pos, pending)| match pending {
            Pending::Entry(blob, idx) => Some((pos, blob, *idx)),
            _ => None,
        });
        let Some((pos, blob, mut last)) = entries.next() else { return true };
        entries.all(|(at, source, idx)| {
            let follows = at == pos && source == blob && idx > last;
            last = idx;
            follows
        })
    }
}

/// The out-of-line bodies of a decoded page, by digest.
#[derive(Debug, Default)]
pub struct ContextBlobs(HashMap<String, Vec<u8>>);

struct ReplacementRows {
    rows: Vec<ReplacementEntry>,
    emitted: HashMap<u32, usize>,
}

impl ReplacementRows {
    fn new(rows: Vec<ReplacementEntry>) -> Self {
        Self { rows, emitted: HashMap::new() }
    }

    fn take(&mut self, idx: u32, iid: &str, at: usize, duplicate: impl FnOnce(usize) -> Value) -> Option<Value> {
        let row = self.rows.get_mut(idx as usize).filter(|row| row.iid == iid)?;
        Some(match self.emitted.entry(idx) {
            Entry::Vacant(first) => {
                first.insert(at);
                row.body.take()
            }
            Entry::Occupied(first) => duplicate(*first.get()),
        })
    }
}

enum FrameSource {
    Single(usize),
    Inline(ReplacementRows),
    Blob(BodyBlob),
}

/// Step 2 (interactive CPU): parses the page's records and takes each row's body.
pub fn decode_context(lane: &InLane<CpuInteractive>, mut page: ContextPage) -> Result<DecodedContext, ContextError> {
    let mut sources = HashMap::new();
    let mut messages: Vec<(String, FramePos, Pending)> = Vec::with_capacity(page.rows.len());
    for row in page.rows {
        let mismatch = |reason: &str| ContextError::Mismatch { iid: row.iid.clone(), pos: row.body, reason: reason.to_owned() };
        let wrong_record = || mismatch("not the row's item, amend or compaction");
        let source = match sources.entry((row.session, row.body.ordinal)) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let frame = page.frames.remove(entry.key()).ok_or_else(wrong_record)?;
                let record = parse_frame_payload(lane, row.body, frame.payload())?;
                match record {
                    Record::Compacted(r) => entry.insert(match r.replacement {
                        Slot::Inline(entries) => FrameSource::Inline(ReplacementRows::new(entries)),
                        Slot::Blob(b) => FrameSource::Blob(b),
                    }),
                    single => {
                        let body = match single {
                            Record::Item(r) if r.iid.as_str() == row.iid => r.body,
                            Record::Amend(r) if r.iid.as_str() == row.iid => r.body,
                            _ => return Err(wrong_record()),
                        };
                        entry.insert(FrameSource::Single(messages.len()));
                        messages.push((row.iid, row.body, slot(body)));
                        continue;
                    }
                }
            }
        };
        let pending = match source {
            FrameSource::Single(at) => {
                let (iid, _, body) = &messages[*at];
                if iid != &row.iid {
                    return Err(wrong_record());
                }
                body.clone()
            }
            FrameSource::Inline(entries) => {
                let body = entries
                    .take(row.idx, &row.iid, messages.len(), |at| match &messages[at].2 {
                        Pending::Body(body) => body.clone(),
                        _ => unreachable!("inline replacement emitted an inline body"),
                    })
                    .ok_or_else(|| mismatch("no such replacement entry"))?;
                Pending::Body(body)
            }
            FrameSource::Blob(b) => Pending::Entry(b.clone(), row.idx),
        };
        messages.push((row.iid, row.body, pending));
    }
    Ok(DecodedContext { messages, next: page.next })
}

fn slot(s: Slot<Value>) -> Pending {
    match s {
        Slot::Inline(v) => Pending::Body(v),
        Slot::Blob(b) => Pending::Blob(b),
    }
}

/// Step 3 (interactive I/O): the out-of-line bodies of `page`, each read once and verified.
pub fn read_context_blobs(lane: &InLane<InteractiveIo>, blobs: &BlobStore, page: &DecodedContext) -> Result<ContextBlobs, ContextError> {
    let mut out = ContextBlobs::default();
    for (iid, pos, b) in page.blobs() {
        let digest = &b.descriptor().digest;
        if !out.0.contains_key(digest.as_str()) {
            let bytes = blobs.read(lane, digest).map_err(|error| match error {
                BlobError::Missing { .. } | BlobError::Corrupt { .. } => ContextError::Mismatch { iid: iid.to_owned(), pos, reason: error.to_string() },
                error => error.into(),
            })?;
            out.0.insert(digest.as_str().to_owned(), bytes);
        }
    }
    Ok(out)
}

/// Step 4 (interactive CPU): the page's messages, in context order.
pub fn finish_context(lane: &InLane<CpuInteractive>, page: DecodedContext, blobs: ContextBlobs) -> Result<Vec<ContextMessage>, ContextError> {
    ContextReplay::default().finish(lane, page, blobs)
}

/// One logical read only. A cursor restart discards the decoded suffix; every page still verifies its own blobs.
#[derive(Default)]
pub struct ContextReplay {
    replacement: Option<Replacement>,
    #[cfg(test)]
    pub(crate) replacement_decodes: usize,
}

struct Replacement {
    pos: FramePos,
    blob: BodyBlob,
    next: usize,
    entries: std::vec::IntoIter<ReplacementEntry>,
}

impl ContextReplay {
    pub fn finish(&mut self, _lane: &InLane<CpuInteractive>, page: DecodedContext, blobs: ContextBlobs) -> Result<Vec<ContextMessage>, ContextError> {
        let ordered = page.ordered_replacement();
        let mut suffix = self.replacement.take().filter(|_| ordered);
        let mut entries: HashMap<String, ReplacementRows> = HashMap::new();
        let mut out: Vec<ContextMessage> = Vec::with_capacity(page.messages.len());
        for (iid, pos, pending) in page.messages {
            let bad = |reason: String| ContextError::Mismatch { iid: iid.clone(), pos, reason };
            let bytes = |b: &BodyBlob| {
                let d = b.descriptor().digest.as_str();
                blobs.0.get(d).ok_or_else(|| bad(format!("blob {d} not read")))
            };
            let body = match pending {
                Pending::Body(v) => v,
                Pending::Blob(b) => serde_json::from_slice(bytes(&b)?).map_err(|e| bad(e.to_string()))?,
                Pending::Entry(b, idx) if ordered => {
                    let verified = bytes(&b)?;
                    let idx = idx as usize;
                    if suffix.as_ref().is_none_or(|r| r.pos != pos || r.blob != b || idx < r.next) {
                        let parsed: Vec<ReplacementEntry> = serde_json::from_slice(verified).map_err(|e| bad(e.to_string()))?;
                        #[cfg(test)]
                        {
                            self.replacement_decodes += 1;
                        }
                        suffix = Some(Replacement { pos, blob: b, next: 0, entries: parsed.into_iter() });
                    }
                    let r = suffix.as_mut().expect("verified replacement");
                    let entry = r.entries.nth(idx - r.next).filter(|e| e.iid == iid).ok_or_else(|| bad("no such replacement entry".into()))?;
                    r.next = idx + 1;
                    entry.body
                }
                Pending::Entry(b, idx) => {
                    let rows = match entries.entry(b.descriptor().digest.as_str().to_owned()) {
                        Entry::Occupied(entry) => entry.into_mut(),
                        Entry::Vacant(entry) => {
                            let parsed = serde_json::from_slice(bytes(&b)?).map_err(|e| bad(e.to_string()))?;
                            entry.insert(ReplacementRows::new(parsed))
                        }
                    };
                    rows.take(idx, &iid, out.len(), |at| out[at].body.clone()).ok_or_else(|| bad("no such replacement entry".into()))?
                }
            };
            out.push(ContextMessage { iid, body });
        }
        if let Some(next) = page.next {
            self.replacement = suffix.filter(|r| next.from.0 == r.pos.ordinal && !r.entries.as_slice().is_empty());
        }
        Ok(out)
    }
}
