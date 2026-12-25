use super::*;
use crate::session::SessionDirectory;
use crate::session::testing::{Rig, lock};
use crate::session::tests::{request, start_thread, turn};
use mixdog_store::schema::blob::Slot;
use mixdog_store::schema::record::Record;
use std::sync::atomic::Ordering::SeqCst;

async fn append(handle: &SessionHandle, messages: Value) {
    handle
        .request(CoreRequest {
            method: Method("thread/inheritedRows/append"),
            params: json!({ "messages": messages }),
            op: None,
            ctx: CallContext::internal("test"),
        })
        .await
        .expect("append");
}

fn fail_copy(rig: &Rig) {
    *lock(&rig.store.fail_when) = Some((
        Box::new(
            |record| matches!(record, Record::Meta(meta) if matches!(&meta.change, Slot::Inline(change) if change.set.contains_key("inheritedFromSessionId"))),
        ),
        false,
    ));
}

#[tokio::test(start_paused = true)]
async fn ordinary_clear_recovers_the_original_without_fitting_or_summarizing_it() {
    let rig = Rig::new();
    *lock(&rig.inherit.basis) = Some((100, 200, true));
    rig.compaction.heir_fails.store(true, SeqCst);
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    let original = json!([{ "role": "user", "content": "question" }, { "role": "assistant", "content": "answer" }]);
    append(&source, original.clone()).await;
    source.request(request("thread/clear", json!({ "threadId": source.id, "opId": "clear" }), "clear")).await.expect("clear");
    assert!(directory.model_context(&source.id).read().await.unwrap().is_empty());
    let copies: Vec<_> = rig.store.log_ids().into_iter().filter(|id| id != &source.id).collect();
    assert_eq!(copies.len(), 1);
    let copied: Vec<_> = directory.model_context(&copies[0]).read().await.unwrap().into_iter().map(|(_, body)| body).collect();
    assert_eq!(json!(copied), original);
    assert!(lock(&rig.inherit.asked).is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_clear_whose_recovery_copy_rolls_back_leaves_the_source_intact() {
    let rig = Rig::new();
    rig.store.listed.store(true, SeqCst);
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "keep me" }])).await;
    fail_copy(&rig);
    let clear = source.request(request("thread/clear", json!({ "threadId": source.id, "opId": "clear" }), "clear")).await;
    assert!(matches!(clear, Err(CoreError::BarrierFailed { .. })), "{clear:?}");
    assert_eq!(directory.model_context(&source.id).read().await.unwrap()[0].1["content"], "keep me");
}

#[tokio::test(start_paused = true)]
async fn a_new_fork_does_not_acknowledge_a_copy_that_rolled_back() {
    let rig = Rig::new();
    rig.store.listed.store(true, SeqCst);
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "keep me" }])).await;
    fail_copy(&rig);
    let fork = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork" }), "fork")).await;
    assert!(matches!(fork, Err(CoreError::BarrierFailed { .. })), "{fork:?}");
    assert_eq!(directory.loaded_ids(), [source.id.clone()]);
}

#[tokio::test(start_paused = true)]
async fn a_fork_does_not_carry_the_live_turns_precommitted_prompt() {
    use crate::session::seams::RunOutcome;
    let rig = Rig::new();
    let arrived = Arc::new(tokio::sync::Notify::new());
    let finish = Arc::new(tokio::sync::Notify::new());
    rig.set_script(Arc::new({
        let (arrived, finish) = (arrived.clone(), finish.clone());
        move |run| {
            let (arrived, finish) = (arrived.clone(), finish.clone());
            Box::pin(async move {
                run.port.input_durable().await.expect("precommitted prompt");
                arrived.notify_one();
                finish.notified().await;
                RunOutcome::Completed(Default::default())
            })
        }
    }));
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "completed" }])).await;
    turn(&source, "in flight", "turn").await;
    arrived.notified().await;
    let fork = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork" }), "fork")).await;
    finish.notify_one();
    let Reply::Value(fork) = fork.expect("fork") else { panic!("fork reply") };
    let heir = ThreadId::from(fork["thread"]["id"].as_str().expect("heir id"));
    let rows = directory.model_context(&heir).read().await.expect("heir context");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].1["content"], "completed");
}

/// The heir's tool surface is composed between the fork's plan and its read of the source: what the running turn stores
/// meanwhile, on disk or still on its way there, is not of the conversation the fork takes and does not refuse it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_of_a_running_source_takes_the_completed_turns_while_the_running_one_stores_rows() {
    use crate::session::seams::RunOutcome;
    struct RowsMeanwhile {
        commit: Arc<tokio::sync::Notify>,
        stored: Arc<tokio::sync::Notify>,
    }
    #[async_trait::async_trait]
    impl crate::session::EmptyToolSurface for RowsMeanwhile {
        async fn refresh_empty(&self, _: &ThreadId) -> Result<bool, String> {
            self.commit.notify_one();
            crate::session::testing::awaiting(|| "the running turn's row".to_owned(), self.stored.notified()).await;
            Ok(true)
        }
    }
    for held in [false, true] {
        let rig = Rig::new();
        let [arrived, commit, stored, finish] = [(); 4].map(|()| Arc::new(tokio::sync::Notify::new()));
        rig.set_script(Arc::new({
            let (arrived, commit, stored, finish) = (arrived.clone(), commit.clone(), stored.clone(), finish.clone());
            move |run| {
                let (arrived, commit, stored, finish) = (arrived.clone(), commit.clone(), stored.clone(), finish.clone());
                Box::pin(async move {
                    run.port.input_durable().await.expect("precommitted prompt");
                    arrived.notify_one();
                    commit.notified().await;
                    let body = json!({ "role": "assistant", "content": "in flight answer" });
                    let row = crate::session::ItemCommit {
                        iid: mixdog_core_api::ids::ItemId::from("in-flight"),
                        role: Some("assistant".into()),
                        model: true,
                        visible: true,
                        body,
                        prompt: None,
                    };
                    run.port.commit_item(row).await.expect("the running turn's row");
                    stored.notify_one();
                    finish.notified().await;
                    RunOutcome::Completed(Default::default())
                })
            }
        }));
        let gate = held.then(|| rig.store.hold_record(|record| matches!(record, Record::Item(item) if item.iid.as_str() == "in-flight")));
        let mut deps = rig.deps_parts(rig.store.clone());
        deps.empty_surface =
            Arc::new(RowsMeanwhile { commit: commit.clone(), stored: gate.as_ref().map_or_else(|| stored.clone(), |(arrived, _)| arrived.clone()) });
        let directory = SessionDirectory::new(Arc::new(deps));
        let source = start_thread(&directory).await;
        append(&source, json!([{ "role": "user", "content": "completed" }])).await;
        turn(&source, "in flight", "turn").await;
        arrived.notified().await;
        let fork = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork" }), "fork")).await;
        if let Some((_, go)) = gate {
            go.send(()).expect("the held row goes on");
        }
        finish.notify_one();
        let Reply::Value(fork) = fork.unwrap_or_else(|error| panic!("held {held}: {error:?}")) else { panic!("fork reply") };
        let heir = ThreadId::from(fork["thread"]["id"].as_str().expect("heir id"));
        let rows = directory.model_context(&heir).read().await.expect("heir context");
        assert_eq!(rows.iter().map(|(_, row)| row["content"].clone()).collect::<Vec<_>>(), ["completed"], "held {held}");
        directory.shutdown().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_compacting_fork_of_a_running_source_is_made_from_its_committed_turns() {
    use crate::session::seams::RunOutcome;
    let rig = Rig::new();
    let arrived = Arc::new(tokio::sync::Notify::new());
    let finish = Arc::new(tokio::sync::Notify::new());
    rig.set_script(Arc::new({
        let (arrived, finish) = (arrived.clone(), finish.clone());
        move |run| {
            let (arrived, finish) = (arrived.clone(), finish.clone());
            Box::pin(async move {
                run.port.input_durable().await.expect("precommitted prompt");
                arrived.notify_one();
                finish.notified().await;
                RunOutcome::Completed(Default::default())
            })
        }
    }));
    *lock(&rig.inherit.budget) = Some(10_000);
    *lock(&rig.compaction.heir_rows) = Some(vec![json!({ "role": "user", "content": "summary" }), json!({ "role": "assistant", "content": "ok" })]);
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "completed" }])).await;
    turn(&source, "in flight", "turn").await;
    arrived.notified().await;
    let fork = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork", "compact": true }), "fork")).await;
    finish.notify_one();
    let Reply::Value(fork) = fork.expect("a running source forks compacted") else { panic!("fork reply") };
    assert_eq!(fork["compacted"], true);
    let seen = lock(&rig.compaction.heir_seen).clone();
    let conversation = crate::session::inheritance::inheritable(seen.concat());
    let contents: Vec<&str> = conversation.iter().filter_map(|row| row["content"].as_str()).collect();
    assert_eq!(contents, ["completed"], "the compactor is given the committed turns, not the in-flight prompt");
}

/// A compacting fork whose heir drops what is bound to the source's prefix (a thinking replay, an open tool round) gives the
/// compactor the rows the fit measured, after that rebinding (`fitConversationForHeir(carrySource, ...)`), never the source's own.
#[tokio::test(start_paused = true)]
async fn a_compacting_fork_summarizes_the_rows_rebound_to_the_heirs_prefix() {
    let rig = Rig::new();
    *lock(&rig.inherit.budget) = Some(10_000);
    *lock(&rig.compaction.heir_rows) = Some(vec![json!({ "role": "user", "content": "summary" }), json!({ "role": "assistant", "content": "ok" })]);
    let rebound = vec![json!({ "role": "user", "content": "q" }), json!({ "role": "assistant", "content": "a, its replay dropped" })];
    *lock(&rig.inherit.rebound) = Some(rebound.clone());
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "q" }, { "role": "assistant", "content": "a, with the source's replay" }])).await;
    let fork = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork", "compact": true }), "fork")).await;
    let Reply::Value(fork) = fork.expect("a compacting fork") else { panic!("fork reply") };
    assert_eq!(fork["compacted"], true);
    let seen = lock(&rig.compaction.heir_seen).clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(crate::session::inheritance::inheritable(seen[0].clone()), rebound);
}

#[tokio::test(start_paused = true)]
async fn a_fork_measures_its_rows_after_the_replay_bound_to_the_old_prefix_is_removed() {
    let rig = Rig::new();
    *lock(&rig.inherit.basis) = Some((1_000, 10, true));
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "q" }, { "role": "assistant", "content": "a" }])).await;
    source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork" }), "fork")).await.expect("fork");
    assert_eq!(*lock(&rig.inherit.bound_after), [0], "bound before the first measurement");
}

#[tokio::test(start_paused = true)]
async fn a_fork_does_not_replay_the_sources_effort_configuration() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    let snapshot = json!({ "version": 1, "provider": "openai", "model": "gpt-6", "mode": "responses", "initialEffort": "low", "effort": "high" });
    append(
        &source,
        json!([{ "role": "user", "content": "q", "meta": { "effortConfiguration": snapshot, "source": "x" } }, { "role": "assistant", "content": "a" }]),
    )
    .await;
    let Reply::Value(fork) = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork" }), "fork")).await.expect("fork") else {
        panic!("fork reply")
    };
    let heir = ThreadId::from(fork["thread"]["id"].as_str().expect("heir id"));
    let rows = directory.model_context(&heir).read().await.expect("heir context");
    assert_eq!(rows[0].1["content"], "q");
    assert!(rows[0].1["meta"].get("effortConfiguration").is_none(), "{}", rows[0].1);
    assert_eq!(rows[0].1["meta"]["source"], "x");
}

#[tokio::test(start_paused = true)]
async fn a_routed_fork_fits_the_destination_and_owns_its_history_as_a_root_lead() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let source_id = ThreadId::from("sess_worker_source");
    directory
        .create_with_id(
            source_id.clone(),
            json!({
                "cwd": "/ws", "provider": "source-provider", "model": "source-model", "contextTokens": 64000,
                "owner": "agent", "agent": "builder", "visibility": "agent-only", "ownerSessionId": "sess_parent",
                "isolatedSourceCwd": "/lead-project",
            })
            .as_object()
            .unwrap()
            .clone(),
            json!({}),
        )
        .await
        .expect("source");
    let source = directory.open_handle(&source_id, &CallContext::internal("test")).await.expect("open source");
    append(&source, json!([{ "role": "user", "content": "carry me" }])).await;
    let fork = source
        .request(request(
            "thread/fork",
            json!({
                "threadId": source.id, "opId": "fork",
                "route": { "provider": "openai", "model": "destination", "effort": "high", "fast": true,
                    "effortAuto": false, "modelParameters": { "context": "wide" }, "contextTokens": 12000 },
            }),
            "fork",
        ))
        .await
        .expect("fork");
    let Reply::Value(fork) = fork else { panic!("fork must return a value") };
    let heir = ThreadId::from(fork["thread"]["id"].as_str().expect("heir id"));
    let header = rig.store.stored_header(&heir).expect("durable heir");
    assert_eq!(mixdog_store::summary::session_visibility(&header), "ordinary");
    assert!(mixdog_store::summary::is_root_lead_session(&header));
    assert_eq!(header["owner"], "cli");
    assert!(header.get("isolatedSourceCwd").is_none(), "the root Lead loads memory from its own folder: {header:?}");
    assert_eq!(header["effort"], "high");
    assert_eq!(header["fast"], true);
    assert_eq!(header["effortAuto"], false);
    assert_eq!(header["modelParameters"], json!({ "context": "wide" }));
    assert_eq!(header["contextTokens"], 12000);
    assert_eq!(*lock(&rig.inherit.asked), [("openai".into(), "destination".into(), None, Some(heir), 1)]);
}

#[tokio::test(start_paused = true)]
async fn rewind_refuses_failed_preparation_and_publishes_the_retained_users_display_id() {
    let rig = Rig::new();
    let mut deps = rig.deps_parts(rig.store.clone());
    deps.transcript = Arc::new(crate::session::testing::RecordTranscript::new());
    let deps = Arc::new(deps);
    let directory = SessionDirectory::new(deps.clone());
    let source = start_thread(&directory).await;
    append(
        &source,
        json!([
            // A row shows the submission id its record keeps as `clientSubmissionId` (transcript_rows.rs `metadata`); a bare
            // `submissionIds` is the turn's, and a restored row of only that shows its item id, as Node's restore numbered it.
            { "role": "user", "content": "first", "meta": { "transcript": { "clientSubmissionId": "shown-first" } } },
            { "role": "user", "content": "second", "meta": { "transcript": { "clientSubmissionId": "shown-second" } } },
        ]),
    )
    .await;
    let first = source.view_items()[0].id().clone();
    assert_ne!(first.as_str(), "shown-first");
    assert_ne!(source.view_items()[1].id().as_str(), "shown-second");
    let rewind = |op| request("thread/rewind", json!({ "threadId": source.id, "opId": op, "itemId": "shown-second" }), op);
    rig.store.fail_context.store(true, SeqCst);
    assert!(source.request(rewind("failed-read")).await.is_err());
    assert_eq!(source.view_items().len(), 2);
    let Reply::Value(reply) = source.request(rewind("rewind")).await.expect("rewind") else { panic!("rewind reply") };
    assert_eq!(reply["text"], "second");
    let reset = rig.feeds.frames(source.id.as_str()).into_iter().find(|(_, method, _)| method == "thread/historyReset").expect("reset");
    assert_eq!(reset.2["fromItemId"], "shown-first");
    let restored = SessionDirectory::new(deps).open_handle(&source.id, &CallContext::internal("restored")).await.expect("reopen");
    assert_eq!(restored.view_items().iter().map(|item| item.id()).collect::<Vec<_>>(), [&first]);
}

#[tokio::test(start_paused = true)]
async fn rewind_refuses_a_commit_after_the_previewed_history_changes() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    append(&source, json!([{ "role": "user", "content": "first" }])).await;
    let item = source.view_items()[0].id().clone();
    let (tx, rx) = oneshot::channel();
    source.inbox.send(Inbox::RewindRevision { tx }).await.expect("revision request");
    let preview = RewindPreview { revision: rx.await.unwrap().expect("revision"), item: item.clone(), text: "first".into() };
    assert!(source.rewind_restore(&preview, true).await.expect("restore").is_none());
    append(&source, json!([{ "role": "user", "content": "second" }])).await;
    let req = request("thread/rewind", json!({ "threadId": source.id, "opId": "stale", "itemId": item }), "stale");
    assert!(matches!(source.commit_history(req, preview.revision).await, Err(CoreError::PreconditionFailed { .. })));
    assert_eq!(source.view_items().len(), 2);
}

/// What a send of `rows` would hold after the image choices saved for `thread`: each message left, with the references of its images.
async fn sent(directory: &SessionDirectory, thread: &ThreadId) -> Vec<(String, Vec<String>)> {
    use mixdog_core_api::domain::provider::{BinarySource, Content, ContentPart, Message, Role};
    let overlay = crate::session::image_overlay_store::load(directory.deps().user_cwd.data_dir(), thread.as_str()).expect("the image choices");
    let rows = directory.model_context(thread).read().await.expect("the context");
    let (mut ids, mut messages) = (Vec::new(), Vec::new());
    for (index, (_, row)) in rows.iter().enumerate() {
        let recorded = row.pointer("/meta/transcript/messageId").and_then(Value::as_str);
        ids.push(mixdog_core_api::domain::image_overlay::stable_message_id(recorded, index));
        let part = |part: &Value| match part["attachmentRef"].as_str() {
            Some(reference) => {
                ContentPart::File { source: BinarySource::AttachmentRef(reference.to_owned()), mime_type: "image/png".into(), filename: None, text: None }
            }
            None => ContentPart::Text(part["text"].as_str().unwrap_or_default().to_owned().into(), None),
        };
        let content = match row["content"].as_array() {
            Some(parts) => Content::Parts(parts.iter().map(part).collect()),
            None => Content::Text(row["content"].as_str().unwrap_or_default().to_owned().into()),
        };
        messages.push(Message::new(if row["role"] == "user" { Role::User } else { Role::Assistant }, content));
    }
    overlay.apply(&mut ids, &mut messages).expect("the choices apply");
    let text = |message: &Message| match &message.content {
        Content::Text(text) => (text.to_string(), Vec::new()),
        Content::Parts(parts) => (
            parts.iter().filter_map(|part| if let ContentPart::Text(text, _) = part { Some(text.to_string()) } else { None }).collect(),
            parts
                .iter()
                .filter_map(|part| match part {
                    ContentPart::File { source: BinarySource::AttachmentRef(reference), .. } => Some(reference.clone()),
                    _ => None,
                })
                .collect(),
        ),
    };
    messages.iter().map(text).collect()
}

/// Bytes in the attachment store, by their reference.
#[allow(clippy::disallowed_methods, reason = "the test puts a file into the temporary attachment store")]
fn attached(directory: &SessionDirectory, bytes: &[u8]) -> String {
    let digest = mixdog_store::blobs::digest_of(bytes);
    let path = directory.deps().attachments.0.path(&digest);
    std::fs::create_dir_all(path.parent().expect("the store's folder")).expect("the store's folder");
    std::fs::write(&path, bytes).expect("the file");
    mixdog_store::blobs::hex(&digest).to_owned()
}

fn part(message: &str, part: u32) -> mixdog_core_api::domain::image_overlay::PartKey {
    mixdog_core_api::domain::image_overlay::PartKey { message_id: message.into(), part }
}

/// A fork and the copy a clear keeps send the source's conversation as its image choices leave it: images
/// left out stay out, replaced ones stay replaced, also those of a message named by its place, and a new start begins where it began.
#[tokio::test(start_paused = true)]
async fn a_fork_keeps_the_image_choices_of_its_source() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    let [refused, broken, kept, chosen] = [b"refused", b"broken.", b"kept...", b"chosen."].map(|bytes| attached(&directory, bytes));
    let image = |reference: &str| json!({ "type": "image", "attachmentRef": reference, "mimeType": "image/png" });
    append(
        &source,
        json!([
            { "role": "system", "content": "the source's own instructions" },
            { "role": "user", "content": "before the new start", "meta": { "transcript": { "messageId": "m0" } } },
            { "role": "user", "content": [{ "type": "text", "text": "look" }, image(&refused), image(&kept)], "meta": { "transcript": { "messageId": "m1" } } },
            { "role": "assistant", "content": [{ "type": "text", "text": "drawn" }, image(&broken)] },
        ]),
    )
    .await;
    let mut overlay = mixdog_core_api::domain::image_overlay::ImageOverlay::default();
    let place = directory.model_context(&source.id).read().await.expect("context").len() - 1;
    overlay.omit(part("m1", 1));
    overlay.replace_stored(part(&format!("#{place}"), 1), chosen.clone(), "image/png".into(), "chosen.png".into());
    overlay.start_new_context_at("m1".into());
    crate::session::image_overlay_store::save(directory.deps().user_cwd.data_dir(), source.id.as_str(), &overlay).expect("saved");
    let expected = vec![("look".to_owned(), vec![kept]), ("drawn".to_owned(), vec![chosen])];
    let conversation = |sent: Vec<(String, Vec<String>)>| sent.into_iter().filter(|(text, _)| !text.contains("instructions")).collect::<Vec<_>>();
    assert_eq!(conversation(sent(&directory, &source.id).await), expected, "the source");

    let Reply::Value(fork) = source.request(request("thread/fork", json!({ "threadId": source.id, "opId": "fork" }), "fork")).await.expect("fork") else {
        panic!("fork reply")
    };
    let heir = ThreadId::from(fork["thread"]["id"].as_str().expect("heir id"));
    assert_eq!(conversation(sent(&directory, &heir).await), expected, "the fork");

    let empty = ThreadId::from("sess_empty");
    directory.create_with_id(empty.clone(), json!({ "cwd": "/ws" }).as_object().cloned().expect("object"), json!({})).await.expect("create");
    source.request(request("thread/fork", json!({ "threadId": source.id, "intoThreadId": empty, "opId": "into" }), "into")).await.expect("fork");
    assert_eq!(conversation(sent(&directory, &empty).await), expected, "the thread that was there before");

    source.request(request("thread/clear", json!({ "threadId": source.id, "opId": "clear" }), "clear")).await.expect("clear");
    let copy = rig.store.log_ids().into_iter().find(|id| ![&source.id, &heir, &empty].contains(&id)).expect("the copy the clear keeps");
    assert_eq!(conversation(sent(&directory, &copy).await), expected, "the kept copy");
}

/// The message a person takes back to edit comes back with the images as they chose them, and sent again it starts where the new
/// start began: the conversation before it, left out of the refused send, is not sent again with it. The choices were for the
/// message taken back: the images of the one sent in its place go out as they are.
#[tokio::test(start_paused = true)]
async fn a_message_edited_and_sent_again_keeps_the_image_choices_made_for_it() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    let [refused, broken, chosen] = [b"refused", b"broken.", b"chosen."].map(|bytes| attached(&directory, bytes));
    let image = |reference: &str| json!({ "type": "image", "attachmentRef": reference, "mimeType": "image/png" });
    append(
        &source,
        json!([
            { "role": "user", "content": "before the new start", "meta": { "transcript": { "messageId": "m0" } } },
            { "role": "user", "content": [{ "type": "text", "text": "look" }, image(&refused), image(&broken)] },
        ]),
    )
    .await;
    let mut overlay = mixdog_core_api::domain::image_overlay::ImageOverlay::default();
    let edited = format!("#{}", directory.model_context(&source.id).read().await.expect("context").len() - 1);
    overlay.omit(part(&edited, 1));
    overlay.replace_stored(part(&edited, 2), chosen.clone(), "image/png".into(), "chosen.png".into());
    overlay.start_new_context_at(edited);
    crate::session::image_overlay_store::save(directory.deps().user_cwd.data_dir(), source.id.as_str(), &overlay).expect("saved");
    assert_eq!(sent(&directory, &source.id).await, [("look".to_owned(), vec![chosen.clone()])]);

    let item = source.view_items().last().expect("the message").id().clone();
    let rewind = request("thread/rewind", json!({ "threadId": source.id, "opId": "rewind", "itemId": item }), "rewind");
    let Reply::Value(taken) = source.request(rewind).await.expect("rewind") else { panic!("rewind reply") };
    let images: Vec<&Value> = taken["pastedImages"].as_object().expect("the images").values().collect();
    assert_eq!(images.iter().map(|image| image["attachmentRef"].as_str().expect("a reference")).collect::<Vec<_>>(), [&chosen], "{taken}");
    assert_eq!((&images[0]["filename"], &images[0]["mediaType"]), (&json!("chosen.png"), &json!("image/png")));

    append(&source, json!([{ "role": "user", "content": [{ "type": "text", "text": "look again" }, image(&chosen), image(&broken)] }])).await;
    append(&source, json!([{ "role": "assistant", "content": "seen" }])).await;
    assert_eq!(sent(&directory, &source.id).await, [("look again".to_owned(), vec![chosen, broken]), ("seen".to_owned(), vec![])]);
}

/// An edit of a message from before a compaction brings back the conversation it stood in: a choice follows its message to its
/// place there, and one for what the edit took names none of the messages that hold those places now.
#[tokio::test(start_paused = true)]
async fn an_edit_from_before_a_compaction_leaves_no_image_choice_on_another_message() {
    let rig = Rig::new();
    let id = ThreadId::from("sess_compacted");
    let creator = SessionDirectory::new(rig.deps());
    creator.create_with_id(id.clone(), json!({ "cwd": "/ws" }).as_object().cloned().expect("object"), json!({})).await.expect("create");
    creator.shutdown().await;
    let image = json!({ "type": "image", "attachmentRef": "a".repeat(64), "mimeType": "image/png" });
    let drawn = |text: &str| json!({ "role": "assistant", "content": [{ "type": "text", "text": text }, image] });
    let record = |value: Value| serde_json::from_value::<Record>(value).expect("a record");
    let item = |iid: &str, role: &str, body: Value| {
        json!({
            "k": "item", "iid": iid, "role": role, "form": "message", "model": true, "visible": true,
            "refs": [], "body": { "inline": body },
        })
    };
    let asked = |iid: &str| {
        let mut row = item(iid, "user", json!({ "role": "user", "content": iid }));
        row["prompt"] = json!({ "inline": iid });
        record(row)
    };
    let answered = |iid: &str| record(item(iid, "assistant", drawn(iid)));
    let compacted = json!({
        "k": "compacted", "cid": "c1", "summary_iid": "sum1",
        "replacement": { "inline": [{ "iid": "sum1", "body": { "role": "user", "content": "[summary]" } }, { "iid": "a2", "body": drawn("a2") }] },
    });
    let rows = [asked("u1"), answered("a1"), asked("u2"), answered("a2"), asked("u3"), answered("a3"), record(compacted), asked("u4"), answered("a4")];
    rig.store.seed(&id, rows.into());
    let directory = SessionDirectory::new(rig.deps());
    let source = directory.open_handle(&id, &CallContext::internal("test")).await.expect("open");
    let context = async || directory.model_context(&id).read().await.expect("context").into_iter().map(|(iid, _)| iid.as_str().to_owned()).collect::<Vec<_>>();
    assert_eq!(context().await, ["sum1", "a2", "u4", "a4"]);
    let mut overlay = mixdog_core_api::domain::image_overlay::ImageOverlay::default();
    overlay.omit(part("#1", 1));
    overlay.omit(part("#3", 1));
    overlay.start_new_context_at("#2".into());
    crate::session::image_overlay_store::save(directory.deps().user_cwd.data_dir(), id.as_str(), &overlay).expect("saved");

    source.request(request("thread/rewind", json!({ "threadId": id, "opId": "rewind", "itemId": "u3" }), "rewind")).await.expect("rewind");
    assert_eq!(context().await, ["u1", "a1", "u2", "a2"]);
    let left = crate::session::image_overlay_store::load(directory.deps().user_cwd.data_dir(), id.as_str()).expect("the image choices");
    assert_eq!(left.edits().map(|(key, _)| key.clone()).collect::<Vec<_>>(), [part("#3", 1)], "only a2 is still there, at its earlier place");
    assert_eq!(left.new_context_at(), Some("#3"), "what the new start left out stays left out");
    assert!(left.cut_announced().is_none());
}

/// A core that ends right after a message was taken back, or cannot save the choices then, leaves them as they were saved ahead
/// of it: the next one to ask is answered them as they follow the conversation, and they are saved so.
#[tokio::test(start_paused = true)]
#[allow(clippy::disallowed_methods, reason = "the test puts back the file a core that ended would have left")]
async fn image_choices_follow_a_message_taken_back_when_the_save_after_it_never_came() {
    use crate::session::image_overlay_store::load;
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let source = start_thread(&directory).await;
    let image = json!({ "type": "image", "attachmentRef": attached(&directory, b"refused"), "mimeType": "image/png" });
    append(&source, json!([{ "role": "user", "content": "first" }, { "role": "user", "content": [{ "type": "text", "text": "look" }, image] }])).await;
    let rows = directory.model_context(&source.id).read().await.expect("context");
    let edited = part(&format!("#{}", rows.len() - 1), 1);
    let mut overlay = mixdog_core_api::domain::image_overlay::ImageOverlay::default();
    overlay.omit(edited.clone());
    let data_dir = directory.deps().user_cwd.data_dir();
    crate::session::image_overlay_store::save(data_dir, source.id.as_str(), &overlay).expect("saved");

    crate::session::image_choices::taking_back(directory.deps(), &source.id, rows.last().map(|(iid, _)| iid)).await.expect("saved ahead");
    let ahead = load(data_dir, source.id.as_str()).expect("the image choices");
    assert!(ahead.cut_announced().is_some());
    let asked = async || directory.image_choices(&source.id, &mixdog_rt::CancellationToken::new()).await.expect("the image choices");
    assert!(asked().await.edit(&edited).is_some(), "nothing was taken back yet");

    let item = source.view_items().last().expect("the message").id().clone();
    source.request(request("thread/rewind", json!({ "threadId": source.id, "opId": "rewind", "itemId": item }), "rewind")).await.expect("rewind");
    crate::session::image_overlay_store::save(data_dir, source.id.as_str(), &ahead).expect("as the core left them");
    assert!(asked().await.is_empty(), "the next message at that place keeps its image");
    let saved = load(data_dir, source.id.as_str()).expect("the image choices");
    assert!(saved.is_empty() && saved.cut_announced().is_none());
}

/// Two rows, the second with an image the person chose to leave out of what is sent.
async fn with_an_image_left_out(directory: &SessionDirectory) -> (Arc<SessionHandle>, Value) {
    let source = start_thread(directory).await;
    let image = json!({ "type": "image", "attachmentRef": attached(directory, b"refused"), "mimeType": "image/png" });
    let rows = json!([{ "role": "user", "content": "first" }, { "role": "user", "content": [{ "type": "text", "text": "look" }, image] }]);
    append(&source, rows.clone()).await;
    let place = directory.model_context(&source.id).read().await.expect("context").len() - 1;
    let mut overlay = mixdog_core_api::domain::image_overlay::ImageOverlay::default();
    overlay.omit(part(&format!("#{place}"), 1));
    crate::session::image_overlay_store::save(directory.deps().user_cwd.data_dir(), source.id.as_str(), &overlay).expect("saved");
    (source, rows)
}

/// A core that ends right after a conversation took another one's rows, or cannot save their image choices then, leaves them as they
/// were saved ahead of the rows: they are none of the conversation's before the rows are there, and all of them from then on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn image_choices_come_with_copied_rows_when_the_save_after_them_never_came() {
    use crate::session::image_overlay_store::load;
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let (source, _) = with_an_image_left_out(&directory).await;
    let heir = ThreadId::from("sess_heir");
    directory.create_with_id(heir.clone(), json!({ "cwd": "/ws" }).as_object().cloned().expect("object"), json!({})).await.expect("create");
    let (arrived, go) =
        rig.store.hold_record(|record| matches!(record, Record::Item(item) if matches!(&item.body, Slot::Inline(body) if body.to_string().contains("look"))));
    let fork = {
        let params = json!({ "threadId": source.id, "intoThreadId": heir, "opId": "into" });
        tokio::spawn(async move { source.request(request("thread/fork", params, "into")).await })
    };
    crate::session::testing::awaiting(|| "the rows to be written".to_owned(), arrived.notified()).await;
    let data_dir = directory.deps().user_cwd.data_dir();
    let ahead = load(data_dir, heir.as_str()).expect("the image choices");
    assert!(!ahead.none_arriving(), "saved ahead of the rows");
    let asked = async || directory.image_choices(&heir, &mixdog_rt::CancellationToken::new()).await.expect("the image choices");
    assert!(asked().await.is_empty(), "no row came yet");
    go.send(()).expect("the rows go on");
    fork.await.expect("joined").expect("fork");

    crate::session::image_overlay_store::save(data_dir, heir.as_str(), &ahead).expect("as the core left them");
    assert_eq!(asked().await.edits().count(), 1);
    assert!(load(data_dir, heir.as_str()).expect("the image choices").none_arriving(), "settled once");
    assert_eq!(sent(&directory, &heir).await, [("first".to_owned(), vec![]), ("look".to_owned(), vec![])]);
}

/// While another program keeps the file of a conversation's image choices from being replaced, the conversation is not cleared and
/// takes no other one's rows: either would send an image as the person did not choose it. Both go through once the file is free.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "the test holds a file as another program does")]
async fn a_conversation_is_neither_cleared_nor_copied_into_while_its_image_choices_cannot_be_saved() {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ: u32 = 1;
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let (source, rows) = with_an_image_left_out(&directory).await;
    let heir = ThreadId::from("sess_heir");
    directory.create_with_id(heir.clone(), json!({ "cwd": "/ws" }).as_object().cloned().expect("object"), json!({})).await.expect("create");
    let data_dir = directory.deps().user_cwd.data_dir();
    let mut own = mixdog_core_api::domain::image_overlay::ImageOverlay::default();
    own.omit(part("mine", 0));
    crate::session::image_overlay_store::save(data_dir, heir.as_str(), &own).expect("saved");
    let hold = |thread: &ThreadId| {
        let path = data_dir.join("image-overlay").join(format!("{}.json", thread.as_str()));
        std::fs::OpenOptions::new().read(true).share_mode(SHARE_READ).open(path).expect("held")
    };
    let context = async |thread: &ThreadId| directory.model_context(thread).read().await.expect("context").len();
    let into = |op: &'static str| source.request(request("thread/fork", json!({ "threadId": source.id, "intoThreadId": heir, "opId": op }), op));
    let clear = |op: &'static str| source.request(request("thread/clear", json!({ "threadId": source.id, "opId": op }), op));

    let held = hold(&heir);
    assert!(into("into-held").await.is_err(), "copied without the image choices");
    assert_eq!(context(&heir).await, 0, "no row was brought");
    drop(held);
    into("into").await.expect("fork");
    assert_eq!(sent(&directory, &heir).await, [("first".to_owned(), vec![]), ("look".to_owned(), vec![])]);

    let (held, before) = (hold(&source.id), context(&source.id).await);
    assert!(clear("clear-held").await.is_err(), "cleared with the image choices left behind");
    assert_eq!(context(&source.id).await, before);
    drop(held);
    clear("clear").await.expect("clear");
    append(&source, rows).await;
    let look = sent(&directory, &source.id).await.pop().expect("the message sent since");
    assert_eq!((look.0.as_str(), look.1.len()), ("look", 1), "the image of a new message is sent");
}

/// A person's clear of a conversation whose context is damaged is refused, as no copy of it can be kept: it keeps its image choices.
/// A clear that keeps no copy goes through, and they go with the conversation.
#[tokio::test(start_paused = true)]
async fn a_refused_clear_of_a_conversation_that_cannot_be_read_keeps_its_image_choices() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let (source, rows) = with_an_image_left_out(&directory).await;
    let chosen = async || directory.image_choices(&source.id, &mixdog_rt::CancellationToken::new()).await.expect("the image choices").edits().count();
    let damaged = |damaged: bool| {
        let (mut held, id) = (lock(&rig.store.damaged), source.id.as_str().to_owned());
        if damaged { held.insert(id) } else { held.remove(&id) }
    };

    assert!(damaged(true));
    let refused = source.request(request("thread/clear", json!({ "threadId": source.id, "opId": "refused" }), "refused")).await;
    assert!(matches!(refused, Err(CoreError::StoreDamaged { .. })), "{refused:?}");
    assert_eq!(chosen().await, 1, "while it cannot be read");
    assert!(damaged(false));
    assert_eq!(chosen().await, 1, "read again");
    assert_eq!(sent(&directory, &source.id).await, [("first".to_owned(), vec![]), ("look".to_owned(), vec![])]);

    assert!(damaged(true));
    let own = CoreRequest {
        method: Method("thread/clear"),
        params: json!({ "threadId": source.id, "opId": "own" }),
        op: Some(mixdog_core_api::ids::OpId::from("own")),
        ctx: CallContext::internal("test"),
    };
    source.request(own).await.expect("clear");
    assert!(damaged(false));
    assert_eq!(chosen().await, 0, "gone with the conversation");
    append(&source, rows).await;
    let look = sent(&directory, &source.id).await.pop().expect("the message sent since");
    assert_eq!((look.0.as_str(), look.1.len()), ("look", 1), "the image of a new message is sent");
}

#[tokio::test(start_paused = true)]
async fn thread_undo_rejects_client_supplied_internals_and_publishes_pending_undo() {
    let rig = Rig::new();
    let directory = SessionDirectory::new(rig.deps());
    let handle = start_thread(&directory).await;

    let missing = handle.request(request("thread/undo/preview", json!({ "threadId": handle.id, "position": "missing-id" }), "undo-preview")).await;
    assert!(matches!(missing, Err(CoreError::ItemNotFound { .. })));

    for bad_preview in [
        json!({ "threadId": handle.id, "position": "1", "paths": ["a.txt"] }),
        json!({ "threadId": handle.id, "position": "1", "checkpointId": "cp-1" }),
        json!({ "threadId": handle.id, "position": "1", "cutOrdinal": 1 }),
    ] {
        let rejected = handle.request(request("thread/undo/preview", bad_preview, "undo-bad-preview")).await;
        assert!(matches!(rejected, Err(CoreError::InvalidParams { .. })));
    }

    for bad_commit in [
        json!({ "threadId": handle.id, "position": "1", "previewToken": "t", "mode": "conversationOnly", "opId": "op-1", "paths": ["a.txt"] }),
        json!({ "threadId": handle.id, "position": "1", "previewToken": "t", "mode": "conversationOnly", "opId": "op-2", "checkpointId": "cp-1" }),
        json!({ "threadId": handle.id, "position": "1", "previewToken": "t", "mode": "conversationOnly", "opId": "op-3", "cutOrdinal": 1 }),
    ] {
        let rejected = handle.request(request("thread/undo", bad_commit, "undo-bad-commit")).await;
        assert!(matches!(rejected, Err(CoreError::InvalidParams { .. })));
    }

    let pending = mixdog_app_protocol::v2::thread::PendingUndoState {
        op_id: "op-undo-1".into(),
        position: "1".into(),
        mode: mixdog_app_protocol::v2::thread::UndoMode::ConversationOnly,
        phase: mixdog_app_protocol::v2::thread::PendingUndoPhase::Stopping,
        started_at: Some(123),
        receipt: None,
    };
    handle.set_section(mixdog_core_ports::ports::threads::Section::PendingUndo(Some(pending.clone()))).await.expect("set pending undo");
    crate::session::tests::caught_up(&handle).await;
    assert_eq!(handle.cell.view.load_full().state.pending_undo, Some(pending));
    assert!(
        rig.feeds.frames(handle.id.as_str()).iter().any(|(_, method, _)| method == "thread/pendingUndo/updated"),
        "thread/pendingUndo/updated frame emitted"
    );
}
