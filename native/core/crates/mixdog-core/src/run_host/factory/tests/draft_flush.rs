use super::*;

/// The reply's text that streamed inside the draft throttle is drafted before the reply's row is written
/// (`PortSink::commit` writes the waiting draft first): a process that dies with the row's write under way recovers that
/// text from the draft. Both deltas come right after the send's own draft write, so the throttle holds them until the commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replys_throttled_text_is_drafted_before_its_row_is_written() {
    let provider = scripted_rounds(vec![vec![
        StreamEvent::TextDelta("streamed first, ".into()),
        StreamEvent::TextDelta("streamed last".into()),
        StreamEvent::Completed { stop: Some(StopReason::EndTurn), pricing_model: None, request_ms: None },
    ]]);
    let workspace = tempfile::tempdir().unwrap();
    let rig = Rig::new();
    let mut deps = rig.deps_parts(rig.store.clone());
    deps.runs = Arc::new(RunHostFactory::new(
        mixdog_services::task_reports::runtime_state::RuntimeLiveness::new(),
        mixdog_tools::web::NativeSearchUsageSinks::new(),
        Arc::new(Parts { provider: provider.clone(), workspace: workspace.path().to_path_buf(), more: Vec::new(), settle: None, effort: None }),
    ));
    let directory = SessionDirectory::new(Arc::new(deps));
    let reply = directory
        .request(request("thread/start", json!({ "opId": "op-start", "kind": "task", "projectPath": "/ws" }), "op-start"))
        .await
        .expect("thread/start");
    let Reply::Subscribe(subscribe) = reply else { panic!("thread/start subscribes") };
    let id = ThreadId::from(subscribe.result["thread"]["id"].as_str().expect("thread id"));
    let handle = directory.handle(&id).expect("loaded");
    let (arrived, go) =
        rig.store.hold_record(|record| matches!(record, Record::Item(item) if item.role.as_ref().is_some_and(|role| role.as_str() == "assistant")));
    handle.request(request("turn/start", json!({ "threadId": id, "opId": "op-1", "input": { "prompt": "go" } }), "op-1")).await.expect("turn/start");
    mixdog_core_session::session::testing::awaiting(|| "the reply row's write".to_owned(), arrived.notified()).await;
    let drafted: String =
        rig.store.draft_files(&id).iter().flat_map(|(_, bodies)| bodies.iter().filter_map(|body| body["text"].as_str().map(str::to_owned))).collect();
    go.send(()).expect("the held write waits");
    assert_eq!(drafted, "streamed first, streamed last", "the draft holds the reply's text while its row is written");
    eventually_on_awaiting(|| "the turn settled".to_owned(), &[handle.stepped()], || (!handle.turn_busy()).then_some(())).await;
}
