//! Get-RefRecord's checks, over fake elements and a fake desktop.

use crate::a11y::testing::node;
use crate::a11y::{Accessibility, Element, MenuOutcome, Node, Stale};
use crate::config::Config;
use crate::host::Host;
use crate::keys::{Key, Mod};
use crate::observer::Observer;
use crate::platform::{AppEntry, Background, Button, Desktop, Launched, Wid, WinState, WindowInfo, window_id};
use crate::protocol::{Obj, Req};
use crate::session::RefRecord;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

/// A control of window 1 whose live state a test changes.
struct El {
    role: &'static str,
    identity: &'static str,
    top: Cell<Wid>,
    /// Where it stands, `None` once it is gone.
    at: Cell<Option<(f64, f64, f64, f64)>>,
    name: RefCell<String>,
    enabled: Cell<bool>,
    offscreen: Cell<bool>,
    native: Wid,
    source: &'static str,
}

impl El {
    fn new(identity: &'static str, name: &str) -> El {
        El {
            role: "Button",
            identity,
            top: Cell::new(1),
            at: Cell::new(Some((0.0, 0.0, 10.0, 10.0))),
            name: RefCell::new(name.into()),
            enabled: Cell::new(true),
            offscreen: Cell::new(false),
            native: 0,
            source: "uia",
        }
    }
}

impl Element for El {
    fn identity(&self) -> String {
        self.identity.into()
    }
    fn window(&self) -> Wid {
        1
    }
    fn top_window(&self) -> Wid {
        self.top.get()
    }
    fn bounds(&self) -> Option<(f64, f64, f64, f64)> {
        self.at.get()
    }
    fn enabled(&self) -> bool {
        self.enabled.get()
    }
    fn offscreen(&self) -> bool {
        self.offscreen.get()
    }
    fn alive(&self) -> bool {
        true
    }
    fn source(&self) -> &'static str {
        self.source
    }
    fn control_type(&self) -> String {
        self.role.into()
    }
    fn name(&self) -> String {
        self.name.borrow().clone()
    }
    fn native_handle(&self) -> Wid {
        self.native
    }
    fn stale_message(&self, kind: Stale) -> Option<&'static str> {
        (self.source == "msaa" && kind == Stale::Target).then_some("is stale or its MSAA target changed")
    }
    fn press(&self) -> Result<(), String> {
        Err("fake".into())
    }
    fn can_press(&self) -> bool {
        false
    }
    fn toggle_state(&self) -> Option<String> {
        None
    }
    fn expand_state(&self) -> Option<String> {
        None
    }
    fn set_expanded(&self, _: bool) -> Result<(), String> {
        Err("fake".into())
    }
    fn value(&self) -> Option<String> {
        None
    }
    fn settable(&self) -> bool {
        false
    }
    fn set_value(&self, _: &str) -> Result<(), String> {
        Err("fake".into())
    }
    fn can_select(&self) -> bool {
        false
    }
    fn select(&self) -> Result<(), String> {
        Err("fake".into())
    }
    fn scroll(&self, _: bool, _: i32) -> Result<Option<(String, String)>, String> {
        Ok(None)
    }
    fn structure(&self) -> Obj {
        Obj::new()
    }
}

/// Windows 1 and 2, where any ref that asks for a stand-in gets `rebound`
/// and native controls hold `native_text`.
struct Screen {
    rebound: Option<Rc<El>>,
    nodes: Vec<Node>,
    rebinds: Rc<Cell<u32>>,
    native_text: Option<&'static str>,
    /// Background pointer input is taken.
    takes_pointer: bool,
}

impl Accessibility for Screen {
    fn available(&self) -> Result<(), String> {
        Ok(())
    }
    fn snapshot(&self, _: &WindowInfo, _: bool, _: usize) -> Result<Vec<Node>, String> {
        Ok(self.nodes.clone())
    }
    fn focused_masked(&self) -> bool {
        false
    }
    fn invoke_menu(&self, _: &WindowInfo, _: &[String], _: crate::platform::Authorize<'_>) -> Result<MenuOutcome, String> {
        Err("fake".into())
    }
    fn rebind(&self, _: Wid, _: &RefRecord) -> Option<Rc<dyn Element>> {
        self.rebinds.set(self.rebinds.get() + 1);
        self.rebound.clone().map(|found| found as Rc<dyn Element>)
    }
}

impl Background for Screen {
    fn validate(&self, _: Wid, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn pointer(&self, window: Wid, _: i32, _: i32, _: &str, _: &[Mod]) -> Result<String, String> {
        self.takes_pointer.then(|| window_id(window)).ok_or_else(|| "fake".into())
    }
    fn wheel(&self, _: Wid, _: i32, _: i32, _: i32, _: bool, _: &[Mod]) -> Result<String, String> {
        Err("fake".into())
    }
    fn drag(&self, _: Wid, _: &[(i32, i32)], _: &[Mod]) -> Result<String, String> {
        Err("fake".into())
    }
    fn keys(&self, _: Wid, _: &str) -> Result<String, String> {
        Err("fake".into())
    }
    fn text(&self, _: Wid, _: &str) -> Result<String, String> {
        Err("fake".into())
    }
    fn native_state(&self, _: Wid, action: &str) -> Option<String> {
        if action != "type" {
            return None;
        }
        self.native_text.map(|text| format!("native_text={text}"))
    }
}

impl Desktop for Screen {
    fn name(&self) -> &'static str {
        "fake"
    }
    fn windows(&self) -> Result<Vec<WindowInfo>, String> {
        Ok(self.info(1).into_iter().collect())
    }
    fn info(&self, handle: Wid) -> Option<WindowInfo> {
        (handle == 1 || handle == 2).then(|| WindowInfo { handle, ..Default::default() })
    }
    fn foreground(&self) -> Wid {
        1
    }
    fn focus(&self, _: Wid) -> bool {
        false
    }
    fn window_at_point(&self, _: i32, _: i32) -> Wid {
        0
    }
    fn related_windows(&self, _: Wid) -> Vec<Wid> {
        Vec::new()
    }
    fn is_owned_by(&self, _: Wid, _: Wid) -> bool {
        false
    }
    fn move_window(&self, _: Wid, _: i32, _: i32, _: i32, _: i32) -> Result<(), String> {
        Err("fake".into())
    }
    fn set_window_state(&self, _: Wid, _: WinState) -> Result<(), String> {
        Err("fake".into())
    }
    fn close_window(&self, _: Wid) -> Result<bool, String> {
        Err("fake".into())
    }
    fn is_responding(&self, _: Wid) -> bool {
        true
    }
    fn cursor(&self) -> (i32, i32) {
        (0, 0)
    }
    fn move_pointer(&self, _: i32, _: i32) -> Result<(), String> {
        Err("fake".into())
    }
    fn button(&self, _: Button, _: bool, _: i32, _: i32, _: u32) -> Result<(), String> {
        Err("fake".into())
    }
    fn drag_move(&self, _: i32, _: i32) -> Result<(), String> {
        Err("fake".into())
    }
    fn wheel(&self, _: i32, _: i32, _: i32, _: bool) -> Result<(), String> {
        Err("fake".into())
    }
    fn key(&self, _: Key, _: bool) -> Result<(), String> {
        Err("fake".into())
    }
    fn text(&self, _: &str) -> Result<(), String> {
        Err("fake".into())
    }
    fn input_held(&self) -> bool {
        false
    }
    fn background(&self) -> Option<&dyn Background> {
        Some(self)
    }
    fn accessibility(&self) -> Option<&dyn Accessibility> {
        Some(self)
    }
    fn clipboard_read(&self) -> Result<String, String> {
        Err("fake".into())
    }
    fn clipboard_write(&self, _: &str) -> Result<bool, String> {
        Err("fake".into())
    }
    fn launch(&self, _: &str, _: Option<&AppEntry>) -> Result<Launched, String> {
        Err("fake".into())
    }
    fn installed_apps(&self) -> Result<Vec<AppEntry>, String> {
        Err("fake".into())
    }
    fn ocr(&self, _: &[u8], _: &str, _: usize) -> Result<Value, String> {
        Err("fake".into())
    }
    fn ocr_status(&self, _: &str) -> Value {
        Value::Null
    }
}

/// A host whose ref `r1` was handed out for `seen` as a "Save" button of window 1.
fn host(screen: Screen, seen: &Rc<El>, continuation: bool) -> Host {
    let host = Host::new(
        Config { read_actions: Default::default(), retain_ref_actions: Default::default(), sequence_settle_ms: 0, max_foreground_text: 4000, input_marker: 0 },
        Box::new(screen),
        Observer::new(),
        Box::new(crate::lease_api::NoLease),
        crate::port::Scope::open(1),
    );
    host.session(|session| {
        session.refs.insert(
            "r1".into(),
            RefRecord {
                identity: seen.identity.into(),
                element: seen.clone(),
                window_id: window_id(1),
                generation: session.generation,
                role: "Button".into(),
                name: "Save".into(),
                automation_id: String::new(),
                bounds: Some((0.0, 0.0, 10.0, 10.0)),
                source: "",
            },
        );
    });
    host.request.replace(Req(json!({ "sequence_continuation": continuation })));
    host
}

fn screen(rebound: Option<Rc<El>>) -> (Screen, Rc<Cell<u32>>) {
    let rebinds = Rc::new(Cell::new(0));
    let screen = Screen { rebound, nodes: Vec::new(), rebinds: rebinds.clone(), native_text: None, takes_pointer: false };
    (screen, rebinds)
}

fn refusal(host: &Host) -> Option<String> {
    host.ref_record("r1").err()
}

const TARGET: &str = "ref r1 is stale or its target changed; take a fresh snapshot/find";
const IDENTITY: &str = "ref r1 no longer identifies the same element; take a fresh snapshot/find";
const DISABLED: &str = "ref r1 is disabled or off screen after an earlier step; take a fresh snapshot/find";

#[test]
fn a_relabelled_control_is_refused() {
    let seen = Rc::new(El::new("a", "Save"));
    let host = host(screen(None).0, &seen, false);
    assert!(host.ref_record("r1").is_ok());
    *seen.name.borrow_mut() = "Delete".into();
    assert_eq!(refusal(&host).as_deref(), Some(IDENTITY));
}

#[test]
fn a_name_that_is_the_native_text_is_not_a_relabel() {
    let mut desk = screen(None).0;
    desk.native_text = Some("typed");
    let seen = Rc::new(El { native: 5, ..El::new("a", "Save") });
    let host = host(desk, &seen, false);
    *seen.name.borrow_mut() = "typed".into();
    assert!(host.ref_record("r1").is_ok());
    // The match is exact, so the same words in another case are a relabel.
    *seen.name.borrow_mut() = "Typed".into();
    assert_eq!(refusal(&host).as_deref(), Some(IDENTITY));
}

#[test]
fn a_control_without_a_native_window_is_never_named_by_its_text() {
    let mut desk = screen(None).0;
    desk.native_text = Some("typed");
    let seen = Rc::new(El::new("a", "Save"));
    let host = host(desk, &seen, false);
    *seen.name.borrow_mut() = "typed".into();
    assert_eq!(refusal(&host).as_deref(), Some(IDENTITY));
}

#[test]
fn a_control_that_moved_to_another_top_window_is_stale() {
    let seen = Rc::new(El::new("a", "Save"));
    let (desk, rebinds) = screen(None);
    let host = host(desk, &seen, false);
    seen.top.set(2);
    assert_eq!(refusal(&host).as_deref(), Some(TARGET));
    assert_eq!(rebinds.get(), 1);
}

#[test]
fn a_rebuilt_twin_replaces_the_element_when_the_provider_finds_one() {
    let seen = Rc::new(El::new("a", "Save"));
    let host = host(screen(Some(Rc::new(El::new("b", "Save")))).0, &seen, false);
    seen.top.set(2);
    let (element, window) = host.ref_record("r1").expect("rebound");
    assert_eq!(element.identity(), "b");
    assert_eq!(window, window_id(1));
    // The record follows the twin.
    host.session(|session| assert_eq!(session.refs["r1"].identity, "b"));
    assert!(host.ref_record("r1").is_ok());
}

/// A read names the field a secret is about to go into, the one that took its place included; the write goes into that one alone.
#[test]
fn a_secret_goes_into_the_field_its_caller_was_told_of() {
    let (seen, twin) = (Rc::new(El::new("a", "Save")), Rc::new(El::new("b", "Save")));
    let host = host(screen(Some(twin.clone())).0, &seen, false);
    let named = |host: &Host| host.secret_field(&Req(json!({ "action": "window_predicates", "ref": "r1", "secret": true })));
    let write = |field: &str| host.request.replace(Req(json!({ "action": "type", "ref": "r1", "secret_field": field })));
    assert_eq!(named(&host), Ok(Some("hwnd:0x1|a".into())));
    write("hwnd:0x1|a");
    assert_eq!(refusal(&host), None);
    seen.top.set(2);
    assert_eq!(refusal(&host).as_deref(), Some(TARGET), "the field went after it was named");

    host.request.replace(Req(json!({})));
    assert_eq!(named(&host), Ok(Some("hwnd:0x1|b".into())), "the field that stands there now");
    write("hwnd:0x1|b");
    assert_eq!(refusal(&host), None);
    write("hwnd:0x1|a");
    assert_eq!(refusal(&host).as_deref(), Some(TARGET), "another field than the one named");
}

/// An up says whether it let go of a button the session held in its window: one sent into another window lets go of none.
#[test]
fn a_release_says_whether_a_held_button_went_up() {
    let mut desk = screen(None).0;
    desk.takes_pointer = true;
    let host = host(desk, &Rc::new(El::new("a", "Save")), false);
    let send = |action: &str, kind: &str, window: Wid| {
        let sent = host.click_family(&Req(json!({ "action": action, "window_id": window_id(window), "x": 5, "y": 5 })), kind).expect("sent");
        sent.get("button_released").cloned()
    };
    assert_eq!(send("mouse_down", "press", 1), None);
    assert_eq!(send("mouse_up", "release", 2), None);
    assert_eq!(send("mouse_up", "release", 1), Some(json!(true)));
    assert_eq!(send("mouse_up", "release", 1), None, "it was let go of already");
}

/// A list of rows, each with a Save button: the nodes of the capture `r1` came from (the first row's button) and their elements.
fn rows(titles: &[&str]) -> Vec<(Node, Rc<El>)> {
    let mut all = Vec::new();
    for (at, title) in titles.iter().enumerate() {
        let y = 20.0 * at as f64;
        for (role, identity, name, bounds) in
            [("ListItem", "row", *title, (0.0, y, 100.0, 10.0)), ("Button", if at == 0 { "a" } else { "next" }, "Save", (0.0, y, 10.0, 10.0))]
        {
            let element = Rc::new(El { role, at: Cell::new(Some(bounds)), ..El::new(identity, name) });
            all.push((Node { element: element.clone(), ..node(role, name, bounds) }, element));
        }
    }
    all
}

/// A host whose capture read `titles` and handed out the ref `r1` alone (the first row's button), as a search for the button does, on
/// a desktop that shows `now` by the time the ref is used.
fn list(titles: &[&str], now: &[&str], continuation: bool) -> (Host, Vec<Rc<El>>) {
    let mut desk = screen(Some(Rc::new(El::new("b", "Save")))).0;
    desk.nodes = rows(now).into_iter().map(|(node, _)| node).collect();
    let (nodes, elements): (Vec<Node>, Vec<Rc<El>>) = rows(titles).into_iter().unzip();
    let host = host(desk, &elements[1], continuation);
    host.session(|session| session.tree = nodes);
    (host, elements)
}

/// The tree was built again and a button of the same name stands where the ref's stood: it is refused when the row went or another came
/// in above it, and taken for the same one otherwise, its row's text changed or not, as often as the ref is used.
#[test]
fn a_rebuilt_button_is_refused_in_another_items_row() {
    for (now, kept) in [("one two", true), ("one new", true), ("one,read two", true), ("two", false), ("zero one", false)] {
        let now: Vec<&str> = now.split(' ').collect();
        let (host, elements) = list(&["one", "two"], &now, false);
        for element in &elements {
            element.top.set(2);
            element.at.set(None);
        }
        for _ in 0..2 {
            match host.ref_record("r1") {
                Ok((element, _)) => assert!(kept && element.identity() == "b", "{now:?}"),
                Err(refused) => assert!(!kept && refused == TARGET, "{now:?}: {refused}"),
            }
        }
    }
}

/// The list shows its next items through the same elements: the button keeps its identity and its name, and the row's name tells. A
/// step of a sequence is refused too, since an earlier one may have taken the row away.
#[test]
fn a_button_whose_row_shows_another_item_is_refused() {
    for continuation in [false, true] {
        let (host, elements) = list(&["one", "two"], &["two", "three"], continuation);
        assert!(host.ref_record("r1").is_ok());
        *elements[2].name.borrow_mut() = "three".into();
        assert!(host.ref_record("r1").is_ok(), "another row changed");
        *elements[0].name.borrow_mut() = "two".into();
        assert_eq!(refusal(&host).as_deref(), Some(IDENTITY));
    }
}

/// The titles are no more than alike, or the title's own element goes over to the next row: what the row's elements are called says
/// nothing alone, so the rows are read again.
#[test]
fn a_button_is_refused_once_its_rows_title_is_another_items() {
    let (host, elements) = list(&["draft", "report", "draft"], &["report", "draft"], false);
    assert!(host.ref_record("r1").is_ok());
    *elements[0].name.borrow_mut() = "report".into();
    *elements[2].name.borrow_mut() = "draft".into();
    assert_eq!(refusal(&host).as_deref(), Some(IDENTITY), "one of two drafts went");

    let place = |at: usize| (20.0, 20.0 * at as f64, 50.0, 10.0);
    let titled = |titles: [&'static str; 2]| {
        let mut all = rows(&["", ""]);
        for (at, title) in titles.into_iter().enumerate() {
            let element = Rc::new(El { role: "Hyperlink", at: Cell::new(Some(place(at))), ..El::new("title", title) });
            all.push((Node { element: element.clone(), ..node("Hyperlink", title, place(at)) }, element));
        }
        all
    };
    let mut desk = screen(None).0;
    desk.nodes = titled(["two", "one"]).into_iter().map(|(node, _)| node).collect();
    let (nodes, elements): (Vec<Node>, Vec<Rc<El>>) = titled(["one", "two"]).into_iter().unzip();
    let host = self::host(desk, &elements[1], false);
    host.session(|session| session.tree = nodes);
    assert!(host.ref_record("r1").is_ok());
    elements[4].at.set(Some(place(1)));
    elements[5].at.set(Some(place(0)));
    assert_eq!(refusal(&host).as_deref(), Some(IDENTITY), "the titles changed places");
}

/// The list had one item and the tree names no row: the text beside its button tells the item.
#[test]
fn the_only_button_of_a_list_is_refused_once_another_item_came_in_above() {
    let shown = |titles: &[&'static str]| -> Vec<(Node, Rc<El>)> {
        let all = rows(titles).into_iter().enumerate();
        let as_text = |(at, (one, element)): (usize, (Node, Rc<El>))| {
            if at % 2 == 1 {
                return (one, element);
            }
            let text = Rc::new(El { role: "Text", at: Cell::new(element.at.get()), ..El::new("text", &one.name) });
            (Node { element: text.clone(), role: "Text".into(), ..one }, text)
        };
        all.map(as_text).collect()
    };
    let mut desk = screen(None).0;
    desk.nodes = shown(&["zero", "one"]).into_iter().map(|(node, _)| node).collect();
    let (nodes, elements): (Vec<Node>, Vec<Rc<El>>) = shown(&["one"]).into_iter().unzip();
    let host = host(desk, &elements[1], false);
    host.session(|session| session.tree = nodes);
    assert!(host.ref_record("r1").is_ok());
    *elements[0].name.borrow_mut() = "zero".into();
    assert_eq!(refusal(&host).as_deref(), Some(IDENTITY));
}

/// A row's own text changes while its item stays, before a step or by the step before: its button is used, each time.
#[test]
fn a_button_whose_row_only_says_something_else_is_used() {
    for continuation in [false, true] {
        let (host, elements) = list(&["setup.exe, 34%", "b.zip"], &["setup.exe, 35%", "b.zip"], continuation);
        *elements[0].name.borrow_mut() = "setup.exe, 35%".into();
        for _ in 0..2 {
            assert_eq!(refusal(&host), None, "{continuation}");
        }
    }
}

/// A list whose rows have an element per item (WPF) draws the next item around the same button: the row that held it is gone, or
/// stands elsewhere, whatever the rows are called.
#[test]
fn a_button_that_left_its_rows_element_is_refused() {
    for gone in [None, Some((0.0, 200.0, 100.0, 10.0))] {
        let (host, elements) = list(&["one", "two"], &["eleven", "twelve"], false);
        assert!(host.ref_record("r1").is_ok());
        elements[0].at.set(gone);
        assert_eq!(refusal(&host).as_deref(), Some(IDENTITY), "{gone:?}");
    }
}

#[test]
fn a_continuation_never_rebinds() {
    let seen = Rc::new(El::new("a", "Save"));
    let (desk, rebinds) = screen(Some(Rc::new(El::new("b", "Save"))));
    let host = host(desk, &seen, true);
    seen.top.set(2);
    assert_eq!(refusal(&host).as_deref(), Some(TARGET));
    assert_eq!(rebinds.get(), 0);
}

#[test]
fn a_continuation_refuses_a_disabled_or_offscreen_element() {
    let seen = Rc::new(El::new("a", "Save"));
    let host = host(screen(None).0, &seen, true);
    assert!(host.ref_record("r1").is_ok());
    seen.enabled.set(false);
    assert_eq!(refusal(&host).as_deref(), Some(DISABLED));
    seen.enabled.set(true);
    seen.offscreen.set(true);
    assert_eq!(refusal(&host).as_deref(), Some(DISABLED));
    // A plain command does not ask.
    host.request.replace(Req(json!({})));
    assert!(host.ref_record("r1").is_ok());
}

#[test]
fn an_msaa_ref_uses_its_own_wording_and_never_rebinds() {
    let seen = Rc::new(El { source: "msaa", ..El::new("a", "Save") });
    let (desk, rebinds) = screen(Some(Rc::new(El::new("b", "Save"))));
    let host = host(desk, &seen, false);
    host.session(|session| session.refs.get_mut("r1").expect("ref").source = "msaa");
    seen.top.set(2);
    assert_eq!(refusal(&host).as_deref(), Some("ref r1 is stale or its MSAA target changed; take a fresh snapshot/find"));
    assert_eq!(rebinds.get(), 0);
}

#[test]
fn a_tree_without_a_live_role_and_name_is_not_checked_for_a_relabel() {
    // An AT-SPI or AX element reports neither, and the desktop's own source.
    let seen = Rc::new(El { source: "", ..El::new("a", "Save") });
    let host = host(screen(None).0, &seen, false);
    *seen.name.borrow_mut() = "Delete".into();
    assert!(host.ref_record("r1").is_ok());
}

fn drive(action: impl FnOnce(&Host)) {
    let seen = Rc::new(El::new("a", "Save"));
    action(&host(screen(None).0, &seen, false));
}

fn text_of(result: Obj) -> String {
    Value::Object(result).to_string()
}

#[test]
fn foreground_text_over_the_limit_is_refused_before_any_input() {
    drive(|host| {
        let req = Req(json!({ "action": "type", "delivery": "foreground", "text": "x".repeat(4001) }));
        assert_eq!(host.do_type(&req).err().as_deref(), Some("input_too_large: foreground text exceeds 4000 UTF-16 code units"));
    });
}

#[test]
fn foreground_key_and_type_without_a_window_report_target_required() {
    drive(|host| {
        let key = text_of(host.do_key(&Req(json!({ "action": "key", "delivery": "foreground", "keys": "a" }))).unwrap());
        assert!(key.contains("key requires window_id/window or a prior focus_window in this session"), "{key}");
        assert!(key.contains("target_required"), "{key}");
        let typed = text_of(host.do_type(&Req(json!({ "action": "type", "delivery": "foreground", "text": "a" }))).unwrap());
        assert!(typed.contains("type requires window_id/window or a prior focus_window in this session"), "{typed}");
        let held = text_of(host.do_key_hold(&Req(json!({ "action": "key_down", "delivery": "foreground", "keys": "a" })), true).unwrap());
        assert!(held.contains("key_down requires window_id/window or a prior focus_window in this session"), "{held}");
    });
}

#[test]
fn background_type_without_a_target_reports_target_required() {
    drive(|host| {
        let typed = text_of(host.do_type(&Req(json!({ "action": "type", "text": "a" }))).unwrap());
        assert!(typed.contains("target_required"), "{typed}");
        assert!(typed.contains("background type requires an exact ref or window_id"), "{typed}");
    });
}

#[test]
fn a_foreground_press_is_refused() {
    drive(|host| {
        let req = Req(json!({ "action": "mouse_down", "delivery": "foreground" }));
        assert_eq!(host.click_family(&req, "press").err().as_deref(), Some("background_unsupported|a held pointer button is background-only; no input sent"));
    });
}

#[test]
fn drag_inputs_are_validated_by_shape() {
    drive(|host| {
        let one = Req(json!({ "action": "drag", "waypoints": [{ "x": 1, "y": 1 }] }));
        assert_eq!(host.do_drag(&one).err().as_deref(), Some("waypoint drag requires at least two points"));
        let partial = Req(json!({ "action": "drag", "x": 1, "y": 2 }));
        assert_eq!(host.do_drag(&partial).err().as_deref(), Some("coordinate drag requires x, y, to_x, and to_y from one frame_id"));
        let no_window = text_of(host.do_drag(&Req(json!({ "action": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4 }))).unwrap());
        assert!(no_window.contains("coordinate drag requires an exact window_id-bound frame"), "{no_window}");
        let no_destination = Req(json!({ "action": "drag", "ref": "r1" }));
        assert_eq!(host.do_drag(&no_destination).err().as_deref(), Some("drag requires to (destination ref)"));
    });
}

#[test]
fn scroll_inputs_are_validated_by_shape() {
    drive(|host| {
        let partial = Req(json!({ "action": "scroll", "x": 1 }));
        assert_eq!(host.do_scroll(&partial).err().as_deref(), Some("coordinate scroll requires x and y from frame_id"));
        let no_window = text_of(host.do_scroll(&Req(json!({ "action": "scroll", "x": 1, "y": 2 }))).unwrap());
        assert!(no_window.contains("coordinate scroll requires an exact window_id-bound frame"), "{no_window}");
        let background = text_of(host.do_scroll(&Req(json!({ "action": "scroll", "direction": "down" }))).unwrap());
        assert!(background.contains("background scroll requires an exact ref or window_id"), "{background}");
    });
}

#[test]
fn a_sequence_step_must_be_one_exact_window_background_input() {
    drive(|host| {
        let held = Req(json!({ "step": { "action": "key_down" } }));
        assert_eq!(
            host.sequence_step(&held).err().as_deref(),
            Some("background_unsupported|a held key requires the real keyboard; use explicit foreground delivery")
        );
        let loose = Req(json!({ "delivery": "background", "step": { "action": "click", "delivery": "background" } }));
        assert_eq!(host.sequence_step(&loose).err().as_deref(), Some("sequence_step_invalid: expected one exact-window background input"));
        let wait = Req(json!({ "delivery": "background", "step": { "action": "wait", "delivery": "background", "window_id": "w1", "duration": 6 } }));
        assert_eq!(host.sequence_step(&wait).err().as_deref(), Some("sequence_step_invalid: wait requires 0..5 seconds"));
    });
}
