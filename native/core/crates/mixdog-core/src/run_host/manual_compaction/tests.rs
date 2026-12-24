//! The manual compaction pass: the rows it archives and the header change it commits.

use super::*;
/// A manual pass archives each message as its stored row (Node's `serializeExecutionArchive` over `session.messages`),
/// never as `null`.
#[test]
fn a_manual_pass_archives_each_message_as_its_stored_row() {
    use mixdog_agent::compact::execution_tail::MessageRows;
    let rows = vec![
        json!({ "role": "user", "content": "hi" }),
        json!({ "role": "assistant", "content": "", "toolCalls": [{ "id": "c1", "name": "read", "arguments": {} }] }),
        json!({ "role": "tool", "content": "body", "toolCallId": "c1" }),
    ];
    let messages: Vec<AgentMessage> = rows.iter().map(|row| message_of(row).unwrap()).collect();
    let stored = registered(&messages, &rows);
    for (message, row) in messages.iter().zip(&rows) {
        assert_eq!(&stored.row(message), row);
    }
}

#[test]
fn a_header_change_names_what_was_set_and_what_went() {
    let before = json!({ "a": 1, "b": 2, "c": 3 }).as_object().cloned().unwrap();
    let after = json!({ "a": 1, "b": 5, "d": 4 }).as_object().cloned().unwrap();
    let change = header_change(&before, &after);
    assert_eq!(Value::Object(change.set), json!({ "b": 5, "d": 4 }));
    assert_eq!(change.unset, ["c"]);
}

/// A session whose agent holds the conversation is summarized whatever its stored rows measure; any other keeps its own threshold.
#[test]
fn a_manual_pass_on_an_agents_session_summarizes_whatever_the_stored_rows_measure() {
    let held =
        json!({ "acpSession": { "sessionId": "s-1" }, "compaction": { "timeoutMs": 9, "conversationThresholdTokens": 20000 } }).as_object().cloned().unwrap();
    let header = pass_header(&held, false);
    assert_eq!(header["compaction"], json!({ "timeoutMs": 9, "conversationThresholdTokens": 1 }));
    let own = json!({ "compaction": { "conversationThresholdTokens": 20000 } }).as_object().cloned().unwrap();
    assert_eq!(pass_header(&own, false), own);
}

/// A user's own compaction summarizes a conversation under the threshold too: left to the rows-only pass it keeps every row.
#[test]
fn a_users_own_compaction_summarizes_whatever_the_conversation_measures() {
    let own = json!({ "compaction": { "conversationThresholdTokens": 20000 } }).as_object().cloned().unwrap();
    assert_eq!(pass_header(&own, true)["compaction"], json!({ "conversationThresholdTokens": 1 }));
    let unset = Header::new();
    assert_eq!(pass_header(&unset, true)["compaction"], json!({ "conversationThresholdTokens": 1 }));
}

/// A manual pass whose summary route was refused with a 429 records that route and the provider's cause.
#[test]
fn a_manual_pass_refused_with_a_429_names_the_summary_route() {
    let route = mixdog_agent::env::CompactRoute { provider: "openai-oauth".into(), model: "gpt-5-mini".into() };
    let message = failure_message(CompactError::RouteFailed("Provider is rate-limited (retry in 90s).".into(), route));
    assert_eq!(message, "Compact failed on OpenAI OAuth gpt-5-mini: Provider is rate-limited (retry in 90s).");
}

#[test]
fn compact_request_trigger_distinguishes_automatic_passes_from_explicit_manual_compact() {
    assert_eq!(compact_request_trigger("auto_clear", false), CompactTrigger::AutoClear);
    assert_eq!(compact_request_trigger("manual", false), CompactTrigger::AutoClear);
    assert_eq!(CompactTrigger::AutoClear.as_str(), "auto_clear");
    assert_eq!(compact_request_trigger("manual", true), CompactTrigger::Auto);
}

#[tokio::test]
async fn scheduled_pre_switch_pass_respects_acp_failed_room_guard_unlike_manual_compact() {
    run_passes(Passes::PreSwitch).await;
}

#[tokio::test]
async fn a_moved_idle_clear_and_a_failed_manual_write_keep_the_live_fork_until_a_commit() {
    run_passes(Passes::Retirement).await;
}

/// A manual pass writes its own summary only once the background summary being written for the session has ended: the two
/// never run at once.
#[tokio::test]
async fn a_manual_pass_ends_the_background_summary_in_flight_before_it_writes_its_own() {
    run_passes(Passes::ForegroundStopsPrep).await;
}

/// A custom summary mode takes no summary written ahead by the conversation's own model, even one held for the idle
/// auto-clear: it lets that one go and writes its own on its route. Another mode swaps the held one in.
#[tokio::test]
async fn a_custom_mode_writes_its_own_summary_over_one_held_from_another_model() {
    run_passes(Passes::CustomRefusesPrepared).await;
}

/// The heir's carry is summarized only once the source session's background summary being written has ended.
#[tokio::test]
async fn the_heirs_pass_ends_the_background_summary_in_flight_before_it_writes_its_own() {
    run_passes(Passes::HeirStopsPrep).await;
}

/// A pass that hands the conversation back as it was writes only its record, computed over the header the session has when it
/// ends, and one aborted meanwhile writes nothing.
#[tokio::test]
async fn a_pass_that_changed_nothing_writes_its_record_over_the_live_header_unless_it_was_aborted() {
    run_passes(Passes::Unchanged).await;
}

enum Passes {
    PreSwitch,
    Retirement,
    ForegroundStopsPrep,
    CustomRefusesPrepared,
    HeirStopsPrep,
    Unchanged,
}

async fn run_passes(passes: Passes) {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use crate::run_host::compaction_world::{ProcessCompactionWorld, tests::services};
    use crate::run_host::retiring_compactor::RetiringCompactor;
    use crate::run_host::side_question_store::{SendWarmth, SideMaterial};
    use crate::run_host::side_requests::{RunSide, SideRequests};
    use mixdog_agent::boundary::CompactSettings;
    use mixdog_agent::compact::compactor::{CompactorConfig, FreshCompactor, FreshParts, Handoff, HandoffSource};
    use mixdog_agent::compact::summary_schema::minimum_valid_schema_summary;
    use mixdog_agent::env::{Compactor, SummarySpendLog};
    use mixdog_agent::message::Source;
    use mixdog_agent::project::project_for_wire;
    use mixdog_agent::response::ModelResponse;
    use mixdog_ai::providers::antigravity_cli::PROVIDER_ID as ACP_ANTIGRAVITY;
    use mixdog_ai::providers::antigravity_cli::host::{PROMPT_TEXT_LIMIT, fresh_prompt_text_bytes};
    use mixdog_core_api::domain::mock::MockProvider;
    use mixdog_core_api::domain::provider::ModelRequest;
    use mixdog_protocol::ProviderId;

    const CONCISE_SUMMARY: &str = "## Goal\n- OK599\n## Constraints\n- b\n## User Messages\n- c\n## Progress\n- d\n## Key Decisions\n- e\n## Next Steps\n- f\n## Critical Context\n- g\n## Relevant Files\n- h";

    struct NoMedia;
    impl mixdog_agent::compact::estimate::MediaMeter for NoMedia {
        fn part(&self, part: &mixdog_core_api::domain::provider::ContentPart) -> mixdog_agent::compact::estimate::PartMeter {
            panic!("unexpected media part: {part:?}")
        }
    }
    impl mixdog_agent::compact::pressure::ImageIdentities for NoMedia {
        fn images(&self, _: &AgentMessage) -> Vec<mixdog_agent::compact::pressure::ImageDescriptor> {
            Vec::new()
        }
    }
    #[async_trait]
    impl mixdog_agent::compact::fresh::AttachmentSeam for NoMedia {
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
    impl mixdog_agent::compact::dropped::Redactor for NoMedia {
        fn redact(&self, rows: Vec<Value>) -> Vec<Value> {
            rows
        }
    }
    impl mixdog_protocol::message_class::user_text::Blobs for NoMedia {
        fn text_within(&self, _: &str, _: u64) -> Result<Option<String>, mixdog_protocol::message_class::user_text::ReadError> {
            Ok(None)
        }
    }
    #[async_trait]
    impl BlobReads for NoMedia {
        async fn read_with(&self, work: mixdog_agent::compact::blob_reads::StoreWork) -> Result<(), mixdog_agent::compact::blob_reads::StoreUnavailable> {
            work(self);
            Ok(())
        }
    }
    #[async_trait]
    impl ContextWorld for NoMedia {
        async fn snapshot(&self, _: Option<&ThreadId>) -> Result<Option<ContextSnapshot>, CoreError> {
            Ok(None)
        }
        fn lowering(
            &self,
            _: &ThreadId,
            _: &str,
        ) -> (Arc<dyn mixdog_agent::compact::estimate::MediaMeter>, Arc<dyn mixdog_agent::compact::pressure::ImageIdentities>) {
            (Arc::new(NoMedia), Arc::new(NoMedia))
        }
    }
    impl ContextStatusCache for NoMedia {
        fn invalidate(&self, _: &ThreadId) {}
    }
    impl Clock for NoMedia {
        fn now_ms(&self) -> i64 {
            1_700_000_000_000
        }
    }
    #[async_trait]
    impl ConfigSeams for NoMedia {
        fn hidden_agent(&self, _: Option<&str>) -> bool {
            false
        }
        fn synced_compaction(&self, _: &Header, _: bool) -> Option<Value> {
            None
        }
        fn route_config(&self, _: &Header) -> mixdog_app_protocol::v2::thread::ThreadRoute {
            Default::default()
        }
        fn settings_changes(&self, _: &ThreadId) -> Option<mixdog_core_session::session::turn_ops::SettingsFeed> {
            None
        }
        fn run_settings(&self, _: &ThreadId, header: &Header) -> super::super::assemble::RunSettings {
            let compaction = header.get("compaction").and_then(Value::as_object).cloned().unwrap_or_default();
            let (precompute, idle_precompute) = mixdog_agent::compact::settings::precompute_switches(&compaction, false);
            super::super::assemble::RunSettings {
                hidden_agent: false,
                agent_mode: false,
                limits: None,
                compact: Some(CompactSettings {
                    auto: false,
                    precompute,
                    idle_precompute,
                    context_window: header.get("contextWindow").and_then(Value::as_u64),
                    token_calibration: 1.0,
                    ..Default::default()
                }),
                escalated_max_output_tokens: None,
                read_body_required: false,
                vision: None,
                effort: None,
                step_auto_effort: None,
                text_only: None,
                attachments: None,
                file_text: None,
                model_max_output_tokens: None,
                auto_clear: None,
            }
        }
        fn stored_instruction_files(&self) -> Option<Value> {
            None
        }
        fn response_language(&self) -> Option<(String, String)> {
            None
        }
    }

    struct Hooks(Arc<Mutex<Vec<String>>>);
    #[async_trait]
    impl CompactHooks for Hooks {
        async fn pre(&self, _: &ThreadId, trigger: &str) {
            self.0.lock().unwrap().push(trigger.to_owned());
        }
        async fn post(&self, _: &ThreadId, _: &str) {}
    }

    struct Transcript {
        header: Header,
        rows: Mutex<Vec<(ItemId, Value)>>,
        commits: AtomicUsize,
    }
    #[async_trait]
    impl PassTranscript for Transcript {
        async fn context(&self, _: &ThreadId) -> Result<Vec<(ItemId, Value)>, CoreError> {
            Ok(self.rows.lock().unwrap().clone())
        }
        async fn commit(
            &self,
            _: &ThreadId,
            _: Vec<ItemId>,
            compaction: Option<Compaction>,
            header: CompactionHeader,
            _: &Cancel,
            _: (String, String),
        ) -> Result<CompactionCommit, CoreError> {
            let _ = header(&self.header, &[]);
            *self.rows.lock().unwrap() = compaction.expect("a changed pass").replacement;
            self.commits.fetch_add(1, Ordering::SeqCst);
            Ok(CompactionCommit::Applied)
        }
        async fn update_header(&self, _: &ThreadId, update: HeaderUpdate) -> Result<(), CoreError> {
            let _ = update(&self.header);
            Ok(())
        }
    }

    struct TrackedHandoff {
        triggered: bool,
        replies: Arc<Mutex<VecDeque<String>>>,
        calls: Arc<AtomicUsize>,
        failed_room: Arc<Mutex<Option<usize>>>,
        prep: Arc<mixdog_agent::compact::prep::SummaryPrep>,
        /// Summaries written ahead on the warm fork.
        prepared: Arc<AtomicUsize>,
        /// The summary mode names a route of its own (`custom`): no summary written ahead is taken.
        custom: bool,
    }
    #[async_trait]
    impl HandoffSource for TrackedHandoff {
        fn minimum_handoff_text(&self) -> Option<String> {
            Some(minimum_valid_schema_summary())
        }
        fn acp_handoff_room_floor(&self) -> Option<usize> {
            self.failed_room.lock().unwrap().map(|room| room.saturating_add(1))
        }
        fn record_acp_handoff_overflow(&self, available_room_bytes: usize) {
            let mut slot = self.failed_room.lock().unwrap();
            *slot = Some(slot.map_or(available_room_bytes, |prev| prev.max(available_room_bytes)));
        }
        fn clear_acp_handoff_overflow(&self) {
            *self.failed_room.lock().unwrap() = None;
        }
        fn triggered(&self, _: u64) -> bool {
            self.triggered
        }
        async fn handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Result<Handoff, CompactError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let text = self.replies.lock().unwrap().pop_front().expect("scripted handoff reply");
            Ok(Handoff { text, usage: None, input_excludes_cache: false, summary_ms: 1.0, route: None })
        }
        fn summary_prep(&self) -> Option<Arc<mixdog_agent::compact::prep::SummaryPrep>> {
            Some(self.prep.clone())
        }
        fn can_prepare(&self) -> Result<(), &'static str> {
            if self.custom { Err(mixdog_agent::env::CUSTOM_MODE) } else { Ok(()) }
        }
        fn pinned(&self) -> Option<Arc<dyn HandoffSource>> {
            Some(Arc::new(TrackedHandoff {
                triggered: self.triggered,
                replies: self.replies.clone(),
                calls: self.calls.clone(),
                failed_room: self.failed_room.clone(),
                prep: self.prep.clone(),
                prepared: self.prepared.clone(),
                custom: self.custom,
            }))
        }
        async fn prepared_handoff(&self, _: &[AgentMessage], _: u64, _: Option<&SummarySpendLog>) -> Option<Result<Handoff, CompactError>> {
            self.prepared.fetch_add(1, Ordering::SeqCst);
            let text = self.replies.lock().unwrap().pop_front().expect("scripted prepared reply");
            Some(Ok(Handoff { text, usage: None, input_excludes_cache: false, summary_ms: 1.0, route: None }))
        }
    }

    struct Compactors {
        world: Option<Arc<ProcessCompactionWorld>>,
        replies: Arc<Mutex<VecDeque<String>>>,
        calls: Arc<AtomicUsize>,
        failed_room: Arc<Mutex<Option<usize>>>,
        prep: Arc<mixdog_agent::compact::prep::SummaryPrep>,
        prepared: Arc<AtomicUsize>,
        custom: bool,
    }
    #[async_trait]
    impl CompactorSource for Compactors {
        async fn compactor(&self, thread: &ThreadId, header: &Header, _: &[Value], input: CompactorInput) -> Option<Arc<dyn Compactor>> {
            let provider = header.get("provider").and_then(Value::as_str).unwrap_or_default();
            let triggered = header.get("compaction").and_then(|c| c.get("conversationThresholdTokens")).and_then(Value::as_u64) == Some(1);
            let window = input.settings.context_window.unwrap_or(1_048_576);
            let fresh = Arc::new(FreshCompactor {
                parts: Arc::new(FreshParts {
                    media: Arc::new(NoMedia),
                    replay_owner: ProviderId::from(provider),
                    rows: input.rows,
                    archive: input.archive,
                    attachments: Arc::new(NoMedia),
                    redactor: Arc::new(NoMedia),
                    blobs: input.blobs,
                    skills: None,
                    file_restore: None,
                }),
                triggers: None,
                summary: Some(Arc::new(TrackedHandoff {
                    triggered,
                    replies: self.replies.clone(),
                    calls: self.calls.clone(),
                    failed_room: self.failed_room.clone(),
                    prep: self.prep.clone(),
                    prepared: self.prepared.clone(),
                    custom: self.custom,
                })),
                config: CompactorConfig { context_window: window, max_budget_tokens: window, ..CompactorConfig::default() },
            });
            match &self.world {
                Some(world) => Some(Arc::new(RetiringCompactor::new(fresh, world.clone(), thread.clone()))),
                None => Some(fresh),
            }
        }
    }

    let data = tempfile::tempdir().expect("data dir");
    let tokens = mixdog_rt::testing::tokens();
    let replies = Arc::new(Mutex::new(VecDeque::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let failed_room = Arc::new(Mutex::new(None));
    let prepared = Arc::new(AtomicUsize::new(0));
    let hook_triggers = Arc::new(Mutex::new(Vec::new()));
    let late = Arc::new(super::super::compose_parts::LateDirectory::default());
    let mut host = HostManualCompaction::new(ManualParts {
        world: Arc::new(NoMedia),
        threads: Arc::new(super::super::compose_parts::LateThreads(late.clone())),
        config: Arc::new(NoMedia),
        compactors: Arc::new(Compactors {
            world: None,
            replies: replies.clone(),
            calls: calls.clone(),
            failed_room: failed_room.clone(),
            prep: Arc::default(),
            prepared: prepared.clone(),
            custom: false,
        }),
        directory: late,
        hooks: Arc::new(Hooks(hook_triggers.clone())),
        gauge: Arc::new(NoMedia),
        clock: Arc::new(NoMedia),
        recover: Arc::new(|_| {}),
        io: ToolIo { interactive: tokens.interactive_io, durability: tokens.durability_io, maintenance: tokens.maintenance_io },
        data_dir: data.path().to_path_buf(),
        blobs: Arc::new(NoMedia),
        reuses: Arc::default(),
    });

    let thread = ThreadId::from("sess_pre_switch");
    let cancel = Cancel::default();
    let older_user = format!("이전 대화: {}", "기록".repeat(2_000));
    let older_assistant = format!("이전 응답: {}", "완료".repeat(2_000));
    let base_latest = "요청: ".to_owned();
    let make_header = |provider: &str, force_threshold: bool| -> Header {
        let mut h = json!({ "provider": provider, "model": "m", "contextWindow": 1_048_576 }).as_object().cloned().unwrap();
        if force_threshold {
            h.insert("compaction".into(), json!({ "conversationThresholdTokens": 1 }));
        }
        h
    };
    let make_rows = |latest: &str| -> Vec<(ItemId, Value)> {
        vec![
            (ItemId::from("u1".to_owned()), json!({ "role": "user", "content": older_user })),
            (ItemId::from("a1".to_owned()), json!({ "role": "assistant", "content": older_assistant })),
            (ItemId::from("u2".to_owned()), json!({ "role": "user", "content": latest })),
        ]
    };
    let make_snapshot = |header: Header, rows: &[(ItemId, Value)]| -> ContextSnapshot {
        let provider = header["provider"].as_str().unwrap().to_owned();
        let raw_rows: Vec<Value> = rows.iter().map(|(_, r)| r.clone()).collect();
        let messages = super::super::factory::session_messages(&header, &raw_rows).unwrap();
        ContextSnapshot {
            header,
            replay_owner: ProviderId::from(provider.as_str()),
            provider,
            model: "m".to_owned(),
            context_window: json!(1_048_576),
            model_window: None,
            cwd: Value::Null,
            mode: Value::Null,
            messages,
            active: true,
            request_native: Vec::new(),
            request_defined: Vec::new(),
            session_defined: Vec::new(),
            agent_mode: false,
            annotations: HashMap::new(),
            media: Arc::new(NoMedia),
            images: Arc::new(NoMedia),
            rows: Arc::new(super::super::context_world::StoredBodies),
        }
    };

    /// A thread's stored header and the fields last written to it.
    struct Stored(Header, Arc<Mutex<Option<serde_json::Map<String, Value>>>>);
    #[async_trait]
    impl ThreadState for Stored {
        async fn header(&self, _: &ThreadId) -> Result<Header, mixdog_tools::orch::util::PortError> {
            Ok(self.0.clone())
        }
        async fn held_fields(
            &self,
            _: &ThreadId,
            _: &'static [&'static str],
        ) -> Result<serde_json::Map<String, Value>, mixdog_tools::orch::util::PortError> {
            unreachable!("no pass writes so")
        }
        async fn patch_header(&self, _: &ThreadId, set: serde_json::Map<String, Value>, _: Vec<String>) -> Result<(), mixdog_tools::orch::util::PortError> {
            *self.1.lock().unwrap() = Some(set);
            Ok(())
        }
        async fn patch_header_if(
            &self,
            _: &ThreadId,
            _: serde_json::Map<String, Value>,
            _: serde_json::Map<String, Value>,
            _: Vec<String>,
        ) -> Result<Option<serde_json::Map<String, Value>>, mixdog_tools::orch::util::PortError> {
            unreachable!("no pass writes so")
        }
        async fn patch_header_at(
            &self,
            _: &ThreadId,
            _: &mixdog_core_ports::ports::threads::RunFence,
            _: serde_json::Map<String, Value>,
            _: serde_json::Map<String, Value>,
            _: Vec<String>,
        ) -> Result<mixdog_core_ports::ports::threads::FencedPatch, mixdog_tools::orch::util::PortError> {
            unreachable!("no pass writes so")
        }
        async fn publish(&self, _: &ThreadId, _: mixdog_core_ports::ports::threads::Section) -> Result<(), mixdog_tools::orch::util::PortError> {
            unreachable!("no pass publishes")
        }
        async fn store_header(&self, _: &ThreadId, _: mixdog_core_ports::ports::threads::HeaderWrite) -> mixdog_core_ports::ports::threads::HeaderStored {
            unreachable!("no pass writes so")
        }
        fn log_identity(&self, _: &ThreadId) -> Option<String> {
            None
        }
    }

    if let Passes::Retirement = passes {
        #[derive(Default)]
        struct Warm(AtomicUsize);
        impl SendWarmth for Warm {
            fn sending(&self, _: &ThreadId, _: &str, _: &SideMaterial, _: u64) {}
            fn settled(&self, _: &ThreadId, _: &str, _: &SideMaterial, _: u64, _: &ModelResponse) {}
            fn forget(&self, _: &ThreadId) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn cancel(&self, _: &ThreadId) {
                panic!("a compaction does not detach the thread")
            }
        }
        struct Refused<'a>(&'a Transcript, bool);
        #[async_trait]
        impl PassTranscript for Refused<'_> {
            async fn context(&self, thread: &ThreadId) -> Result<Vec<(ItemId, Value)>, CoreError> {
                self.0.context(thread).await
            }
            async fn commit(
                &self,
                _: &ThreadId,
                _: Vec<ItemId>,
                _: Option<Compaction>,
                header: CompactionHeader,
                _: &Cancel,
                _: (String, String),
            ) -> Result<CompactionCommit, CoreError> {
                self.0.commits.fetch_add(1, Ordering::SeqCst);
                if self.1 {
                    return Ok(CompactionCommit::Moved);
                }
                let _ = header(&self.0.header, &[]);
                Err(CoreError::Internal { incident_id: "compaction-commit".into() })
            }
            async fn update_header(&self, thread: &ThreadId, update: HeaderUpdate) -> Result<(), CoreError> {
                self.0.update_header(thread, update).await
            }
        }
        let services = services(data.path(), json!({}), Arc::default()).await;
        let store = services.requests.saved.clone();
        let warm = Arc::new(Warm::default());
        store.bind_warm(warm.clone());
        let side = SideRequests {
            store: store.clone(),
            caching: Arc::new(|_, _| true),
            docs: services.docs.clone(),
            reader: services.reader.clone(),
            facts: services.attachment_facts.clone(),
            clock: Arc::new(NoMedia),
        };
        let run = RunSide { thread: thread.clone(), provider_name: "anthropic".into(), provider: Arc::new(MockProvider::new([])), agent_owner: false };
        let request = ModelRequest { model: "m".into(), messages: vec![AgentMessage::user("live").wire()], tools: vec![], options: Default::default() };
        side.tap(run).begin(&request).settle(&ModelResponse::default());
        let world = Some(Arc::new(ProcessCompactionWorld::new(services)));
        host.parts.compactors =
            Arc::new(Compactors { world, replies: replies.clone(), calls, failed_room, prep: Arc::default(), prepared: prepared.clone(), custom: false });
        let header = make_header("anthropic", true);
        let mut rows = make_rows(&base_latest);
        rows[0].1["content"] = json!("older message ".repeat(mixdog_agent::compact::summary_run::SUMMARY_OUTPUT_TOKENS as usize));
        let tx = Transcript { header: header.clone(), rows: Mutex::new(rows.clone()), commits: AtomicUsize::new(0) };
        for (i, trigger) in ["auto_clear", "manual", "manual"].into_iter().enumerate() {
            let idle = trigger == "auto_clear";
            let refused = Refused(&tx, idle);
            let transcript: &dyn PassTranscript = if i == 2 { &tx } else { &refused };
            replies.lock().unwrap().push_back(CONCISE_SUMMARY.to_owned());
            let result = host.pass(&thread, trigger, idle, !idle, make_snapshot(header.clone(), &rows), transcript, &cancel).await;
            assert_eq!(tx.commits.load(Ordering::SeqCst), i + 1);
            assert_eq!(result.is_err(), i == 1, "{result:?}");
            assert_eq!(store.compaction_fork(&thread).is_some(), i != 2);
            assert_eq!(warm.0.load(Ordering::SeqCst), usize::from(i == 2));
        }
        return;
    }

    if let Passes::Unchanged = passes {
        /// Hands the conversation back as it was; `Some` aborts the pass as it does.
        struct Same(Option<Cancel>);
        #[async_trait]
        impl Compactor for Same {
            fn estimate_tokens(&self, _: &[AgentMessage]) -> u64 {
                0
            }
            async fn reduces(&self, _: &CompactRequest<'_>) -> bool {
                true
            }
            async fn compact(&self, request: CompactRequest<'_>) -> Result<CompactOutput, CompactError> {
                if let Some(cancel) = &self.0 {
                    cancel.abort("stopped");
                }
                Ok(CompactOutput {
                    messages: request.messages.to_vec(),
                    usage: Some(mixdog_core_api::domain::provider::Usage { input_tokens: 5, ..Default::default() }),
                    input_excludes_cache: false,
                    dropped_count: 0,
                    dropped: None,
                    skipped: false,
                    pipeline_ms: 1.0,
                    summary_ms: None,
                    summary_route: None,
                })
            }
        }
        #[async_trait]
        impl CompactorSource for Same {
            async fn compactor(&self, _: &ThreadId, _: &Header, _: &[Value], _: CompactorInput) -> Option<Arc<dyn Compactor>> {
                Some(Arc::new(Same(self.0.clone())))
            }
        }
        /// The session as it stands when the pass ends, the change its commit wrote and the one its failure did.
        struct Live(Header, Vec<(ItemId, Value)>, Mutex<Option<HeaderChange>>, Mutex<Option<HeaderChange>>);
        #[async_trait]
        impl PassTranscript for Live {
            async fn context(&self, _: &ThreadId) -> Result<Vec<(ItemId, Value)>, CoreError> {
                Ok(self.1.clone())
            }
            async fn commit(
                &self,
                _: &ThreadId,
                _: Vec<ItemId>,
                compaction: Option<Compaction>,
                header: CompactionHeader,
                cancel: &Cancel,
                _: (String, String),
            ) -> Result<CompactionCommit, CoreError> {
                assert!(compaction.is_none(), "nothing is replaced");
                if cancel.is_aborted() {
                    return Ok(CompactionCommit::Moved);
                }
                *self.2.lock().unwrap() = Some(header(&self.0, &[]));
                Ok(CompactionCommit::Applied)
            }
            async fn update_header(&self, _: &ThreadId, update: HeaderUpdate) -> Result<(), CoreError> {
                *self.3.lock().unwrap() = Some(update(&self.0));
                Ok(())
            }
        }
        let read = make_header("anthropic", true);
        let mut live = read.clone();
        live.extend(json!({ "totalInputTokens": 1_000, "lastContextTokens": 70, "compaction": { "compactCount": 3 } }).as_object().cloned().unwrap());
        let rows = make_rows(&base_latest);
        for aborts in [false, true] {
            let cancel = Cancel::default();
            host.parts.compactors = Arc::new(Same(aborts.then(|| cancel.clone())));
            let tx = Live(live.clone(), rows.clone(), Mutex::new(None), Mutex::new(None));
            let result = host.pass(&thread, "manual", false, true, make_snapshot(read.clone(), &rows), &tx, &cancel).await.unwrap().unwrap();
            assert_eq!(result["changed"], json!(false), "{result}");
            let written = tx.2.lock().unwrap().take();
            assert_eq!((written.is_none(), result.get("error").is_some()), (aborts, aborts), "{result}");
            if let Some(HeaderChange { set, .. }) = written {
                assert_eq!((&set["totalInputTokens"], &set["lastContextTokens"]), (&json!(1_005), &json!(0)));
                assert_eq!(set["compaction"]["compactCount"], json!(3));
                assert!(!set.contains_key("cacheTailBook"), "no history was retired");
            }
        }
        // One that ends on a session gone to another route writes none of its plan's figures there: the header its failure is
        // written over decides, not one read before a route move that write waits behind.
        for (model, recorded) in [("m", true), ("other", false)] {
            let cancel = Cancel::default();
            host.parts.compactors = Arc::new(Same(Some(cancel.clone())));
            let mut now = live.clone();
            now.insert("model".into(), json!(model));
            host.parts.threads = Arc::new(Stored(live.clone(), Arc::default()));
            let tx = Live(now, rows.clone(), Mutex::new(None), Mutex::new(None));
            host.pass(&thread, "manual", false, true, make_snapshot(read.clone(), &rows), &tx, &cancel).await.unwrap().unwrap();
            let written = tx.3.lock().unwrap().take().expect("the usage is counted").set;
            assert_eq!((&written["totalInputTokens"], written.contains_key("compaction")), (&json!(1_005), recorded));
        }
        return;
    }

    if let Passes::ForegroundStopsPrep = passes {
        /// The background summary being written: when its request goes, it notes how many foreground summaries had been asked.
        struct Writing(Arc<AtomicUsize>, Arc<Mutex<Option<usize>>>);
        impl Drop for Writing {
            fn drop(&mut self) {
                *self.1.lock().unwrap() = Some(self.0.load(Ordering::SeqCst));
            }
        }
        let prep = Arc::new(mixdog_agent::compact::prep::SummaryPrep::new());
        host.parts.compactors = Arc::new(Compactors {
            world: None,
            replies: replies.clone(),
            calls: calls.clone(),
            failed_room: failed_room.clone(),
            prep: prep.clone(),
            prepared: prepared.clone(),
            custom: false,
        });
        let ended_after = Arc::new(Mutex::new(None));
        let writing = Writing(calls.clone(), ended_after.clone());
        assert!(prep.idle(thread.as_str(), &[], "anthropic", "m", Ok(()), &|| true, move |_| {
            Box::pin(async move {
                let _writing = writing;
                std::future::pending().await
            })
        }));
        let header = make_header("anthropic", true);
        let rows = make_rows(&base_latest);
        let tx = Transcript { header: header.clone(), rows: Mutex::new(rows.clone()), commits: AtomicUsize::new(0) };
        replies.lock().unwrap().push_back(CONCISE_SUMMARY.to_owned());
        let result = host.pass(&thread, "manual", false, true, make_snapshot(header, &rows), &tx, &cancel).await.unwrap().unwrap();
        assert_eq!(result["changed"], json!(true), "{result}");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "the pass wrote its own summary");
        assert_eq!(*ended_after.lock().unwrap(), Some(0), "the background summary ended before the pass asked for its own");
        assert!(!prep.holds());
        return;
    }

    if let Passes::CustomRefusesPrepared = passes {
        let header = make_header("anthropic", true);
        let mut rows = make_rows(&base_latest);
        rows[0].1["content"] = json!("older message ".repeat(mixdog_agent::compact::summary_run::SUMMARY_OUTPUT_TOKENS as usize));
        let messages: Vec<AgentMessage> = rows.iter().map(|(_, row)| message_of(row).unwrap()).collect();
        // The idle auto-clear's pass over a summary held for it: written ahead by the conversation's own model.
        for custom in [false, true] {
            let prep = Arc::new(mixdog_agent::compact::prep::SummaryPrep::new());
            host.parts.compactors = Arc::new(Compactors {
                world: None,
                replies: replies.clone(),
                calls: calls.clone(),
                failed_room: failed_room.clone(),
                prep: prep.clone(),
                prepared: prepared.clone(),
                custom,
            });
            let written = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let wrote = written.clone();
            assert!(prep.idle(thread.as_str(), &messages, "anthropic", "m", Ok(()), &|| true, move |_| {
                Box::pin(async move {
                    wrote.store(true, Ordering::SeqCst);
                    Ok(Handoff { text: CONCISE_SUMMARY.to_owned(), usage: None, input_excludes_cache: false, summary_ms: 1.0, route: None })
                })
            }));
            while !written.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
            assert!(prep.holds(), "the summary written ahead is held");
            calls.store(0, Ordering::SeqCst);
            replies.lock().unwrap().clear();
            replies.lock().unwrap().push_back(CONCISE_SUMMARY.to_owned());
            let tx = Transcript { header: header.clone(), rows: Mutex::new(rows.clone()), commits: AtomicUsize::new(0) };
            let result = host.pass(&thread, "auto_clear", true, false, make_snapshot(header.clone(), &rows), &tx, &cancel).await.unwrap().unwrap();
            assert_eq!(result["changed"], json!(true), "{result}");
            assert_eq!(result.get("preparedSummary") == Some(&json!(true)), !custom, "custom={custom}: {result}");
            assert_eq!(calls.load(Ordering::SeqCst), usize::from(custom), "custom={custom}: a custom mode writes its own summary");
            assert!(!prep.holds(), "custom={custom}: the held summary is let go either way");
        }
        return;
    }

    if let Passes::HeirStopsPrep = passes {
        /// The background summary being written: when its request goes, it notes how many foreground summaries had been asked.
        struct Writing(Arc<AtomicUsize>, Arc<Mutex<Option<usize>>>);
        impl Drop for Writing {
            fn drop(&mut self) {
                *self.1.lock().unwrap() = Some(self.0.load(Ordering::SeqCst));
            }
        }
        let prep = Arc::new(mixdog_agent::compact::prep::SummaryPrep::new());
        host.parts.compactors = Arc::new(Compactors {
            world: None,
            replies: replies.clone(),
            calls: calls.clone(),
            failed_room: failed_room.clone(),
            prep: prep.clone(),
            prepared: prepared.clone(),
            custom: false,
        });
        let header = make_header("anthropic", false);
        let written = Arc::new(Mutex::new(None));
        host.parts.threads = Arc::new(Stored(header, written.clone()));
        let ended_after = Arc::new(Mutex::new(None));
        let writing = Writing(calls.clone(), ended_after.clone());
        assert!(prep.idle(thread.as_str(), &[], "anthropic", "m", Ok(()), &|| true, move |_| {
            Box::pin(async move {
                let _writing = writing;
                std::future::pending().await
            })
        }));
        let rows: Vec<Value> = make_rows(&base_latest).into_iter().map(|(_, row)| row).collect();
        replies.lock().unwrap().push_back(CONCISE_SUMMARY.to_owned());
        let carried = host.compact_for_heir(&thread, &rows, 100_000, true, None).await.unwrap().expect("the carry is compacted");
        assert!(!carried.is_empty());
        assert!(written.lock().unwrap().is_none(), "the source thread is not written");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "the heir's pass wrote its own summary");
        assert_eq!(*ended_after.lock().unwrap(), Some(0), "the background summary ended before the heir's pass asked for its own");
        assert!(!prep.holds());
        return;
    }

    let probe_header = make_header(ACP_ANTIGRAVITY, false);
    let probe_rows = make_rows(&base_latest);
    let probe_tx = Transcript { header: probe_header.clone(), rows: Mutex::new(probe_rows.clone()), commits: AtomicUsize::new(0) };
    replies.lock().unwrap().push_back(CONCISE_SUMMARY.to_owned());
    let probe_res = host.pass(&thread, "manual", false, true, make_snapshot(probe_header, &probe_rows), &probe_tx, &cancel).await.unwrap().unwrap();
    assert_eq!(probe_res["changed"], json!(true));
    let probe_msgs: Vec<_> = probe_tx.rows.lock().unwrap().iter().map(|(_, r)| message_of(r).unwrap()).collect();
    let base_header_bytes = fresh_prompt_text_bytes(&project_for_wire(&probe_msgs)) - (2 + CONCISE_SUMMARY.len());
    calls.store(0, Ordering::SeqCst);
    hook_triggers.lock().unwrap().clear();

    let tight_prompt = format!("{base_latest}{}", "x".repeat(PROMPT_TEXT_LIMIT - 180 - base_header_bytes));
    let overflowing_summary = format!("{CONCISE_SUMMARY}\n- {}", "y".repeat(300));
    let tight_rows = make_rows(&tight_prompt);

    // Scheduled pre-switch pass (trigger = "manual", require_reduction = false, summarize = false) on old ACP route
    // respects the armed 180B room floor with zero summary calls while keeping hook name "manual".
    *failed_room.lock().unwrap() = Some(180);
    replies.lock().unwrap().push_back(overflowing_summary);
    let acp_header = make_header(ACP_ANTIGRAVITY, false);
    let pre_switch_tx = Transcript { header: acp_header.clone(), rows: Mutex::new(tight_rows.clone()), commits: AtomicUsize::new(0) };
    let pre_switch_res =
        host.pass(&thread, "manual", false, false, make_snapshot(acp_header.clone(), &tight_rows), &pre_switch_tx, &cancel).await.unwrap().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 0, "scheduled pre-switch pass must respect ACP failed-room guard");
    assert_eq!(pre_switch_res["changed"], json!(false));
    assert_eq!(pre_switch_tx.commits.load(Ordering::SeqCst), 0);
    assert_eq!(*failed_room.lock().unwrap(), Some(180));
    assert_eq!(*hook_triggers.lock().unwrap(), ["manual"]);

    // Non-ACP route with the same scheduled pass (summarize = false) and armed room floor is unaffected.
    let non_acp_header = make_header("anthropic", true);
    let non_acp_tx = Transcript { header: non_acp_header.clone(), rows: Mutex::new(tight_rows.clone()), commits: AtomicUsize::new(0) };
    let non_acp_res = host.pass(&thread, "manual", false, false, make_snapshot(non_acp_header, &tight_rows), &non_acp_tx, &cancel).await.unwrap().unwrap();
    assert_eq!(non_acp_res["changed"], json!(true));
    assert_eq!(non_acp_tx.commits.load(Ordering::SeqCst), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // Explicit manual /compact (trigger = "manual", summarize = true) stays allowed on the same tight ACP thread,
    // emits no active-turn continuation, commits under 150k bytes, and clears the marker.
    *failed_room.lock().unwrap() = Some(180);
    replies.lock().unwrap().push_back(CONCISE_SUMMARY.to_owned());
    let manual_tx = Transcript { header: acp_header.clone(), rows: Mutex::new(tight_rows.clone()), commits: AtomicUsize::new(0) };
    let manual_res = host.pass(&thread, "manual", false, true, make_snapshot(acp_header, &tight_rows), &manual_tx, &cancel).await.unwrap().unwrap();
    assert_eq!(manual_res["changed"], json!(true), "explicit manual /compact must stay allowed: {manual_res}");
    assert_eq!(manual_res["freshContext"], json!(true));
    assert_eq!(manual_tx.commits.load(Ordering::SeqCst), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(*failed_room.lock().unwrap(), None);
    let after_msgs: Vec<_> = manual_tx.rows.lock().unwrap().iter().map(|(_, r)| message_of(r).unwrap()).collect();
    assert!(after_msgs.iter().any(|m| m.text().contains("OK599")));
    assert!(after_msgs.iter().all(|m| m.source != Some(Source::ActiveTurnContinuation)));
    assert!(fresh_prompt_text_bytes(&project_for_wire(&after_msgs)) <= PROMPT_TEXT_LIMIT);

    // The idle thread's summary is written ahead and held: nothing is committed until the auto-clear at the next send swaps
    // it in, with no summary request of its own, and its result says a held summary was used. Off by default: on here.
    let mut idle_header = make_header("anthropic", true);
    idle_header.insert("compaction".into(), json!({ "conversationThresholdTokens": 1, "idlePrecompute": true }));
    let idle_rows = make_rows(&base_latest);
    let idle_tx = Transcript { header: idle_header.clone(), rows: Mutex::new(idle_rows.clone()), commits: AtomicUsize::new(0) };
    replies.lock().unwrap().push_back(CONCISE_SUMMARY.replace("OK599", "IDLE42"));
    host.prepare_idle_on(&thread, make_snapshot(idle_header.clone(), &idle_rows), &idle_tx, &|| false).await;
    assert_eq!(prepared.load(Ordering::SeqCst), 0, "a turn began while it was built: no fork is sent");
    host.prepare_idle_on(&thread, make_snapshot(idle_header.clone(), &idle_rows), &idle_tx, &|| true).await;
    assert_eq!(idle_tx.commits.load(Ordering::SeqCst), 0, "nothing is applied while the thread sits idle");
    let summaries = calls.load(Ordering::SeqCst);
    let idle_res = host.pass(&thread, "auto_clear", true, false, make_snapshot(idle_header, &idle_rows), &idle_tx, &cancel).await.unwrap().unwrap();
    assert_eq!((idle_res["changed"].clone(), idle_res["preparedSummary"].clone()), (json!(true), json!(true)), "{idle_res}");
    assert_eq!(prepared.load(Ordering::SeqCst), 1);
    assert_eq!(calls.load(Ordering::SeqCst), summaries, "the swap sends no summary request");
    let swapped: Vec<_> = idle_tx.rows.lock().unwrap().iter().map(|(_, r)| message_of(r).unwrap()).collect();
    assert!(swapped.iter().any(|m| m.text().contains("IDLE42")), "the held summary is the compaction's");
}
