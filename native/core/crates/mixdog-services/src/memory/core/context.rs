//! The user-curated core-memory block a new session's prompt carries
//! (`loadCoreMemoryContext` of `session-runtime/cwd-plugins/core-memory-context.mjs`): the
//! snapshot file's common entries, then the working project's, then the session's own agent's,
//! one `- ` line each, within a byte budget; what does not fit is named. The prompt path reads
//! the file only: it never starts or waits for Postgres, embedding or IPC.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use mixdog_js::{is_js_space, js_to_lowercase, js_trim, js_words};
use mixdog_rt::DurabilityIo;

use crate::memory::core::snapshot::{self, Snapshot, SnapshotEntry};
use crate::memory::project::resolve_project_scope;

/// The block's budget in UTF-8 bytes (`CORE_MEMORY_MAX_BYTES`).
const MAX_BYTES: usize = 32 * 1024;
/// Ends an entry of which only the beginning fits.
const CUT_MARK: &str = " ...";

/// `formatCoreMemoryLines`: trimmed, whitespace-collapsed lines without blanks or case-insensitive
/// repeats, each as `- text`, joined by newlines. Over the budget the first entry that does not fit is cut back to a word and
/// the ones after it are left out; a last line names them all, and they are returned.
fn core_memory_block<'a>(entries: &[&'a SnapshotEntry]) -> (String, Vec<&'a SnapshotEntry>) {
    let mut seen = HashSet::new();
    let mut lines = Vec::new();
    for entry in entries {
        let text = js_words(js_trim(&entry.summary)).collect::<Vec<_>>().join(" ");
        if text.is_empty() || !seen.insert(js_to_lowercase(&text)) {
            continue;
        }
        lines.push((*entry, format!("- {text}")));
    }
    let mut room = MAX_BYTES;
    loop {
        let (text, whole) = within(&lines, room);
        let missing: Vec<&SnapshotEntry> = lines[whole..].iter().map(|(entry, _)| *entry).collect();
        if missing.is_empty() {
            return (text, missing);
        }
        let note = format!("\n- {} Read them with the memory tool (op=list) when they may matter.", left_out_note(&missing));
        // The line that names them takes its room from the entries.
        if text.is_empty() || text.len() + note.len() <= MAX_BYTES {
            return (text + &note, missing);
        }
        room = MAX_BYTES.saturating_sub(note.len());
    }
}

/// The entries from the first on that fit `room` bytes and the beginning of the next one, with how many are whole.
fn within(lines: &[(&SnapshotEntry, String)], room: usize) -> (String, usize) {
    let mut text = String::new();
    for (index, (_, line)) in lines.iter().enumerate() {
        let start = text.len() + usize::from(index > 0);
        if start + line.len() > room {
            let left = room.saturating_sub(start + CUT_MARK.len());
            // A byte cut can split a multi-byte character; the lossy decode turns it into U+FFFD, which is dropped again.
            let cut = String::from_utf8_lossy(&line.as_bytes()[..left.min(line.len())]).into_owned();
            let head = without_last_word(cut.trim_end_matches('\u{FFFD}'));
            if head.len() > "- ".len() {
                text = format!("{text}{}{head}{CUT_MARK}", if index > 0 { "\n" } else { "" });
            }
            return (text, index);
        }
        if index > 0 {
            text.push('\n');
        }
        text.push_str(line);
    }
    (text, lines.len())
}

/// `head.replace(/\s+\S*$/, '')`: the last whitespace run and what follows it, when nothing
/// after the run is whitespace; unchanged when there is no whitespace.
fn without_last_word(head: &str) -> &str {
    let Some((last, _)) = head.char_indices().rev().find(|(_, c)| is_js_space(*c)) else {
        return head;
    };
    let start = head[..last].trim_end_matches(is_js_space).len();
    &head[..start]
}

/// Which `entries` conversations do not carry in full, by the addresses `op=list` shows (`project=alpha id=3-7,9; agent=mixy id=1`).
fn left_out_note(entries: &[&SnapshotEntry]) -> String {
    let pools = entries.chunk_by(|a, b| (&a.project_id, &a.agent_id) == (&b.project_id, &b.agent_id)).map(|pool| {
        let ids: Vec<String> = pool
            .chunk_by(|a, b| a.id + 1 == b.id)
            .map(|run| if run.len() == 1 { run[0].id.to_string() } else { format!("{}-{}", run[0].id, run[run.len() - 1].id) })
            .collect();
        format!("{} id={}", pool[0].pool().label(), ids.join(","))
    });
    let named = pools.collect::<Vec<_>>().join("; ");
    format!("Standing memory is over its {} KB limit. Conversations do not carry these in full: {named}.", MAX_BYTES / 1024)
}

/// The entries a session of `project_id` and `agent_id` does not carry in full.
pub(crate) fn left_out<'a>(snapshot: &'a Snapshot, project_id: Option<&str>, agent_id: &str) -> Vec<&'a SnapshotEntry> {
    core_memory_block(&snapshot::session_payload(snapshot, project_id, agent_id).user_entries).1
}

/// [`left_out`] in words, `None` when the session carries every entry.
pub(crate) fn left_out_text(snapshot: &Snapshot, project_id: Option<&str>, agent_id: &str) -> Option<String> {
    let missing = left_out(snapshot, project_id, agent_id);
    (!missing.is_empty()).then(|| left_out_note(&missing))
}

/// Reads the block for one session. `data_dir` is the directory holding `core-memory.json`
/// (Node: `MIXDOG_DATA_DIR`, else the plugin data directory, else the standalone one).
#[derive(Clone)]
pub struct CoreMemoryContext {
    lane: DurabilityIo,
    data_dir: PathBuf,
    opted_out: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl CoreMemoryContext {
    /// `opted_out` reads the live prompt-injection gate; it does not modify the snapshot.
    pub fn new(lane: DurabilityIo, data_dir: PathBuf, opted_out: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self { lane, data_dir, opted_out }
    }

    /// `loadCoreMemoryContext()` for the session working in `cwd` as agent `agent_id` (empty for
    /// none). Empty when opted out, when there is no usable snapshot, and on any read failure.
    pub async fn load(&self, cwd: &str, agent_id: &str) -> String {
        self.load_in(Some(cwd), None, agent_id).await
    }

    /// [`Self::load`] for the project `project_id` named outright, not found from a folder.
    pub async fn load_project(&self, project_id: &str, agent_id: &str) -> String {
        self.load_in(None, Some(project_id), agent_id).await
    }

    async fn load_in(&self, cwd: Option<&str>, project_id: Option<&str>, agent_id: &str) -> String {
        if (self.opted_out)() {
            boot_profile("core-memory:skipped", None);
            return String::new();
        }
        let started = std::time::Instant::now();
        let text = self.read(cwd, project_id, agent_id).await;
        // `finally { bootProfile('core-memory:done', { ms }) }` (`core-memory-context.mjs:68`).
        boot_profile("core-memory:done", Some(started.elapsed().as_secs_f64() * 1000.0));
        text
    }

    async fn read(&self, cwd: Option<&str>, project_id: Option<&str>, agent_id: &str) -> String {
        let Some(snapshot) = snapshot::read(self.lane, &self.data_dir).await else {
            boot_profile("core-memory:file-missing", None);
            return String::new();
        };
        let project_id = match project_id {
            Some(project_id) => Some(project_id.to_owned()),
            None => match resolve_project_scope(self.lane, cwd, None).await {
                Ok(project_id) => project_id,
                Err(_) => return String::new(),
            },
        };
        core_memory_block(&snapshot::session_payload(&snapshot, project_id.as_deref(), agent_id).user_entries).0
    }
}

/// `bootProfile(event, detail)`: a debug trace, as the daemon's other boot-profile points (`prewarm_world.rs`).
fn boot_profile(event: &'static str, ms: Option<f64>) {
    match ms {
        Some(ms) => tracing::debug!(event, ms = format!("{ms:.1}"), "boot profile"),
        None => tracing::debug!(event, "boot profile"),
    }
    #[cfg(test)]
    BOOT_PROFILE.with(|seen| {
        if let Some(seen) = seen.borrow_mut().as_mut() {
            seen.push((event, ms));
        }
    });
}

#[cfg(test)]
thread_local! {
    /// The boot-profile calls of this thread, while a test collects them.
    pub(crate) static BOOT_PROFILE: std::cell::RefCell<Option<Vec<(&'static str, Option<f64>)>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
#[path = "context_tests.rs"]
mod tests;
