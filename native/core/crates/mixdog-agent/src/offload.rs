//! Tool-result budgets: a result too large for the transcript is stored as an
//! artifact and replaced by a pointer and a head/tail preview; the text parts
//! of one batch share a per-message budget; inline images are re-encoded and
//! imported into the attachment store before they reach the transcript.
//!
//! Thresholds and previews use UTF-16 code units. The final Antigravity
//! transport check uses UTF-8 bytes, including ACP result records.

use async_trait::async_trait;
use mixdog_core_api::domain::harness_knobs::HarnessKnobs;
use mixdog_core_api::domain::provider::BinarySource;
use mixdog_core_api::domain::provider::Content;
use mixdog_core_api::domain::provider::ContentPart;
use mixdog_core_api::domain::provider::ImageSource;
use mixdog_core_api::domain::provider::ToolCall;

use crate::message::AgentMessage;
use crate::result_kind::ResultKind;
use crate::result_kind::classify_result_kind;

pub const OFFLOAD_PREFIX: &str = "[tool output offloaded:";
pub const DEFAULT_THRESHOLD: usize = mixdog_tools::fs::RESULT_INLINE_MAX;
const GREP_THRESHOLD: usize = mixdog_tools::fs::GREP_INLINE_MAX;
const SHELL_SESSION_THRESHOLD: usize = 30_000;
pub const MESSAGE_MAX: usize = 200_000;
pub const MIN_PART: usize = 2_000;
const PREVIEW: usize = 512;
const GIT_PREVIEW: usize = 8_000;

/// The offload thresholds a conversation runs with; `Default` is the shipped ones. A pinned harness preset's
/// `offload.*` knobs ([`Self::from_knobs`]) replace them for that conversation.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct OffloadLimits {
    /// Characters a result of a tool with no limit of its own may keep inline.
    pub default_chars: usize,
    /// The same for `grep`; the inline limit of `grep` itself is this number ([`mixdog_core_api::domain::harness_knobs::ToolKnobs::grep_chars`]).
    pub grep_chars: usize,
    /// The same for `bash_session` and `terminal`.
    pub shell_chars: usize,
    /// The width of the head-only preview of an offload that carries no line view (`None`: the 512-unit one).
    pub preview_chars: Option<usize>,
}

impl Default for OffloadLimits {
    fn default() -> Self {
        Self { default_chars: DEFAULT_THRESHOLD, grep_chars: GREP_THRESHOLD, shell_chars: SHELL_SESSION_THRESHOLD, preview_chars: None }
    }
}

impl OffloadLimits {
    /// The limits a conversation's frozen knobs give; a knob that is absent or zero keeps the shipped one.
    pub fn from_knobs(knobs: &HarnessKnobs) -> Self {
        let positive = |knob: Option<u64>| knob.filter(|n| *n > 0).map(|n| usize::try_from(n).unwrap_or(usize::MAX));
        let shipped = Self::default();
        Self {
            default_chars: positive(knobs.offload_default_chars).unwrap_or(shipped.default_chars),
            grep_chars: positive(knobs.offload_grep_chars).unwrap_or(shipped.grep_chars),
            shell_chars: positive(knobs.offload_shell_chars).unwrap_or(shipped.shell_chars),
            preview_chars: positive(knobs.offload_preview_chars),
        }
    }
}

/// A stored artifact: content-addressed, verified, owner-only.
#[derive(Clone)]
pub struct Artifact {
    /// The path as shown to the model by an offload pointer (Node `normalizeOutputPath`).
    pub display_path: String,
    /// The path as the OS writes it (Node `artifact.path`): what a compaction's recovery notes and
    /// an execution dump's references name.
    pub path: String,
    /// Line count of the stored text.
    pub lines: usize,
    /// Lowercase hex SHA-256 of the stored text; the file is named by it.
    pub sha256: String,
}

#[async_trait]
pub trait ArtifactStore: Send + Sync {
    /// Persists `content` for the session; `None` when it did not land and
    /// verify (the complete text then stays inline). Cancel-safe.
    async fn persist(&self, content: &str) -> Option<Artifact>;

    /// The artifact persist would produce (path, line count, sha256),
    /// computed without creating a directory or a file: a compaction preview
    /// must not archive a transcript it will keep. None when the content
    /// has no artifact identity.
    async fn preview(&self, content: &str) -> Option<Artifact>;

    /// Whether `preview` and `persist` always derive `path` and `display_path` uniformly from the
    /// SHA-256 of `content` alone, independent of content length or value.
    fn is_uniform_content_addressed(&self) -> bool {
        false
    }
}

/// How an inline image leaves the batch.
pub enum ImageOutcome {
    /// Re-encoded; `note` is the text that supersedes the original's size
    /// metadata, placed before the image.
    Compacted {
        data: String,
        mime: String,
        note: Option<String>,
    },
    /// Imported into the attachment store: the history holds the reference. The store records the picture's verdict, a
    /// refusal included, so the image is never replaced by text; a send that cannot carry it names it.
    Stored {
        reference: String,
        mime: String,
        note: Option<String>,
    },
    Keep,
}

#[async_trait]
pub trait ImageCompactor: Send + Sync {
    async fn compact(&self, data: &str, mime: &str) -> ImageOutcome;

    /// An image a tool left in the blob store (`reference`: its sha256 digest), imported for its verdict: the attachment
    /// reference and the picture type; `None` leaves the part as it is.
    async fn import_blob(&self, reference: &str) -> Option<(String, String)> {
        let _ = reference;
        None
    }
}

/// Where a tool-result image enters the attachment store (the one importer every ingress shares).
#[async_trait]
pub trait ImageIntake: Send + Sync {
    /// The attachment reference of the stored image, whatever its verdict; `None` when the store could not take it now
    /// (the image then stays as it is, never lost).
    async fn store(&self, base64: &str, name: &str) -> Option<String>;

    /// The same for a picture already in the blob store: its reference and the picture type (`image/*` for a refused one,
    /// whose type was never established).
    async fn store_blob(&self, reference: &str, name: &str) -> Option<(String, String)>;
}

/// Read-like tools bound themselves; shell and task already cap and name their full log on disk.
fn self_bounded(lower: &str) -> bool {
    matches!(lower, "read" | "head" | "tail" | "diff" | "skill" | "skill_view" | "skills_list" | "shell" | "task")
}

pub fn aggregate_excluded(tool: &str) -> bool {
    self_bounded(&tool.to_lowercase())
}

pub fn u16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub(crate) fn is_offloaded(text: &str) -> bool {
    text.starts_with(OFFLOAD_PREFIX)
}

fn js_round(x: f64) -> usize {
    (x + 0.5).floor() as usize
}

/// Head and tail of `text` within `max` units, cut on line boundaries when one
/// is near; `(preview, truncated)`.
fn build_preview(text: &str, max: usize) -> (String, bool) {
    preview_around(text, max, (max as f64 * 0.6).floor() as usize)
}

/// Like [`build_preview`] for a `max` wider than [`PREVIEW`], but nearly all of it head: the tail stays within the
/// bound the line view tags rely on (`PREVIEW_TAIL`).
fn build_head_preview(text: &str, max: usize) -> (String, bool) {
    preview_around(text, max, max.saturating_sub(mixdog_tools::fs::PREVIEW_TAIL))
}

fn prefix_utf16_bytes(text: &str, mut left: usize) -> usize {
    let mut bytes = 0;
    for ch in text.chars() {
        if ch.len_utf16() > left {
            break;
        }
        left -= ch.len_utf16();
        bytes += ch.len_utf8();
    }
    bytes
}

fn suffix_utf16_bytes(text: &str, mut left: usize) -> usize {
    let mut bytes = 0;
    for ch in text.chars().rev() {
        if ch.len_utf16() > left {
            break;
        }
        left -= ch.len_utf16();
        bytes += ch.len_utf8();
    }
    bytes
}

fn preview_around(text: &str, max: usize, head_budget: usize) -> (String, bool) {
    let len = u16_len(text);
    if len <= max {
        return (text.to_owned(), false);
    }
    let tail_budget = max - head_budget;
    let mut head = &text[..prefix_utf16_bytes(text, head_budget)];
    if let Some(cut) = head.rfind('\n')
        && u16_len(&head[..cut]) > (head_budget as f64 * 0.6).floor() as usize
    {
        head = &head[..cut];
    }
    let mut tail = &text[text.len() - suffix_utf16_bytes(text, tail_budget)..];
    if let Some(cut) = tail.find('\n')
        && u16_len(&tail[..cut]) < (tail_budget as f64 * 0.4).floor() as usize
    {
        tail = &tail[cut + 1..];
    }
    let omitted_kb = js_round((len - u16_len(head) - u16_len(tail)) as f64 / 1024.0).max(1);
    (format!("{head}\n... [preview middle omitted — {omitted_kb} KB] ...\n{tail}"), true)
}

const TRUNCATED_SUFFIX: &str = "\n[preview truncated; full output preserved at the artifact path above]";
const OMITTED_START: &str = "\n... [preview middle omitted — ";
const OMITTED_END: &str = "] ...\n";

/// What a text's pointer is made of: its preview, then the note for a cut one.
fn pointer_text(tool: &str, artifact: &Artifact, text: &str, git: bool, (preview, truncated): (String, bool)) -> String {
    let size_kb = js_round(u16_len(text) as f64 / 1024.0).max(1);
    let path = &artifact.display_path;
    let header = format!("{OFFLOAD_PREFIX} {tool} → {path} ({size_kb} KB, {} lines)]", artifact.lines);
    let suffix = if !truncated {
        String::new()
    } else if git {
        // The git tool already worded how to get less or more (`raise output_limit … or narrow the command`); a second
        // instruction here contradicted it and sent agents to re-read the stored file piecemeal.
        format!("\n[preview of {GIT_PREVIEW} chars; full output: {path}]")
    } else {
        TRUNCATED_SUFFIX.to_owned()
    };
    format!("{header}\n\n{preview}{suffix}")
}

/// Results that carry a line view tag (`[path#TAG]`), which the 512-unit preview's head and tail bounds protect.
fn carries_view(tool: &str) -> bool {
    matches!(tool.to_lowercase().as_str(), "read" | "edit" | "grep" | "code_graph")
}

/// One text body replaced by its pointer and preview; unchanged when it did
/// not persist (persistence is the reduction's commit point).
pub async fn offload_text(store: &dyn ArtifactStore, tool: &str, text: &str, limits: &OffloadLimits) -> Option<String> {
    Some(offload_text_pair(store, tool, text, limits).await?.0)
}

async fn offload_text_pair(store: &dyn ArtifactStore, tool: &str, text: &str, limits: &OffloadLimits) -> Option<(String, Option<String>)> {
    let artifact = store.persist(text).await?;
    // git offloads were fetched from the preview most of the time, so git
    // keeps a head and tail large enough to answer from directly.
    let git = tool.eq_ignore_ascii_case("git");
    let compact = || pointer_text(tool, &artifact, text, git, build_preview(text, if git { GIT_PREVIEW } else { PREVIEW }));
    // A wider preview (`offload.previewChars`) is for results with no view tag, and only while the pointer it makes is
    // smaller than the text it replaces.
    if !git
        && !carries_view(tool)
        && let Some(width) = limits.preview_chars.filter(|width| *width > PREVIEW)
    {
        let wide = pointer_text(tool, &artifact, text, git, build_head_preview(text, width));
        if u16_len(&wide) < u16_len(text) {
            return Some((wide, Some(compact())));
        }
    }
    Some((compact(), None))
}

/// A pointer whose preview is wider than the shipped one, with that preview narrowed to it; `None` for any other text.
pub fn narrow_wide_pointer(tool: &str, text: &str) -> Option<String> {
    if tool.eq_ignore_ascii_case("git") || carries_view(tool) || !is_offloaded(text) {
        return None;
    }
    let body = text.strip_suffix(TRUNCATED_SUFFIX)?;
    let (header, preview) = body.split_once("\n\n")?;
    let head_budget = (PREVIEW as f64 * 0.6).floor() as usize;
    let (old_head, old_kb, tail) = preview.match_indices(OMITTED_START).find_map(|(pos, _)| {
        let old_head = &preview[..pos];
        let rest = &preview[pos + OMITTED_START.len()..];
        let (omitted_label, tail) = rest.split_once(OMITTED_END)?;
        let old_kb = omitted_label.strip_suffix(" KB").and_then(|s| s.parse::<usize>().ok()).filter(|kb| *kb > 0)?;
        (u16_len(tail) <= mixdog_tools::fs::PREVIEW_TAIL).then_some((old_head, old_kb, tail))
    })?;
    if u16_len(old_head) <= head_budget {
        return None;
    }
    let mut head = &old_head[..prefix_utf16_bytes(old_head, head_budget)];
    if let Some(cut) = head.rfind('\n')
        && u16_len(&head[..cut]) > (head_budget as f64 * 0.6).floor() as usize
    {
        head = &head[..cut];
    }
    let extra_kb = js_round((u16_len(old_head) - u16_len(head)) as f64 / 1024.0);
    let omitted_kb = old_kb.saturating_add(extra_kb).max(1);
    let narrowed = format!("{header}\n\n{head}{OMITTED_START}{omitted_kb} KB{OMITTED_END}{tail}{TRUNCATED_SUFFIX}");
    (u16_len(&narrowed) < u16_len(text)).then_some(narrowed)
}

fn text_len(part: &ContentPart) -> usize {
    match part {
        ContentPart::Text(t, _) => u16_len(t),
        _ => 0,
    }
}

pub(crate) fn inline_len(content: &Content) -> usize {
    match content {
        Content::Text(t) => u16_len(t),
        Content::Parts(parts) => parts.iter().map(text_len).sum(),
    }
}

fn is_offloadable_part(part: &ContentPart) -> bool {
    matches!(part, ContentPart::Text(t, _) if u16_len(t) >= MIN_PART && !is_offloaded(t))
}

/// Characters still available for reduction: a pointer is never re-offloaded
/// and a part below the pointer's own size would grow the transcript.
fn offloadable_len(content: &Content) -> usize {
    match content {
        Content::Text(t) => {
            if is_offloaded(t) {
                0
            } else {
                u16_len(t)
            }
        }
        Content::Parts(parts) => parts.iter().filter(|p| is_offloadable_part(p)).map(text_len).sum(),
    }
}

/// Whether the result's own text reads as an error: the convention is read from
/// the very start of the body, whatever the call's recorded kind says.
pub fn reads_as_error(text: &str) -> bool {
    classify_result_kind(text, "") == ResultKind::Error
}

/// One result of a batch.
pub struct BatchEntry {
    pub tool: String,
    pub content: Content,
}

/// Inline images are validated and re-encoded once, before the result reaches
/// the transcript; stored history is never revisited.
pub async fn compact_images(compactor: &dyn ImageCompactor, content: &Content) -> Content {
    let Content::Parts(parts) = content else { return content.clone() };
    compact_parts(compactor, parts.iter().map(std::borrow::Cow::Borrowed)).await
}

pub(crate) async fn compact_owned_images(compactor: &dyn ImageCompactor, content: Content) -> Content {
    let Content::Parts(parts) = content else {
        return content;
    };
    compact_parts(compactor, parts.into_iter().map(std::borrow::Cow::Owned)).await
}

async fn compact_parts<'a>(compactor: &dyn ImageCompactor, parts: impl ExactSizeIterator<Item = std::borrow::Cow<'a, ContentPart>>) -> Content {
    let mut out = Vec::with_capacity(parts.len());
    for part in parts {
        if let ContentPart::Image(ImageSource::FileId(id)) = part.as_ref()
            && let Some(digest) = id.strip_prefix("sha256:")
            && let Some((reference, mime_type)) = compactor.import_blob(digest).await
        {
            out.push(ContentPart::File { source: BinarySource::AttachmentRef(reference), mime_type, filename: None, text: None });
            continue;
        }
        let ContentPart::Image(ImageSource::Base64 { data, mime_type, .. }) = part.as_ref() else {
            out.push(part.into_owned());
            continue;
        };
        match compactor.compact(data, mime_type).await {
            ImageOutcome::Keep => out.push(part.into_owned()),
            ImageOutcome::Stored { reference, mime, note } => {
                if let Some(note) = note {
                    out.push(ContentPart::Text(note, None));
                }
                out.push(ContentPart::File { source: BinarySource::AttachmentRef(reference), mime_type: mime, filename: None, text: None });
            }
            ImageOutcome::Compacted { data, mime, note } => {
                if let Some(note) = note {
                    out.push(ContentPart::Text(note, None));
                }
                out.push(ContentPart::Image(ImageSource::Base64 { data, mime_type: mime, width: None, height: None }));
            }
        }
    }
    Content::Parts(out)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    struct Store(Mutex<Vec<String>>);
    #[async_trait]
    impl ArtifactStore for Store {
        async fn persist(&self, content: &str) -> Option<Artifact> {
            self.0.lock().unwrap().push(content.to_owned());
            Some(Artifact { display_path: "/art/x.txt".into(), path: "/art/x.txt".into(), lines: content.lines().count(), sha256: "ab".repeat(32) })
        }
        async fn preview(&self, content: &str) -> Option<Artifact> {
            Some(Artifact { display_path: "/art/x.txt".into(), path: "/art/x.txt".into(), lines: content.lines().count(), sha256: "ab".repeat(32) })
        }
    }

    #[test]
    fn previews_never_split_a_surrogate_pair() {
        let text = "😀".repeat(600);
        let (preview, truncated) = build_preview(&text, 512);
        assert!(truncated);
        assert!(!preview.contains('\u{fffd}'));
    }

    /// An edit's line view tag stands where no preview holds it apart from the rows above it, by these two bounds
    /// (`tag_below` in `mixdog-tools`); the preview a view-bearing result gets is always the 512-unit one.
    #[test]
    fn a_preview_keeps_at_least_the_head_and_at_most_the_tail_the_line_view_tags_rely_on() {
        preview_keeps_the_bounds(|text| build_preview(text, PREVIEW));
    }

    /// The wider head-only preview of a non-view offload keeps the same tail bound (and head floor), at any width.
    #[test]
    fn a_head_only_preview_keeps_the_same_bounds() {
        for width in [PREVIEW + 1, 1_024, 8_000] {
            preview_keeps_the_bounds(|text| build_head_preview(text, width));
        }
    }

    fn preview_keeps_the_bounds(preview_of: impl Fn(&str) -> (String, bool)) {
        let (head_min, tail_max) = (mixdog_tools::fs::PREVIEW_HEAD, mixdog_tools::fs::PREVIEW_TAIL);
        for at in 0..600 {
            let text = format!("{}\n{}", "a".repeat(at), "b".repeat(20_000));
            let (preview, truncated) = preview_of(&text);
            let head = &preview[..preview.find("\n... [preview middle omitted").expect("a cut preview")];
            assert!(truncated && u16_len(head) >= head_min, "a break at {at} cut the head to {}", u16_len(head));
            let text = format!("{}\n{}", "b".repeat(20_000), "c".repeat(at));
            let (preview, _) = preview_of(&text);
            let tail = &preview[preview.find("] ...\n").expect("a cut preview") + "] ...\n".len()..];
            assert!(u16_len(tail) <= tail_max, "a break {at} from the end kept a tail of {}", u16_len(tail));
        }
    }
    #[tokio::test]
    async fn a_large_result_becomes_a_pointer_and_a_head_tail_preview() {
        let store = Store(Mutex::new(Vec::new()));
        let text = format!("{}\n{}", "a".repeat(30_000), "z".repeat(30_000));
        let out = offload_result(&store, "grep", &Content::Text(text.clone().into()), false, &OffloadLimits::default()).await;
        let Content::Text(out) = out else { panic!() };
        assert!(out.starts_with("[tool output offloaded: grep → /art/x.txt (59 KB, 2 lines)]\n\n"));
        assert!(out.contains("\n... [preview middle omitted — 58 KB] ...\n"));
        assert!(out.ends_with("\n[preview truncated; full output preserved at the artifact path above]"));
        assert_eq!(store.0.lock().unwrap()[0], text);
        // a preview names the same artifact without writing it
        let preview = store.preview(&text).await.unwrap();
        assert_eq!(preview.sha256.len(), 64);
        assert_eq!(store.0.lock().unwrap().len(), 1);
        // read-like tools and small errors stay inline
        let big = Content::Text("x".repeat(60_000).into());
        assert_eq!(offload_result(&store, "read", &big, false, &OffloadLimits::default()).await, big);
        let error = Content::Text(format!("Error: {}", "e".repeat(30_000)).into());
        assert_eq!(offload_result(&store, "grep", &error, false, &OffloadLimits::default()).await, error);
    }
    #[tokio::test]
    async fn an_offloaded_git_output_gives_no_second_narrowing_instruction() {
        let store = Store(Mutex::new(Vec::new()));
        let text = format!("{}\n{}", "a".repeat(30_000), "z".repeat(30_000));
        let Content::Text(out) = offload_result(&store, "git", &Content::Text(text.into()), false, &OffloadLimits::default()).await else { panic!() };
        assert!(out.ends_with("full output: /art/x.txt]"), "{out}");
        assert!(!out.contains("narrow:") && !out.contains("offset/limit"), "{out}");
    }

    /// An error is the text that reads as one: an `Error:` result stays inline over the
    /// tool's own limit, other text of the same size does not.
    #[tokio::test]
    async fn an_error_stays_inline_by_its_text() {
        let store = Store(Mutex::new(Vec::new()));
        let error = Content::Text(format!("Error: {}", "e".repeat(25_000)).into());
        assert_eq!(offload_result(&store, "grep", &error, false, &OffloadLimits::default()).await, error);
        let dump = Content::Text("e".repeat(25_000).into());
        let out = offload_result(&store, "grep", &dump, false, &OffloadLimits::default()).await;
        assert!(matches!(&out, Content::Text(t) if t.starts_with(OFFLOAD_PREFIX)));
    }

    #[tokio::test]
    async fn cancelling_a_batch_during_persistence_keeps_the_inline_body() {
        struct Pending;
        #[async_trait]
        impl ArtifactStore for Pending {
            async fn persist(&self, _: &str) -> Option<Artifact> {
                std::future::pending().await
            }
            async fn preview(&self, _: &str) -> Option<Artifact> {
                None
            }
        }
        let body = "result".repeat(10_000);
        let mut entries = [BatchEntry { tool: "grep".into(), content: Content::Text(body.clone().into()) }];
        let limits = OffloadLimits::default();
        tokio::select! {
            biased;
            _ = offload_batch(&Pending, &mut entries, &limits) => panic!("persistence is still pending"),
            _ = std::future::ready(()) => {}
        }
        assert_eq!(entries[0].content, Content::Text(body.into()));
    }

    #[tokio::test]
    async fn antigravity_failure_keeps_complete_multibyte_results_and_native_parts() {
        use crate::message::ToolKind;

        struct Unavailable(Mutex<Vec<String>>);
        #[async_trait]
        impl ArtifactStore for Unavailable {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                self.0.lock().unwrap().push(content.into());
                None
            }
            async fn preview(&self, _: &str) -> Option<Artifact> {
                None
            }
        }

        let store = Unavailable(Mutex::new(Vec::new()));
        let calls = ["read", "shell"].map(|name| ToolCall { id: name.into(), name: name.into(), arguments: serde_json::json!({}), native_type: None });
        let first = "한".repeat(24_000);
        let second = "글".repeat(28_000);
        let parts = Content::Parts(vec![
            ContentPart::Text(second.clone(), None),
            ContentPart::Image(ImageSource::Base64 { data: "AAAA".into(), mime_type: "image/png".into(), width: None, height: None }),
        ]);
        let mut staged =
            [Some(AgentMessage::tool_text("read", first.clone(), ToolKind::CacheHit)), Some(AgentMessage::tool_result("shell", parts, ToolKind::Normal))];
        let original = staged.clone();
        let limit = mixdog_ai::providers::antigravity_cli::host::PROMPT_TEXT_LIMIT;
        assert!(fit_antigravity_results(&store, &calls, &calls, &mut staged, limit).await.is_empty());
        assert_eq!(staged, original);
        assert_eq!(*store.0.lock().unwrap(), [second, first]);
    }

    #[tokio::test]
    async fn the_batch_budget_offloads_the_largest_eligible_results_first() {
        let store = Store(Mutex::new(Vec::new()));
        let part = |n: usize| Content::Text("y".repeat(n).into());
        let mut entries = vec![
            BatchEntry { tool: "list".into(), content: part(49_000) },
            BatchEntry { tool: "glob".into(), content: part(49_000) },
            BatchEntry { tool: "find_files".into(), content: part(49_000) },
            BatchEntry { tool: "code_graph".into(), content: part(49_000) },
            BatchEntry { tool: "tree".into(), content: part(49_000) },
        ];
        offload_batch(&store, &mut entries, &OffloadLimits::default()).await;
        // 245k > 200k: one forced offload, the latest of the equal results
        let offloaded: Vec<bool> = entries.iter().map(|e| matches!(&e.content, Content::Text(t) if is_offloaded(t))).collect();
        assert_eq!(offloaded, [false, false, false, false, true]);
    }

    fn freedog() -> OffloadLimits {
        OffloadLimits::from_knobs(&HarnessKnobs {
            offload_default_chars: Some(50_000),
            offload_grep_chars: Some(50_000),
            offload_shell_chars: Some(30_000),
            offload_preview_chars: Some(8_000),
            ..HarnessKnobs::default()
        })
    }

    #[test]
    fn absent_knobs_keep_every_shipped_threshold() {
        let shipped = OffloadLimits::default();
        assert_eq!((shipped.default_chars, shipped.grep_chars, shipped.shell_chars, shipped.preview_chars), (50_000, 20_000, 30_000, None));
        assert_eq!(OffloadLimits::from_knobs(&HarnessKnobs::default()), shipped);
        assert_eq!(OffloadLimits::from_knobs(&HarnessKnobs { offload_grep_chars: Some(0), ..HarnessKnobs::default() }), shipped);
        for (tool, limit) in [
            ("grep", 20_000),
            ("Grep", 20_000),
            ("glob", 50_000),
            ("list", 50_000),
            ("tree", 50_000),
            ("find_files", 50_000),
            ("code_graph", 50_000),
            ("bash_session", 30_000),
            ("terminal", 30_000),
            ("edit", 50_000),
            ("anything_else", 50_000),
            ("read", usize::MAX),
            ("shell", usize::MAX),
            ("task", usize::MAX),
        ] {
            assert_eq!(threshold(tool, &shipped), limit, "{tool}");
        }
    }

    #[test]
    fn each_threshold_knob_moves_only_its_tools() {
        let limits = OffloadLimits::from_knobs(&HarnessKnobs {
            offload_default_chars: Some(60_000),
            offload_grep_chars: Some(50_000),
            offload_shell_chars: Some(40_000),
            ..HarnessKnobs::default()
        });
        assert_eq!(
            ["grep", "glob", "code_graph", "edit", "bash_session", "terminal", "read"].map(|tool| threshold(tool, &limits)),
            [50_000, 60_000, 60_000, 60_000, 40_000, 40_000, usize::MAX]
        );
    }

    #[tokio::test]
    async fn a_grep_result_between_the_old_and_new_limit_stays_inline_only_under_the_knob() {
        let store = Store(Mutex::new(Vec::new()));
        let body = Content::Text("g".repeat(35_000).into());
        let shipped = offload_result(&store, "grep", &body, false, &OffloadLimits::default()).await;
        assert!(matches!(&shipped, Content::Text(t) if is_offloaded(t)));
        assert_eq!(offload_result(&store, "grep", &body, false, &freedog()).await, body);
        let shell = Content::Text("s".repeat(35_000).into());
        assert!(matches!(&offload_result(&store, "terminal", &shell, false, &OffloadLimits::default()).await, Content::Text(t) if is_offloaded(t)));
        let wide = OffloadLimits { shell_chars: 40_000, ..OffloadLimits::default() };
        assert_eq!(offload_result(&store, "terminal", &shell, false, &wide).await, shell);
        let other = Content::Text("o".repeat(55_000).into());
        assert!(matches!(&offload_result(&store, "list", &other, false, &OffloadLimits::default()).await, Content::Text(t) if is_offloaded(t)));
        let wide = OffloadLimits { default_chars: 60_000, ..OffloadLimits::default() };
        assert_eq!(offload_result(&store, "list", &other, false, &wide).await, other);
    }

    #[tokio::test]
    async fn the_preview_knob_widens_only_an_offload_without_a_view() {
        let store = Store(Mutex::new(Vec::new()));
        let text: String = (0..6_000).map(|i| format!("row {i}\n")).collect();
        let content = Content::Text(text.clone().into());
        let shipped = OffloadLimits::default();
        let Content::Text(narrow) = offload_result(&store, "list", &content, false, &shipped).await else { panic!() };
        let Content::Text(wide) = offload_result(&store, "list", &content, false, &freedog()).await else { panic!() };
        assert!(u16_len(&narrow) < 1_000, "{}", u16_len(&narrow));
        assert!((7_000..9_000).contains(&u16_len(&wide)), "{}", u16_len(&wide));
        assert!(wide.starts_with("[tool output offloaded: list → /art/x.txt"));
        let tail = wide.split("] ...\n").nth(1).and_then(|t| t.strip_suffix("\n[preview truncated; full output preserved at the artifact path above]"));
        assert!(tail.is_some_and(|tail| u16_len(tail) <= mixdog_tools::fs::PREVIEW_TAIL), "{wide}");
        for tool in ["grep", "code_graph", "edit"] {
            let (a, b) = (
                offload_result(&store, tool, &Content::Text(text.clone().into()), true, &shipped).await,
                offload_result(&store, tool, &Content::Text(text.clone().into()), true, &freedog()).await,
            );
            assert_eq!(a, b, "{tool}");
        }
        let (a, b) = (offload_result(&store, "git", &content, false, &shipped).await, offload_result(&store, "git", &content, false, &freedog()).await);
        assert_eq!(a, b);
    }

    #[tokio::test]
    async fn a_wide_preview_that_would_not_shrink_the_result_is_not_used() {
        let store = Store(Mutex::new(Vec::new()));
        let short = Content::Text("a".repeat(8_100).into());
        let (a, b) =
            (offload_result(&store, "list", &short, true, &OffloadLimits::default()).await, offload_result(&store, "list", &short, true, &freedog()).await);
        assert_eq!(a, b);
        assert!(matches!(&b, Content::Text(t) if is_offloaded(t) && u16_len(t) < 1_000));
    }

    #[tokio::test]
    async fn expanded_previews_in_a_batch_are_narrowed_to_satisfy_message_max() {
        let store = Store(Mutex::new(Vec::new()));
        let limits = OffloadLimits::from_knobs(&HarnessKnobs {
            offload_default_chars: Some(40_000),
            offload_grep_chars: Some(50_000),
            offload_preview_chars: Some(45_000),
            ..HarnessKnobs::default()
        });
        let text: String = (0..10_000).map(|i| format!("item {i:04}\n")).collect();
        assert!(u16_len(&text) > 50_000);
        let mut entries: Vec<BatchEntry> = (0..5).map(|_| BatchEntry { tool: "list".into(), content: Content::Text(text.clone().into()) }).collect();
        offload_batch(&store, &mut entries, &limits).await;

        let total: usize = entries.iter().map(|e| inline_len(&e.content)).sum();
        assert!(total <= MESSAGE_MAX, "total {total} exceeded MESSAGE_MAX");
        let lengths: Vec<usize> = entries.iter().map(|e| inline_len(&e.content)).collect();
        assert!(lengths[4] < 1_000, "latest entry should be compact: {:?}", lengths);
        assert!(lengths[..4].iter().all(|&len| len > 40_000), "{lengths:?}");
        assert_eq!(store.0.lock().unwrap().len(), 5);
    }

    #[tokio::test]
    async fn pre_offloaded_wide_previews_and_batch_forced_greps_still_shrink_within_budget() {
        let store = Store(Mutex::new(Vec::new()));
        let limits = OffloadLimits::from_knobs(&HarnessKnobs {
            offload_default_chars: Some(40_000),
            offload_grep_chars: Some(50_000),
            offload_preview_chars: Some(45_000),
            ..HarnessKnobs::default()
        });
        let wide_text: String = (0..10_000).map(|i| format!("row {i:04}\n")).collect();
        let pre_wide = offload_result(&store, "list", &Content::Text(wide_text.into()), false, &limits).await;
        assert!(inline_len(&pre_wide) > 40_000);

        let mut pre_only: Vec<BatchEntry> = (0..5).map(|_| BatchEntry { tool: "list".into(), content: pre_wide.clone() }).collect();
        offload_batch(&store, &mut pre_only, &limits).await;
        let pre_total: usize = pre_only.iter().map(|e| inline_len(&e.content)).sum();
        assert!(pre_total <= MESSAGE_MAX, "pre_total {pre_total} exceeded MESSAGE_MAX");
        assert!(inline_len(&pre_only[4].content) < 1_000);

        let grep_body = "g".repeat(48_000);
        let mut entries: Vec<BatchEntry> = (0..4).map(|_| BatchEntry { tool: "list".into(), content: pre_wide.clone() }).collect();
        entries.push(BatchEntry { tool: "grep".into(), content: Content::Text(grep_body.into()) });
        let grep_before = inline_len(&entries[4].content);

        offload_batch(&store, &mut entries, &limits).await;
        let total: usize = entries.iter().map(|e| inline_len(&e.content)).sum();
        assert!(total <= MESSAGE_MAX, "total {total} exceeded MESSAGE_MAX");
        assert_ne!(inline_len(&entries[4].content), grep_before, "batch-forced grep must change inline_len so results_cut fires");
        assert!(matches!(&entries[4].content, Content::Text(t) if is_offloaded(t) && u16_len(t) < 1_000));
    }

    #[test]
    fn narrow_wide_pointer_ignores_embedded_omitted_marker_in_head() {
        let wide_head = format!("{}{}{}", "a".repeat(200), "\n... [preview middle omitted — 9 KB] ...\n", "b".repeat(5_000));
        let wide = format!(
            "[tool output offloaded: list → /art/x.txt (60 KB, 200 lines)]\n\n{wide_head}{OMITTED_START}54 KB{OMITTED_END}END_TAIL\n{TRUNCATED_SUFFIX}"
        );
        let narrowed = narrow_wide_pointer("list", &wide).expect("embedded head marker must not block narrowing");
        assert!(u16_len(&narrowed) < 1_000, "narrowed too large: {}", u16_len(&narrowed));
        assert!(narrowed.contains("END_TAIL\n"), "lost generated tail: {narrowed}");

        let bad_tail = format!(
            "[tool output offloaded: list → /art/x.txt (60 KB, 200 lines)]\n\n{wide_head}{OMITTED_START}54 KB{OMITTED_END}{}{TRUNCATED_SUFFIX}",
            "z".repeat(mixdog_tools::fs::PREVIEW_TAIL + 1)
        );
        assert_eq!(narrow_wide_pointer("list", &bad_tail), None);

        let tail_with_invalid_marker = format!("PRE_TAIL{OMITTED_START}unknown\nEND_TAIL");
        let wide_invalid_tail = format!(
            "[tool output offloaded: list → /art/x.txt (60 KB, 200 lines)]\n\n{wide_head}{OMITTED_START}54 KB{OMITTED_END}{tail_with_invalid_marker}{TRUNCATED_SUFFIX}"
        );
        let narrowed_invalid = narrow_wide_pointer("list", &wide_invalid_tail).expect("invalid tail marker must not block narrowing");
        assert!(narrowed_invalid.contains(&tail_with_invalid_marker), "lost tail with invalid marker: {narrowed_invalid}");

        let tail_with_valid_marker = format!("PRE_TAIL{OMITTED_START}3 KB{OMITTED_END}END_TAIL");
        let wide_valid_tail = format!(
            "[tool output offloaded: list → /art/x.txt (60 KB, 200 lines)]\n\n{wide_head}{OMITTED_START}54 KB{OMITTED_END}{tail_with_valid_marker}{TRUNCATED_SUFFIX}"
        );
        let narrowed_valid = narrow_wide_pointer("list", &wide_valid_tail).expect("valid tail marker must keep real tail intact");
        assert!(narrowed_valid.contains(&tail_with_valid_marker), "truncated real tail: {narrowed_valid}");
    }

    #[tokio::test]
    async fn multipart_persistence_stall_still_narrows_available_wide_part() {
        struct FailSmall;
        #[async_trait]
        impl ArtifactStore for FailSmall {
            async fn persist(&self, content: &str) -> Option<Artifact> {
                if u16_len(content) < 10_000 {
                    return None;
                }
                Some(Artifact { display_path: "/art/x.txt".into(), path: "/art/x.txt".into(), lines: content.lines().count(), sha256: "ab".repeat(32) })
            }
            async fn preview(&self, _: &str) -> Option<Artifact> {
                None
            }
        }

        let limits =
            OffloadLimits::from_knobs(&HarnessKnobs { offload_default_chars: Some(40_000), offload_preview_chars: Some(45_000), ..HarnessKnobs::default() });
        let wide_text: String = (0..10_000).map(|i| format!("row {i:04}\n")).collect();
        let mut entries: Vec<BatchEntry> = (0..4).map(|_| BatchEntry { tool: "list".into(), content: Content::Text(wide_text.clone().into()) }).collect();
        entries.push(BatchEntry {
            tool: "list".into(),
            content: Content::Parts(vec![ContentPart::Text(wide_text, None), ContentPart::Text("m".repeat(5_000), None)]),
        });

        offload_batch(&FailSmall, &mut entries, &limits).await;
        let total: usize = entries.iter().map(|e| inline_len(&e.content)).sum();
        assert!(total <= MESSAGE_MAX, "total {total} exceeded MESSAGE_MAX");
        assert!(inline_len(&entries[4].content) < 6_000, "wide part should have narrowed despite stalled small part: {}", inline_len(&entries[4].content));
    }
}
/// Characters a tool's result may keep inline (`usize::MAX`: never offloaded).
pub fn threshold(tool: &str, limits: &OffloadLimits) -> usize {
    let tool = tool.to_lowercase();
    if self_bounded(&tool) {
        return usize::MAX;
    }
    match tool.as_str() {
        "grep" => limits.grep_chars,
        "glob" | "list" | "tree" | "find_files" | "code_graph" => limits.default_chars,
        "bash_session" | "terminal" => limits.shell_chars,
        "setup" => setup_threshold(),
        _ => limits.default_chars,
    }
}
/// `SETUP_OUTPUT_MAX_BYTES` (`MIXDOG_SETUP_OUTPUT_MAX_BYTES`, 20 KiB): the setup result's cap and its inline-offload threshold.
fn setup_threshold() -> usize {
    static MAX: std::sync::LazyLock<usize> =
        std::sync::LazyLock::new(|| mixdog_tools::env_int::positive_env_int(std::env::var("MIXDOG_SETUP_OUTPUT_MAX_BYTES").ok().as_deref(), 20 * 1024));
    *MAX
}
/// A result's per-tool offload (`force`: whatever its size). Errors stay inline
/// up to the global default so the model can self-correct without a read turn.
/// An error is the text that reads as one (the first text part of a structured
/// result), whatever kind the call was recorded with.
pub async fn offload_result(store: &dyn ArtifactStore, tool: &str, content: &Content, force: bool, limits: &OffloadLimits) -> Content {
    match planned_offload(store, tool, content, force, limits).await.0 {
        None => content.clone(),
        Some(Replacement::Text(text)) => Content::Text(text.into()),
        Some(Replacement::Parts(mut edits)) => {
            let Content::Parts(parts) = content else { unreachable!() };
            Content::Parts(parts.iter().enumerate().map(|(i, part)| edits.remove(&i).unwrap_or_else(|| part.clone())).collect())
        }
    }
}

#[derive(Default)]
enum CompactFallback {
    #[default]
    None,
    Text(String),
    Parts(std::collections::HashMap<usize, String>),
}

impl CompactFallback {
    fn merge(&mut self, incoming: Self) {
        match (self, incoming) {
            (_, Self::None) => {}
            (slot @ Self::None, next) => *slot = next,
            (Self::Parts(existing), Self::Parts(more)) => existing.extend(more),
            (slot, next) => *slot = next,
        }
    }
}

async fn offload_in_place(store: &dyn ArtifactStore, tool: &str, content: &mut Content, force: bool, limits: &OffloadLimits) -> CompactFallback {
    let (replacement, fallback) = planned_offload(store, tool, content, force, limits).await;
    match replacement {
        None => {}
        Some(Replacement::Text(text)) => *content = Content::Text(text.into()),
        Some(Replacement::Parts(edits)) => {
            let Content::Parts(parts) = content else { unreachable!() };
            for (i, part) in edits {
                parts[i] = part;
            }
        }
    }
    fallback
}

enum Replacement {
    Text(String),
    Parts(std::collections::HashMap<usize, ContentPart>),
}

// A cancelled persist must leave the caller's entry untouched, including for a multipart result.
async fn planned_offload(
    store: &dyn ArtifactStore,
    tool: &str,
    content: &Content,
    force: bool,
    limits: &OffloadLimits,
) -> (Option<Replacement>, CompactFallback) {
    match content {
        Content::Text(text) => {
            if is_offloaded(text) || (!force && u16_len(text) <= threshold(tool, limits)) {
                return (None, CompactFallback::None);
            }
            if !force && reads_as_error(text) && u16_len(text) <= limits.default_chars {
                return (None, CompactFallback::None);
            }
            match offload_text_pair(store, tool, text, limits).await {
                Some((chosen, compact)) => (Some(Replacement::Text(chosen)), compact.map_or(CompactFallback::None, CompactFallback::Text)),
                None => (None, CompactFallback::None),
            }
        }
        Content::Parts(parts) => {
            if !parts.iter().any(|p| matches!(p, ContentPart::Text(_, _))) {
                return (None, CompactFallback::None);
            }
            let limit = if force { 0 } else { threshold(tool, limits) };
            let mut inline = parts.iter().map(text_len).sum::<usize>();
            if inline <= limit {
                return (None, CompactFallback::None);
            }
            let first_text = parts.iter().find_map(|p| match p {
                ContentPart::Text(text, _) => Some(text.as_str()),
                _ => None,
            });
            if !force && first_text.is_some_and(reads_as_error) && inline <= limits.default_chars {
                return (None, CompactFallback::None);
            }
            let mut order: Vec<usize> = (0..parts.len()).filter(|i| is_offloadable_part(&parts[*i])).collect();
            order.sort_by_key(|i| std::cmp::Reverse(text_len(&parts[*i])));
            let mut edits = std::collections::HashMap::new();
            let mut compacts = std::collections::HashMap::new();
            for index in order {
                let ContentPart::Text(text, _) = &parts[index] else {
                    continue;
                };
                let Some((replaced, compact)) = offload_text_pair(store, tool, text, limits).await else {
                    continue;
                };
                inline = inline + u16_len(&replaced) - u16_len(text);
                edits.insert(index, ContentPart::Text(replaced, None));
                if let Some(compact) = compact {
                    compacts.insert(index, compact);
                }
                if inline <= limit {
                    break;
                }
            }
            let fallback = if compacts.is_empty() { CompactFallback::None } else { CompactFallback::Parts(compacts) };
            ((!edits.is_empty()).then_some(Replacement::Parts(edits)), fallback)
        }
    }
}

fn narrowable_len(tool: &str, content: &Content, fallback: &CompactFallback) -> usize {
    match content {
        Content::Text(t) => {
            if matches!(fallback, CompactFallback::Text(_)) || narrow_wide_pointer(tool, t).is_some() {
                u16_len(t)
            } else {
                0
            }
        }
        Content::Parts(parts) => parts
            .iter()
            .enumerate()
            .filter_map(|(i, part)| match part {
                ContentPart::Text(t, _)
                    if matches!(fallback, CompactFallback::Parts(map) if map.contains_key(&i)) || narrow_wide_pointer(tool, t).is_some() =>
                {
                    Some(u16_len(t))
                }
                _ => None,
            })
            .sum(),
    }
}

fn reducible_len(tool: &str, content: &Content, fallback: &CompactFallback) -> usize {
    offloadable_len(content) + narrowable_len(tool, content, fallback)
}

fn narrow_entry_in_place(tool: &str, content: &mut Content, fallback: &mut CompactFallback) {
    let taken = std::mem::take(fallback);
    match (content, taken) {
        (Content::Text(text), CompactFallback::Text(compact)) => {
            *text = compact.into();
        }
        (Content::Text(text), _) => {
            if let Some(narrowed) = narrow_wide_pointer(tool, text) {
                *text = narrowed.into();
            }
        }
        (Content::Parts(parts), taken) => {
            let mut map = match taken {
                CompactFallback::Parts(map) => map,
                _ => std::collections::HashMap::new(),
            };
            for (i, part) in parts.iter_mut().enumerate() {
                if let Some(compact) = map.remove(&i) {
                    *part = ContentPart::Text(compact, None);
                } else if let ContentPart::Text(text, _) = part
                    && let Some(narrowed) = narrow_wide_pointer(tool, text)
                {
                    *part = ContentPart::Text(narrowed, None);
                }
            }
        }
    }
}

/// Per-tool limits first, then the message-level budget across the batch's
/// remaining text results (narrowing expanded previews down to compact pointers
/// when needed): largest first, ties preferring the latest result.
pub async fn offload_batch(store: &dyn ArtifactStore, entries: &mut [BatchEntry], limits: &OffloadLimits) {
    let mut fallbacks: Vec<CompactFallback> =
        futures::future::join_all(entries.iter_mut().map(|entry| offload_in_place(store, &entry.tool, &mut entry.content, false, limits))).await;
    let eligible = |e: &BatchEntry| !aggregate_excluded(&e.tool);
    let mut total: usize = entries.iter().filter(|e| eligible(e)).map(|e| inline_len(&e.content)).sum();
    let mut attempted = vec![false; entries.len()];
    while total > MESSAGE_MAX {
        let mut ranked: Vec<(usize, usize)> = entries
            .iter()
            .enumerate()
            .filter(|(i, e)| !attempted[*i] && eligible(e))
            .map(|(i, e)| (i, reducible_len(&e.tool, &e.content, &fallbacks[i])))
            .filter(|(_, len)| *len > 0)
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then(b.0.cmp(&a.0)));
        let Some(&(index, _)) = ranked.first() else {
            break;
        };
        let before = inline_len(&entries[index].content);
        let entry = &mut entries[index];
        if offloadable_len(&entry.content) > 0 {
            let incoming = offload_in_place(store, &entry.tool, &mut entry.content, true, limits).await;
            fallbacks[index].merge(incoming);
            let after = inline_len(&entry.content);
            if after >= before {
                if narrowable_len(&entry.tool, &entry.content, &fallbacks[index]) > 0 {
                    narrow_entry_in_place(&entry.tool, &mut entry.content, &mut fallbacks[index]);
                }
                attempted[index] = true;
            } else if reducible_len(&entry.tool, &entry.content, &fallbacks[index]) == 0 {
                attempted[index] = true;
            }
        } else {
            narrow_entry_in_place(&entry.tool, &mut entry.content, &mut fallbacks[index]);
            attempted[index] = true;
        }
        let after = inline_len(&entries[index].content);
        total = (total as i64 + after as i64 - before as i64).max(0) as usize;
    }
}

/// The result of a call that went on in the background, on a route that limits a prompt. What else its prompt will carry
/// (other such results, a replayed history) is known only when that is sent, so it comes as the shipped pointer unless it is
/// already about as short as one.
pub(crate) async fn offload_late_result(store: &dyn ArtifactStore, tool: &str, text: String) -> String {
    if u16_len(&text) < MIN_PART {
        return text;
    }
    offload_text(store, tool, &text, &OffloadLimits::default()).await.unwrap_or(text)
}

/// The ACP limit includes self-bounded tools and cache hits. Measure wire names, but choose previews
/// by executed tool so a bridged file view retains the same head and tail guarantees.
pub(crate) async fn fit_antigravity_results(
    store: &dyn ArtifactStore,
    calls: &[ToolCall],
    wire_calls: &[ToolCall],
    staged: &mut [Option<AgentMessage>],
    budget: usize,
) -> Vec<String> {
    use mixdog_ai::providers::antigravity_cli::host::tool_result_prompt_bytes;

    let mut total = 0;
    let mut ranked = Vec::new();
    for (i, row) in staged.iter().enumerate() {
        let Some(row) = row else { continue };
        let content = &row.message.content;
        let bytes = tool_result_prompt_bytes(&wire_calls[i], content, row.message.is_error);
        total += bytes;
        let text_bytes = match content {
            Content::Text(text) => text.as_str().len(),
            Content::Parts(parts) => parts.iter().map(|part| if let ContentPart::Text(text, _) = part { text.len() } else { 0 }).sum(),
        };
        if text_bytes > 0 {
            ranked.push((text_bytes, i, bytes));
        }
    }
    if total <= budget {
        return Vec::new();
    }
    ranked.sort_unstable();
    let mut cut = Vec::new();
    let compact = OffloadLimits::default();
    for (_, i, before) in ranked.into_iter().rev() {
        let Some(row) = staged[i].as_mut() else { continue };
        if inline_len(&row.message.content) <= PREVIEW {
            continue;
        }
        let tool = crate::barriers::bare(&calls[i].name);
        let mut reduced = offload_result(store, tool, &row.message.content, true, &compact).await;
        narrow_entry_in_place(tool, &mut reduced, &mut CompactFallback::None);
        let after = tool_result_prompt_bytes(&wire_calls[i], &reduced, row.message.is_error);
        if after < before {
            row.message.content = reduced;
            cut.push(calls[i].id.clone());
            total -= before - after;
            if total <= budget {
                break;
            }
        }
    }
    cut
}
