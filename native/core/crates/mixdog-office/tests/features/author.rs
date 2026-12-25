//! The author action's own work, with the runners scripted: the route it takes for each format, the staging folder and what it
//! leaves behind, the checks that refuse a document before anything lands, the landing over the target, and the session that
//! holds it afterwards. The host writes the staged document itself, so no browser, script runtime or Office is involved.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mixdog_fsio::Unlaned;
use mixdog_office::author::pptx_session::{
    AuthorError, Landing, STAGING_PREFIX, land_staged_deck, release_existing_session, release_staging_target, reusable_authored_session, staging_target,
    swap_authored_document, throw_if_authoring_cancelled,
};
use mixdog_office::author::sidecars::Sidecars;
use mixdog_office::author::{AuthorCall, AuthorHost, StageHost, author, sweep_stale_picture_dirs_in};
use mixdog_office::session::registry::{clear_session_picture_dirs, lock};
use mixdog_office::session::{Backend, DesignState, Mode, Session, SessionHandle, SessionInit, SnapshotCache};
use mixdog_office_author::html_browser::RunError;
use mixdog_office_base::working_copy::{Earlier, Replace, fingerprint, move_over, move_to_new};
use mixdog_rt::CancellationToken;
use serde_json::{Value, json};

fn run<T>(future: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread().build().expect("runtime").block_on(future)
}

/// A host on a real folder with scripted runners.
struct Fake {
    sessions: Mutex<Vec<(String, SessionHandle)>>,
    /// What the HTML runners answer (the staged file is written by the host).
    answer: RefCell<Value>,
    deck_snapshot: RefCell<Result<Value, String>>,
    office: RefCell<Vec<Value>>,
    /// The call that is cancelled while Office answers.
    cancels: RefCell<Option<CancellationToken>>,
    closed: Cell<usize>,
    noted: RefCell<Vec<String>>,
    runs: Cell<usize>,
    /// The folder each HTML run was given for the browser's page pictures.
    pictures: RefCell<Vec<PathBuf>>,
    /// What an Excel run answers.
    xlsx_answer: RefCell<Value>,
    /// Optional override for `render(...)`.
    render_answer: RefCell<Option<Value>>,
    /// When true, `run_docx_html` returns `htmlPages` pointing into `pictures`.
    docx_returns_pages: Cell<bool>,
    /// When true, `run_docx_html` suspends forever after writing a picture, to test drop cleanup.
    suspend_after_picture: Cell<bool>,
    /// The step that fails: the run, the session on the landed file, or its render.
    fails_at: Cell<&'static str>,
    /// What somebody else does to the target while the document is made.
    meanwhile: RefCell<Option<(PathBuf, &'static str)>>,
    /// The same later: right before the file is kept ("keep"), when the session on it ends ("release"), while Office swaps its document
    /// ("office"), or right before the new file takes its place ("move").
    later: RefCell<Option<(&'static str, PathBuf, &'static str)>>,
    /// Whether the runs write the files kept beside the document.
    keeps_sidecars: Cell<bool>,
    own_files: RefCell<HashMap<PathBuf, String>>,
}

impl Fake {
    fn new() -> Self {
        Self {
            sessions: Mutex::new(Vec::new()),
            answer: RefCell::new(json!({ "ok": true, "bytes": 11, "logs": [], "kit": "html", "elapsedMs": 4, "slideCount": 2 })),
            deck_snapshot: RefCell::new(Ok(json!({ "slides": [] }))),
            office: RefCell::new(Vec::new()),
            cancels: RefCell::new(None),
            closed: Cell::new(0),
            noted: RefCell::new(Vec::new()),
            runs: Cell::new(0),
            pictures: RefCell::new(Vec::new()),
            xlsx_answer: RefCell::new(json!({ "ok": false, "error": { "message": "no data-sheet" }, "elapsedMs": 2 })),
            render_answer: RefCell::new(None),
            docx_returns_pages: Cell::new(false),
            suspend_after_picture: Cell::new(false),
            fails_at: Cell::new(""),
            meanwhile: RefCell::new(None),
            later: RefCell::new(None),
            keeps_sidecars: Cell::new(false),
            own_files: RefCell::new(HashMap::new()),
        }
    }

    fn rival(&self, step: &str) {
        if let Some((_, path, users)) = self.later.borrow_mut().take_if(|(at, _, _)| *at == step) {
            put(&path, users);
        }
    }

    /// As the runners do: what stays beside the document is written where the call says, before anything can fail. Answers whether the
    /// run fails then.
    fn fails_after_sidecars(&self, files: &[(&Path, &str)]) -> bool {
        if self.keeps_sidecars.get() {
            for (path, text) in files {
                put(path, text);
            }
        }
        self.fails_at.get() == "run"
    }

    /// As the runners do: the browser's picture of page 1 goes to the folder the run was given, under the document's name.
    fn draw_picture(&self, pictures: &Path, target: &Path, suffix: &str) {
        let name = format!("{}{suffix}", target.file_name().expect("name").to_string_lossy());
        mixdog_fsio::write(&Unlaned, &pictures.join(name), "png").expect("write the page picture");
        self.pictures.borrow_mut().push(pictures.to_path_buf());
    }

    fn register(&self, target: &str, backend: Backend, mode: Mode, authored: bool) -> SessionHandle {
        let format = target.rsplit('.').next().unwrap_or("pptx").to_owned();
        let mut session = Session::new(SessionInit {
            id: format!("session-{}", self.sessions.lock().expect("sessions").len() + 1),
            source: target.to_owned(),
            target: target.to_owned(),
            file_kind: format.clone(),
            format,
            mode,
            backend,
            opened_at: String::new(),
            data_dir: PathBuf::new(),
            created: true,
            created_new_file: None,
            design_state: DesignState::default(),
        });
        session.authored.authored = authored;
        session.com.ownership = Some("owned".to_owned());
        session.com.visible = Some(false);
        session.written = fingerprint(&Unlaned, Path::new(target));
        let handle = Arc::new(Mutex::new(session));
        self.sessions.lock().expect("sessions").push((target.to_owned(), Arc::clone(&handle)));
        handle
    }

    fn write_staged(&self, output: &Path, text: &str) {
        mixdog_fsio::write(&Unlaned, output, text).expect("write the staged document");
        if let Some((path, users)) = self.meanwhile.borrow_mut().take() {
            put(&path, users);
        }
    }
}

impl StageHost for Fake {
    async fn exists(&self, path: &Path) -> bool {
        mixdog_fsio::exists(&Unlaned, path).unwrap_or(false)
    }

    async fn read_text(&self, path: &Path) -> Result<String, String> {
        mixdog_fsio::read_to_string(&Unlaned, path).map_err(|error| error.to_string())
    }

    async fn make_directory(&self, parent: &Path, prefix: &str) -> Result<PathBuf, String> {
        mixdog_fsio::create_dir_all(&Unlaned, parent).map_err(|error| error.to_string())?;
        for count in 0..1000 {
            let path = parent.join(format!("{prefix}{count}"));
            match mixdog_fsio::create_dir(&Unlaned, &path) {
                Ok(()) => return Ok(path),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        Err("no folder".to_owned())
    }

    async fn move_file(&self, from: &Path, to: &Path, over: Option<&str>) -> std::io::Result<()> {
        if self.later.borrow().as_ref().is_some_and(|(_, path, _)| path == to) {
            self.rival("move");
        }
        match over {
            Some(expected) => move_over(&Unlaned, from, to, expected),
            None => move_to_new(&Unlaned, from, to),
        }
    }

    async fn fingerprint(&self, path: &Path) -> Option<String> {
        fingerprint(&Unlaned, path)
    }

    async fn keep_earlier(&self, path: &Path) -> Result<Earlier, String> {
        self.rival("keep");
        Earlier::keep(&Unlaned, path).map_err(|error| error.to_string())
    }

    async fn let_go(&self, earlier: &Earlier) {
        earlier.let_go(&Unlaned);
    }

    async fn put_back(&self, earlier: &Earlier, written: Option<&str>) -> Result<bool, String> {
        earlier.put_back(&Unlaned, written)
    }

    async fn remove_file(&self, path: &Path) {
        let _ = mixdog_fsio::remove_file(&Unlaned, path);
    }

    async fn remove_dir_all(&self, path: &Path) {
        let _ = mixdog_fsio::remove_dir_all(&Unlaned, path);
    }

    fn remove_dir_all_now(&self, path: &Path) {
        let _ = mixdog_fsio::remove_dir_all(&Unlaned, path);
    }

    fn session_for_document(&self, target: &str) -> Option<SessionHandle> {
        self.sessions.lock().expect("sessions").iter().find(|(path, _)| path == target).map(|(_, handle)| Arc::clone(handle))
    }

    fn release_session(&self, handle: &SessionHandle) {
        self.rival("release");
        clear_session_picture_dirs(handle);
        self.sessions.lock().expect("sessions").retain(|(_, held)| !Arc::ptr_eq(held, handle));
    }

    async fn close_session(&self, handle: &SessionHandle, _signal: Option<&CancellationToken>) -> Result<(), String> {
        self.release_session(handle);
        self.closed.set(self.closed.get() + 1);
        Ok(())
    }
}

impl AuthorHost for Fake {
    fn note_write(&self, path: &Path) {
        self.noted.borrow_mut().push(path.to_string_lossy().into_owned());
    }

    fn own_file(&self, path: &Path) -> Option<String> {
        self.own_files.borrow().get(path).cloned()
    }

    fn note_own_file(&self, path: &Path, written: String) {
        self.own_files.borrow_mut().insert(path.to_path_buf(), written);
    }

    fn now_iso(&self) -> String {
        "2026-01-01T00:00:00.000Z".to_owned()
    }

    async fn office_call(&self, request: &Value, _signal: Option<&CancellationToken>) -> Value {
        self.rival("office");
        let mut scripted = self.office.borrow_mut();
        let answer = if scripted.is_empty() { json!({ "ok": false }) } else { scripted.remove(0) };
        if answer["ok"] == true && request["action"] == "reload_document" {
            let path = |key: &str| PathBuf::from(request[key].as_str().expect("path"));
            assert_eq!(request["replaces"], json!(fingerprint(&Unlaned, &path("path"))), "the host is told which file it may replace");
            put(&path("path"), &get(&path("source")));
        }
        if let Some(signal) = self.cancels.borrow_mut().take() {
            let _ = signal.cancel();
        }
        answer
    }

    async fn create_authored_session(&self, _args: &Value, target: &str, _signal: Option<&CancellationToken>) -> Result<SessionHandle, String> {
        if self.fails_at.get() == "open" {
            return Err("Office could not open it".to_owned());
        }
        Ok(self.register(target, Backend::MixdogOoxml, Mode::Portable, true))
    }

    fn register_html_pdf_session(&self, _args: &Value, target: &str, _target_existed: bool, _receipt: Value) -> Result<SessionHandle, String> {
        Ok(self.register(target, Backend::MixdogPdf, Mode::Portable, false))
    }

    async fn release_overwritten_session(&self, target: &str) -> Result<(), String> {
        if let Some(held) = self.session_for_document(target) {
            self.release_session(&held);
        }
        Ok(())
    }

    async fn snapshot_deck(&self, _path: &Path) -> Result<Value, String> {
        self.deck_snapshot.borrow().clone()
    }

    async fn snapshot_pdf_pages(&self, _path: &Path) -> Result<Vec<Value>, String> {
        Ok(vec![json!({ "index": 1, "text": "Revenue grew 41%\n1 / 2" })])
    }

    async fn run_pptx_script(&self, _script: &str, _output: &Path, _cwd: &Path) -> Result<Value, String> {
        Err("no script runtime".to_owned())
    }

    async fn run_pptx_html(
        &self,
        html: &str,
        output: &Path,
        target: &Path,
        pictures: &Path,
        sidecars: &Sidecars,
        _signal: Option<&CancellationToken>,
        _frame: bool,
    ) -> Result<Value, RunError> {
        self.runs.set(self.runs.get() + 1);
        if self.fails_after_sidecars(&[(sidecars.source(), html)]) {
            return Ok(run_failed());
        }
        let answer = self.answer.borrow().clone();
        if answer["ok"] == json!(true) {
            self.write_staged(output, "<html deck>");
            self.draw_picture(pictures, target, ".mixdog-html-page-1.png");
        }
        Ok(answer)
    }

    async fn run_docx_html(
        &self,
        html: &str,
        output: &Path,
        target: &Path,
        pictures: &Path,
        sidecars: &Sidecars,
        _signal: Option<&CancellationToken>,
    ) -> Result<Value, RunError> {
        self.runs.set(self.runs.get() + 1);
        if self.fails_after_sidecars(&[(sidecars.source(), html), (sidecars.print(), "%PDF of the HTML")]) {
            return Ok(run_failed());
        }
        self.write_staged(output, "<html docx>");
        self.draw_picture(pictures, target, ".mixdog-html-page-1.png");
        if self.suspend_after_picture.get() {
            std::future::pending::<()>().await;
        }
        let html_pages = if self.docx_returns_pages.get() {
            let shot = mixdog_office_author::html_browser::call_picture(pictures, target, ".mixdog-html-page-1.png");
            json!([{ "page": 1, "path": shot.display().to_string() }])
        } else {
            json!([])
        };
        Ok(json!({ "ok": true, "bytes": 11, "logs": [], "elapsedMs": 2, "htmlPages": html_pages }))
    }

    async fn run_xlsx_html(
        &self,
        html: &str,
        output: &Path,
        target: &Path,
        pictures: &Path,
        sidecars: &Sidecars,
        _signal: Option<&CancellationToken>,
    ) -> Result<Value, RunError> {
        self.runs.set(self.runs.get() + 1);
        if self.fails_after_sidecars(&[(sidecars.source(), html)]) {
            return Ok(run_failed());
        }
        self.write_staged(output, "<html xlsx>");
        self.draw_picture(pictures, target, ".mixdog-html-sheet-1.png");
        Ok(self.xlsx_answer.borrow().clone())
    }

    async fn print_pdf(
        &self,
        html: &str,
        output: &Path,
        source: &Path,
        _properties: &Value,
        _frame: bool,
        _signal: Option<&CancellationToken>,
    ) -> Result<Value, RunError> {
        self.runs.set(self.runs.get() + 1);
        if self.fails_after_sidecars(&[(source, html)]) {
            return Ok(run_failed());
        }
        self.write_staged(output, "%PDF printed");
        Ok(json!({ "ok": true, "bytes": 12, "pageCount": 2, "area": { "width": 794, "height": 1123 }, "warnings": [], "elapsedMs": 3 }))
    }

    async fn inline_audit(&self, _handle: &SessionHandle, _exclude: &[String]) -> Option<Value> {
        None
    }

    async fn render(&self, _handle: &SessionHandle, _args: &Value, _cwd: &Path) -> Result<Value, String> {
        if self.fails_at.get() == "render" {
            return Err("LibreOffice is not there".to_owned());
        }
        Ok(self
            .render_answer
            .borrow()
            .clone()
            .unwrap_or_else(|| json!({ "output": "preview.pdf", "pageCount": 2, "images": [], "_images": [], "reviewToken": "t" })))
    }

    async fn read_composition_receipt(&self, _handle: &SessionHandle) -> Option<Value> {
        None
    }

    fn receipt_for_delivery(&self, _handle: &SessionHandle, receipt: &Value) -> Value {
        receipt.clone()
    }

    async fn write_html_comparisons(&self, target: &Path, pictures: &Path, _shots: &Value, _images: &[Value]) -> Result<Vec<Value>, String> {
        let path = mixdog_office_author::html_browser::call_picture(pictures, target, ".mixdog-compare-page-1.png");
        self.write_staged(&path, "compare-png");
        Ok(vec![json!({ "page": 1, "path": path.display().to_string() })])
    }

    async fn measure_html_drift(&self, _shots: &Value, _text: &Value, _images: &[Value]) -> Result<Value, String> {
        Ok(json!({ "pages": [] }))
    }

    async fn read_bytes(&self, path: &Path) -> Result<Vec<u8>, String> {
        mixdog_fsio::read(&Unlaned, path).map_err(|error| error.to_string())
    }

    async fn write_bytes(&self, path: &Path, bytes: Vec<u8>) -> Result<(), String> {
        mixdog_fsio::write(&Unlaned, path, bytes).map_err(|error| error.to_string())
    }

    async fn compose_comparison(&self, _left: Option<Vec<u8>>, _right: Option<Vec<u8>>) -> Result<Vec<u8>, String> {
        Ok(Vec::new())
    }
}

fn run_failed() -> Value {
    json!({ "ok": false, "error": { "message": "bad html", "line": 3 }, "logs": [], "elapsedMs": 9 })
}

const SLIDE_HTML: &str = "<!doctype html><section class=\"slide\"><h1>Retention rose</h1></section>";

fn call<'a>(cwd: &'a str, signal: Option<&'a CancellationToken>) -> AuthorCall<'a> {
    AuthorCall { cwd, signal }
}

fn folder(directory: &tempfile::TempDir) -> String {
    directory.path().to_string_lossy().into_owned()
}

fn names(directory: &Path) -> Vec<String> {
    let mut found: Vec<String> = mixdog_fsio::read_dir(&Unlaned, directory)
        .expect("read the folder")
        .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
        .collect();
    found.sort();
    found
}

fn put(path: &Path, text: &str) {
    mixdog_fsio::write(&Unlaned, path, text).expect("write a file");
}

fn get(path: &Path) -> String {
    mixdog_fsio::read_to_string(&Unlaned, path).expect("read a file")
}

fn there(path: &Path) -> bool {
    mixdog_fsio::exists(&Unlaned, path).unwrap_or(false)
}

fn author_with(host: &Fake, args: Value, cwd: &str) -> Result<Value, AuthorError> {
    run(author(host, &args, &call(cwd, None)))
}

// office-authoring.test.mjs

#[test]
fn author_without_a_script_points_at_the_pptx_skill_instead_of_serving_a_guide() {
    let directory = tempfile::tempdir().expect("folder");
    let error = author_with(&Fake::new(), json!({ "action": "author" }), &folder(&directory)).expect_err("a bare author is refused");
    assert!(error.message().contains("Skill name:\"pptx\""), "{error}");
    let error = author_with(&Fake::new(), json!({ "script": "<p>" }), &folder(&directory)).expect_err("a script with no path is refused");
    assert_eq!(error.message(), "author requires path");
}

#[test]
fn author_without_a_script_or_a_kept_source_names_the_source_it_looked_for() {
    let directory = tempfile::tempdir().expect("folder");
    let error = author_with(&Fake::new(), json!({ "path": "deck.pptx" }), &folder(&directory)).expect_err("no source");
    assert!(error.message().starts_with("author requires script: HTML slides or a pptxgenjs script"), "{error}");
}

#[test]
fn a_pptx_authored_from_html_lands_opens_a_session_and_leaves_no_staging_folder() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let host = Fake::new();
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": false }), &cwd).expect("authored");
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["session"], json!("session-1"));
    assert_eq!(result["backend"], json!("mixdog-ooxml"));
    assert_eq!(result["mode"], json!("portable"));
    assert_eq!(result["kit"], json!("html"));
    assert!(result["nextAction"].as_str().expect("next action").starts_with("Written and measured clean, not visually reviewed"));
    assert_eq!(get(&directory.path().join("deck.pptx")), "<html deck>");
    assert!(!names(directory.path()).iter().any(|name| name.starts_with(STAGING_PREFIX)), "{:?}", names(directory.path()));
    // The write receipts: the document and the sidecars kept beside it.
    let target = directory.path().join("deck.pptx").to_string_lossy().into_owned();
    let noted = host.noted.borrow().clone();
    assert!(
        noted.iter().any(|path| *path == target)
            && noted.contains(&format!("{target}.mixdog-source.html"))
            && noted.contains(&format!("{target}.mixdog-html.pdf")),
        "{noted:?}"
    );
}

#[test]
fn a_run_that_failed_leaves_the_existing_deck_and_no_staging_folder() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    put(&directory.path().join("deck.pptx"), "unrelated existing deck");
    let host = Fake::new();
    *host.answer.borrow_mut() = json!({ "ok": false, "error": { "message": "bad html", "line": 3 }, "logs": [], "elapsedMs": 9 });
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "overwrite": true }), &cwd).expect("a refusal is an answer");
    assert_eq!(result["ok"], json!(false));
    assert_eq!(result["reason"], json!("html_failed"));
    assert_eq!(result["error"]["message"], json!("bad html"));
    assert_eq!(
        result["nextAction"],
        json!(
            "Fix the HTML the error names and call author again. The file at this path is replaced only with overwrite:true, so pass it when calling author again."
        )
    );
    assert_eq!(get(&directory.path().join("deck.pptx")), "unrelated existing deck");
    assert_eq!(names(directory.path()), vec!["deck.pptx".to_owned()]);
}

/// A target of each route with the HTML it is made of and what the runner writes there.
const TARGETS: [(&str, &str, &str); 4] = [
    ("deck.pptx", SLIDE_HTML, "<html deck>"),
    ("memo.docx", "<!doctype html><p>Memo</p>", "<html docx>"),
    ("book.xlsx", "<!doctype html><section data-sheet=\"A\"></section>", "<html xlsx>"),
    ("report.pdf", "<!doctype html><p>Report</p>", "%PDF printed"),
];

fn every_route() -> Fake {
    let host = Fake::new();
    *host.xlsx_answer.borrow_mut() = json!({ "ok": true, "bytes": 11, "logs": [], "elapsedMs": 2, "htmlPages": [] });
    host
}

#[test]
fn a_finished_document_is_not_authored_over_unasked() {
    for (name, html, made) in TARGETS {
        let directory = tempfile::tempdir().expect("folder");
        let (cwd, target) = (folder(&directory), directory.path().join(name));
        let sources = [json!({ "path": name, "script": html, "render": false }), json!({ "path": name, "render": false })];
        put(&directory.path().join(format!("{name}.mixdog-source.html")), html);
        put(&target, "the user's finished document");
        let host = every_route();
        let refused = |host: &Fake| {
            for args in &sources {
                let error = author_with(host, args.clone(), &cwd).expect_err("refused");
                assert!(
                    error.message().contains("already exists") && error.message().contains("pass overwrite:true to replace it, or another path"),
                    "{error}"
                );
            }
            assert_eq!(host.runs.get(), 0, "{name}: nothing ran");
        };
        refused(&host);
        // A session that merely reads the document is no leave either.
        let reading = host.register(&target.to_string_lossy(), Backend::MixdogOoxml, Mode::Portable, false);
        lock(&reading).written = None;
        refused(&host);
        assert_eq!(get(&target), "the user's finished document");
        // The session that wrote the document goes on with it, until somebody else changes it.
        host.release_session(&reading);
        put(&target, made);
        host.register(&target.to_string_lossy(), Backend::MixdogOoxml, Mode::Portable, true);
        for args in &sources {
            author_with(&host, args.clone(), &cwd).unwrap_or_else(|error| panic!("{name}: {error}"));
        }
        put(&target, "changed by the user");
        let error = author_with(&host, sources[1].clone(), &cwd).expect_err("changed since");
        assert!(error.message().contains("overwrite:true"), "{error}");
        assert_eq!(get(&target), "changed by the user");
    }
}

#[test]
fn a_call_that_fails_after_the_landing_gives_the_earlier_file_back() {
    for (name, html, made) in TARGETS {
        for step in ["open", "render"] {
            if step == "open" && name.ends_with(".pdf") {
                continue;
            }
            let directory = tempfile::tempdir().expect("folder");
            let (cwd, target) = (folder(&directory), directory.path().join(name));
            let host = every_route();
            let author = |args: Value| author_with(&host, args, &cwd);
            put(&target, "the earlier document");
            host.fails_at.set(step);
            let error = author(json!({ "path": name, "script": html, "overwrite": true })).expect_err("the step fails");
            assert!(error.message().contains("is the file it was before this call again"), "{name} {step}: {error}");
            assert_eq!(get(&target), "the earlier document", "{name} {step}");
            assert!(host.session_for_document(&target.to_string_lossy()).is_none(), "{name} {step}: no session stands on what went");
            assert_eq!(names(directory.path()), [name], "{name} {step}");
            host.fails_at.set("");
            author(json!({ "path": name, "script": html, "overwrite": true })).expect("authored");
            assert_eq!((get(&target).as_str(), names(directory.path())), (made, vec![name.to_owned()]), "the kept file is gone");
        }
    }
}

#[test]
fn a_file_that_appears_while_the_document_is_made_is_not_replaced() {
    for (name, html, _) in TARGETS {
        let directory = tempfile::tempdir().expect("folder");
        let target = directory.path().join(name);
        let host = every_route();
        *host.meanwhile.borrow_mut() = Some((target.clone(), "saved by another program"));
        let error = author_with(&host, json!({ "path": name, "script": html, "render": false }), &folder(&directory)).expect_err("taken");
        assert!(error.message().contains("already exists"), "{name}: {error}");
        assert_eq!(get(&target), "saved by another program");
    }
}

#[test]
fn a_document_changed_while_the_call_takes_it_over_stays() {
    for (name, html, made) in TARGETS {
        for step in ["keep", "release"] {
            let directory = tempfile::tempdir().expect("folder");
            let (cwd, target) = (folder(&directory), directory.path().join(name));
            let host = every_route();
            put(&target, made);
            host.register(&target.to_string_lossy(), Backend::MixdogOoxml, Mode::Portable, true);
            // The session wrote the file, so the call may replace it; the user saves it after the call looked.
            *host.later.borrow_mut() = Some((step, target.clone(), "saved by the user"));
            let error = author_with(&host, json!({ "path": name, "script": html, "render": false }), &cwd).expect_err("changed since");
            assert!(error.message().contains("overwrite:true"), "{name} {step}: {error}");
            assert_eq!(get(&target), "saved by the user", "{name} {step}");
            let left: Vec<String> = names(directory.path()).into_iter().filter(|left| !left.starts_with(STAGING_PREFIX)).collect();
            assert_eq!(left, [name], "{name} {step}: nothing is left beside it but the deck the call made");
        }
    }
}

#[test]
fn what_is_saved_right_before_the_new_file_takes_its_place_stays() {
    for (name, html, _) in TARGETS {
        let directory = tempfile::tempdir().expect("folder");
        let (cwd, target) = (folder(&directory), directory.path().join(name));
        let mut places = sidecars_of(&target);
        places.push(target);
        for saved in &places {
            let host = every_route();
            host.keeps_sidecars.set(true);
            places.iter().for_each(|path| put(path, "the user's own"));
            *host.later.borrow_mut() = Some(("move", saved.clone(), "saved by the user"));
            let error = author_with(&host, json!({ "path": name, "script": html, "overwrite": true, "render": false }), &cwd).expect_err("changed since");
            assert!(error.message().contains("was changed while its replacement was made"), "{name} {}: {error}", saved.display());
            for path in &places {
                assert_eq!(get(path), if path == saved { "saved by the user" } else { "the user's own" }, "{name}: {}", path.display());
            }
            assert!(!names(directory.path()).iter().any(|left| left.contains(".mixdog-earlier-")), "{name}: {:?}", names(directory.path()));
        }
    }
}

#[test]
fn a_swap_office_refused_does_not_make_another_programs_save_its_own() {
    let directory = tempfile::tempdir().expect("folder");
    let target = directory.path().join("deck.pptx");
    put(&target, "old");
    let host = Fake::new();
    host.register(&target.to_string_lossy(), Backend::MicrosoftOfficeCom, Mode::Background, true);
    *host.later.borrow_mut() = Some(("office", target.clone(), "saved by the user"));
    let error = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": false }), &folder(&directory)).expect_err("changed since");
    assert!(error.message().contains("overwrite:true"), "{error}");
    assert_eq!(get(&target), "saved by the user");
}

fn sidecars_of(target: &Path) -> Vec<PathBuf> {
    let beside = |suffix: &str| PathBuf::from(format!("{}{suffix}", target.display()));
    let mut files = vec![beside(".mixdog-source.html")];
    if target.extension().is_some_and(|extension| extension == "docx") {
        files.push(beside(".mixdog-html.pdf"));
    }
    files
}

#[test]
fn the_files_beside_a_new_document_are_replaced_only_when_the_call_says_so_and_succeeds() {
    for (name, html, _) in TARGETS {
        let directory = tempfile::tempdir().expect("folder");
        let (cwd, target) = (folder(&directory), directory.path().join(name));
        let sidecars = sidecars_of(&target);
        let host = every_route();
        host.keeps_sidecars.set(true);
        let author = |args: Value| author_with(&host, args, &cwd);
        let untouched = |step: &str| {
            for path in &sidecars {
                assert_eq!(get(path), "the user's own", "{name} {step}: {}", path.display());
            }
        };
        sidecars.iter().for_each(|path| put(path, "the user's own"));
        let error = author(json!({ "path": name, "script": html, "render": false })).expect_err("refused");
        assert!(error.message().contains(".mixdog-source.html; pass overwrite:true to replace it"), "{name}: {error}");
        assert_eq!(host.runs.get(), 0, "{name}: nothing ran");
        untouched("refused");
        host.fails_at.set("run");
        let failed = author(json!({ "path": name, "script": html, "overwrite": true })).expect("a refusal is an answer");
        assert_eq!((failed["ok"].clone(), failed.get("htmlSource")), (json!(false), None), "{name}: the HTML there is not this call's");
        untouched("run");
        host.fails_at.set("render");
        author(json!({ "path": name, "script": html, "overwrite": true })).expect_err("the render fails");
        untouched("render");
        host.fails_at.set("");
        author(json!({ "path": name, "script": html, "overwrite": true })).expect("authored");
        assert_eq!(get(&sidecars[0]), html, "{name}");
        assert_eq!(names(directory.path()).len(), 1 + sidecars.len(), "{name}: {:?}", names(directory.path()));
    }
}

#[test]
fn the_html_of_a_failed_run_can_be_mended_or_sent_again_until_somebody_changes_it() {
    for (name, html, _) in TARGETS {
        let directory = tempfile::tempdir().expect("folder");
        let (cwd, target) = (folder(&directory), directory.path().join(name));
        let source = sidecars_of(&target).remove(0);
        let host = every_route();
        host.keeps_sidecars.set(true);
        let author = |script: Option<&str>| {
            let mut args = json!({ "path": name, "render": false });
            if let Some(script) = script {
                args["script"] = json!(script);
            }
            author_with(&host, args, &cwd)
        };
        host.fails_at.set("run");
        let failed = author(Some(html)).expect("a refusal is an answer");
        assert_eq!((failed["ok"].clone(), get(&source)), (json!(false), html.to_owned()), "{name}");
        host.fails_at.set("");
        let second = format!("{html}<!-- 2 -->");
        author(Some(&second)).unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(get(&source), second);
        let mended = format!("{html}<!-- mended by the user -->");
        put(&source, &mended);
        let error = author(Some(html)).expect_err("the user's HTML would go");
        assert!(error.message().contains("overwrite:true"), "{name}: {error}");
        author(None).unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(get(&source), mended);
    }
}

#[test]
fn an_existing_target_is_replaced_only_with_overwrite() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    put(&directory.path().join("deck.pptx"), "old");
    let host = Fake::new();
    let error = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML }), &cwd).expect_err("refused");
    assert!(error.message().contains("pass overwrite:true to replace it"), "{error}");
    assert_eq!(host.runs.get(), 0, "nothing ran");
    author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "overwrite": true, "render": false }), &cwd).expect("overwritten");
    assert_eq!(get(&directory.path().join("deck.pptx")), "<html deck>");
    // With no script the deck is built again from the HTML kept beside it. That asks too once its session is gone.
    put(&directory.path().join("deck.pptx.mixdog-source.html"), SLIDE_HTML);
    author_with(&host, json!({ "path": "deck.pptx", "render": false }), &cwd).expect("rebuilt from its own source");
    host.release_session(&host.session_for_document(&directory.path().join("deck.pptx").to_string_lossy()).expect("the session"));
    assert!(author_with(&host, json!({ "path": "deck.pptx", "render": false }), &cwd).is_err());
    author_with(&host, json!({ "path": "deck.pptx", "overwrite": true, "render": false }), &cwd).expect("rebuilt when asked");
}

#[test]
fn author_rejects_invalid_modes_before_closing_or_rewriting_an_existing_deck() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let path = directory.path().join("untouched.pptx");
    put(&path, "original deck");
    let host = Fake::new();
    let target = path.to_string_lossy().into_owned();
    let held = host.register(&target, Backend::MicrosoftOfficeCom, Mode::Background, true);
    for mode in ["visible", "attach", "live", "unsupported"] {
        let error = author_with(&host, json!({ "path": target, "script": SLIDE_HTML, "mode": mode, "render": false }), &cwd).expect_err("refused");
        assert!(error.message().contains("author requires") || error.message().contains("Unsupported Office mode"), "{error}");
        assert_eq!(get(&path), "original deck");
        assert!(Arc::ptr_eq(&host.session_for_document(&target).expect("still registered"), &held));
    }
    assert_eq!(host.closed.get(), 0);
}

#[test]
fn author_session_reuse_respects_the_requested_backend_and_ownership_boundaries() {
    let host = Fake::new();
    let target = "reuse.pptx";
    let held = host.register(target, Backend::MicrosoftOfficeCom, Mode::Background, true);
    assert!(reusable_authored_session(&host, target, "auto").is_some_and(|found| Arc::ptr_eq(&found, &held)));
    assert!(reusable_authored_session(&host, target, "background").is_some());
    assert!(reusable_authored_session(&host, target, "portable").is_none());
    let changes: [Box<dyn Fn(&mut Session)>; 4] = [
        Box::new(|session| session.com.ownership = Some("attached".to_owned())),
        Box::new(|session| session.com.visible = Some(true)),
        Box::new(|session| session.authored.authored = false),
        Box::new(|session| session.backend = Backend::MixdogOoxml),
    ];
    for change in changes {
        let session = host.register("other.pptx", Backend::MicrosoftOfficeCom, Mode::Background, true);
        change(&mut lock(&session));
        assert!(reusable_authored_session(&host, "other.pptx", "background").is_none());
        host.release_session(&session);
    }
}

#[test]
fn every_authoring_format_isolates_simultaneous_stages_and_cleans_only_its_own_directory() {
    let directory = tempfile::tempdir().expect("folder");
    let host = Fake::new();
    for format in ["pptx", "docx", "xlsx", "pdf"] {
        let target = directory.path().join(format!("report.{format}"));
        let neighbour = directory.path().join(format!(".report.authoring.{format}"));
        put(&neighbour, &format!("existing {format}"));
        let (first, second) = run(async { (staging_target(&host, &target).await.expect("first"), staging_target(&host, &target).await.expect("second")) });
        assert_ne!(first.parent(), second.parent());
        assert_eq!(first.parent().and_then(Path::parent), Some(directory.path()));
        put(&first, "first document");
        put(&second, "second document");
        run(release_staging_target(&host, &first));
        assert_eq!(get(&second), "second document");
        run(release_staging_target(&host, &second));
        assert_eq!(get(&neighbour), format!("existing {format}"));
    }
    assert!(!names(directory.path()).iter().any(|name| name.starts_with(STAGING_PREFIX)));
}

#[test]
fn a_cancelled_fallback_preserves_the_target_and_does_not_consume_the_staged_deck() {
    let directory = tempfile::tempdir().expect("folder");
    let (target, staging) = (directory.path().join("target.pptx"), directory.path().join("staged.pptx"));
    put(&target, "old deck");
    put(&staging, "new deck");
    let signal = CancellationToken::new();
    let _ = signal.cancel();
    let host = Fake::new();
    let mut landing = Landing::default();
    run(landing.keep(&host, &target, &Replace::Any)).expect("kept");
    let error = run(land_staged_deck(&host, &staging, &target, &mut landing, Some(&signal))).expect_err("cancelled");
    assert!(error.is_abort());
    assert_eq!(get(&target), "old deck");
    assert_eq!(get(&staging), "new deck");
    // Uncancelled, the staged deck lands and goes.
    run(land_staged_deck(&host, &staging, &target, &mut landing, None)).expect("landed");
    assert_eq!((get(&target).as_str(), landing.written), ("new deck", fingerprint(&Unlaned, &target)));
    assert!(!there(&staging));
}

fn swap_session() -> SessionHandle {
    let host = Fake::new();
    let handle = host.register("unused.pptx", Backend::MicrosoftOfficeCom, Mode::Background, true);
    {
        let mut session = lock(&handle);
        session.id = "swapped".to_owned();
        session.snapshot_version = 7;
        session.com.app_pid = Some(json!(101));
        session.com.window_hwnd = Some(json!(10));
        session.caches.snapshot = Some(SnapshotCache { key: String::new(), value: json!({ "old": true }) });
        session.caches.render = Some(json!({ "old": true }));
        session.design_state.requires_visual_review = true;
        session.design_state.rendered_version = json!(3);
    }
    handle
}

#[test]
fn a_cancelled_document_swap_stops_instead_of_entering_replacement_recovery() {
    // The host answers that it was cancelled: the old version is intact.
    let handle = swap_session();
    let error = run(swap_authored_document(&handle, Path::new("unused-staging.pptx"), None, "now", |_| async {
        json!({ "ok": false, "cancelled": true, "error": "cancelled by host" })
    }))
    .expect_err("cancelled");
    assert!(error.is_abort());
    assert_eq!(error.message(), "cancelled by host");
    {
        let session = lock(&handle);
        assert_eq!((session.snapshot_version, session.com.app_pid.clone()), (7, Some(json!(101))));
        assert!(session.caches.render.is_some(), "a cancelled replacement leaves the old version intact");
    }
    // The signal is raised while the swap completes: the new identity is kept and the old deck is not exposed.
    let handle = swap_session();
    let signal = CancellationToken::new();
    let raised = signal.clone();
    let error = run(swap_authored_document(&handle, Path::new("unused-staging.pptx"), Some(&signal), "now", |_| async move {
        let _ = raised.cancel();
        json!({ "ok": true, "appPid": 202 })
    }))
    .expect_err("cancelled");
    assert!(error.is_abort());
    let session = lock(&handle);
    assert_eq!(session.com.app_pid, Some(json!(202)));
    assert_eq!(session.snapshot_version, 8);
    assert!(session.caches.render.is_none() && session.caches.snapshot.is_none(), "late cancellation cannot expose a cached old deck");
}

#[test]
fn document_swaps_publish_fresh_application_identity_and_invalidate_prior_readings() {
    let handle = swap_session();
    let swapped = run(swap_authored_document(&handle, Path::new("unused-staging.pptx"), None, "2026-01-01T00:00:00.000Z", |request| async move {
        assert_eq!(request["action"], json!("reload_document"));
        assert_eq!(request["source"], json!("unused-staging.pptx"));
        assert_eq!(request["mode"], json!("background"));
        json!({ "ok": true, "appPid": 202, "windowHwnd": 20, "documentId": "new-document" })
    }))
    .expect("swapped");
    assert!(swapped);
    let session = lock(&handle);
    assert_eq!(
        (session.com.app_pid.clone(), session.com.window_hwnd.clone(), session.com.document_id.clone()),
        (Some(json!(202)), Some(json!(20)), Some(json!("new-document")))
    );
    assert_eq!(session.snapshot_version, 8);
    assert!(session.caches.render.is_none() && session.caches.snapshot.is_none());
    assert!(session.design_state.requires_visual_review);
    assert_eq!(session.opened_at, "2026-01-01T00:00:00.000Z");
}

#[test]
fn a_host_that_refuses_the_swap_leaves_the_session_for_the_old_landing() {
    let handle = swap_session();
    let swapped = run(swap_authored_document(&handle, Path::new("s.pptx"), None, "now", |_| async { json!({ "ok": false }) })).expect("not cancelled");
    assert!(!swapped);
    assert_eq!(lock(&handle).snapshot_version, 7);
}

#[test]
fn a_reusable_session_swaps_its_document_and_the_target_still_receives_the_staged_deck_on_a_refusal() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let host = Fake::new();
    let target = directory.path().join("deck.pptx").to_string_lossy().into_owned();
    put(Path::new(&target), "old");
    let held = host.register(&target, Backend::MicrosoftOfficeCom, Mode::Background, true);
    host.office.borrow_mut().push(json!({ "ok": true, "appPid": 9 }));
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": false }), &cwd).expect("swapped");
    assert_eq!(result["reusedSession"], json!(true));
    assert_eq!(result["session"], json!(lock(&held).id));
    assert_eq!(host.closed.get(), 0, "the hidden process is kept");
    // A host that refuses the swap: the session is released and the file lands the old way.
    host.office.borrow_mut().push(json!({ "ok": false }));
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": false }), &cwd).expect("landed");
    assert!(result.get("reusedSession").is_none());
    assert_eq!(get(Path::new(&target)), "<html deck>");
    assert_eq!(host.closed.get(), 1);
}

#[test]
fn a_call_cancelled_after_office_swapped_the_deck_gives_the_earlier_one_back() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let target = directory.path().join("deck.pptx");
    put(&target, "old");
    let host = Fake::new();
    host.register(&target.to_string_lossy(), Backend::MicrosoftOfficeCom, Mode::Background, true);
    host.office.borrow_mut().push(json!({ "ok": true, "appPid": 9 }));
    let signal = CancellationToken::new();
    *host.cancels.borrow_mut() = Some(signal.clone());
    let args = json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": false });
    let error = run(author(&host, &args, &call(&cwd, Some(&signal)))).expect_err("cancelled");
    assert!(error.is_abort() && error.message().contains("is the file it was before this call again"), "{error}");
    assert_eq!((get(&target).as_str(), names(directory.path())), ("old", vec!["deck.pptx".to_owned()]));
}

#[test]
fn release_existing_session_answers_the_id_it_released() {
    let host = Fake::new();
    let held = host.register("a.pptx", Backend::MixdogOoxml, Mode::Portable, true);
    let released = run(release_existing_session(&host, "a.pptx", None)).expect("released");
    assert_eq!(released, Some(lock(&held).id.clone()));
    assert!(host.session_for_document("a.pptx").is_none());
    assert_eq!(run(release_existing_session(&host, "a.pptx", None)).expect("nothing"), None);
}

#[test]
fn a_cancellation_is_an_abort_whatever_raised_it() {
    let signal = CancellationToken::new();
    assert!(throw_if_authoring_cancelled(Some(&signal), None).is_ok());
    assert!(throw_if_authoring_cancelled(None, Some(&json!({ "cancelled": true, "error": "stopped" }))).is_err_and(|error| error.message() == "stopped"));
    let _ = signal.cancel();
    assert!(throw_if_authoring_cancelled(Some(&signal), None).is_err_and(|error| error.message() == "Office authoring was cancelled"));
}

// the gates (pptx-html-reauthor.slow.test.mjs, the brief and plan tests of the author route)

const BRIEF_HTML: &str =
    "<!doctype html><!-- BRIEF\nsubject/audience/action: board - approve the plan\n--><section class=\"slide\"><h1>Revenue grew 41%</h1></section>";

#[test]
fn a_figure_with_no_fact_behind_it_is_refused_before_anything_lands() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let host = Fake::new();
    *host.deck_snapshot.borrow_mut() = Ok(json!({ "slides": [{ "index": 1, "shapes": [{ "text": "Revenue grew 41%" }] }] }));
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": BRIEF_HTML }), &cwd).expect("a refusal is an answer");
    assert_eq!(result["ok"], json!(false));
    assert_eq!(result["reason"], json!("facts_gate"));
    assert_eq!(result["gate"]["code"], json!("facts_missing"));
    assert_eq!(result["gate"]["facts"], json!(0));
    assert!(result["nextAction"].as_str().expect("next action").starts_with("The deck shows figures (slide 1: 41"));
    assert!(!there(&directory.path().join("deck.pptx")));
    assert_eq!(names(directory.path()), Vec::<String>::new());
    assert!(host.session_for_document(&directory.path().join("deck.pptx").to_string_lossy()).is_none());
}

#[test]
fn a_sample_declaration_passes_the_facts_gate_and_an_unreadable_deck_is_left_to_qa() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let sample = "<!doctype html><!-- BRIEF\nfacts: sample - illustrative numbers\n--><section class=\"slide\"><h1>Revenue grew 41%</h1></section>";
    let host = Fake::new();
    *host.deck_snapshot.borrow_mut() = Ok(json!({ "slides": [{ "index": 1, "shapes": [{ "text": "Revenue grew 41%" }] }] }));
    assert_eq!(author_with(&host, json!({ "path": "a.pptx", "script": sample, "render": false }), &cwd).expect("sample")["ok"], json!(true));
    *host.deck_snapshot.borrow_mut() = Err("not a package".to_owned());
    assert_eq!(author_with(&host, json!({ "path": "b.pptx", "script": BRIEF_HTML, "render": false }), &cwd).expect("unreadable")["ok"], json!(true));
}

#[test]
fn a_geometry_finding_refuses_the_deck_and_lists_the_slide_and_message() {
    let directory = tempfile::tempdir().expect("folder");
    let host = Fake::new();
    *host.answer.borrow_mut() =
        json!({ "ok": true, "bytes": 1, "logs": [], "elapsedMs": 2, "geometry": [{ "slide": 2, "findings": [{ "message": "label is 14px off its mark" }] }] });
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML }), &folder(&directory)).expect("a refusal is an answer");
    assert_eq!(result["reason"], json!("geometry_gate"));
    assert_eq!(result["gate"]["code"], json!("geometry"));
    assert!(result["nextAction"].as_str().expect("next action").contains("slide 2: label is 14px off its mark"));
    assert!(!there(&directory.path().join("deck.pptx")));
}

#[test]
fn a_script_with_no_runtime_says_so_and_changes_nothing() {
    let directory = tempfile::tempdir().expect("folder");
    let error = author_with(&Fake::new(), json!({ "path": "deck.pptx", "script": "const pptxgen = require('pptxgenjs');" }), &folder(&directory))
        .expect_err("no runtime");
    assert_eq!(error.message(), "no script runtime");
    assert_eq!(names(directory.path()), Vec::<String>::new());
}

#[test]
fn a_re_author_reports_the_batch_edits_it_replaced_and_keeps_counting_audit_rounds() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let host = Fake::new();
    let target = directory.path().join("deck.pptx").to_string_lossy().into_owned();
    put(Path::new(&target), "old");
    let held = host.register(&target, Backend::MixdogOoxml, Mode::Portable, true);
    {
        let mut session = lock(&held);
        session.authored.html_source = Some(format!("{target}.mixdog-source.html"));
        session.authored.html_source_edits = 3;
        session.caches.inline_audit = Some(json!({ "rounds": 2 }));
    }
    let result = author_with(&host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": false }), &cwd).expect("authored");
    assert_eq!(result["replacedEdits"]["count"], json!(3));
    let session = host.session_for_document(&target).expect("the new session");
    assert!(!Arc::ptr_eq(&session, &held));
    assert_eq!(lock(&session).caches.inline_audit, Some(json!({ "rounds": 2 })));
    assert_eq!(lock(&session).authored.html_source_edits, 0);
}

// the PDF route

#[test]
fn a_pdf_is_printed_landed_and_opened_as_a_created_pdf() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let host = Fake::new();
    let result = author_with(&host, json!({ "path": "report.pdf", "script": "<!doctype html><h1>Report</h1>", "render": false }), &cwd).expect("printed");
    assert_eq!(result["ok"], json!(true));
    assert_eq!((result["pageCount"].clone(), result["printableArea"].clone()), (json!(2), json!({ "width": 794, "height": 1123 })));
    assert_eq!(result["backend"], json!("mixdog-pdf"));
    assert!(result.get("designedPages").is_none());
    assert_eq!(get(&directory.path().join("report.pdf")), "%PDF printed");
    assert!(result["htmlSource"].as_str().expect("source").ends_with("report.pdf.mixdog-source.html"));
    assert!(result["nextAction"].as_str().expect("next action").starts_with("Printed and laid out clean, not visually reviewed"));
    assert_eq!(names(directory.path()), vec!["report.pdf".to_owned()]);
}

#[test]
fn a_pdf_needs_html_and_says_where_to_read_the_contract() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let error = author_with(&Fake::new(), json!({ "path": "report.pdf", "script": "plain text" }), &cwd).expect_err("not html");
    assert_eq!(error.message(), "author writes a PDF from an HTML document only (a source that opens with <).");
    let error = author_with(&Fake::new(), json!({ "path": "report.pdf" }), &cwd).expect_err("no source");
    assert!(error.message().contains("Skill name:\"pdf\""), "{error}");
}

#[test]
fn a_flowing_pdf_reports_a_figure_its_brief_does_not_carry_and_still_lands() {
    let directory = tempfile::tempdir().expect("folder");
    let html = "<!doctype html><!-- BRIEF\nsubject/audience/action: board - approve\n--><h1>Revenue grew 41%</h1>";
    let result = author_with(&Fake::new(), json!({ "path": "report.pdf", "script": html, "render": false }), &folder(&directory)).expect("printed");
    assert_eq!(result["ok"], json!(true));
    assert_eq!(result["facts"]["code"], json!("facts_missing"));
    assert_eq!(result["facts"]["pages"][0]["page"], json!(1));
    assert!(result["facts"]["pages"][0]["figures"][0].as_str().expect("a figure").starts_with("41"));
}

// the Word and Excel route

#[test]
fn a_word_document_is_written_landed_and_opened_with_its_html_source_named() {
    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let result = author_with(&Fake::new(), json!({ "path": "memo.docx", "script": "<!doctype html><p>Memo</p>", "render": false }), &cwd).expect("authored");
    assert_eq!(result["ok"], json!(true));
    assert_eq!(get(&directory.path().join("memo.docx")), "<html docx>");
    assert!(result["htmlSource"].as_str().expect("source").ends_with("memo.docx.mixdog-source.html"));
    assert!(result["nextAction"].as_str().expect("next").starts_with("Written and measured, not visually reviewed"));
}

/// Authors `path` from `script` beside a file of the user's named as the browser's picture of page 1 (`picture`), and checks
/// that the run drew into a folder of the call's own, outside the document's, that the folder is gone once the call ended,
/// and that the document's folder holds only the document and the user's file, unchanged.
fn assert_pictures_stay_out_of_the_documents_folder(host: &Fake, path: &str, script: &str, picture: &str) {
    let directory = tempfile::tempdir().expect("folder");
    let users = directory.path().join(picture);
    put(&users, "the user's own picture");
    author_with(host, json!({ "path": path, "script": script, "render": false, "overwrite": true }), &folder(&directory)).expect("authored");
    let pictures = host.pictures.borrow().clone();
    assert!(!pictures.is_empty(), "the run drew its pictures");
    for given in &pictures {
        assert!(!given.starts_with(directory.path()), "the pictures are not in the document's folder: {}", given.display());
        assert!(!there(given), "the call's picture folder is removed once the call ends: {}", given.display());
    }
    assert_eq!(names(directory.path()), vec![path.to_owned(), picture.to_owned()]);
    assert_eq!(get(&users), "the user's own picture");
}

#[test]
fn a_word_print_leaves_no_page_image_beside_the_document_and_its_own_folder_is_removed() {
    let html = "<!doctype html><p>Memo</p>";
    assert_pictures_stay_out_of_the_documents_folder(&Fake::new(), "memo.docx", html, "memo.docx.mixdog-html-page-1.png");
}

#[test]
fn an_excel_run_leaves_no_sheet_picture_beside_the_workbook_and_its_own_folder_is_removed() {
    let host = Fake::new();
    *host.xlsx_answer.borrow_mut() = json!({ "ok": true, "bytes": 11, "logs": [], "elapsedMs": 2, "htmlPages": [] });
    let html = "<!doctype html><section data-sheet=\"Sales\"><table></table></section>";
    assert_pictures_stay_out_of_the_documents_folder(&host, "book.xlsx", html, "book.xlsx.mixdog-html-sheet-1.png");
}

#[test]
fn a_deck_run_leaves_no_page_picture_beside_the_deck_and_its_own_folder_is_removed() {
    assert_pictures_stay_out_of_the_documents_folder(&Fake::new(), "deck.pptx", SLIDE_HTML, "deck.pptx.mixdog-html-page-1.png");
}

#[test]
fn a_framed_pdf_leaves_no_page_picture_beside_the_pdf_and_its_own_folder_is_removed() {
    assert_pictures_stay_out_of_the_documents_folder(&Fake::new(), "report.pdf", SLIDE_HTML, "report.pdf.mixdog-html-page-1.png");
}

/// Defect caught: review/compare PNGs were either written beside the user's document or deleted
/// before the follow-up visual review step could open them.
#[test]
fn compare_page_pictures_stay_out_of_the_documents_folder_until_session_ends() {
    // 1. Word document compare path (`html_document::write_comparisons`).
    let docx_dir = tempfile::tempdir().expect("folder");
    let user_compare = docx_dir.path().join("memo.docx.mixdog-compare-page-1.png");
    put(&user_compare, "user compare file");
    let docx_host = Fake::new();
    docx_host.docx_returns_pages.set(true);
    let rendered =
        author_with(&docx_host, json!({ "path": "memo.docx", "script": "<!doctype html><p>Memo</p>", "render": true, "overwrite": true }), &folder(&docx_dir))
            .expect("authored");
    let compare_path = PathBuf::from(rendered["render"]["compare"][0]["path"].as_str().expect("compare path"));
    let pictures = docx_host.pictures.borrow()[0].clone();
    assert!(compare_path.starts_with(&pictures), "compare image must sit in the temp folder: {}", compare_path.display());
    assert!(!compare_path.starts_with(docx_dir.path()), "compare image must not sit beside the document");
    assert!(there(&compare_path), "compare image must remain readable for the review step after author returns");
    assert_eq!(get(&user_compare), "user compare file");

    // Re-authoring replaces the session and removes the previous compare folder while keeping the new one readable.
    let reauthored = author_with(
        &docx_host,
        json!({ "path": "memo.docx", "script": "<!doctype html><p>Memo v2</p>", "render": true, "overwrite": true }),
        &folder(&docx_dir),
    )
    .expect("reauthored");
    let compare_path_2 = PathBuf::from(reauthored["render"]["compare"][0]["path"].as_str().expect("compare path 2"));
    let pictures_2 = docx_host.pictures.borrow()[1].clone();
    assert!(!there(&pictures), "re-authoring must remove the superseded compare folder");
    assert!(there(&compare_path_2), "re-authored compare image must stay readable");

    // Closing/releasing the session removes the compare folder.
    let docx_session = docx_host.session_for_document(reauthored["output"].as_str().unwrap()).expect("session");
    docx_host.release_session(&docx_session);
    assert!(!there(&pictures_2), "closing the session must remove its compare folder");

    // 2. PowerPoint deck compare path (`pptx::compare_with_html`).
    let pptx_dir = tempfile::tempdir().expect("folder");
    let user_deck_compare = pptx_dir.path().join("deck.pptx.mixdog-compare-page-1.png");
    put(&user_deck_compare, "user deck compare");
    let pptx_host = Fake::new();
    *pptx_host.answer.borrow_mut() = json!({
        "ok": true,
        "bytes": 11,
        "logs": [],
        "kit": "html",
        "elapsedMs": 4,
        "slideCount": 1,
        "htmlShots": ["shot-1.png"],
    });
    *pptx_host.render_answer.borrow_mut() = Some(json!({
        "output": "preview.pdf",
        "pageCount": 1,
        "images": [{ "page": 1, "path": "render-1.png" }],
        "_images": [],
        "reviewToken": "t",
    }));
    let deck_res =
        author_with(&pptx_host, json!({ "path": "deck.pptx", "script": SLIDE_HTML, "render": true, "overwrite": true }), &folder(&pptx_dir)).expect("authored");
    let deck_compare = PathBuf::from(deck_res["render"]["compare"][0]["path"].as_str().expect("deck compare path"));
    let deck_pictures = pptx_host.pictures.borrow()[0].clone();
    assert!(deck_compare.starts_with(&deck_pictures), "deck compare image must sit in the temp folder: {}", deck_compare.display());
    assert!(!deck_compare.starts_with(pptx_dir.path()));
    assert!(there(&deck_compare), "deck compare image must remain readable for the review step");
    assert_eq!(get(&deck_compare), "compare-png");
    assert_eq!(get(&user_deck_compare), "user deck compare");

    // Releasing the deck session ends the compare folder's lifetime.
    let deck_session = pptx_host.session_for_document(deck_res["output"].as_str().unwrap()).expect("deck session");
    pptx_host.release_session(&deck_session);
    assert!(!there(&deck_pictures), "releasing the deck session must remove its compare folder");
}

/// Defect caught: a process crash left `mixdog-author-pictures-*` folders in temp forever without a startup sweep.
#[test]
fn sweep_stale_picture_dirs_removes_dead_pid_and_keeps_live_pid() {
    let root = tempfile::tempdir().expect("temp root");
    let live_dir = root.path().join(format!("mixdog-author-pictures-{}-live", std::process::id()));
    let dead_dir = root.path().join("mixdog-author-pictures-99999999-crashed");
    let unrelated = root.path().join("other-temp-dir");
    mixdog_fsio::create_dir_all(&Unlaned, &live_dir).unwrap();
    mixdog_fsio::create_dir_all(&Unlaned, &dead_dir).unwrap();
    mixdog_fsio::create_dir_all(&Unlaned, &unrelated).unwrap();
    put(&dead_dir.join("page.png"), "orphan");

    sweep_stale_picture_dirs_in(root.path());

    assert!(!there(&dead_dir), "dead-PID picture folder must be swept");
    assert!(there(&live_dir), "current-PID picture folder must stay intact");
    assert!(there(&unrelated), "unrelated folders must not be touched");
}

/// Defect caught: dropping an `author(...)` future mid-flight leaked the per-call temp picture folder.
#[test]
fn dropping_an_author_future_still_removes_its_temp_picture_folder() {
    use std::task::{Context, Poll, Waker};

    let directory = tempfile::tempdir().expect("folder");
    let cwd = folder(&directory);
    let host = Fake::new();
    host.suspend_after_picture.set(true);
    let args = json!({ "path": "memo.docx", "script": "<!doctype html><p>Memo</p>", "render": false });
    let author_call = call(&cwd, None);

    let mut fut = Box::pin(author(&host, &args, &author_call));
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending), "future must suspend inside run_docx_html");

    let pictures = host.pictures.borrow()[0].clone();
    assert!(there(&pictures), "temp picture folder exists while call is in flight");

    drop(fut);
    assert!(!there(&pictures), "dropping the author future must remove the temp picture folder");
}

#[test]
fn an_excel_run_that_failed_lands_nothing_and_omits_absent_html_source() {
    let directory = tempfile::tempdir().expect("folder");
    let result =
        author_with(&Fake::new(), json!({ "path": "book.xlsx", "script": "<!doctype html><p>x</p>" }), &folder(&directory)).expect("a refusal is an answer");
    assert_eq!(result["reason"], json!("html_failed"));
    assert_eq!(result["error"]["message"], json!("no data-sheet"));
    assert!(result.get("htmlSource").is_none(), "must not advertise htmlSource when no source file was written");
    assert_eq!(names(directory.path()), Vec::<String>::new());
}

#[test]
fn a_word_or_excel_author_without_its_source_points_at_its_skill() {
    let directory = tempfile::tempdir().expect("folder");
    let error = author_with(&Fake::new(), json!({ "path": "memo.docx" }), &folder(&directory)).expect_err("no source");
    assert!(error.message().contains("Skill name:\"docx\"") && error.message().contains("an HTML document for a Word file"), "{error}");
    let error = author_with(&Fake::new(), json!({ "path": "book.xlsx" }), &folder(&directory)).expect_err("no source");
    assert!(error.message().contains("Skill name:\"xlsx\"") && error.message().contains("an HTML document for an Excel workbook"), "{error}");
}
