//! An imported conversation becomes an ordinary Lead session on the current Main route, its tools
//! and prompt seeded as `createSession` seeds them, its turns stored as plain user/assistant rows
//! after the session header, and with them, in the same write, `importOrigin` provenance in the header:
//! a session whose import was cut off before its turns does not stand for the conversation.
//!
//! A turn is stored through the same internal row append the room log uses
//! (`thread/roomRows/append`): rows of no turn, durable once the append answers.

use std::sync::Arc;

use async_trait::async_trait;
use mixdog_ai::service::admin_route::truthy;
use mixdog_core_domains::domains::ai_admin::chain::RouteContext;
use mixdog_rt::CancellationToken;
use mixdog_services::import::ImportSessions;
use mixdog_services::import::ImportedSession;
use mixdog_store::schema::record::Header;
use mixdog_store::sqlite::SqliteStore;
use mixdog_store::sqlite::lead::LeadFilter;
use mixdog_store::sqlite::lead::decode_catalog_cursor;
use mixdog_store::sqlite::lead::encode_catalog_cursor;
use serde_json::Value;
use serde_json::json;

use super::Clock;
use super::SessionDirectory;
use super::heartbeat_host::hidden_session_header;
use super::room_log::open_for_post;
use super::seams::TurnIngest;
use super::sub_agent_retention::activity_at;
use mixdog_core_api::CoreError;
use mixdog_core_api::ThreadHandle;
use mixdog_core_api::call::CallContext;
use mixdog_core_api::call::CoreRequest;
use mixdog_core_api::ids::Method;
use mixdog_core_api::ids::ThreadId;

/// `IMPORTED_MESSAGE_SOURCE` (`imported-message.mjs`).
const IMPORTED_MESSAGE_SOURCE: &str = "import";
/// `store-summary-reader.mjs` `MAX_PAGE_LIMIT`: the catalog is read a page at a time.
const CATALOG_PAGE: usize = 1000;

/// [`ImportSessions`] over the session directory and the catalog index.
pub struct DirectoryImportSessions {
    directory: Arc<SessionDirectory>,
    catalog: Arc<SqliteStore>,
    routes: Arc<dyn RouteContext>,
    clock: Arc<dyn Clock>,
    ingest: Arc<dyn TurnIngest>,
}

impl DirectoryImportSessions {
    /// `routes`: the runtime's route context (`resolveRoute(config, {})` and the readiness of the route's provider);
    /// `ingest`: the session search ingest a finished turn gets (`ingestSessionTurn`).
    pub fn new(
        directory: Arc<SessionDirectory>,
        catalog: Arc<SqliteStore>,
        routes: Arc<dyn RouteContext>,
        clock: Arc<dyn Clock>,
        ingest: Arc<dyn TurnIngest>,
    ) -> Self {
        Self { directory, catalog, routes, clock, ingest }
    }
}

impl DirectoryImportSessions {
    /// `deleteSession(id)` of a session this import just made: nobody has it open, so the
    /// activity the guard compares is the header's own.
    async fn remove(&self, id: &ThreadId) {
        let Some(stored) = self.directory.stored_header(id).await else { return };
        let activity = activity_at(&stored);
        // Rust's own cleanup, with no Node counterpart (decisions.md D-import-cleanup-log-1): a failure to
        // delete is logged, not lost.
        if let Err(error) = self.directory.delete_stored(id.as_str(), activity, &[], &CancellationToken::new()).await {
            tracing::warn!(session = %id, "a half-imported session was not deleted: {error:?}");
        }
    }

    /// The session's stored turns and, in the same write behind them, what makes it that conversation ([`conversation_marks`]).
    async fn store_conversation(&self, id: &ThreadId, messages: Vec<Value>, session: &ImportedSession) -> Result<(), CoreError> {
        let params = json!({ "messages": messages, "set": conversation_marks(session) });
        let request = CoreRequest { method: Method("thread/roomRows/append"), params, op: None, ctx: CallContext::internal("import") };
        open_for_post(&self.directory, id.as_str()).await?.request(request).await.map(drop)
    }
}

/// `prepareLeadOptions`: the Lead route a new session starts on names a provider and a model, and its provider is
/// readied; either failing is `noModelRoute`.
pub async fn prepare_lead_route(routes: &dyn RouteContext) -> Result<(), String> {
    let route = main_route(routes)?;
    let provider = route.get("provider").and_then(Value::as_str).unwrap_or_default();
    routes.ensure_ready(provider).await.map_err(|_| "noModelRoute".to_owned())
}

/// `prepareLeadOptions` fails with `noModelRoute` when no provider and model resolve.
fn main_route(routes: &dyn RouteContext) -> Result<Value, String> {
    match routes.resolve_main() {
        Ok(route) if truthy(route.get("provider")) && truthy(route.get("model")) => Ok(Value::Object(route)),
        _ => Err("noModelRoute".to_owned()),
    }
}

/// `importedSessionOptions(leadOptions, { cwd, desktopSession })` as the stored header: the Lead
/// header on `route`, minus what the importing runtime must not lend (its host pid), with the
/// session's project placement.
fn imported_header(route: &Value, session: &ImportedSession, now_ms: i64) -> Header {
    let mut header = hidden_session_header(route, &json!({}), now_ms);
    // Ownership, live binding and placement the importing runtime must not lend are stored null.
    for key in ["clientHostPid", "parentSessionId", "ownerSessionId", "mcpScopeId", "visibility"] {
        header.insert(key.into(), Value::Null);
    }
    if let Some(project) = &session.project_path {
        header.insert("cwd".into(), json!(project));
        header.insert("desktopSession".into(), json!({ "classification": "project", "projectPath": project }));
    } else {
        header.insert("desktopSession".into(), json!({ "classification": "task", "projectPath": Value::Null }));
    }
    header
}

/// The header keys that name the conversation, its title and its provenance: a session that holds them is listed under the title and
/// counts as the import.
fn conversation_marks(session: &ImportedSession) -> Value {
    let mut marks = json!({ "importOrigin": session.origin });
    if let Some(title) = session.conversation.title.as_deref().filter(|title| !title.is_empty()) {
        marks["title"] = json!(title);
    }
    marks
}

/// `importedTranscriptMessages(turns, importedAt)`: plain transcript messages marked as imported prose.
fn imported_messages(session: &ImportedSession, new_message_id: impl Fn() -> String) -> Vec<Value> {
    session
        .conversation
        .turns
        .iter()
        .map(|turn| {
            let mut meta = json!({ "source": IMPORTED_MESSAGE_SOURCE });
            if !turn.tool_runs.is_empty() {
                meta["importedToolRuns"] = serde_json::to_value(&turn.tool_runs).unwrap_or(Value::Null);
            }
            let at = turn.at.filter(|at| *at != 0).unwrap_or(session.origin.imported_at);
            meta["transcript"] = json!({ "messageId": new_message_id(), "at": at });
            json!({ "role": turn.role, "content": turn.text, "meta": meta })
        })
        .collect()
}

#[async_trait]
impl ImportSessions for DirectoryImportSessions {
    async fn imported_sessions(&self) -> Vec<(String, String)> {
        let mut found = Vec::new();
        let mut after = None;
        loop {
            let Ok(page) = self.catalog.lead_page(after, LeadFilter::default(), CATALOG_PAGE).await else {
                return found;
            };
            for listed in &page.rows {
                let key = listed.row.get("importKey").and_then(Value::as_str);
                let id = listed.row.get("id").and_then(Value::as_str);
                if let (Some(key), Some(id)) = (key, id) {
                    // Cut off before its turns, by a version that stored the origin ahead of them.
                    if listed.row.get("messageCount").and_then(Value::as_f64) == Some(0.0)
                        && matches!(self.directory.holds_conversation(&ThreadId::from(id)).await, Ok(false))
                    {
                        continue;
                    }
                    found.push((key.to_owned(), id.to_owned()));
                }
            }
            match page.rows.last() {
                Some(last) if page.more => {
                    let cursor = encode_catalog_cursor(&last.row);
                    after = decode_catalog_cursor(Some(cursor.as_str())).ok().flatten();
                }
                _ => return found,
            }
        }
    }

    async fn session_exists(&self, id: &str) -> bool {
        self.directory.stored_header(&ThreadId::from(id)).await.is_some()
    }

    async fn prepare_lead(&self) -> Result<(), String> {
        prepare_lead_route(self.routes.as_ref()).await
    }

    async fn create_imported_session(&self, session: ImportedSession) -> Result<String, String> {
        let failed = || "importFailed".to_owned();
        let route = main_route(self.routes.as_ref())?;
        let header = imported_header(&route, &session, self.clock.now_ms());
        // The manager's `createSession` seeds the Lead's tools and prompt; `importedSessionOptions` dropped `mcpScopeId`,
        // so the seed opens no scope of its own.
        let id = self.directory.create_imported_session(header.clone(), json!({})).await.map_err(|_| failed())?;
        let messages = imported_messages(&session, || format!("msg_{}", uuid::Uuid::new_v4().simple()));
        if self.store_conversation(&id, messages.clone(), &session).await.is_err() {
            // The half-made record is removed (`deleteSession`); a refusal leaves it for the retention sweep.
            self.remove(&id).await;
            return Err(failed());
        }
        self.ingest.ingest_turn(&id, &header, messages);
        Ok(id.to_string())
    }
}

#[cfg(test)]
mod tests {
    use mixdog_ai::service::admin_route::Obj;
    use mixdog_core_domains::domains::ai_admin::chain::RouteSender;
    use mixdog_services::import::Conversion;
    use mixdog_services::import::ImportOrigin;
    use mixdog_services::import::Source;
    use mixdog_services::import::turns::Role;
    use mixdog_services::import::turns::Turn;

    use super::*;

    fn session(project: Option<&str>, title: Option<&str>) -> ImportedSession {
        let conversation = Conversion {
            source: Source::Claude,
            error_code: None,
            foreign_session_id: Some("f1".into()),
            cwd: None,
            internal_kind: None,
            history_base: None,
            turns: Vec::new(),
            title: title.map(str::to_owned),
            message_count: 0,
            warnings: Vec::new(),
        };
        let origin = ImportOrigin::new(Source::Claude, "/x/f1.jsonl".into(), Some("f1".into()), None, 7);
        ImportedSession { conversation, origin, project_path: project.map(str::to_owned) }
    }

    /// Lead pinned to B: an imported conversation continues on the Lead model through B; an unpinned Lead states no account.
    #[test]
    fn an_imported_session_keeps_the_lead_routes_account_pin() {
        let pinned = imported_header(&json!({ "provider": "p", "model": "m", "account": "acct-b" }), &session(None, None), 100);
        assert_eq!((pinned["provider"].as_str(), pinned["model"].as_str(), pinned.get("account")), (Some("p"), Some("m"), Some(&json!("acct-b"))));
        let unpinned = imported_header(&json!({ "provider": "p", "model": "m" }), &session(None, None), 100);
        assert_eq!(unpinned.get("account"), None);
    }

    #[test]
    fn the_header_is_a_lead_session_and_its_title_and_provenance_come_with_the_turns() {
        let route = json!({ "provider": "p", "model": "m" });
        let header = imported_header(&route, &session(Some("C:/proj"), Some("Hello")), 100);
        assert_eq!(header["agent"], "lead");
        assert_eq!(header["sourceType"], "lead");
        assert_eq!(header["cwd"], "C:/proj");
        assert_eq!(header["desktopSession"], json!({ "classification": "project", "projectPath": "C:/proj" }));
        assert!(!header.contains_key("title") && !header.contains_key("importOrigin"));
        let marks = conversation_marks(&session(Some("C:/proj"), Some("Hello")));
        assert_eq!(marks["title"], "Hello");
        assert_eq!(marks["importOrigin"]["key"], "claude:f1");
        assert_eq!(marks["importOrigin"]["importedAt"], 7);
        assert_eq!(header["clientHostPid"], Value::Null);
        let task = imported_header(&route, &session(None, None), 100);
        assert_eq!(task["desktopSession"], json!({ "classification": "task", "projectPath": Value::Null }));
        assert!(!task.contains_key("cwd") && conversation_marks(&session(None, None)).get("title").is_none());
    }

    struct Main;

    #[async_trait]
    impl RouteContext for Main {
        fn resolve_main(&self) -> Result<Obj, String> {
            Ok(json!({ "provider": "p", "model": "m" }).as_object().cloned().expect("a route"))
        }
        async fn resolve_chain_entry(&self, _: &Obj, _: &Obj) -> Result<Obj, String> {
            Err("unused".into())
        }
        async fn ensure_ready(&self, _: &str) -> Result<(), String> {
            Err("unused".into())
        }
        async fn sender(&self, _: &str) -> Result<Option<RouteSender>, String> {
            Err("unused".into())
        }
    }

    /// A kill between the session's creation and its turns leaves a session that is not the conversation: it does not count as its
    /// import, so the conversation can be imported again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_cut_off_before_its_turns_does_not_count_as_the_import() {
        let data = tempfile::tempdir().expect("data dir");
        let (store, index) = crate::session::tests::real_store_and_index(data.path()).await;
        let rig = crate::session::testing::Rig::new();
        let directory = Arc::new(SessionDirectory::new(rig.deps_on(store)));
        let imports = DirectoryImportSessions::new(directory.clone(), Arc::new(index), Arc::new(Main), rig.clock.clone(), rig.ingests.clone());
        let conversation = || {
            let mut session = session(None, Some("Heron survey"));
            session.conversation.turns = vec![Turn {
                role: Role::User,
                text: "count the herons".into(),
                at: None,
                tool_runs: Vec::new(),
                title_text: None,
                command_text: None,
                stub: false,
            }];
            session
        };

        // What the kill leaves of this version, and of one that stored the marks ahead of the turns.
        let header = imported_header(&main_route(&Main).expect("route"), &conversation(), 100);
        let mut marked = header.clone();
        marked.extend(conversation_marks(&conversation()).as_object().cloned().expect("marks"));
        for header in [header, marked] {
            let id = directory.create_imported_session(header, json!({})).await.expect("created");
            directory.deps().store.indexed(&id).await.expect("indexed");
        }
        assert!(imports.imported_sessions().await.is_empty());

        let id = imports.create_imported_session(conversation()).await.expect("imported");
        let thread = ThreadId::from(id.as_str());
        directory.deps().store.indexed(&thread).await.expect("indexed");
        assert_eq!(imports.imported_sessions().await, [("claude:f1".to_owned(), id)]);
        assert_eq!(directory.stored_header(&thread).await.expect("stored")["title"], "Heron survey");
        assert!(directory.holds_conversation(&thread).await.expect("read"));
    }
}
