//! Which history rows a page shows as taken out of the model context (1.4.5 `archived`).
//!
//! One mechanism: the compactions that apply to a row are those of the reader's lineage
//! that came after it (the thread's own and its bases', and every compaction of a fork
//! applies to the rows the fork inherits), and each decides by its event
//! (`compaction_view`): `drop_mode` 0 takes every row before it that its replacement did
//! not keep, 1 none, 2 by the ids of `compaction_dropped`, run through `ArchivedRows` over
//! the row's facets. A row is archived when every part it stands for was taken out by some
//! compaction.
#![allow(clippy::disallowed_types, reason = "mixdog-store::archive_index reads the sqlite projection")]

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, params};

use crate::compaction_view::{ArchiveRow, ArchivedRows, DropMode, Dropped, Identities};
use crate::message_facets::Facets;
use crate::sqlite::{LineageLevel, clamp_i64};

/// What the compactions took out of one row.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Verdict {
    /// Every part of the row left the context.
    pub archived: bool,
    /// Its text row left (it has one).
    pub text: bool,
    /// The calls of the row that left.
    pub calls: Vec<String>,
}

/// Every replacement entry of the page's `iids` from the compaction at `?3` on.
pub(crate) const BATCH_KEPT_ENTRY_SQL: &str = "SELECT m.ordinal, m.iid
     FROM message_rows m INDEXED BY message_rows_iid
     WHERE m.session = ?1
       AND m.iid IN (SELECT value FROM json_each(?2))
       AND m.ordinal >= ?3
       AND m.ver = m.ordinal";

/// Batched `compaction_dropped` lookup for one session and kind (`0` message id, `1` call id).
pub(crate) const BATCH_DROPPED_SQL: &str = "SELECT id, ordinal FROM compaction_dropped
     WHERE session = ?1 AND kind = ?2 AND id IN (SELECT value FROM json_each(?3))";

/// The ordinal bound of rows of lineage level `i` for a reader with `cut`.
pub(crate) fn level_bound(lineage: &[LineageLevel], cut: Option<u64>, i: usize) -> i64 {
    if i > 0 { lineage[i].end.into_iter().chain(cut).min().map_or(i64::MAX, clamp_i64) } else { i64::MAX }
}

/// Where the divider of the compaction at `ordinal` of lineage level `home` sits: at the
/// compaction's own record, `(level, ordinal)`.
pub(crate) fn divider_place(home: usize, ordinal: u64) -> (usize, u64) {
    (home, ordinal)
}

/// Greater means later, including a child whose ordinal is lower than an inherited row's.
type Position = (Reverse<usize>, u64);

#[derive(Default)]
struct Level {
    above: Option<i64>,
    all: Vec<u64>,
    ids: HashSet<u64>,
    newest_ids: Option<u64>,
}

#[derive(Default)]
struct Drops {
    everything: HashMap<String, Position>,
    messages: HashMap<String, Position>,
    calls: HashMap<String, Position>,
}

#[derive(Clone, Copy)]
struct Later<'a> {
    drops: &'a Drops,
    row: Position,
}

impl Identities for Later<'_> {
    fn has_message(&self, id: &str) -> bool {
        self.drops.messages.get(id).is_some_and(|&at| at > self.row)
    }

    fn has_call(&self, id: &str) -> bool {
        self.drops.calls.get(id).is_some_and(|&at| at > self.row)
    }
}

impl Drops {
    fn verdict(&self, row: Position, iid: &str, facets: &Facets) -> Verdict {
        let parts = facets.rows(iid);
        let everything = self.everything.get(iid).is_some_and(|&at| at > row);
        // Each facet is a single identity, never an aggregate requiring simultaneous hits.
        let archived = |part: &ArchiveRow| everything || ArchivedRows::new(Dropped::Ids(Later { drops: self, row })).archived(part);
        let text = parts.text.as_ref().is_some_and(archived);
        let calls: Vec<String> = facets.calls.iter().zip(&parts.calls).filter(|(_, part)| archived(part)).map(|(id, _)| id.clone()).collect();
        let archived = (parts.text.is_none() || text) && calls.len() == parts.calls.len();
        Verdict { archived, text, calls }
    }
}

/// Each successful probe spends a distinct kept entry; the first miss decides every occurrence of this iid.
fn newest_miss(all: &[u64], mut kept: impl FnMut(u64) -> bool) -> Option<u64> {
    all.iter().copied().find(|&ordinal| !kept(ordinal))
}

pub(crate) struct Compactions<'a> {
    c: &'a Connection,
    lineage: &'a [LineageLevel],
    cut: Option<u64>,
    levels: Vec<Level>,
}

impl<'a> Compactions<'a> {
    pub fn new(c: &'a Connection, lineage: &'a [LineageLevel], cut: Option<u64>) -> Compactions<'a> {
        Compactions { c, lineage, cut, levels: (0..lineage.len()).map(|_| Level::default()).collect() }
    }

    fn prefetch(&mut self, j: usize, above: i64) -> rusqlite::Result<()> {
        let loaded = &mut self.levels[j];
        if loaded.above.is_some_and(|from| above >= from) {
            return Ok(());
        }
        let level = &self.lineage[j];
        let asof = level.end.map_or(i64::MAX, clamp_i64);
        let bound = level_bound(self.lineage, self.cut, j);
        let upto = loaded.above.map_or(bound, |from| bound.min(from.saturating_add(1)));
        let mut stmt = self.c.prepare_cached(
            "SELECT ordinal, drop_mode FROM compactions WHERE session = ?1 AND ordinal > ?3 AND ordinal < ?4 AND drop_mode <> 1
             AND (superseded_rev IS NULL OR superseded_rev >= ?2) ORDER BY ordinal DESC",
        )?;
        let rows = stmt.query_map(params![level.session, asof, above, upto], |r| {
            Ok((r.get::<_, i64>(0)? as u64, DropMode::from_db(r.get(1)?).unwrap_or(DropMode::All)))
        })?;
        for pair in rows {
            let (ordinal, mode) = pair?;
            match mode {
                DropMode::All => loaded.all.push(ordinal),
                DropMode::Ids => {
                    loaded.newest_ids.get_or_insert(ordinal);
                    loaded.ids.insert(ordinal);
                }
                DropMode::Nothing => {}
            }
        }
        loaded.above = Some(above);
        Ok(())
    }

    pub fn verdict(&mut self, level: usize, ordinal: u64, iid: &str, facets: &Facets) -> rusqlite::Result<Verdict> {
        Ok(self.verdicts_batch(level, &[(ordinal, iid, facets)])?.pop().expect("one row"))
    }

    pub fn verdicts_batch(&mut self, level: usize, rows: &[(u64, &str, &Facets)]) -> rusqlite::Result<Vec<Verdict>> {
        let Some(first) = rows.iter().map(|(ord, _, _)| *ord).min() else { return Ok(Vec::new()) };
        let mut drops = Drops::default();
        for j in 0..=level {
            self.prefetch(j, if j == level { clamp_i64(first) } else { -1 })?;
            let all = &self.levels[j].all;
            let all = if j == level { &all[..all.partition_point(|&ord| ord > first)] } else { all.as_slice() };
            let Some(&oldest) = all.last() else { continue };
            let iids: HashSet<&str> = rows
                .iter()
                .filter(|&&(ord, iid, _)| (j < level || ord < all[0]) && !drops.everything.contains_key(iid))
                .map(|&(_, iid, _)| iid)
                .collect();
            if iids.is_empty() {
                continue;
            }
            let json = serde_json::to_string(&iids).expect("strings serialize");
            let mut stmt = self.c.prepare_cached(BATCH_KEPT_ENTRY_SQL)?;
            let mut found = stmt.query(params![self.lineage[j].session, json, clamp_i64(oldest)])?;
            let mut kept: HashMap<String, HashSet<u64>> = HashMap::new();
            while let Some(r) = found.next()? {
                kept.entry(r.get(1)?).or_default().insert(r.get::<_, i64>(0)? as u64);
            }
            for iid in iids {
                let copies = kept.get(iid);
                if let Some(ord) = newest_miss(all, |ord| copies.is_some_and(|set| set.contains(&ord))) {
                    drops.everything.insert(iid.to_owned(), (Reverse(j), ord));
                }
            }
        }
        for j in 0..=level {
            let Some(newest) = self.levels[j].newest_ids else { continue };
            let mut messages = HashSet::new();
            let mut calls = HashSet::new();
            for &(ord, iid, facets) in rows {
                if (j == level && ord >= newest) || drops.everything.get(iid).is_some_and(|&at| at > (Reverse(level), ord)) {
                    continue;
                }
                messages.insert(facets.id_of(iid));
                calls.extend(facets.calls.iter().map(String::as_str));
            }
            self.batch_dropped(j, 0, &messages, &mut drops.messages)?;
            self.batch_dropped(j, 1, &calls, &mut drops.calls)?;
        }
        Ok(rows.iter().map(|&(ord, iid, facets)| drops.verdict((Reverse(level), ord), iid, facets)).collect())
    }

    fn batch_dropped(&self, j: usize, kind: i64, ids: &HashSet<&str>, hits: &mut HashMap<String, Position>) -> rusqlite::Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let json = serde_json::to_string(ids).expect("strings serialize");
        let mut stmt = self.c.prepare_cached(BATCH_DROPPED_SQL)?;
        let mut found = stmt.query(params![self.lineage[j].session, kind, json])?;
        while let Some(r) = found.next()? {
            let ord = r.get::<_, i64>(1)? as u64;
            if self.levels[j].ids.contains(&ord) {
                let at = (Reverse(j), ord);
                let latest = hits.entry(r.get(0)?).or_insert(at);
                *latest = (*latest).max(at);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_miss_stops_at_the_first_compaction_that_did_not_keep_the_row() {
        let all: Vec<u64> = (1..=5_000).rev().collect();
        let mut probes = 0;
        for i in 0..5_000 {
            let miss = newest_miss(&all, |o| {
                probes += 1;
                o == 5_000 && i % 2 == 0
            });
            assert_eq!(miss, Some(if i % 2 == 0 { 4_999 } else { 5_000 }));
        }
        assert_eq!(probes, 7_500);
        assert_eq!(newest_miss(&all, |_| true), None);
    }

    #[test]
    fn identity_cuts_combine_across_forks_and_only_apply_strictly_after_a_row() {
        let facets = Facets { role: "assistant".into(), text: true, calls: vec!["a".into(), "b".into(), "a".into()], message_id: Some("m".into()) };
        let drops = Drops {
            everything: HashMap::from([("iid".into(), (Reverse(1), 3))]),
            messages: HashMap::from([("m".into(), (Reverse(1), 5))]),
            calls: HashMap::from([("a".into(), (Reverse(0), 1)), ("b".into(), (Reverse(1), 4))]),
        };
        let at = |ord| drops.verdict((Reverse(1), ord), "iid", &facets);
        assert_eq!(at(3), Verdict { archived: true, text: true, calls: vec!["a".into(), "b".into(), "a".into()] });
        assert_eq!(at(4), Verdict { archived: false, text: true, calls: vec!["a".into(), "a".into()] });
        assert_eq!(at(5), Verdict { archived: false, text: false, calls: vec!["a".into(), "a".into()] });
        assert_eq!(drops.verdict((Reverse(0), 1), "iid", &facets), Verdict::default());
    }
}
