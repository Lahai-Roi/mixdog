//! Tool results: failure rows, error classification, offload, cache writes and loop timing.

use super::*;

/// The calls the loop reported to the host's failure log.
#[derive(Default)]
struct FailureLog(Mutex<Vec<mixdog_agent::env::FailedCall>>);

impl mixdog_agent::env::ToolFailureLog for FailureLog {
    fn failed(&self, call: mixdog_agent::env::FailedCall) {
        self.0.lock().unwrap().push(call);
    }

    fn stall_abort(&self, _ctx: serde_json::Map<String, serde_json::Value>) {
        panic!("the agent loop never records a watchdog stop: its host's watchdog does");
    }
}

/// A gate whose surface refuses `blocked` before any call is dispatched.
struct BlockedSurface;

#[async_trait]
impl ToolGate for BlockedSurface {
    async fn check_call(&self, _call_id: &str, _call: &GateCall) -> GateDecision {
        GateDecision::Allow
    }
    fn pre_dispatch_deny(&self, call: &GateCall) -> Option<String> {
        (call.name == "blocked").then(|| "Error: tool \"blocked\" is not available in this session.".to_owned())
    }
}

/// Answers `Error: …` as a normal return, as the delegated-agent and skill tools do.
struct ErrorText(ToolSpec);

#[async_trait]
impl Tool for ErrorText {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        Ok(ToolOutput { parts: vec![ToolPart::Text("Error: agent: unknown type \"x\"".into())], ..ToolOutput::default() })
    }
}

/// Answers `Error: …` text the tool itself declares a success (an MCP result without `isError`).
struct ExplicitSuccessText(ToolSpec);

#[async_trait]
impl Tool for ExplicitSuccessText {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        Ok(ToolOutput { parts: vec![ToolPart::Text("Error: not a failure".into())], explicit_success: true, ..ToolOutput::default() })
    }
}

/// Answers `loaded` with the follow-up body `BODY` and an empty follow-up, as `Skill` answers.
struct SkillBody(ToolSpec);

#[async_trait]
impl Tool for SkillBody {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        let follow_up = |text: &str| FollowUpMessage { text: text.into(), meta: None };
        Ok(ToolOutput { parts: vec![ToolPart::Text("loaded".into())], follow_up_messages: vec![follow_up("BODY"), follow_up("  ")], ..ToolOutput::default() })
    }
}

/// Answers `Error: ` and 100,000 more characters as a normal return.
struct LongErrorText(ToolSpec);

#[async_trait]
impl Tool for LongErrorText {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        Ok(ToolOutput { parts: vec![ToolPart::Text(format!("Error: {}", "x".repeat(100_000)))], ..ToolOutput::default() })
    }
}

/// An artifact store whose writes land.
struct Persisting;

#[async_trait]
impl mixdog_agent::offload::ArtifactStore for Persisting {
    async fn persist(&self, content: &str) -> Option<mixdog_agent::offload::Artifact> {
        self.preview(content).await
    }
    async fn preview(&self, content: &str) -> Option<mixdog_agent::offload::Artifact> {
        Some(mixdog_agent::offload::Artifact {
            display_path: "/art/x.txt".into(),
            path: "/art/x.txt".into(),
            lines: content.split('\n').count(),
            sha256: "ab".repeat(32),
        })
    }
}

// Expected values: `fixtures/agent/leaked-toolcall/record.mjs` (the real agent loop over the route's real decoder).

/// Three refused calls leave the fourth waiting on outcomes that are only recorded after the decision pass; it is
/// decided again once they are, instead of the batch ending without its result.
#[tokio::test]
async fn a_call_waiting_on_refused_earlier_calls_is_decided_again_and_runs() {
    let mut h = Harness::new(vec![
        turn(vec![
            call("c1", "blocked", json!({"n": 1})),
            call("c2", "blocked", json!({"n": 2})),
            call("c3", "blocked", json!({"n": 3})),
            call("c4", "echo", json!({"n": 4})),
            done(StopReason::ToolUse),
        ]),
        turn(vec![text("ok"), done(StopReason::EndTurn)]),
    ]);
    h.gate = Arc::new(BlockedSurface);
    let output = finish(h.run(config(), vec![Echo::tool()], vec![AgentMessage::user("go")])).await;
    let refusal = "Error: tool \"blocked\" is not available in this session.";
    assert_eq!(
        dump(&output.transcript)[2..],
        [
            format!("tool#c1(Error):{refusal}"),
            format!("tool#c2(Error):{refusal}"),
            format!("tool#c3(Error):{refusal}"),
            "tool#c4(Normal):echo:{\"n\":4}".to_owned(),
        ]
    );
}

/// A batch whose calls fail and succeed in turn answers every call, each with its own result, in call order, and the
/// next request goes out.
#[tokio::test]
async fn a_batch_with_failed_and_succeeded_calls_answers_each_in_call_order() {
    let h = Harness::new(vec![
        turn(vec![call("c1", "boom", json!({})), call("c2", "echo", json!({"n": 2})), call("c3", "boom", json!({})), done(StopReason::ToolUse)]),
        turn(vec![text("ok"), done(StopReason::EndTurn)]),
    ]);
    let output = finish(h.run(config(), vec![Boom::tool(), Echo::tool()], vec![AgentMessage::user("go")])).await;
    let rows: Vec<(String, String)> = output.transcript.iter().filter_map(|m| m.tool_call_id().map(|id| (id.to_owned(), m.text()))).collect();
    assert_eq!(
        rows,
        [("c1".to_owned(), "Error: boom".to_owned()), ("c2".to_owned(), "echo:{\"n\":2}".to_owned()), ("c3".to_owned(), "Error: boom".to_owned()),]
    );
    assert_eq!(output.response.content, "ok");
}

/// `classifyToolReturn`: a tool's own `explicitSuccess` keeps text that starts `Error:` a normal result: not an error to
/// the provider, nothing in the failure log.
#[tokio::test]
async fn an_explicit_success_is_not_classified_by_its_wording() {
    let mut h = Harness::new(vec![turn(vec![call("c1", "agent", json!({})), done(StopReason::ToolUse)]), turn(vec![text("ok"), done(StopReason::EndTurn)])]);
    let log = Arc::new(FailureLog::default());
    h.failures = Some(log.clone());
    let mut agent = Echo(Echo::tool().spec().clone());
    agent.0.name = "agent".into();
    let output = finish(h.run(config(), vec![Arc::new(ExplicitSuccessText(agent.0))], vec![AgentMessage::user("go")])).await;
    assert_eq!(dump(&output.transcript)[2..3], ["tool#c1(Normal):Error: not a failure".to_owned()]);
    assert!(log.0.lock().unwrap().is_empty());
}

/// A tool that answers `Error: …` instead of failing has failed: its failures count toward the repeat-failure guard, and
/// the fourth identical call is not run.
#[tokio::test]
async fn a_tool_answering_error_text_counts_toward_the_repeat_failure_guard() {
    let round = |id: &str| turn(vec![call(id, "agent", json!({"type": "x"})), done(StopReason::ToolUse)]);
    let h = Harness::new(vec![round("c1"), round("c2"), round("c3"), round("c4"), turn(vec![text("ok"), done(StopReason::EndTurn)])]);
    let mut agent = Echo(Echo::tool().spec().clone());
    agent.0.name = "agent".into();
    let output = finish(h.run(config(), vec![Arc::new(ErrorText(agent.0))], vec![AgentMessage::user("go")])).await;
    let fourth = output.transcript.iter().find(|m| m.tool_call_id() == Some("c4")).expect("the fourth call is answered");
    assert!(fourth.text().starts_with("[repeat-failure-guard]"), "{}", fourth.text());
}

/// `flushNewMessages` and `isValidNewMessage`: two Skill calls of one batch that inject the same body add it once, and
/// an empty follow-up adds no message.
#[tokio::test]
async fn a_skill_body_already_in_the_messages_is_not_added_again() {
    let h = Harness::new(vec![
        turn(vec![call("c1", "skill", json!({"n": 1})), call("c2", "skill", json!({"n": 2})), done(StopReason::ToolUse)]),
        turn(vec![text("ok"), done(StopReason::EndTurn)]),
    ]);
    let mut skill = Echo(Echo::tool().spec().clone());
    skill.0.name = "skill".into();
    let output = finish(h.run(config(), vec![Arc::new(SkillBody(skill.0))], vec![AgentMessage::user("go")])).await;
    let injected: Vec<String> = output.transcript.iter().filter(|m| m.source == Some(Source::Skill)).map(AgentMessage::text).collect();
    assert_eq!(injected, ["BODY".to_owned()]);
}

#[tokio::test]
async fn post_batch_sees_committed_results_and_follow_ups_and_skips_failed_commits() {
    struct PostBatch(Arc<Sink>, Arc<Observer>);
    #[async_trait]
    impl ToolHooks for PostBatch {
        async fn after_batch(&self, count: usize) -> Option<String> {
            assert_eq!(count, 1);
            assert!(self.1.events().iter().any(|event| matches!(event, RunEvent::ToolResult { call_id, .. } if call_id == "c1")));
            let committed = self.0.committed.lock().unwrap();
            let [.., result, follow_up] = committed.as_slice() else { panic!("batch not committed") };
            assert_eq!(result.tool_call_id(), Some("c1"));
            assert_eq!(follow_up.source, Some(Source::Skill));
            assert_eq!(follow_up.text(), "BODY");
            Some("  review  ".into())
        }
    }
    for (provider, refuse_source) in [("scripted", None), ("acp-antigravity", None), ("scripted", Some(Source::Skill))] {
        let mut h = Harness::new(vec![
            turn(vec![call("c1", "skill", json!({})), done(StopReason::ToolUse)]),
            turn(vec![text("ok"), done(StopReason::EndTurn)]),
        ]);
        Arc::get_mut(&mut h.provider).unwrap().id = ProviderId::from(provider);
        Arc::get_mut(&mut h.sink).unwrap().refuse_source = refuse_source;
        h.hooks = Some(Arc::new(PostBatch(h.sink.clone(), h.observer.clone())));
        let run = h.run(config(), vec![Arc::new(SkillBody(Echo::named("skill").spec().clone()))], vec![AgentMessage::user("go")]);
        if refuse_source.is_some() {
            let failure = run.run().await.expect_err("the skill follow-up commit was refused");
            assert!(matches!(failure.error, AgentError::Commit(_)));
            assert_eq!(failure.transcript.last().unwrap().tool_call_id(), Some("c1"));
        } else {
            let output = finish(run).await;
            let notes: Vec<_> = output.transcript.iter().filter(|m| m.source == Some(Source::Hook)).map(AgentMessage::text).collect();
            assert_eq!(notes, ["<system-reminder>\nreview\n</system-reminder>"]);
        }
    }
}

/// Node: `execute-call.mjs:17-20`, `finalize.mjs:238`; recorded as the tool-failures scenario "a returned error that is offloaded".
#[tokio::test]
async fn an_offloaded_returned_error_keeps_its_failure_row() {
    let mut h = Harness::new(vec![turn(vec![call("c1", "big", json!({})), done(StopReason::ToolUse)]), turn(vec![text("ok"), done(StopReason::EndTurn)])]);
    let log = Arc::new(FailureLog::default());
    h.failures = Some(log.clone());
    h.artifacts = Some(Arc::new(Persisting));
    let mut big = Echo(Echo::tool().spec().clone());
    big.0.name = "big".into();
    let output = finish(h.run(config(), vec![Arc::new(LongErrorText(big.0))], vec![AgentMessage::user("go")])).await;
    let result = &output.transcript[2];
    assert!(result.text().starts_with("[tool output offloaded: big → /art/x.txt"), "{}", result.text());
    assert_eq!(result.tool_kind, Some(ToolKind::Error));
    let seen: Vec<String> = log.0.lock().unwrap().iter().map(|c| c.result_text.clone()).collect();
    assert_eq!(seen, [result.text()]);
    // The message the turn sent is the one the next turn reads back from its stored row: a result whose kind became an
    // error says so itself, or the next request's prefix differs from the sent one and the prefix guard refuses the turn
    // (`Session state changed unexpectedly.`).
    assert!(result.message.is_error, "a returned error is an error message");
    let stored = mixdog_agent::message_row::message_of(&mixdog_agent::message_row::row_of(result)).unwrap();
    assert_eq!(format!("{:?}", stored.message), format!("{:?}", result.message));
}

/// Answers 100,000 characters.
struct Long(ToolSpec);

#[async_trait]
impl Tool for Long {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        Ok(ToolOutput { parts: vec![ToolPart::Text("x".repeat(100_000))], ..ToolOutput::default() })
    }
}

/// Answers a text and a picture.
struct Picture(ToolSpec);

#[async_trait]
impl Tool for Picture {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        let image =
            ToolPart::Image { mime: "image/png".into(), data: mixdog_core_api::domain::tool::ImageData::Bytes(vec![1, 2, 3]), width: None, height: None };
        Ok(ToolOutput { parts: vec![ToolPart::Text("the page".into()), image], ..ToolOutput::default() })
    }
}

/// An attachment store that takes every picture.
struct TakesPictures;

#[async_trait]
impl mixdog_agent::offload::ImageCompactor for TakesPictures {
    async fn compact(&self, _data: &str, mime: &str) -> mixdog_agent::offload::ImageOutcome {
        mixdog_agent::offload::ImageOutcome::Stored { reference: "ab".repeat(32), mime: mime.to_owned(), note: None }
    }
}

/// Tells the end of the background task `job-1`, as `task` does.
struct TellsAnEnd(ToolSpec);

#[async_trait]
impl Tool for TellsAnEnd {
    fn spec(&self) -> &ToolSpec {
        &self.0
    }
    async fn call(&self, _ctx: &ToolContext, _args: JsonValue) -> ToolOutcome {
        let meta = json!({ "code": "task-completion", "executionId": "job-1", "status": "completed" });
        Ok(ToolOutput { parts: vec![ToolPart::Text("exit 0".into())], meta: Some(meta), ..ToolOutput::default() })
    }
}

/// A stop while a call of the batch still runs keeps what the finished ones would have stored: a long result as its
/// pointer, a picture with its picture, an answer that reads as an error as one, the notice of a call refused for its
/// arguments, and a short text whether or not its early notice came before the stop. The call the stop ended keeps nothing.
#[tokio::test]
async fn a_stopped_batch_keeps_its_finished_results_as_it_would_have_stored_them() {
    let named = |name: &str| Echo::named(name).spec().clone();
    let h = Harness::new(vec![turn(vec![
        call("c1", "big", json!({})),
        call("c2", "picture", json!({})),
        call("c3", "told", json!({})),
        call("c4", "fails", json!({})),
        call("c5", "echo", json!({ "__invalidToolArgs": true, "__rawArguments": "{\"a\":" })),
        call("c6", "hang", json!({})),
        done(StopReason::ToolUse),
    ])]);
    let mut env = h.run_env();
    env.artifacts = Some(Arc::new(Persisting));
    env.images = Some(Arc::new(TakesPictures));
    let tools: Vec<Arc<dyn Tool>> = vec![
        Arc::new(Long(named("big"))),
        Arc::new(Picture(named("picture"))),
        Arc::new(TellsAnEnd(named("told"))),
        Arc::new(ErrorText(named("fails"))),
        Echo::tool(),
        Hang::tool(),
    ];
    let names = tools.iter().map(|tool| tool.spec().name.clone()).collect();
    let messages = vec![AgentMessage::user("go")];
    let run = Run::new(env, h.cancel.clone(), h.provider.clone(), ToolSet::with_builtins(tools, names), h.tool_env(), config(), messages, RunCarry::default());
    let task = tokio::spawn(run.run());
    let told = |id: &str| h.observer.events().iter().any(|e| matches!(e, RunEvent::EarlyResult(m) if m.tool_call_id() == Some(id)));
    let in_batch = || h.observer.events().iter().any(|e| matches!(e, RunEvent::ToolPhase(ToolPhase::Started)));
    while !["c1", "c2", "c3", "c4"].into_iter().all(told) || !in_batch() {
        tokio::task::yield_now().await;
    }
    // The refusal of c5 is told nowhere: its call has long ended by now.
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    h.cancel.cancel();
    assert!(matches!(task.await.unwrap().expect_err("aborted").error, AgentError::Aborted));

    let kept = h.observer.handed_on.lock().unwrap().clone();
    assert_eq!(kept.iter().map(|m| m.tool_call_id().unwrap_or_default()).collect::<Vec<_>>(), ["c1", "c2", "c3", "c4", "c5"]);
    assert!(kept[0].text().starts_with("[tool output offloaded: big → /art/x.txt"), "{}", kept[0].text());
    let Content::Parts(parts) = &kept[1].message.content else { panic!("{:?}", kept[1].message.content) };
    assert!(
        matches!(&parts[..], [mixdog_core_api::domain::provider::ContentPart::Text(text, _), mixdog_core_api::domain::provider::ContentPart::File { .. }] if text == "the page"),
        "{parts:?}"
    );
    assert_eq!((kept[2].text().as_str(), kept[2].tool_kind), ("exit 0", Some(ToolKind::Normal)));
    assert_eq!(kept[2].tool_meta.as_ref().map(|meta| &meta["executionId"]), Some(&json!("job-1")), "the task's end is told: it starts no turn");
    assert_eq!(kept[3].tool_kind, Some(ToolKind::Error), "{}", kept[3].text());
    assert!(kept[4].text().contains("could not be parsed") && kept[4].tool_kind == Some(ToolKind::Error), "{}", kept[4].text());
}
/// A failed call's stored assistant turn gets its full command text back, so the model retries its own draft; a call that
/// succeeded keeps the stored marker.
#[tokio::test]
async fn a_failed_call_keeps_its_full_command_in_the_stored_turn_and_a_succeeded_one_its_marker() {
    let long = format!("{}{}", "a".repeat(400), "z".repeat(10_000));
    let h = Harness::new(vec![
        turn(vec![call("c1", "boom", json!({ "command": long })), call("c2", "echo", json!({ "command": long })), done(StopReason::ToolUse)]),
        turn(vec![text("ok"), done(StopReason::EndTurn)]),
    ]);
    let output = finish(h.run(config(), vec![Boom::tool(), Echo::tool()], vec![AgentMessage::user("go")])).await;
    let assistant = output.transcript.iter().find(|m| m.tool_calls().iter().any(|c| c.id == "c1")).expect("the assistant turn");
    let command = |id: &str| assistant.tool_calls().iter().find(|c| c.id == id).unwrap().arguments["command"].as_str().unwrap().to_owned();
    assert_eq!(command("c1"), long, "the failed call's draft is restored");
    assert!(command("c2").starts_with("[mixdog compacted command:"), "{}", command("c2"));
}
