//! What the page is shown of a measurement: the items, largest first, by their ids, and the sums of each kind.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use mixdog_app_protocol::v2::storage::StorageItem;
use mixdog_app_protocol::v2::storage::StorageKind;
use mixdog_app_protocol::v2::storage::StorageKindUsage;
use serde::Deserialize;
use serde::Serialize;
use serde::Serializer;
use serde::ser::SerializeMap;
use sha2::Digest;

use super::keepers::Found;
use super::sizes::Measured;
use super::sizes::Sizes;

/// Every kind, in the order the summary tells them.
pub const KINDS: [StorageKind; 7] = [
    StorageKind::Worktrees,
    StorageKind::Temporary,
    StorageKind::Conversations,
    StorageKind::AgentWork,
    StorageKind::Media,
    StorageKind::Attachments,
    StorageKind::Other,
];

/// The hex digits of an id that tell what the item was like, and those that tell which it is.
pub const STAMP_DIGITS: usize = 12;
const SUBJECT_DIGITS: usize = 16;

/// The id of an item: its keeper, what it was like when it was listed, and which it is. Short: 5000 of them fit one frame.
pub fn id_of(tag: &str, stamp: &str, subject: &str) -> String {
    format!("{tag}{}{}", hash_of(stamp, STAMP_DIGITS), hash_of(subject, SUBJECT_DIGITS))
}

pub fn hash_of(text: &str, digits: usize) -> String {
    sha2::Sha256::digest(text.as_bytes())[..digits / 2].iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The parts of [`id_of`].
pub fn parsed(id: &str) -> Option<(&str, &str, &str)> {
    let (tag, hashes) = id.split_at_checked(1)?;
    let (stamp, subject) = hashes.split_at_checked(STAMP_DIGITS)?;
    (subject.len() == SUBJECT_DIGITS).then_some((tag, stamp, subject))
}

/// Which item `id` is of, however it was: one that changed since it was listed is still known by it.
pub fn which(id: &str) -> Option<String> {
    parsed(id).map(|(tag, _, subject)| format!("{tag}{subject}"))
}

/// The last measurement, structurally shared per kind so progress updates never deep-clone unchanged keepers.
#[derive(Clone, Default)]
pub struct Measurement {
    pub version: u32,
    pub at: Option<i64>,
    pub found: BTreeMap<StorageKind, Arc<Vec<Found>>>,
    pub sizes: BTreeMap<StorageKind, Arc<Sizes>>,
}

struct FlatSizes<'a>(&'a BTreeMap<StorageKind, Arc<Sizes>>);

impl Serialize for FlatSizes<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        for bucket in self.0.values() {
            for (path, leaf) in bucket.raw_iter() {
                map.serialize_entry(path, leaf)?;
            }
        }
        map.end()
    }
}

impl Serialize for Measurement {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Stored<'a> {
            version: u32,
            at: Option<i64>,
            found: &'a BTreeMap<StorageKind, Arc<Vec<Found>>>,
            sizes: FlatSizes<'a>,
        }
        Stored { version: self.version, at: self.at, found: &self.found, sizes: FlatSizes(&self.sizes) }.serialize(serializer)
    }
}

impl Measurement {
    /// Parses the persisted flat `measured.json` format and partitions `sizes` into per-kind `Arc<Sizes>` buckets.
    pub fn from_json_slice(bytes: &[u8], places: &Places) -> Option<Self> {
        #[derive(Deserialize)]
        struct Stored {
            version: u32,
            at: Option<i64>,
            found: BTreeMap<StorageKind, Arc<Vec<Found>>>,
            sizes: Sizes,
        }
        let stored: Stored = serde_json::from_slice(bytes).ok()?;
        let mut outside: HashMap<PathBuf, StorageKind> = HashMap::new();
        for (&kind, list) in &stored.found {
            for found in list.iter() {
                for path in &found.paths {
                    if !path.starts_with(&places.data) {
                        outside.insert(path.clone(), kind);
                    }
                }
            }
        }
        let mut buckets: BTreeMap<StorageKind, Sizes> = BTreeMap::new();
        for (path, leaf) in stored.sizes.into_raw() {
            let kind = places.kind_of(&path).or_else(|| path.ancestors().find_map(|at| outside.get(at).copied())).unwrap_or(StorageKind::Other);
            buckets.entry(kind).or_default().insert_raw(path, leaf);
        }
        let sizes = buckets.into_iter().map(|(kind, bucket)| (kind, Arc::new(bucket))).collect();
        Some(Self { version: stored.version, at: stored.at, found: stored.found, sizes })
    }

    pub fn set_found(&mut self, kind: StorageKind, found: Vec<Found>) {
        self.found.insert(kind, Arc::new(found));
    }

    pub fn remove_found(&mut self, kind: StorageKind, subject: &str) -> bool {
        let Some(entry) = self.found.get_mut(&kind) else { return false };
        if !entry.iter().any(|found| found.subject == subject) {
            return false;
        }
        Arc::make_mut(entry).retain(|found| found.subject != subject);
        true
    }

    pub fn keep_only_sizes(&mut self, kind: StorageKind, of: impl Fn(&Path) -> bool, leaves: &HashSet<&Path>) -> bool {
        let Some(entry) = self.sizes.get_mut(&kind) else { return false };
        if !entry.would_drop(&of, leaves) {
            return false;
        }
        Arc::make_mut(entry).keep_only(of, leaves);
        true
    }

    pub fn put_sizes(&mut self, places: &Places, fallback: StorageKind, measured: Vec<Measured>) -> u64 {
        let mut by_kind: BTreeMap<StorageKind, Vec<Measured>> = BTreeMap::new();
        for one in measured {
            let kind = places.kind_of(one.path());
            if kind.is_none() {
                for (&other, bucket) in &mut self.sizes {
                    if other != fallback && bucket.contains(one.path()) {
                        Arc::make_mut(bucket).remove_raw(one.path());
                    }
                }
            }
            by_kind.entry(kind.unwrap_or(fallback)).or_default().push(one);
        }
        let mut less = 0;
        for (kind, batch) in by_kind {
            let bucket = self.sizes.entry(kind).or_default();
            less += Arc::make_mut(bucket).put(batch);
        }
        less
    }

    pub fn lessen_size(&mut self, places: &Places, path: &Path, bytes: u64) -> bool {
        let kind = places.kind_of(path).unwrap_or(StorageKind::Other);
        let Some(bucket) = self.sizes.get_mut(&kind) else { return false };
        if !bucket.contains(path) {
            return false;
        }
        Arc::make_mut(bucket).lessen(path, bytes);
        true
    }

    pub fn known_size(&self, places: &Places, fallback: StorageKind, path: &Path) -> Option<((u64, u64), u64)> {
        let kind = places.kind_of(path).unwrap_or(fallback);
        self.sizes.get(&kind).and_then(|bucket| bucket.known(path))
    }

    pub fn sizes_below(&self, places: &Places, fallback: StorageKind, path: &Path) -> Vec<PathBuf> {
        let kind = places.kind_of(path).unwrap_or(fallback);
        self.sizes.get(&kind).map(|bucket| bucket.below(path).map(|(at, _)| at.clone()).collect()).unwrap_or_default()
    }

    pub fn has_sizes_below(&self, places: &Places, fallback: StorageKind, path: &Path) -> bool {
        let kind = places.kind_of(path).unwrap_or(fallback);
        self.sizes.get(&kind).is_some_and(|bucket| bucket.below(path).next().is_some())
    }
}

#[derive(Default)]
pub struct View {
    /// How often what is known had changed when it was made.
    pub of: u64,
    /// Largest first, each with what its keeper finds it by.
    pub items: Vec<(StorageItem, String)>,
    /// Where in `items` each is, by which it is ([`which`]).
    pub by: HashMap<String, usize>,
    pub kinds: Vec<StorageKindUsage>,
    /// The kinds some of which could not be read: their sums are lower bounds.
    pub partial: BTreeSet<StorageKind>,
    pub total: u64,
    pub safe_bytes: u64,
    pub safe_count: u32,
}

/// Where the kinds are in the data folder.
pub struct Places {
    pub data: PathBuf,
    /// In the order of the keepers.
    pub kinds: Vec<StorageKind>,
    pub roots: HashMap<&'static str, StorageKind>,
}

impl Places {
    pub fn kind_of(&self, path: &Path) -> Option<StorageKind> {
        let below = path.strip_prefix(&self.data).ok()?;
        let first = below.components().next()?.as_os_str().to_str();
        Some(first.and_then(|name| self.roots.get(name)).copied().unwrap_or(StorageKind::Other))
    }

    /// Whether the files at `path` have one name each: those the app writes and shares with nobody.
    pub fn is_single(&self, path: &Path) -> bool {
        let single = [StorageKind::Conversations, StorageKind::Media, StorageKind::Attachments, StorageKind::AgentWork];
        self.kind_of(path).is_some_and(|kind| single.contains(&kind))
    }

    pub fn view(&self, measured: &Measurement, pending: &BTreeSet<StorageKind>, of: u64) -> View {
        let mut view = View { of, ..View::default() };
        let mut outside: HashMap<&Path, StorageKind> = HashMap::new();
        for kind in &self.kinds {
            for found in measured.found.get(kind).into_iter().flat_map(|list| list.iter()) {
                mixdog_rt::job_progress();
                let (mut bytes, mut known, mut partial) = (found.beside, found.whole, false);
                for path in &found.paths {
                    let bucket = self.kind_of(path).unwrap_or(*kind);
                    if let Some(sizes) = measured.sizes.get(&bucket) {
                        let mut sizes_below = sizes.below(path).peekable();
                        let is_measured = sizes_below.peek().is_some();
                        known &= is_measured;
                        partial |= !is_measured && sizes.is_open(path);
                        for (_, size) in sizes_below {
                            bytes += size.own;
                            partial |= size.partial;
                        }
                    } else {
                        known = false;
                    }
                    if !path.starts_with(&self.data) {
                        outside.insert(path, *kind);
                    }
                }
                let item = StorageItem {
                    id: found.id.clone(),
                    subject: which(&found.id).unwrap_or_default(),
                    kind: *kind,
                    name: found.name.clone(),
                    detail: found.detail.clone(),
                    bytes,
                    measuring: partial || (!known && pending.contains(kind)),
                    safe: found.safe && found.in_use.is_none(),
                    in_use: found.in_use,
                };
                view.items.push((item, found.subject.clone()));
            }
        }
        view.items.sort_by(|(a, _), (b, _)| b.bytes.cmp(&a.bytes).then_with(|| a.id.cmp(&b.id)));
        view.by = view.items.iter().enumerate().map(|(at, (item, _))| (item.subject.clone(), at)).collect();
        let mut totals: BTreeMap<StorageKind, u64> = BTreeMap::new();
        let mut shared = Vec::new();
        for (path, size) in measured.sizes.values().flat_map(|bucket| bucket.iter()) {
            let kind = self.kind_of(path).or_else(|| path.ancestors().find_map(|at| outside.get(at).copied())).unwrap_or(StorageKind::Other);
            *totals.entry(kind).or_default() += size.own;
            if !size.linked.is_empty() {
                shared.push((path, kind, &size.linked));
            }
            if size.partial {
                view.partial.insert(kind);
            }
        }
        // A file with several names counts at the first path of all kinds together.
        shared.sort_unstable_by_key(|(path, ..)| *path);
        let mut counted = HashSet::new();
        for (_, kind, linked) in shared {
            let bytes: u64 = linked.iter().filter(|(volume, number, _)| counted.insert((*volume, *number))).map(|(.., bytes)| bytes).sum();
            *totals.entry(kind).or_default() += bytes;
        }
        view.total = totals.values().sum();
        view.kinds = KINDS
            .into_iter()
            .map(|kind| StorageKindUsage {
                kind,
                bytes: totals.get(&kind).copied().unwrap_or_default(),
                measuring: pending.contains(&kind) || view.partial.contains(&kind),
                cleanable: view.items.iter().any(|(item, _)| item.kind == kind && item.in_use.is_none()),
            })
            .collect();
        for (item, _) in view.items.iter().filter(|(item, _)| item.safe) {
            view.safe_bytes += item.bytes;
            view.safe_count += 1;
        }
        view
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::sizes::Size;
    use crate::storage::sizes::make_measured;

    fn places(data: PathBuf) -> Places {
        Places {
            data,
            kinds: KINDS.to_vec(),
            roots: HashMap::from([
                ("sessions", StorageKind::Conversations),
                ("blobs", StorageKind::Conversations),
                ("media", StorageKind::Media),
                ("scratch", StorageKind::Temporary),
                ("worktrees-v1", StorageKind::Worktrees),
            ]),
        }
    }

    /// Progress updates on one keeper never deep-clone unchanged keepers' `Found` lists or `Sizes` buckets, and flat JSON
    /// round-trips identically for both in-data and outside-data paths.
    #[test]
    fn measurement_snapshot_shares_unchanged_keepers_and_round_trips_flat_json() {
        let data = PathBuf::from("/tmp/mixdog-data");
        let places = places(data.clone());
        let outside_wt = PathBuf::from("/tmp/external-worktree/wt1");
        let mut measured = Measurement { version: 1, ..Measurement::default() };

        let mut conv = Found::new("sess_1", "100");
        conv.id = id_of("c", "100", "sess_1");
        conv.paths = vec![data.join("sessions/sess_1")];
        measured.set_found(StorageKind::Conversations, vec![conv]);

        let mut wt = Found::new("wt1", "s");
        wt.id = id_of("w", "s", "wt1");
        wt.paths = vec![outside_wt.clone()];
        measured.set_found(StorageKind::Worktrees, vec![wt]);

        measured.put_sizes(
            &places,
            StorageKind::Conversations,
            vec![make_measured(data.join("sessions/sess_1"), Size { own: 4096, linked: Vec::new(), partial: false }, (1, 0), 10)],
        );
        measured.put_sizes(
            &places,
            StorageKind::Worktrees,
            vec![make_measured(outside_wt.clone(), Size { own: 8192, linked: Vec::new(), partial: false }, (2, 0), 10)],
        );

        // Simulate `redraw()` holding a snapshot clone while `measure_all` updates Media sizes and `at`.
        let snapshot = measured.clone();
        measured.put_sizes(
            &places,
            StorageKind::Media,
            vec![make_measured(data.join("media/pic.png"), Size { own: 16_384, linked: Vec::new(), partial: false }, (3, 16_384), 20)],
        );
        measured.at = Some(1234);

        assert!(Arc::ptr_eq(&snapshot.found[&StorageKind::Conversations], &measured.found[&StorageKind::Conversations]));
        assert!(Arc::ptr_eq(&snapshot.found[&StorageKind::Worktrees], &measured.found[&StorageKind::Worktrees]));
        assert!(Arc::ptr_eq(&snapshot.sizes[&StorageKind::Conversations], &measured.sizes[&StorageKind::Conversations]));
        assert!(Arc::ptr_eq(&snapshot.sizes[&StorageKind::Worktrees], &measured.sizes[&StorageKind::Worktrees]));

        // A no-op `keep_only_sizes` must not trigger copy-on-write on the shared bucket.
        let keep_path = data.join("sessions/sess_1");
        let kept = HashSet::from([keep_path.as_path()]);
        assert!(!measured.keep_only_sizes(StorageKind::Conversations, |p| places.kind_of(p) == Some(StorageKind::Conversations), &kept));
        assert!(Arc::ptr_eq(&snapshot.sizes[&StorageKind::Conversations], &measured.sizes[&StorageKind::Conversations]));

        // Serializes as flat `sizes` map (VERSION=1 schema) and deserializes back with identical `View`.
        let raw = serde_json::to_vec(&measured).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(json["sizes"].as_object().unwrap().len(), 3);
        let reloaded = Measurement::from_json_slice(&raw, &places).unwrap();
        let before_view = places.view(&measured, &BTreeSet::new(), 1);
        let after_view = places.view(&reloaded, &BTreeSet::new(), 1);
        assert_eq!(before_view.total, after_view.total);
        assert_eq!(before_view.total, 4096 + 8192 + 16_384);
        assert_eq!(before_view.items.len(), after_view.items.len());
    }

    /// A file with names in several kinds counts at the first path of all, not at the first kind.
    #[test]
    fn a_file_shared_across_kinds_counts_at_the_first_path_of_all() {
        let data = PathBuf::from("/tmp/mixdog-data");
        let places = places(data.clone());
        let mut measured = Measurement { version: 1, ..Measurement::default() };
        let shared = |own| Size { own, linked: vec![(7, 42, 5_000)], partial: false };
        // The order of the kinds is the other way round than that of the paths.
        for (kind, path, own) in [(StorageKind::Worktrees, "worktrees-v1/repo/a", 100), (StorageKind::Temporary, "scratch/s", 10)] {
            measured.put_sizes(&places, kind, vec![make_measured(data.join(path), shared(own), (1, 0), 10)]);
        }
        assert!(StorageKind::Worktrees < StorageKind::Temporary);
        let view = places.view(&measured, &BTreeSet::new(), 1);
        let bytes = |kind| view.kinds.iter().find(|usage| usage.kind == kind).unwrap().bytes;
        assert_eq!((bytes(StorageKind::Temporary), bytes(StorageKind::Worktrees), view.total), (5_010, 100, 5_110));
    }
}
