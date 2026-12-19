//! The durable registry of managed worktrees: `<dataDir>/worktrees-v1/registry.json`, one record
//! per worktree keyed by its slug. Writes are atomic (temp file, then rename) and keep the
//! replaced version as `registry.json.bak`. A damaged registry never blocks worktree work: its
//! bytes are kept aside as `registry.json.corrupt-<ts>`, the last good copy is restored when
//! there is one, and otherwise the registry starts empty (worktree folders on disk are never
//! touched by that). One process owns the data dir, so the file needs no cross-process lock.
//!
//! Everything here is blocking file I/O: call it on the maintenance lane.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "every blocking std::fs call in this module is the body of a lane job")]

use indexmap::IndexMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Deserialize;
use serde::Serialize;
use serde_json::Map;
use serde_json::Value;

use crate::error::ScmFailure;

pub const STORE_DIR: &str = "worktrees-v1";
const VERSION: u64 = 1;

/// One registry entry. Fields the engine does not interpret are kept and written back.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecord {
    pub id: String,
    pub repo_common_dir: String,
    pub project_path: String,
    pub path: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub base_commit: Option<String>,
    pub created_at: i64,
    #[serde(default)]
    pub owner_session_id: Option<String>,
    /// `creating`, `ready`, `deleting` or `recovery`.
    pub state: String,
    #[serde(default)]
    pub merge_target: Option<String>,
    #[serde(default)]
    pub shared_session_ids: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
struct Document {
    version: u64,
    entries: IndexMap<String, WorktreeRecord>,
}

pub struct Registry {
    path: PathBuf,
    io_lock: &'static Mutex<()>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str) -> WorktreeRecord {
        WorktreeRecord {
            id: id.into(),
            repo_common_dir: "/r/.git".into(),
            project_path: "/r".into(),
            path: format!("/w/{id}"),
            branch: Some(id.into()),
            base_commit: None,
            created_at: 1,
            owner_session_id: None,
            state: "ready".into(),
            merge_target: None,
            shared_session_ids: Vec::new(),
            extra: Map::new(),
        }
    }

    #[test]
    fn concurrent_repository_updates_preserve_every_surviving_record() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::new(dir.path());
        let start = std::sync::Barrier::new(16);
        std::thread::scope(|scope| {
            for i in 0..16 {
                let start = &start;
                let registry = &registry;
                scope.spawn(move || {
                    let id = format!("repo-{i}");
                    let mut item = record(&id);
                    item.repo_common_dir = format!("/{id}/.git");
                    start.wait();
                    assert!(registry.insert(item.clone()).unwrap());
                    item.created_at = 2;
                    registry.put(item.clone()).unwrap();
                    assert_eq!(registry.get(&id).unwrap(), Some(item));
                    if i % 2 == 0 {
                        registry.delete(&id).unwrap();
                    }
                });
            }
        });
        let entries = registry.read().unwrap();
        assert_eq!(entries.len(), 8);
        for i in (1..16).step_by(2) {
            assert_eq!(entries[&format!("repo-{i}")].created_at, 2);
        }
        for entry in std::fs::read_dir(dir.path().join(STORE_DIR)).unwrap() {
            let name = entry.unwrap().file_name();
            assert!(name == "registry.json" || name == "registry.json.bak", "{name:?}");
        }
    }

    #[test]
    fn rename_failure_leaves_no_registry_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::new(dir.path());
        std::fs::create_dir_all(&registry.path).unwrap();
        assert!(registry.write(&IndexMap::new()).is_err());
        assert_eq!(std::fs::read_dir(dir.path().join(STORE_DIR)).unwrap().count(), 1);
    }

    #[test]
    fn records_round_trip_with_unknown_fields_and_survive_damage() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::new(dir.path());
        let mut first = record("one");
        first.extra.insert("projectSubdir".into(), Value::String("pkg".into()));
        registry.put(first.clone()).unwrap();
        registry.put(record("abc")).unwrap();
        assert_eq!(registry.get("one").unwrap(), Some(first));
        assert_eq!(registry.read().unwrap().keys().map(String::as_str).collect::<Vec<_>>(), ["one", "abc"]);
        assert!(!registry.insert(record("abc")).unwrap());
        // A truncated file is set aside and the last good copy restored.
        std::fs::write(dir.path().join(STORE_DIR).join("registry.json"), b"{\"version\":1,\"entr").unwrap();
        let restored = registry.read().unwrap();
        assert_eq!(restored.len(), 1, "the backup holds the state before the last write");
        registry.delete("one").unwrap();
        assert!(registry.get("one").unwrap().is_none());
    }

    /// A branch a phone sent cut inside an emoji is stored as a lone surrogate escape: the registry reads it as U+FFFD, reads every
    /// other record whole, and the next write keeps both.
    #[test]
    fn a_registry_holding_half_an_emoji_is_read_whole_and_kept_by_the_next_write() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(STORE_DIR)).unwrap();
        let file = dir.path().join(STORE_DIR).join("registry.json");
        let text = r#"{"version":1,"entries":{"cut":{"id":"cut","repoCommonDir":"/r/.git","projectPath":"/r","path":"/w/cut","branch":"fix-\ud83d","createdAt":1,"state":"ready"}}}"#;
        std::fs::write(&file, text).unwrap();
        let registry = Registry::new(dir.path());
        let read = registry.read().unwrap();
        assert_eq!(read["cut"].branch.as_deref(), Some("fix-\u{fffd}"));
        assert!(registry.insert(record("second")).unwrap());
        let written = Registry::parse(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(written.entries.keys().collect::<Vec<_>>(), ["cut", "second"]);
        assert_eq!(written.entries["cut"].branch.as_deref(), Some("fix-\u{fffd}"));
    }
}

impl Registry {
    pub fn new(data_dir: &Path) -> Self {
        // Activity probes open another Registry on the same file, and even a read can restore its backup.
        static IO_LOCK: Mutex<()> = Mutex::new(());
        Self { path: data_dir.join(STORE_DIR).join("registry.json"), io_lock: &IO_LOCK }
    }

    fn parse(bytes: &[u8]) -> Option<Document> {
        // A branch a phone sent cut inside an emoji is stored by Node with half of it: U+FFFD here.
        serde_json::from_slice::<Document>(&mixdog_js::json_well_formed(bytes)).ok()
    }

    fn backup(&self) -> PathBuf {
        self.path.with_extension("json.bak")
    }

    /// Every record in the order they were added, as Node's object keeps them (the lists show
    /// that order); a damaged registry is set aside and the last good copy restored.
    pub fn read(&self) -> Result<IndexMap<String, WorktreeRecord>, ScmFailure> {
        let _guard = self.io_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.read_locked()
    }

    fn read_locked(&self) -> Result<IndexMap<String, WorktreeRecord>, ScmFailure> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(IndexMap::new()),
            Err(error) => return Err(error.into()),
        };
        if let Some(doc) = Self::parse(&bytes) {
            return Ok(doc.entries);
        }
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let aside = self.path.with_extension(format!("json.corrupt-{stamp}"));
        std::fs::rename(&self.path, aside)?;
        match std::fs::read(self.backup()).ok().and_then(|bytes| Self::parse(&bytes)) {
            Some(doc) => {
                self.write(&doc.entries)?;
                Ok(doc.entries)
            }
            None => Ok(IndexMap::new()),
        }
    }

    fn write(&self, entries: &IndexMap<String, WorktreeRecord>) -> Result<(), ScmFailure> {
        use std::io::Write;
        static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = self.path.parent().ok_or_else(|| ScmFailure::invalid("dataDir", "a directory"))?;
        std::fs::create_dir_all(dir)?;
        let doc = Document { version: VERSION, entries: entries.clone() };
        let bytes = serde_json::to_vec_pretty(&doc).map_err(|error| ScmFailure::git(error.to_string()))?;
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let temp = self.path.with_extension(format!("json.tmp-{}-{seq}", std::process::id()));
        let mut file = std::fs::File::create_new(&temp)?;
        let written = file.write_all(&bytes).and_then(|()| file.sync_all());
        drop(file);
        let result = written.and_then(|()| {
            if self.path.exists() {
                let _ = std::fs::copy(&self.path, self.backup());
            }
            std::fs::rename(&temp, &self.path)
        });
        if let Err(error) = result {
            let _ = std::fs::remove_file(&temp);
            return Err(error.into());
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<Option<WorktreeRecord>, ScmFailure> {
        Ok(self.read()?.shift_remove(id))
    }

    pub fn put(&self, record: WorktreeRecord) -> Result<(), ScmFailure> {
        let _guard = self.io_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut entries = self.read_locked()?;
        entries.insert(record.id.clone(), record);
        self.write(&entries)
    }

    /// Inserts a new record; `false` when the id is already taken.
    pub fn insert(&self, record: WorktreeRecord) -> Result<bool, ScmFailure> {
        let _guard = self.io_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut entries = self.read_locked()?;
        if entries.contains_key(&record.id) {
            return Ok(false);
        }
        entries.insert(record.id.clone(), record);
        self.write(&entries)?;
        Ok(true)
    }

    pub fn delete(&self, id: &str) -> Result<(), ScmFailure> {
        let _guard = self.io_lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut entries = self.read_locked()?;
        if entries.shift_remove(id).is_some() {
            self.write(&entries)?;
        }
        Ok(())
    }
}
