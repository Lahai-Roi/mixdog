//! [`CompactorSource`] over `FreshCompactor::for_session`: a session's compaction pipeline as Node
//! wires it (`runFreshContextCompact`). This builds `FreshParts`, `TriggerSeams`, the fork source
//! (`SessionFork`) and the route resolver (`SummaryRoutes`) from the run's own rows, archive and
//! blobs plus what the session side supplies ([`CompactionWorld`]).

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use mixdog_agent::boundary::CompactSettings;
use mixdog_agent::compact::compactor::{FreshCompactor, FreshParts, HandoffSource, PlannedHandoff, SessionCompactor, TriggerSeams};
use mixdog_agent::compact::dropped::Redactor;
use mixdog_agent::compact::estimate::MediaMeter;
use mixdog_agent::compact::file_restore::{DiskFileRestorer, FileRestorer, IndexOnlyFileRestorer, SessionReads};
use mixdog_agent::compact::fresh::AttachmentSeam;
use mixdog_agent::compact::summary_run::SummaryMode;
use mixdog_agent::compact::triggers::ToolMediaMeter;
use mixdog_agent::env::{Clock, Compactor};
use mixdog_core_api::domain::harness_knobs::HarnessKnobs;
use mixdog_core_api::ids::ThreadId;
use mixdog_protocol::ProviderId;
use mixdog_rt::{InLane, InteractiveIo};
use mixdog_store::schema::record::Header;
use serde_json::Value;

use mixdog_agent::compact::execution_tail::MessageRows;
use mixdog_agent::message::AgentMessage;

use super::assemble::CompactorInput;
use super::attachment_placement::ReadAccess;
use super::attachment_reference::ReferencedMedia;
use super::host_seams::CompactorSource;
use super::message_row::{message_of, row_of};
use super::summary_routes::{ForkSender, SavedRequest, SessionFork, SummaryHost, SummaryRoutes};

/// What a compaction reads of the session beyond the run's own rows, archive and blobs. Each field
/// is built for one session at one moment (the media meter sees its attachments).
pub struct CompactionFacts {
    /// The session's priced media (`MediaLowering`).
    pub media: Arc<dyn MediaMeter>,
    /// The same store, sized for tool-result media (`MediaLowering`).
    pub tool_media: Arc<dyn ToolMediaMeter>,
    /// The route's provider takes PDFs natively.
    pub native_pdf: bool,
    /// The attachment store the compaction references media through (`ReferencedMedia`).
    pub attachments: Arc<dyn AttachmentSeam>,
    /// The same attachments, for what a send learns of its route; `None` where nothing takes them out.
    pub sent_media: Option<Arc<ReferencedMedia>>,
    /// The session's sensitive-value redaction of stored rows (Node `_messagesForDisk`).
    pub redactor: Arc<dyn Redactor>,
    /// The runtime around the summary route plan.
    pub summary: Arc<dyn SummaryHost>,
    /// The side-question store's saved request of the session, if any.
    pub saved_request: Option<SavedRequest>,
    /// Sends the forked summary request.
    pub fork_sender: Arc<dyn ForkSender>,
}

/// The session side of a compaction.
#[async_trait]
pub trait CompactionWorld: Send + Sync + 'static {
    /// The session's facts, for the compaction settings the run was given. Runs once per turn, ahead of its first request.
    async fn facts(&self, thread: &ThreadId, header: &Header, prior: &[Value], settings: &CompactSettings) -> CompactionFacts;
    /// Wraps the plan when its fork source has to be bound at handoff rather than assembly.
    fn handoff(&self, _thread: &ThreadId, _header: &Header, _clock: &Arc<dyn Clock>, planned: PlannedHandoff) -> Arc<dyn HandoffSource> {
        Arc::new(planned)
    }
    /// The saved `config.compaction` object, the one `normalizeCompactionSummaryMode` reads
    /// (`fresh-context.mjs:113`); `None` when the install saved none.
    fn compaction_config(&self) -> Option<Value>;
    /// `retireCompactionFork(sessionId)`: a compaction rewrote the session's transcript, so the
    /// request the side-question store saved no longer holds the history a later compaction must
    /// summarize.
    fn retire_fork(&self, thread: &ThreadId);
}

/// What bringing files back from disk after a compaction needs of the process.
pub struct FileRestore {
    pub io: mixdog_rt::InteractiveIo,
    /// How the session's own `read` answers a path.
    pub access: Arc<dyn ReadAccess>,
    /// `sensitive_scopes(&[home, mixdog home, data dir])`: files under them are never restored.
    pub secrets: Arc<Vec<Vec<String>>>,
}

/// The files a compaction of `thread` may bring back: those its `read` opens unasked, credentials never.
struct ThreadReads {
    thread: ThreadId,
    access: Arc<dyn ReadAccess>,
    secrets: Arc<Vec<Vec<String>>>,
}

#[async_trait]
impl SessionReads for ThreadReads {
    /// What cannot be told, as of a session that is not loaded, is not read.
    async fn may_read(&self, path: &Path) -> bool {
        self.access.may_read(&self.thread, &path.to_string_lossy()).await == Some(true)
    }

    fn holds_secrets(&self, _lane: &InLane<InteractiveIo>, path: &Path) -> bool {
        mixdog_workspace::sensitive::is_sensitive(path, &self.secrets)
    }
}

pub struct SessionCompactors {
    world: Arc<dyn CompactionWorld>,
    clock: Arc<dyn Clock>,
    skills: Option<(Arc<mixdog_mcp::skill_catalog::SkillCatalog>, Arc<super::skill_session::HeaderSkillArm>)>,
    file_restore: Option<FileRestore>,
}

impl SessionCompactors {
    pub fn new(world: Arc<dyn CompactionWorld>, clock: Arc<dyn Clock>) -> Self {
        Self { world, clock, skills: None, file_restore: None }
    }

    pub fn with_skills(mut self, catalog: Arc<mixdog_mcp::skill_catalog::SkillCatalog>, arm: Arc<super::skill_session::HeaderSkillArm>) -> Self {
        self.skills = Some((catalog, arm));
        self
    }

    pub fn with_file_restore(mut self, restore: FileRestore) -> Self {
        self.file_restore = Some(restore);
        self
    }
}

/// `normalizeCompactionSummaryMode(config.compaction)`: the saved `summaryMode`, else the previous
/// release's boolean `useMaintainer === false` as `self`.
fn summary_mode(config: Option<&Value>) -> SummaryMode {
    let mode = config.and_then(|c| c.get("summaryMode")).and_then(Value::as_str);
    let maintainer = config.and_then(|c| c.get("useMaintainer")).and_then(Value::as_bool);
    SummaryMode::normalize(mode, maintainer)
}

/// The summary mode of `header`'s conversation: its pinned preset's `compaction.summaryMode`, else the saved
/// `config.compaction`'s ([`summary_mode`]).
pub(crate) fn session_summary_mode(header: &Header, config: Option<&Value>) -> SummaryMode {
    match HarnessKnobs::from_header(header).and_then(|knobs| knobs.summary_mode) {
        Some(mode) => SummaryMode::normalize(Some(mode.as_str()), None),
        None => summary_mode(config),
    }
}

/// `positiveInt(sessionRef.compaction.conversationThresholdTokens)`.
fn conversation_threshold(header: &Header) -> Option<u64> {
    mixdog_agent::agent_tool::scope::positive_int(header.get("compaction").and_then(|c| c.get("conversationThresholdTokens")))
}

#[async_trait]
impl CompactorSource for SessionCompactors {
    async fn compactor(&self, thread: &ThreadId, header: &Header, prior: &[Value], input: CompactorInput) -> Option<Arc<dyn Compactor>> {
        let (fresh, sent_media) = self.fresh(thread, header, prior, input).await?;
        Some(Arc::new(super::retiring_compactor::RetiringCompactor::new(fresh, self.world.clone(), thread.clone(), sent_media)))
    }
}

impl SessionCompactors {
    /// The session's compactor and the attachments it sends; `None` when the session knows no boundary (Node has no policy).
    async fn fresh(
        &self,
        thread: &ThreadId,
        header: &Header,
        prior: &[Value],
        input: CompactorInput,
    ) -> Option<(Arc<FreshCompactor>, Option<Arc<ReferencedMedia>>)> {
        let (session, sent_media) = self.session(thread, header, prior, input).await;
        let (planned, mut config) = PlannedHandoff::for_session(&session)?;
        config.relaxed_continuation = HarnessKnobs::from_header(header).is_some_and(|knobs| knobs.neutral_wording());
        let summary = self.world.handoff(thread, header, &self.clock, planned);
        Some((Arc::new(FreshCompactor { parts: session.parts, triggers: Some(session.triggers), summary: Some(summary), config }), sent_media))
    }

    /// What the session's compactor is wired from: the world's facts of the session, its settings and its summary plan.
    async fn session(&self, thread: &ThreadId, header: &Header, prior: &[Value], input: CompactorInput) -> (SessionCompactor, Option<Arc<ReferencedMedia>>) {
        let facts = self.world.facts(thread, header, prior, &input.settings).await;
        let provider = header.get("provider").and_then(Value::as_str).map_or("", mixdog_js::js_trim);
        let parts = Arc::new(FreshParts {
            media: facts.media,
            replay_owner: ProviderId::from(provider),
            rows: Arc::new(CompactionRows(input.rows)),
            archive: input.archive,
            attachments: facts.attachments,
            redactor: facts.redactor,
            blobs: input.blobs,
            skills: self.skills.as_ref().map(|(catalog, arm)| {
                Arc::new(super::skill_session::CompactionSkills {
                    catalog: catalog.clone(),
                    arm: arm.clone(),
                    thread: thread.clone(),
                    cwd: super::resume_tools::header_cwd(header),
                }) as Arc<dyn mixdog_agent::compact::skills::CurrentSkills>
            }),
            file_restore: {
                let cwd = super::resume_tools::header_cwd(header);
                let cwd = (!cwd.as_os_str().is_empty()).then_some(cwd);
                match &self.file_restore {
                    Some(restore) => {
                        let reads = Arc::new(ThreadReads { thread: thread.clone(), access: restore.access.clone(), secrets: restore.secrets.clone() });
                        Some(Arc::new(DiskFileRestorer::new(cwd, restore.io, reads)) as Arc<dyn FileRestorer>)
                    }
                    None => cwd.map(|cwd| Arc::new(IndexOnlyFileRestorer::new(cwd)) as Arc<dyn FileRestorer>),
                }
            },
        });
        let session = SessionCompactor {
            settings: input.settings,
            parts,
            triggers: TriggerSeams { tool_media: facts.tool_media, native_pdf: facts.native_pdf },
            fork: Arc::new(SessionFork::new(facts.saved_request, self.clock.clone(), facts.fork_sender)),
            resolver: Arc::new(SummaryRoutes::new(facts.summary)),
            summary_mode: session_summary_mode(header, self.world.compaction_config().as_ref()),
            conversation_threshold_tokens: conversation_threshold(header),
        };
        (session, facts.sent_media)
    }
}

/// The rows a compaction measures and archives: Node measures each message as it now is. A
/// message the run holds unchanged is its stored row; one the compaction rewrote (a shed body, a
/// dropped replay) or built (the recovery reminder) is the row it is written as.
pub(crate) struct CompactionRows(pub Arc<dyn MessageRows>);

impl MessageRows for CompactionRows {
    fn row(&self, message: &AgentMessage) -> Value {
        let stored = self.0.row(message);
        // A row found by id is the message's only while the message is still what was read from it.
        let unchanged = !stored.is_null()
            && (message.message_id.is_none()
                || message_of(&stored).is_ok_and(|was| was.message == message.message && (message.stored.is_none() || was.stored == message.stored)));
        if unchanged { stored } else { row_of(message) }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use async_trait::async_trait;
    use mixdog_agent::compact::estimate::PartMeter;
    use mixdog_agent::compact::file_restore::DiskReadOutcome;
    use mixdog_agent::compact::summary_run::{SummaryCall, SummaryFailure, SummaryResponse, SummaryRoute, SummarySender};
    use mixdog_agent::message::AgentMessage;
    use mixdog_agent::offload::{Artifact, ArtifactStore};
    use mixdog_core_api::domain::provider::{Content, ContentPart};
    use mixdog_protocol::message_class::user_text::{Blobs, ReadError};
    use mixdog_rt::{CancellationToken, LaneToken};
    use serde_json::json;

    use super::*;
    use crate::run_host::summary_routes::{MaintainerRoute, SessionRoute};
    use mixdog_core_session::session::StoredRows;

    struct TextOnly;

    impl MediaMeter for TextOnly {
        fn part(&self, part: &ContentPart) -> PartMeter {
            panic!("media part in a text-only session: {part:?}")
        }
    }

    struct NoMedia;

    impl ToolMediaMeter for NoMedia {
        fn bytes(&self, _: &Content, _: bool) -> u64 {
            0
        }
        fn count(&self, _: &Content, _: bool) -> u64 {
            0
        }
    }

    struct NoAttachments;

    #[async_trait]
    impl AttachmentSeam for NoAttachments {
        async fn reference_media(&self, message: &AgentMessage) -> AgentMessage {
            message.clone()
        }
        fn has_referencable_media(&self, _: &AgentMessage) -> bool {
            false
        }
        fn attachment_tokens(&self, _: &AgentMessage) -> u64 {
            0
        }
    }

    struct NoRedaction;

    impl Redactor for NoRedaction {
        fn redact(&self, rows: Vec<Value>) -> Vec<Value> {
            rows
        }
    }

    struct Quiet;

    #[async_trait]
    impl SummarySender for Quiet {
        async fn send(&self, _: &str, _: &str, _: &SummaryCall) -> Result<SummaryResponse, SummaryFailure> {
            unreachable!()
        }
    }

    struct Host;

    #[async_trait]
    impl SummaryHost for Host {
        fn session(&self) -> SessionRoute {
            SessionRoute { provider: "openai".into(), model: "gpt-5".into(), context_window: Some(200_000), summary_model: None, account: None }
        }
        fn maintainer_routes(&self) -> Vec<MaintainerRoute> {
            Vec::new()
        }
        async fn provider_ready(&self, _: &str, _: bool) -> Result<bool, SummaryFailure> {
            Ok(true)
        }
        fn whole_window(&self, _: &str, _: &str) -> u64 {
            200_000
        }
        fn calibration(&self, _: &str, _: &str) -> f64 {
            1.0
        }
        fn sender(&self, _: &str, _: Option<&str>, _: Option<Value>) -> Arc<dyn SummarySender> {
            Arc::new(Quiet)
        }
        async fn saved_catalog(&self, _: &str) -> Option<Vec<Value>> {
            None
        }
    }

    struct NoSend;

    #[async_trait]
    impl ForkSender for NoSend {
        async fn send(&self, _: &SummaryRoute, _: bool) -> Result<SummaryResponse, SummaryFailure> {
            unreachable!()
        }
    }

    struct Archive;

    #[async_trait]
    impl ArtifactStore for Archive {
        async fn persist(&self, _: &str) -> Option<Artifact> {
            None
        }
        async fn preview(&self, _: &str) -> Option<Artifact> {
            None
        }
    }

    struct NoBlobs;

    impl Blobs for NoBlobs {
        fn text_within(&self, _: &str, _: u64) -> Result<Option<String>, ReadError> {
            Ok(None)
        }
    }

    #[async_trait]
    impl mixdog_agent::compact::blob_reads::BlobReads for NoBlobs {
        async fn read_with(&self, work: mixdog_agent::compact::blob_reads::StoreWork) -> Result<(), mixdog_agent::compact::blob_reads::StoreUnavailable> {
            work(self);
            Ok(())
        }
    }

    struct Fixed;

    impl Clock for Fixed {
        fn now_ms(&self) -> i64 {
            0
        }
    }

    struct World {
        compaction: Option<Value>,
        asked: Mutex<Vec<String>>,
        retired: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl CompactionWorld for World {
        async fn facts(&self, thread: &ThreadId, _: &Header, _: &[Value], _: &CompactSettings) -> CompactionFacts {
            self.asked.lock().unwrap().push(thread.as_str().to_owned());
            CompactionFacts {
                media: Arc::new(TextOnly),
                tool_media: Arc::new(NoMedia),
                native_pdf: false,
                attachments: Arc::new(NoAttachments),
                sent_media: None,
                redactor: Arc::new(NoRedaction),
                summary: Arc::new(Host),
                saved_request: None,
                fork_sender: Arc::new(NoSend),
            }
        }
        fn compaction_config(&self) -> Option<Value> {
            self.compaction.clone()
        }
        fn retire_fork(&self, thread: &ThreadId) {
            self.retired.lock().unwrap().push(thread.as_str().to_owned());
        }
    }

    fn source(compaction: Option<Value>) -> (SessionCompactors, Arc<World>) {
        let world = Arc::new(World { compaction, asked: Mutex::new(Vec::new()), retired: Mutex::new(Vec::new()) });
        (SessionCompactors::new(world.clone(), Arc::new(Fixed)), world)
    }

    fn header(provider: &str, compaction: Value) -> Header {
        let Value::Object(header) = json!({ "provider": provider, "compaction": compaction }) else { unreachable!() };
        header
    }

    fn input(window: Option<u64>, rows: &Arc<StoredRows>) -> CompactorInput {
        CompactorInput {
            settings: CompactSettings {
                context_window: window,
                request_reserve_tokens: 1_200,
                configured_reserve_tokens: 800,
                token_calibration: 1.25,
                ..CompactSettings::default()
            },
            rows: rows.clone(),
            archive: Arc::new(Archive),
            blobs: Arc::new(NoBlobs),
        }
    }

    fn thread() -> ThreadId {
        ThreadId::from("sess_a".to_owned())
    }

    /// A conversation pinned with `compaction.summaryMode` summarizes in that mode whatever the saved config says, and a
    /// Freedog-based one's compactor resumes a turn with the relaxed tool rule; stray knobs beside no pin or a `mixdog` one
    /// change neither.
    #[tokio::test]
    async fn a_pinned_conversation_takes_its_summary_mode_and_relaxed_continuation() {
        let saved = json!({ "summaryMode": "maintainer" });
        let with = |extra: Value| {
            let mut header = header("openai", json!({}));
            header.extend(extra.as_object().cloned().unwrap_or_default());
            header
        };
        let knobs = json!({ "summaryMode": "self" });
        let pinned = with(json!({ "harnessPresetId": "freedog", "harnessKnobs": knobs }));
        assert_eq!(session_summary_mode(&pinned, Some(&saved)), SummaryMode::Session);
        for stray in [with(json!({ "harnessKnobs": knobs })), with(json!({ "harnessPresetId": "mixdog", "harnessKnobs": knobs })), with(json!({}))] {
            assert_eq!(session_summary_mode(&stray, Some(&saved)), SummaryMode::Maintainer);
        }
        let rows = Arc::new(StoredRows::new());
        let (compactors, _) = source(Some(saved));
        let freedog = with(json!({ "harnessPresetId": "freedog", "harnessKnobs": { "summaryMode": "self", "freedogWording": true } }));
        let (relaxed, _) = compactors.fresh(&thread(), &freedog, &[], input(Some(200_000), &rows)).await.unwrap();
        assert!(relaxed.config.relaxed_continuation);
        let (on_mixdog, _) = compactors.fresh(&thread(), &pinned, &[], input(Some(200_000), &rows)).await.unwrap();
        assert!(!on_mixdog.config.relaxed_continuation, "a preset without the Freedog layer keeps the upstream continuation");
        let (plain, _) =
            compactors.fresh(&thread(), &with(json!({ "harnessKnobs": { "freedogWording": true } })), &[], input(Some(200_000), &rows)).await.unwrap();
        assert!(!plain.config.relaxed_continuation);
    }

    /// How a session's `read` answers: refuses `denied.rs`, and is not known at all where the session is not loaded.
    struct Answers {
        loaded: bool,
    }

    #[async_trait]
    impl ReadAccess for Answers {
        async fn may_read(&self, _: &ThreadId, path: &str) -> Option<bool> {
            self.loaded.then(|| !path.ends_with("denied.rs"))
        }
    }

    /// What a compaction puts into a conversation without being asked: only a file the session's own `read` opens unasked, and
    /// never one that holds credentials, whatever `read` says.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_comes_back_only_where_read_opens_it_unasked_and_never_a_secret() {
        let dir = tempfile::tempdir().unwrap();
        let root = mixdog_workspace::pathguard::canonical(dir.path()).unwrap();
        let (base, tokens) = (root.clone(), mixdog_rt::testing::tokens());
        let written = tokens.durability_io.submit(&CancellationToken::new(), move |lane| {
            for name in ["open.rs", "denied.rs", ".env", "server.pem", "id_ed25519", ".npmrc"] {
                mixdog_statefile::append_file(lane, &base.join(name), b"content\n").unwrap();
            }
            mixdog_statefile::append_file(lane, &base.join("data.bin2"), b"\x00\x01\x02").unwrap();
        });
        written.unwrap().await.unwrap();
        let restorer = |loaded| {
            let reads = ThreadReads { thread: ThreadId::from("sess_a"), access: Arc::new(Answers { loaded }), secrets: Arc::default() };
            DiskFileRestorer::new(Some(root.clone()), tokens.interactive_io, Arc::new(reads))
        };
        let open = restorer(true);
        assert!(matches!(open.read_slice("open.rs", None, None, 1_000).await, DiskReadOutcome::Content(slice) if slice.body == "content"));
        assert_eq!(open.read_slice("gone.rs", None, None, 1_000).await, DiskReadOutcome::Deleted);
        // Only Windows takes two leading slashes for another machine's share; elsewhere they name a local file.
        let share = cfg!(windows).then_some("//host/share/open.rs");
        for refused in ["denied.rs", ".env", "server.pem", "id_ed25519", ".npmrc", "data.bin2"].into_iter().chain(share) {
            assert_eq!(open.read_slice(refused, None, None, 1_000).await, DiskReadOutcome::Unavailable, "{refused}");
        }
        assert_eq!(restorer(false).read_slice("open.rs", None, None, 1_000).await, DiskReadOutcome::Unavailable, "a session not loaded");
    }
}
