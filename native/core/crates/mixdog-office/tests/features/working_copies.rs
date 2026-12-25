//! A finished working copy is the user's file: no later read, edit, retry, release or restart writes over it or removes it, on any
//! backend, and the answer names the file that was really written.

use std::cell::{Cell, RefCell};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use mixdog_fsio::Unlaned;
use mixdog_office::actions::ComSessions;
use mixdog_office::actions::finalize::session_save::close_session;
use mixdog_office::engine::Platform;
use mixdog_office::session::create::{CreateTools, create_session, remove_failed_create};
use mixdog_office::session::mode::OfficeHost;
use mixdog_office::session::open::{LegacyConverter, OpenedSession, SessionCloser, SessionEnv, open_session};
use mixdog_office::session::registry::{Registry, lock};
use mixdog_office::session::{Backend, Mode, SessionHandle};
use mixdog_office::snapshot::ComHost;
use mixdog_office_base::values::sha256;
use mixdog_office_base::write_note::{NoWriteNote, WriteNote};
use mixdog_office_design::library::Context;
use mixdog_office_design::templates::OfficeTemplateIndexer;
use mixdog_rt::CancellationToken;
use serde_json::{Value, json};

use crate::support::{Harness, NoNetwork, TestPlatform};

const USERS_OWN: &[u8] = b"what the user made of it since";

fn put(path: &Path, bytes: &[u8]) {
    mixdog_fsio::write(&Unlaned, path, bytes).expect("write a file");
}

fn bytes(path: &Path) -> Vec<u8> {
    mixdog_fsio::read(&Unlaned, path).expect("read a file")
}

fn names(folder: &Path) -> Vec<String> {
    let mut found: Vec<String> = mixdog_fsio::read_dir(&Unlaned, folder)
        .expect("read the folder")
        .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
        .collect();
    found.sort();
    found
}

/// One document of every format, and an edit of it.
fn documents() -> [(&'static str, Value, Value); 5] {
    [
        ("table.csv", json!({ "operations": [{ "op": "append_row", "values": ["a", "b"] }] }), json!([{ "op": "set_cell", "cell": "A1", "value": "edited" }])),
        (
            "book.xlsx",
            json!({ "operations": [{ "op": "set_cell", "cell": "A1", "value": "a" }] }),
            json!([{ "op": "set_cell", "cell": "A1", "value": "edited" }]),
        ),
        ("memo.docx", json!({ "operations": [{ "op": "append_text", "text": "Body" }] }), json!([{ "op": "append_text", "text": "edited" }])),
        (
            "deck.pptx",
            json!({ "operations": [{ "op": "add_slide" }] }),
            json!([{ "op": "add_textbox", "slide": 1, "text": "edited", "left": 60, "top": 60, "width": 400, "height": 60, "fontSize": 24 }]),
        ),
        (
            "paper.pdf",
            json!({ "blocks": [{ "type": "paragraph", "text": "Body" }] }),
            json!([{ "op": "add_text", "text": "edited", "page": 1, "x": 72, "y": 72, "size": 14 }]),
        ),
    ]
}

fn create(office: &Harness, name: &str, content: &Value) {
    let mut request = content.clone();
    request["action"] = json!("create");
    request["mode"] = json!("portable");
    request["path"] = json!(name);
    let made = office.call(request);
    let closed = office.call(json!({ "action": "close", "session": made["session"], "save": true }));
    assert_eq!(closed["closed"], true, "{name}: {made} {closed}");
}

fn edit(office: &Harness, name: &str, operations: &Value) -> Value {
    let answer = office.call(json!({ "action": "batch", "path": name, "mode": "portable", "operations": operations }));
    assert_eq!(answer["ok"], true, "{name}: {answer}");
    answer
}

fn output_of(answer: &Value) -> PathBuf {
    PathBuf::from(answer["output"].as_str().unwrap_or_else(|| panic!("no output in {answer}")))
}

fn numbered(name: &str, number: usize) -> String {
    let (stem, extension) = name.rsplit_once('.').expect("an extension");
    if number == 1 { format!("{stem}.mixdog-edit.{extension}") } else { format!("{stem}.mixdog-edit-{number}.{extension}") }
}

#[test]
fn a_later_edit_of_the_original_leaves_the_finished_copy_and_names_the_new_one() {
    for (name, content, operations) in documents() {
        let office = Harness::new();
        create(&office, name, &content);
        let first = edit(&office, name, &operations);
        let finished = output_of(&first);
        assert_eq!(finished, office.docs.join(numbered(name, 1)), "the first copy keeps the plain name");
        office.call(json!({ "action": "close", "session": first["session"], "save": true }));
        put(&finished, USERS_OWN);
        for number in 2..=3 {
            let later = edit(&office, name, &operations);
            assert_eq!(output_of(&later), office.docs.join(numbered(name, number)), "{name}: the answer names the file really written");
            assert!(output_of(&later).exists(), "{name}");
            office.call(json!({ "action": "close", "session": later["session"], "save": true }));
        }
        assert_eq!(bytes(&finished), USERS_OWN, "{name}: the finished copy, with what the user changed in it, was overwritten");
    }
}

#[test]
fn a_running_session_keeps_its_working_copy_and_a_second_open_of_the_original_finds_it() {
    for (name, content, operations) in documents() {
        let office = Harness::new();
        create(&office, name, &content);
        put(&office.docs.join(numbered(name, 1)), USERS_OWN);
        let first = edit(&office, name, &operations);
        let second = edit(&office, name, &operations);
        assert_eq!((&first["session"], output_of(&first)), (&second["session"], output_of(&second)), "{name}");
        assert_eq!(output_of(&second), office.docs.join(numbered(name, 2)), "{name}");
        assert_eq!(names(&office.docs).len(), 3, "{name}: {:?}", names(&office.docs));
    }
}

#[test]
fn the_first_edit_of_a_session_opened_to_read_leaves_the_finished_copy() {
    for (name, content, operations) in documents() {
        let office = Harness::new();
        create(&office, name, &content);
        let read = office.call(json!({ "action": "open", "path": name, "mode": "portable" }));
        let finished = office.docs.join(numbered(name, 1));
        put(&finished, USERS_OWN);
        let edited = office.call(json!({ "action": "batch", "session": read["session"], "operations": operations }));
        assert_eq!(output_of(&edited), office.docs.join(numbered(name, 2)), "{name}: {edited}");
        assert_eq!(bytes(&finished), USERS_OWN, "{name}");
    }
}

#[test]
fn a_read_of_the_original_answers_with_the_running_sessions_copy() {
    for (name, content, operations) in documents() {
        let office = Harness::new();
        create(&office, name, &content);
        let edited = edit(&office, name, &operations);
        let read = office.call(json!({ "action": "open", "path": name, "mode": "portable" }));
        assert_eq!((&read["session"], output_of(&read)), (&edited["session"], output_of(&edited)), "{name}: {read}");
    }
}

#[test]
fn a_file_at_a_named_output_is_replaced_only_when_the_call_says_so() {
    let office = Harness::new();
    office.put("table.csv", "a,b\r\n");
    let session = office.call(json!({ "action": "open", "path": "table.csv" }))["session"].clone();
    for name in ["report.csv", "table.mixdog-edit.csv", "table.mixdog-edit-2.csv"] {
        let output = office.docs.join(name);
        put(&output, USERS_OWN);
        for mut request in [
            json!({ "action": "batch", "path": "table.csv", "output": name, "operations": [{ "op": "set_cell", "cell": "A1", "value": "x" }] }),
            json!({ "action": "open", "path": "table.csv", "output": name }),
            json!({ "action": "save", "session": session, "output": output }),
        ] {
            let refused = office.call(request.clone());
            let text = refused["error"].as_str().unwrap_or_else(|| panic!("not refused: {refused}"));
            assert!(text.contains("already exists") && text.contains(name) && text.contains("overwrite:true"), "{text}");
            assert_eq!(bytes(&output), USERS_OWN, "{request}");
            request["overwrite"] = json!(true);
            let done = office.call(request.clone());
            assert!(done["error"].is_null(), "{request}: {done}");
            assert_ne!(bytes(&output), USERS_OWN, "{request}");
            if done["session"] != session {
                office.call(json!({ "action": "close", "session": done["session"], "save": true }));
            }
            put(&output, USERS_OWN);
        }
    }
    assert_eq!(names(&office.docs), ["report.csv", "table.csv", "table.mixdog-edit-2.csv", "table.mixdog-edit.csv"], "nothing kept is left over");
}

#[test]
fn a_call_that_fails_gives_the_file_it_was_to_replace_back() {
    for (name, content, operations) in documents() {
        let office = Harness::new();
        create(&office, name, &content);
        let output = office.docs.join(format!("out-{name}"));
        put(&output, USERS_OWN);
        let before = names(&office.docs);
        let mut failing = operations.clone();
        failing.as_array_mut().expect("operations").push(json!({ "op": "no_such_operation" }));
        let request = |action: &str, operations: &Value| json!({ "action": action, "path": name, "mode": "portable", "output": output, "overwrite": true, "operations": operations });
        for action in ["batch", "open"] {
            let failed = office.call(request(action, &failing));
            assert!(failed["error"].is_string(), "{name} {action}: {failed}");
            assert_eq!(bytes(&output), USERS_OWN, "{name} {action}: {failed}");
            assert_eq!(names(&office.docs), before, "{name} {action}");
        }
        let done = office.call(request("batch", &operations));
        assert_eq!((output_of(&done), names(&office.docs)), (output.clone(), before), "{name}: {done}");
        assert_ne!(bytes(&output), USERS_OWN, "{name}");
    }
}

#[test]
fn a_save_goes_over_its_own_copy_until_somebody_changes_it() {
    let office = Harness::new();
    office.put("table.csv", "a,b\r\n");
    let output = office.docs.join("copy.csv");
    let set = |value: &str| json!([{ "op": "set_cell", "cell": "A1", "value": value }]);
    let session = edit(&office, "table.csv", &set("x"))["session"].clone();
    let save = || office.call(json!({ "action": "save", "session": session, "output": output }));
    for (value, saved) in [("y", &b"y,b\r\n"[..]), ("z", b"z,b\r\n")] {
        office.call(json!({ "action": "batch", "session": session, "operations": set(value) }));
        let answer = save();
        assert!(answer["error"].is_null(), "{answer}");
        assert_eq!(bytes(&output), saved);
    }
    put(&output, USERS_OWN);
    let refused = save();
    assert!(refused["error"].as_str().is_some_and(|text| text.contains("overwrite:true")), "{refused}");
    assert_eq!(bytes(&output), USERS_OWN);
}

#[test]
fn a_relative_output_of_a_save_is_taken_against_the_folder_of_the_call() {
    let office = Harness::new();
    office.put("table.csv", "a,b\r\n");
    let session = office.call(json!({ "action": "open", "path": "table.csv" }))["session"].clone();
    let saved = office.call(json!({ "action": "save", "session": session, "output": "new/copy.csv" }));
    assert!(saved["error"].is_null(), "{saved}");
    let output = office.docs.join("new").join("copy.csv");
    assert_eq!((bytes(&output), output_of(&saved)), (b"a,b\r\n".to_vec(), output.clone()));
    put(&output, USERS_OWN);
    let refused = office.call(json!({ "action": "save", "session": session, "output": "new/copy.csv" }));
    assert!(refused["error"].as_str().is_some_and(|text| text.contains("overwrite:true")), "{refused}");
    assert_eq!(bytes(&output), USERS_OWN);
}

#[test]
fn a_document_rolled_back_is_its_sessions_own_file_still() {
    let office = Harness::new();
    let content = json!({ "operations": [{ "op": "append_text", "text": "Body" }] });
    let made = office.call(json!({ "action": "create", "path": "memo.docx", "mode": "portable", "operations": content["operations"] }));
    let session = made["session"].clone();
    office.call(json!({ "action": "begin", "session": session }));
    office.call(json!({ "action": "batch", "session": session, "operations": [{ "op": "append_text", "text": "More" }] }));
    let rolled = office.call(json!({ "action": "rollback", "session": session }));
    assert_eq!(rolled["rolledBack"], true, "{rolled}");
    let author = || office.text_of(json!({ "action": "author", "path": "memo.docx", "script": "<!doctype html><p>Memo</p>", "render": false }), false);
    let text = author();
    assert!(text.contains("no browser here") && !text.contains("already exists"), "the call may go on: {text}");
    put(&office.docs.join("memo.docx"), USERS_OWN);
    assert!(author().contains("already exists"), "what the user made of it since may not go");
}

#[test]
fn a_render_never_lands_on_a_finished_copy_and_its_file_outlives_the_session() {
    let office = Harness::new();
    create(&office, "paper.pdf", &json!({ "blocks": [{ "type": "paragraph", "text": "Body" }] }));
    let (finished, original) = (office.docs.join("paper.mixdog-edit.pdf"), bytes(&office.docs.join("paper.pdf")));
    put(&finished, USERS_OWN);
    for (asked, written) in [("paper.mixdog-edit.pdf", "paper.mixdog-edit_2.pdf"), ("print.pdf", "print.pdf"), ("print.pdf", "print.pdf")] {
        let rendered = office.call(json!({ "action": "render", "path": "paper.pdf", "output": asked }));
        assert_eq!(output_of(&rendered), office.docs.join(written), "{rendered}");
        let closed = office.call(json!({ "action": "close", "session": rendered["session"] }));
        assert_eq!(closed["closed"], true, "{closed}");
        assert!(office.docs.join(written).exists(), "the PDF the caller asked for went with the session");
    }
    assert_eq!(bytes(&finished), USERS_OWN);
    assert_eq!(bytes(&office.docs.join("paper.pdf")), original, "a render changes nothing in the file it reads");
}

#[test]
fn a_close_removes_only_a_copy_nobody_touched() {
    let office = Harness::new();
    office.put("table.csv", "a,b\r\n");
    let opened = office.call(json!({ "action": "open", "path": "table.csv", "output": "copy.csv" }));
    put(&office.docs.join("copy.csv"), USERS_OWN);
    let closed = office.call(json!({ "action": "close", "session": opened["session"] }));
    assert_eq!(bytes(&office.docs.join("copy.csv")), USERS_OWN, "{closed}");
    assert_eq!(PathBuf::from(closed["path"].as_str().expect("path")), office.docs.join("copy.csv"), "the answer names the file that stayed");
    // A file that was there before the session is not the session's to remove.
    let opened = office.call(json!({ "action": "open", "path": "table.csv", "output": "copy.csv", "overwrite": true }));
    office.call(json!({ "action": "close", "session": opened["session"] }));
    assert!(office.docs.join("copy.csv").exists());
}

#[test]
fn a_copy_that_was_saved_outlives_its_session_unedited() {
    let office = Harness::new();
    office.put("table.csv", "a,b\r\n");
    let opened = office.call(json!({ "action": "open", "path": "table.csv", "output": "copy.csv" }));
    office.call(json!({ "action": "save", "session": opened["session"] }));
    let closed = office.call(json!({ "action": "close", "session": opened["session"] }));
    assert!(office.docs.join("copy.csv").exists(), "{closed}");
    assert_eq!(PathBuf::from(closed["path"].as_str().expect("path")), office.docs.join("copy.csv"));
}

#[test]
fn a_failed_edit_and_its_retry_leave_the_finished_copy() {
    let office = Harness::new();
    office.put("table.csv", "a,b\r\n");
    let finished = office.docs.join("table.mixdog-edit.csv");
    put(&finished, USERS_OWN);
    let request = |operation: Value| json!({ "action": "open", "path": "table.csv", "operations": [operation] });
    for _ in 0..2 {
        let failed = office.call(request(json!({ "op": "clear_cell", "cell": "Z9" })));
        assert!(failed["error"].is_string(), "{failed}");
        assert_eq!(names(&office.docs), ["table.csv", "table.mixdog-edit.csv"], "a failed open leaves no copy of its own");
    }
    let done = office.call(request(json!({ "op": "set_cell", "cell": "A1", "value": "x" })));
    assert_eq!(output_of(&done), office.docs.join("table.mixdog-edit-2.csv"), "{done}");
    assert_eq!(bytes(&finished), USERS_OWN);
}

/// Microsoft Office as the sessions see it: every document opens, or none does.
#[derive(Default)]
struct FakeOffice {
    refuses: Cell<bool>,
    /// It refuses once it has written half a document.
    writes_first: Cell<bool>,
    /// Another program saves the document while Office starts, and Office refuses before it wrote.
    rival: Cell<bool>,
    opened: RefCell<Vec<PathBuf>>,
}

impl OfficeHost for FakeOffice {
    fn supported(&self) -> bool {
        true
    }

    async fn detect(&self, format: &str, _path: &str) -> Value {
        json!({ "applications": [{ "format": format, "installed": true }] })
    }

    async fn open_session(&self, payload: &Value, _cancel: Option<&CancellationToken>) -> Value {
        assert!(payload["overwrite"] != true || payload["replaces"].is_string(), "a create over a file names the one it may replace: {payload}");
        if self.refuses.get() {
            let target = PathBuf::from(payload["path"].as_str().expect("path"));
            let mut answer = json!({ "ok": false, "error": "The RPC server is unavailable" });
            if self.writes_first.get() {
                put(&target, b"half a document");
                answer["written"] = json!(sha256(b"half a document"));
            }
            if self.rival.get() {
                put(&target, USERS_OWN);
            }
            return answer;
        }
        self.opened.borrow_mut().push(PathBuf::from(payload["path"].as_str().expect("path")));
        json!({ "ok": true, "mode": payload["mode"], "ownership": "owned", "visible": false })
    }
}

impl ComHost for FakeOffice {
    async fn call(&self, _payload: &Value, _cancel: Option<&CancellationToken>, _timeout: Option<Duration>) -> Value {
        json!({ "ok": true })
    }
}

impl ComSessions for FakeOffice {
    async fn close_session(&self, _id: &str, _save: bool, _cancel: Option<&CancellationToken>) -> Value {
        json!({ "ok": true })
    }
}

struct NoConverter;

impl LegacyConverter for NoConverter {
    fn convert(&self, _path: &Path, _output: &Path) -> Result<(), String> {
        Err("no converter here".to_owned())
    }
}

struct NoCloser;

impl SessionCloser for NoCloser {
    async fn close(&self, _handle: &SessionHandle) -> Result<(), String> {
        Ok(())
    }
}

/// Another program saves a file right when it is about to be written.
struct Rival(PathBuf);

impl WriteNote for Rival {
    fn note_write(&self, path: &Path) {
        if path == self.0 {
            put(path, USERS_OWN);
        }
    }
}

/// Sessions on a real folder over a scripted Microsoft Office.
struct ComWorld {
    root: tempfile::TempDir,
    platform: TestPlatform,
    registry: Registry,
    office: FakeOffice,
}

impl ComWorld {
    fn new() -> Self {
        let root = tempfile::tempdir().expect("folder");
        let platform = TestPlatform::new(root.path(), &root.path().join("data"));
        let docs = root.path().join("docs");
        mixdog_fsio::create_dir_all(&Unlaned, &docs).expect("folder");
        put(&docs.join("memo.docx"), b"the original");
        Self { root, platform, registry: Registry::new(), office: FakeOffice::default() }
    }

    fn docs(&self) -> PathBuf {
        self.root.path().join("docs")
    }

    fn open(&self, read_only: bool) -> Result<OpenedSession, String> {
        self.open_with(&json!({ "path": "memo.docx" }), read_only)
    }

    fn open_with(&self, args: &Value, read_only: bool) -> Result<OpenedSession, String> {
        self.with_env(&NoWriteNote, |env| run(open_session(env, args, read_only)))
    }

    fn create(&self, args: &Value, note: &dyn WriteNote) -> Result<OpenedSession, String> {
        let tools = CreateTools { closer: &NoCloser, fonts: self.platform.font_env(), svg_fonts: self.platform.svg_fonts() };
        self.with_env(note, |env| run(create_session(env, &tools, args))).map(|created| created.session)
    }

    fn with_env<T>(&self, note: &dyn WriteNote, work: impl FnOnce(&SessionEnv<'_, Unlaned, FakeOffice>) -> T) -> T {
        let design = Context { lane: &Unlaned, env: self.platform.design_environment(), fetch: &NoNetwork, indexer: &OfficeTemplateIndexer };
        let (data, cwd) = (self.root.path().join("data"), self.docs().to_string_lossy().into_owned());
        let env =
            SessionEnv { design: &design, note, registry: &self.registry, host: &self.office, legacy: &NoConverter, data_dir: &data, cwd: &cwd, cancel: None };
        work(&env)
    }

    fn close(&self, opened: &OpenedSession) -> Value {
        run(close_session(&Unlaned, &self.office, &self.registry, self.platform.design_environment(), &opened.handle, false, true, None)).expect("closed")
    }
}

fn run<T>(future: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime").block_on(future)
}

#[test]
fn a_read_or_an_edit_through_office_leaves_the_finished_copy_and_its_release_removes_only_its_own() {
    for read_only in [true, false] {
        let world = ComWorld::new();
        let finished = world.docs().join("memo.mixdog-edit.docx");
        put(&finished, USERS_OWN);
        let opened = world.open(read_only).expect("opened");
        let target = PathBuf::from(lock(&opened.handle).target.clone());
        assert_eq!(target, world.docs().join("memo.mixdog-edit-2.docx"));
        assert_eq!(*world.office.opened.borrow(), std::slice::from_ref(&target), "Office opened the session's own copy");
        assert_eq!(bytes(&target), b"the original");
        assert_eq!(bytes(&finished), USERS_OWN, "opening the original wrote over the finished copy");
        let again = world.open(read_only).expect("opened again");
        assert!(again.reused && std::sync::Arc::ptr_eq(&again.handle, &opened.handle), "the running session is found under its number");
        let closed = world.close(&opened);
        assert_eq!(PathBuf::from(closed["path"].as_str().expect("path")), world.docs().join("memo.docx"));
        assert_eq!(names(&world.docs()), ["memo.docx", "memo.mixdog-edit.docx"], "only the session's own untouched copy goes");
        assert_eq!(bytes(&finished), USERS_OWN);
    }
}

#[test]
fn a_copy_office_read_and_the_user_then_changed_is_not_removed() {
    let world = ComWorld::new();
    let opened = world.open(true).expect("opened");
    let copy = world.docs().join("memo.mixdog-edit.docx");
    put(&copy, USERS_OWN);
    let closed = world.close(&opened);
    assert_eq!(bytes(&copy), USERS_OWN);
    assert_eq!(PathBuf::from(closed["path"].as_str().expect("path")), copy);
}

#[test]
fn an_open_office_refuses_leaves_no_copy_and_the_finished_one_as_it_was() {
    let world = ComWorld::new();
    let finished = world.docs().join("memo.mixdog-edit.docx");
    put(&finished, USERS_OWN);
    world.office.refuses.set(true);
    for _ in 0..2 {
        assert!(world.open(true).is_err());
        assert_eq!(names(&world.docs()), ["memo.docx", "memo.mixdog-edit.docx"]);
        // Asked to replace it, too.
        assert!(world.open_with(&json!({ "path": "memo.docx", "output": "memo.mixdog-edit.docx", "overwrite": true }), false).is_err());
        assert_eq!(names(&world.docs()), ["memo.docx", "memo.mixdog-edit.docx"]);
        assert_eq!(bytes(&finished), USERS_OWN);
    }
}

#[test]
fn a_call_that_names_its_mode_is_not_answered_by_a_session_of_another_one() {
    let same = |one: &OpenedSession, other: &OpenedSession| one.reused && std::sync::Arc::ptr_eq(&one.handle, &other.handle);
    // The working copy of the running session.
    let world = ComWorld::new();
    let office = world.open(false).expect("opened");
    let portable = world.open_with(&json!({ "path": "memo.docx", "mode": "portable" }), true).expect("opened");
    assert!(!portable.reused);
    assert_eq!(lock(&portable.handle).backend, Backend::MixdogOoxml);
    assert!(same(&world.open(true).expect("opened"), &office), "one that names none gets the running copy");
    // The session on the document itself.
    for (mode, held) in [("visible", Mode::Visible), ("portable", Mode::Portable)] {
        let world = ComWorld::new();
        let attached = world.open_with(&json!({ "path": "memo.docx", "mode": "attach" }), false).expect("attached");
        assert!(same(&world.open_with(&json!({ "path": "memo.docx", "mode": "live" }), false).expect("attached"), &attached));
        let other = world.open_with(&json!({ "path": "memo.docx", "mode": mode }), true).expect("opened");
        assert!(!other.reused, "{mode}: answered with the attached session");
        assert_eq!(lock(&other.handle).mode, held);
    }
    // The session on a named output.
    let world = ComWorld::new();
    let output = |mode: &str| world.open_with(&json!({ "path": "memo.docx", "output": "out.docx", "mode": mode }), false);
    let portable = output("portable").expect("opened");
    assert!(same(&output("portable").expect("goes on"), &portable) && same(&output("auto").expect("goes on"), &portable));
    let error = output("background").err().expect("the portable session is no answer");
    assert!(error.contains("already exists"), "{error}");
}

#[test]
fn a_file_that_appears_while_a_document_is_created_stays() {
    for (name, content, _) in documents() {
        let world = ComWorld::new();
        let target = world.docs().join(name);
        put(&world.docs().join("memo.docx"), b"");
        mixdog_fsio::remove_file(&Unlaned, world.docs().join("memo.docx")).expect("an empty folder");
        let mut args = content.clone();
        (args["path"], args["mode"]) = (json!(name), json!("portable"));
        let error = world.create(&args, &Rival(target.clone())).err().unwrap_or_else(|| panic!("{name}: created over the user's file"));
        assert!(error.contains("already exists"), "{name}: {error}");
        assert_eq!((bytes(&target), names(&world.docs())), (USERS_OWN.to_vec(), vec![name.to_owned()]), "{name}");
        // Told to replace it, the call does, and keeps the file until it is done.
        args["overwrite"] = json!(true);
        let made = world.create(&args, &NoWriteNote).unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_ne!(bytes(&target), USERS_OWN, "{name}");
        assert_eq!(made.earlier.as_ref().map(|earlier| bytes(earlier.kept())), Some(USERS_OWN.to_vec()), "{name}");
    }
}

#[test]
fn a_created_file_somebody_changed_is_not_removed_with_the_failed_create() {
    for changed in [false, true] {
        let world = ComWorld::new();
        let target = world.docs().join("new.docx");
        let made = world.create(&json!({ "path": "new.docx", "mode": "portable" }), &NoWriteNote).expect("created");
        if changed {
            put(&target, USERS_OWN);
        }
        remove_failed_create(&Unlaned, &made, false);
        assert_eq!(target.exists(), changed);
    }
}

#[test]
fn a_create_office_breaks_off_gives_the_file_it_was_to_replace_back() {
    let world = ComWorld::new();
    let target = world.docs().join("old.docx");
    put(&target, USERS_OWN);
    world.office.refuses.set(true);
    for writes_first in [true, false] {
        world.office.writes_first.set(writes_first);
        assert!(world.create(&json!({ "path": "old.docx", "mode": "background", "overwrite": true }), &NoWriteNote).is_err());
        assert_eq!((bytes(&target), names(&world.docs())), (USERS_OWN.to_vec(), vec!["memo.docx".to_owned(), "old.docx".to_owned()]));
    }
}

#[test]
fn what_another_program_saved_while_office_failed_to_create_stays() {
    for writes_first in [false, true] {
        let world = ComWorld::new();
        let target = world.docs().join("old.docx");
        put(&target, b"the file to replace");
        world.office.refuses.set(true);
        world.office.writes_first.set(writes_first);
        world.office.rival.set(true);
        let error = world.create(&json!({ "path": "old.docx", "mode": "background", "overwrite": true }), &NoWriteNote).err().expect("refused");
        assert!(error.contains("The RPC server is unavailable") && error.contains("another program"), "{error}");
        assert_eq!(bytes(&target), USERS_OWN);
        let kept: Vec<String> = names(&world.docs()).into_iter().filter(|name| name.contains(".mixdog-earlier-")).collect();
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert!(error.contains(&kept[0]) && bytes(&world.docs().join(&kept[0])) == b"the file to replace", "{error}");
    }
}
