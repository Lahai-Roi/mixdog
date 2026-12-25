//! Accessibility captures and the semantic actions that act on their refs.

mod invoke;
mod observable;
mod predicates;
mod value;

use super::{Host, Res};
use crate::a11y::{Accessibility, CANDIDATE_LIMIT, Node, format_value, integrity_refusal, is_interactive, truncation_warning};
use crate::obj;
use crate::observer::now_ms;
use crate::platform::WindowInfo;
use crate::protocol::{Obj, Req};
use crate::session::RefRecord;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::rc::Rc;

const NONINTERACTIVE_ROLES: [&str; 15] = [
    "Text",
    "Custom",
    "Group",
    "Pane",
    "Image",
    "DataGrid",
    "DataItem",
    "Header",
    "HeaderItem",
    "Table",
    "ProgressBar",
    "StatusBar",
    "ToolBar",
    "TitleBar",
    "Separator",
];

/// A short stable digest for continuation tokens.
fn fingerprint(value: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn node_state(node: &Node) -> String {
    if node.extra.source == MSAA {
        // Format-StructuredObservationState: MSAA's own state text.
        return format_value(&node.extra.native_state, 200);
    }
    state_parts(node).collect::<Vec<_>>().join(";")
}

fn state_parts(node: &Node) -> impl Iterator<Item = String> + '_ {
    [("toggle", &node.toggle), ("selected", &node.selected), ("expanded", &node.expanded), ("range", &node.range)]
        .into_iter()
        .filter(|(_, value)| !value.is_empty())
        .map(|(label, value)| format!("{label}={value}"))
}

/// The source of the nodes a second accessibility API adds (MSAA).
const MSAA: &str = "msaa";

/// The source a read names, where "" stands for the desktop's own.
fn source_or(source: &'static str, desktop: &'static str) -> &'static str {
    if source.is_empty() { desktop } else { source }
}

fn in_view(node: &Node, include_noninteractive: bool) -> bool {
    node.extra.text_surface || is_interactive(&node.role) || (include_noninteractive && NONINTERACTIVE_ROLES.contains(&node.role.as_str()))
}

/// One listed element: its reply object and its text line. `mark` is its
/// number on the page, from 1, and `source` the desktop's, for a node that
/// names none.
fn element_entry(node: &Node, reference: &str, mark: i64, source: &'static str) -> (Obj, String) {
    let cx = (node.x + node.width / 2.0).round() as i64;
    let cy = (node.y + node.height / 2.0).round() as i64;
    // Help text that only repeats the name tells nothing.
    let help = node.extra.help.trim();
    let name = node.extra.hidden_name.as_ref().unwrap_or(&node.name).trim();
    let help = (!help.eq_ignore_ascii_case(name)).then_some(help).filter(|help| !help.is_empty());
    let details = element_details(node, help);
    let actions = element_actions(node);
    let mut element = obj! {
        "mark" => mark,
        "ref" => reference,
        "source" => source_or(node.extra.source, source),
        "role" => node.role.clone(),
        "name" => format_value(&node.name, 200),
        "value" => format_value(&node.value, 300),
        "state" => node_state(node),
        "enabled" => node.enabled,
        "x" => node.x.round() as i64,
        "y" => node.y.round() as i64,
        "width" => node.width.round() as i64,
        "height" => node.height.round() as i64,
        "center_x" => cx,
        "center_y" => cy,
        "actions" => actions,
    };
    if !node.accelerator.is_empty() {
        element.insert("accelerator".into(), json!(format_value(&node.accelerator, 40)));
    }
    if !node.extra.access_key.is_empty() {
        element.insert("access_key".into(), json!(format_value(&node.extra.access_key, 40)));
    }
    if let Some(help) = help {
        element.insert("help".into(), json!(format_value(help, 120)));
    }
    let disabled = if node.enabled { "" } else { " (disabled)" };
    let detail_text = if details.is_empty() { String::new() } else { format!(" {}", details.join(" ")) };
    let line = format!("[{reference}] {} \"{}\"{disabled}{detail_text} @{cx},{cy}", node.role, format_value(&node.name, 80));
    (element, line)
}

fn element_details(node: &Node, help: Option<&str>) -> Vec<String> {
    let msaa = node.extra.source == MSAA;
    let mut details = Vec::new();
    if msaa {
        details.push(format!("source={MSAA}"));
    }
    if !node.automation_id.is_empty() {
        details.push(format!("id=\"{}\"", format_value(&node.automation_id, 80)));
    }
    if !node.accelerator.is_empty() {
        details.push(format!("accelerator=\"{}\"", format_value(&node.accelerator, 40)));
    }
    if !node.extra.access_key.is_empty() {
        details.push(format!("access_key=\"{}\"", format_value(&node.extra.access_key, 40)));
    }
    if let Some(help) = help {
        details.push(format!("help=\"{}\"", format_value(help, 120)));
    }
    if !node.value.is_empty() {
        details.push(format!("value=\"{}\"", format_value(&node.value, 120)));
    }
    details.extend(state_parts(node));
    if msaa {
        for (label, value, maximum) in
            [("role", &node.extra.native_role, 80), ("state", &node.extra.native_state, 120), ("default_action", &node.extra.default_action, 80)]
        {
            if !value.is_empty() {
                details.push(format!("{label}=\"{}\"", format_value(value, maximum)));
            }
        }
    }
    details
}

fn element_actions(node: &Node) -> Vec<&'static str> {
    let mut actions = Vec::new();
    if node.enabled {
        actions.push("click");
    }
    if node.can_invoke {
        actions.push("invoke");
    }
    if node.can_set_value {
        actions.push("set_value");
    }
    if node.can_toggle {
        actions.push("toggle");
    }
    if node.can_scroll {
        actions.push("scroll");
    }
    actions
}

/// Whether a capture of the visible part leaves the node out: it is off
/// screen or entirely outside the window.
fn hidden(info: &WindowInfo, node: &Node) -> bool {
    let (x, y, width, height) = (info.x as f64, info.y as f64, info.width as f64, info.height as f64);
    node.offscreen || node.x + node.width <= x || node.x >= x + width || node.y + node.height <= y || node.y >= y + height
}

/// The key two nodes of one place and name share (Snapshot-Window's
/// DedupeKey).
fn dedupe_key(node: &Node) -> String {
    format!("{}|{}|{}|{}|{}|{}", node.x.round(), node.y.round(), node.width.round(), node.height.round(), node.name.to_lowercase(), node.role.to_lowercase())
}

/// What a capture keeps of the nodes a second API adds (Snapshot-Window's
/// filters, with `role` and `query` lowercased).
struct View<'a> {
    window: &'a WindowInfo,
    visible_only: bool,
    include_noninteractive: bool,
    role: &'a str,
    query: &'a str,
}

/// The most of a name a capture shows, an ancestor's as the trees read it (`Element::structure`).
const NAME_LIMIT: usize = 200;

/// What a field a secret was typed into shows for its value.
const SECRET: &str = "[redacted]";

/// The key of the field of `window` with this identity, as `secret_field` answers it and `secret_fields` names it. An MSAA identity
/// is a role and a name, so the window belongs to it.
pub(in crate::host) fn secret_key(window: &str, identity: &str) -> String {
    format!("{window}|{identity}")
}

/// A field a secret went into.
struct Field {
    /// The field as it read.
    node: Node,
    /// Its value as it read, else the one it serves when it is asked.
    value: String,
    /// What it is known to hold: its value, and the texts it is drawn with when that did not read.
    held: Vec<String>,
    /// Its value was not read, and the field does not say that it is empty: its name may be its text as well as its label.
    silent: bool,
}

impl Field {
    fn of(node: &Node) -> Field {
        let served = if node.value.trim().is_empty() { node.element.value() } else { Some(String::new()) };
        let silent = served.as_ref().is_none_or(|value| !value.trim().is_empty());
        let value = served.filter(|value| !value.trim().is_empty()).unwrap_or_else(|| node.value.clone());
        // A long text is cut at its beginning.
        let text = value.trim().trim_start_matches('\u{2026}');
        let held = if text.is_empty() { Vec::new() } else { vec![text.to_string()] };
        Field { node: node.clone(), value, held, silent }
    }
}

/// What the reads of one window hide of the fields a secret went into.
#[derive(Default)]
struct Hidden {
    fields: Vec<Field>,
    /// The texts hidden, each with the role of the node that showed it.
    texts: Vec<(String, String)>,
}

impl Hidden {
    /// Hides in `nodes`, one API's read of `window`, what shows a secret: the value of each field in `keys`, and what stands in the
    /// place of one and shows its text. That is the node another API has for it, a box around it or within it with the same text, and
    /// the text it is drawn with. A field that stands in the same place and holds something else is another field. A name, help or
    /// description there is hidden once the text is in it, and that of a field which does not tell what it holds in any case.
    fn hide(&mut self, nodes: &mut [Node], window: &str, keys: &[String]) {
        if !keys.iter().any(|key| key.starts_with(&secret_key(window, ""))) {
            return;
        }
        let read_before = self.fields.len();
        let named = nodes.iter().filter(|node| keys.contains(&secret_key(window, &node.element.observed_identity())));
        self.fields.extend(named.map(Field::of));
        for field in self.fields.iter_mut().filter(|field| field.node.value.trim().is_empty()) {
            // Another read of the field may show the value this one missed.
            if !field.value.trim().is_empty() {
                self.texts.push((field.node.role.clone(), field.value.clone()));
            }
            let drawn = nodes.iter().filter(|node| node.role == "Text" && around(&field.node, node)).map(|node| node.name.trim());
            field.held.extend(drawn.filter(|text| !text.is_empty()).map(String::from));
        }
        for node in nodes {
            let (mut name, mut value, mut help, mut description) = (false, false, false, false);
            for (at, field) in self.fields.iter().enumerate() {
                let drawn = node.role == "Text" && around(&field.node, node);
                let nested = around(&field.node, node) || around(node, &field.node);
                let itself = Rc::ptr_eq(&field.node.element, &node.element);
                let own = node.name.trim();
                let tells = |text: &str| {
                    (itself && field.silent)
                        || (nested && field.held.iter().any(|held| text.contains(held.as_str())))
                        || (drawn && !own.is_empty() && text.contains(own))
                };
                name |= tells(&node.name);
                help |= tells(&node.extra.help);
                description |= tells(&node.extra.description);
                value |= (nested && node.value == field.value) || (at < read_before && within_border(&field.node, node));
                if itself && !node.range.is_empty() {
                    node.range = SECRET.into();
                }
            }
            if help && !node.extra.help.is_empty() {
                node.extra.help = SECRET.into();
            }
            if description && !node.extra.description.is_empty() {
                node.extra.description = SECRET.into();
            }
            if name && !node.name.is_empty() {
                let shown = std::mem::replace(&mut node.name, SECRET.into());
                self.texts.push((node.role.clone(), shown.clone()));
                node.extra.hidden_name = Some(shown);
            }
            if value && !node.value.is_empty() {
                self.texts.push((node.role.clone(), std::mem::replace(&mut node.value, SECRET.into())));
            }
        }
    }

    /// Hides in the `ancestors` a structured element names, whose names are read anew, each that is one of the texts hidden or has what
    /// a field holds in it, and that of a field that is not called what it was: a field named after its own text.
    fn hide_ancestors(&self, ancestors: &mut Value) {
        for ancestor in ancestors.as_array_mut().into_iter().flatten() {
            let name = ancestor["name"].as_str().unwrap_or_default();
            let called = |text: &str| format_value(text, NAME_LIMIT) == name;
            // A name at its limit may end within the text.
            let cut = name.encode_utf16().count() + 1 >= NAME_LIMIT;
            let tells = |held: &String| {
                let held = format_value(held, NAME_LIMIT);
                !held.is_empty() && (name.contains(&held) || (cut && held.char_indices().skip(1).any(|(at, _)| name.ends_with(&held[..at]))))
            };
            let field = self.fields.iter().find(|field| ancestor["runtime_id"] == field.node.element.observed_identity());
            let hidden = self.texts.iter().any(|(_, text)| called(text))
                || self.fields.iter().flat_map(|field| &field.held).any(tells)
                || field.is_some_and(|field| !called(&field.node.name));
            if hidden && !name.is_empty() {
                ancestor["name"] = json!(SECRET);
            }
        }
    }
}

struct Page<'a> {
    window: &'a WindowInfo,
    generation: i64,
    offset: usize,
    end: usize,
    bound_key: Option<&'a str>,
    include_structure: bool,
    hidden: &'a Hidden,
}

fn select_uia(nodes: Vec<Node>, view: &View) -> (Vec<Node>, HashMap<String, usize>) {
    let mut found: Vec<Node> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for node in nodes {
        if !node.width.is_finite() || node.width <= 0.0 || node.height <= 0.0 {
            continue;
        }
        if !in_view(&node, view.include_noninteractive) {
            continue;
        }
        if view.visible_only && hidden(view.window, &node) {
            continue;
        }
        if !view.role.is_empty() && node.role.to_lowercase() != view.role {
            continue;
        }
        let search = format!("{} {} {} {}", node.name, node.automation_id, node.value, node.role).to_lowercase();
        if !view.query.is_empty() && !search.contains(view.query) {
            continue;
        }
        if let Entry::Vacant(slot) = seen.entry(dedupe_key(&node)) {
            slot.insert(found.len());
            found.push(node);
        }
    }
    (found, seen)
}

/// An MSAA node's capabilities, and a report-view list item's value, which
/// its proxy carries in the description (Get-MsaaObservation).
fn observe_native(node: &mut Node) {
    if node.value.trim().is_empty() && node.role == "ListItem" {
        node.value = node.extra.description.clone();
    }
    node.can_invoke = !node.extra.default_action.trim().is_empty();
    node.can_set_value = matches!(node.role.as_str(), "Edit" | "ComboBox");
}

/// Whether `inner` lies within `outer`, give or take a pixel.
fn around(outer: &Node, inner: &Node) -> bool {
    inner.x >= outer.x - 1.0
        && inner.y >= outer.y - 1.0
        && inner.x + inner.width <= outer.x + outer.width + 1.0
        && inner.y + inner.height <= outer.y + outer.height + 1.0
}

/// UIA bounds a native control by its window rect and MSAA by its client
/// area, a border apart: the same named control inside that border, a few
/// pixels smaller, is one element.
fn within_border(uia: &Node, native: &Node) -> bool {
    around(uia, native) && uia.width - native.width <= 8.0 && uia.height - native.height <= 8.0
}

fn merge_native(found: &mut Vec<Node>, seen: &mut HashMap<String, usize>, native: Vec<Node>, view: &View) {
    let identity = |node: &Node| format!("{}|{}", node.name.to_lowercase(), node.role.to_lowercase());
    let mut by_identity: HashMap<String, Vec<usize>> = HashMap::new();
    for (index, node) in found.iter().enumerate() {
        by_identity.entry(identity(node)).or_default().push(index);
    }
    for mut node in native {
        if view.visible_only && hidden(view.window, &node) {
            continue;
        }
        if matches!(node.role.as_str(), "Window" | "Client") {
            continue;
        }
        if !view.include_noninteractive && !is_interactive(&node.role) {
            continue;
        }
        if !view.role.is_empty() && node.role.to_lowercase() != view.role {
            continue;
        }
        observe_native(&mut node);
        let search = format!("{} {} {} {} {} {}", node.name, node.value, node.extra.native_role, node.extra.native_state, node.extra.default_action, node.role)
            .to_lowercase();
        if !view.query.is_empty() && !search.contains(view.query) {
            continue;
        }
        let key = dedupe_key(&node);
        let existing = seen
            .get(&key)
            .copied()
            .or_else(|| by_identity.get(&identity(&node)).and_then(|candidates| candidates.iter().copied().find(|index| within_border(&found[*index], &node))));
        let adds_capability =
            existing.is_some_and(|index| (node.can_invoke && !found[index].can_invoke) || (node.can_set_value && !found[index].can_set_value));
        if existing.is_some() && !adds_capability {
            continue;
        }
        if existing.is_none() {
            seen.insert(key, found.len());
        }
        found.push(node);
    }
}

/// Ends a bounded snapshot's deadline with the snapshot, however it ends, so
/// no later read inherits it.
struct DeadlineScope<'a>(&'a dyn Accessibility);

impl Drop for DeadlineScope<'_> {
    fn drop(&mut self) {
        self.0.set_deadline(None);
    }
}

impl Host {
    pub(in crate::host) fn accessibility(&self) -> Res<&dyn Accessibility> {
        let a11y = self
            .desktop
            .accessibility()
            .ok_or_else(|| format!("accessibility_unavailable: {} exposes no accessibility tree to this host", self.desktop.name()))?;
        a11y.available()?;
        Ok(a11y)
    }

    /// Assert-AccessibleIntegrity (observation.ps1:273-277): Windows hides
    /// the controls of a window above this host's integrity.
    fn assert_accessible_integrity(&self, handle: crate::platform::Wid) -> Res<()> {
        match self.desktop.integrity(handle).as_ref().and_then(integrity_refusal) {
            Some(refusal) => Err(refusal),
            None => Ok(()),
        }
    }

    /// The key of the field a secret is about to go into (`secret`, on a read of its caller's before the write). The caller names it in
    /// `secret_fields` from then on, and as the write's `secret_field`.
    pub(in crate::host) fn secret_field(&self, req: &Req) -> Res<Option<String>> {
        if !req.bool_true("secret") {
            return Ok(None);
        }
        let reference = req.text("ref");
        // A field built again since its capture is named as what it is now.
        self.ref_record(&reference)?;
        let field = self.session(|session| {
            let field = session.refs.get(&reference).filter(|field| !field.identity.is_empty())?;
            Some(secret_key(&field.window_id, &field.identity))
        });
        field.map(Some).ok_or_else(|| format!("ref {reference} is stale or its target changed; take a fresh snapshot/find"))
    }

    /// The texts, with the role of what shows each, that the fields of the window named in `secret_fields` show now, for a read whose
    /// texts carry no identity.
    fn secret_texts(&self, req: &Req, info: &WindowInfo, a11y: &dyn Accessibility) -> Res<Vec<(String, String)>> {
        let (keys, mut hidden) = (req.strings("secret_fields"), Hidden::default());
        if keys.iter().any(|key| key.starts_with(&secret_key(&info.id(), ""))) {
            let mut nodes = a11y.snapshot(info, true, CANDIDATE_LIMIT)?;
            hidden.hide(&mut nodes, &info.id(), &keys);
            let (mut native, _, _) = a11y.enrich(info, nodes.len(), false, CANDIDATE_LIMIT, nodes.len())?;
            hidden.hide(&mut native, &info.id(), &keys);
            // A text surface is read line by line as it breaks them, and a value shows the end of a long text alone.
            let surfaces = hidden.fields.iter().map(|field| &field.node).filter(|field| field.extra.text_surface);
            hidden.texts.extend(surfaces.flat_map(|field| field.element.visible_lines().into_iter().map(move |line| (field.role.clone(), line))));
        }
        Ok(hidden.texts)
    }

    fn register_page(&self, found: &[Node], page: &Page) -> (Vec<Value>, Vec<String>) {
        let mut elements = Vec::new();
        let mut lines = Vec::new();
        for (index, node) in found.iter().enumerate().take(page.end).skip(page.offset) {
            let position = index - page.offset;
            let reference = format!("s{}:e{position}", page.generation);
            let record = RefRecord::new(node, page.window.id(), page.generation);
            let bound = page.bound_key == Some(record.identity.as_str());
            let mark = position as i64 + 1;
            let (mut element, line) = element_entry(node, &reference, mark, self.desktop.element_source());
            self.session(|session| {
                session.refs.insert(reference.clone(), record);
                session.marks.insert(mark, reference.clone());
            });
            if bound {
                element.insert("bound_ref".into(), json!(true));
                element.insert("is_password".into(), json!(node.element.masked()));
            }
            if page.include_structure {
                for (key, mut value) in node.element.structure() {
                    if key == "ancestors" {
                        page.hidden.hide_ancestors(&mut value);
                    }
                    element.insert(key, value);
                }
            }
            elements.push(Value::Object(element));
            lines.push(line);
        }
        (elements, lines)
    }

    pub(in crate::host) fn snapshot_window(&self, req: &Req) -> Res<Obj> {
        let started = now_ms();
        let info = self.resolve_window(req)?;
        let a11y = self.accessibility()?;
        // Refused before the session is touched, so the refs of the capture
        // the caller still holds stay valid.
        self.assert_accessible_integrity(info.handle)?;
        let bounded = req.truthy("bounded");
        // A bounded capture gives every provider read one shared budget
        // (Snapshot-Window's MixUiaDeadline).
        let _deadline = bounded.then(|| {
            a11y.set_deadline(req.int("deadline_ms").filter(|ms| *ms > 0).map(|ms| ms as u64));
            DeadlineScope(a11y)
        });
        let (expected_continuation, bound_key, generation) = self.session(|session| {
            let expected = session.continuation.take();
            // A ref the request names is read before the refs are retired:
            // the element it points at is marked in the reply by an identity
            // that survives this snapshot's new refs.
            let bound =
                req.str("ref").and_then(|reference| session.refs.get(&reference)).map(|record| record.identity.clone()).filter(|identity| !identity.is_empty());
            session.invalidate_refs();
            session.marks.clear();
            (expected, bound, session.generation)
        });
        let visible_only = if req.has("visible_only") { req.truthy("visible_only") } else { true };
        let include_noninteractive = req.truthy("include_noninteractive");
        let include_structure = req.truthy("include_structure");
        let max = req.int("max_elements").unwrap_or(200);
        if !(1..=1000).contains(&max) {
            return Err("max_elements must be 1..1000".into());
        }
        let max = max as usize;
        let query = req.text("query").trim().to_lowercase();
        let role_filter = req.text("role").trim().to_lowercase();
        let fingerprint =
            fingerprint(&json!([info.id(), max, visible_only, include_noninteractive, include_structure, bounded, query, role_filter]).to_string());
        let mut offset = 0usize;
        let mut continuation_total = None;
        if let Some(token) = req.str("continuation") {
            let (token_offset, token_total) = parse_continuation(&token, generation, expected_continuation.as_deref(), &fingerprint)?;
            offset = token_offset;
            continuation_total = Some(token_total);
        }
        let find_started = now_ms();
        let mut nodes = a11y.snapshot(&info, include_noninteractive, CANDIDATE_LIMIT + 1)?;
        let find_ms = now_ms() - find_started;
        // A tree past the limit is cut there, with a note, not refused.
        let mut warnings = Vec::new();
        if nodes.len() > CANDIDATE_LIMIT {
            nodes.truncate(CANDIDATE_LIMIT);
            warnings.push(truncation_warning());
        }
        self.session(|session| session.tree = nodes.clone());
        // Before the query looks at the values: a search that finds the field would tell what it holds.
        let (secret_fields, mut hidden) = (req.strings("secret_fields"), Hidden::default());
        hidden.hide(&mut nodes, &info.id(), &secret_fields);
        let format_started = now_ms();
        let candidate_count = nodes.len();
        let view = View { window: &info, visible_only, include_noninteractive, role: &role_filter, query: &query };
        let (mut found, mut seen) = select_uia(nodes, &view);
        let format_ms = now_ms() - format_started;
        // The second tree is read after the first was filtered: a bounded
        // capture skips it when UIA already supplied the page.
        let msaa_started = now_ms();
        let (mut native, native_candidates, warning) = a11y.enrich(&info, found.len(), bounded, offset + max, candidate_count)?;
        let msaa_snapshot_ms = now_ms() - msaa_started;
        let candidate_count = candidate_count + native_candidates;
        hidden.hide(&mut native, &info.id(), &secret_fields);
        merge_native(&mut found, &mut seen, native, &view);
        if continuation_total.is_some_and(|total| total != found.len()) {
            return Err("continuation is stale because the observed tree changed; capture the first page again".into());
        }
        let view_name = if include_noninteractive { "all" } else { "interactive" };
        let mut lines = vec![
            format!("Window: {} [{}]", info.title, info.id()),
            format!("Elements: total={} candidates={candidate_count} view={view_name} offset={offset} max={max} generation={generation}", found.len()),
        ];
        warnings.extend(warning);
        for warning in warnings {
            lines.push(format!("Warning: {warning}"));
        }
        let end = found.len().min(offset + max);
        let continuation = (end < found.len()).then(|| format!("{generation}:{end}:{fingerprint}:{}", found.len()));
        let page = Page { window: &info, generation, offset, end, bound_key: bound_key.as_deref(), include_structure, hidden: &hidden };
        let (elements, element_lines) = self.register_page(&found, &page);
        lines.extend(element_lines);
        if found.is_empty() {
            lines.push("(no matching elements found)".into());
        }
        if let Some(token) = &continuation {
            lines.push(format!("Continuation: {token}"));
        }
        self.session(|session| session.continuation = continuation.clone());
        let mut reply = obj! {
            "text" => lines.join("\n"),
            "window_id" => info.id(),
            "generation" => generation,
            "total_elements" => found.len(),
            "continuation" => continuation,
            "elements" => elements,
            "timings_ms" => json!({
                "a11y_find_ms": find_ms,
                "a11y_format_ms": format_ms,
                "msaa_snapshot_ms": msaa_snapshot_ms,
                "total_ms": now_ms() - started,
            }),
        };
        self.note_content_parked(info.handle, &mut reply);
        Ok(reply)
    }
}

/// The `(offset, total)` of a continuation token that this session issued for this exact request.
fn parse_continuation(token: &str, generation: i64, expected: Option<&str>, fingerprint: &str) -> Res<(usize, usize)> {
    let parts: Vec<&str> = token.split(':').collect();
    let parsed = (parts.len() == 4).then(|| (parts[0].parse::<i64>().ok(), parts[1].parse::<usize>().ok(), parts[3].parse::<usize>().ok()));
    match parsed {
        Some((Some(token_generation), Some(offset), Some(total)))
            if token_generation == generation - 1 && offset <= total && expected == Some(token) && parts[2] == fingerprint =>
        {
            Ok((offset, total))
        }
        _ => Err("continuation is stale or incompatible; capture the first page again".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::a11y::testing::node;
    use crate::a11y::{Element, MenuOutcome};
    use crate::config::Config;
    use crate::keys::Key;
    use crate::observer::Observer;
    use crate::platform::{AppEntry, Background, Button, Desktop, Integrity, Launched, Wid, WinState, WindowInfo};
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    pub type Log = Rc<RefCell<Vec<&'static str>>>;

    /// An element of window 1 that answers from its fields and logs the
    /// semantic actions sent to it.
    #[derive(Default)]
    pub struct Part {
        pub role: &'static str,
        pub name: &'static str,
        pub identity: &'static str,
        pub masked: bool,
        pub expand: Cell<Option<&'static str>>,
        pub pressable: bool,
        pub selectable: bool,
        /// The identity and the name of each element around it, as a structured capture reads them.
        pub ancestors: &'static [(&'static str, &'static str)],
        pub lines: &'static [&'static str],
        /// The value it serves when it is asked.
        pub value: Option<&'static str>,
        pub log: Log,
    }

    impl Part {
        fn note(&self, action: &'static str) -> Result<(), String> {
            self.log.borrow_mut().push(action);
            Ok(())
        }
    }

    impl Element for Part {
        fn identity(&self) -> String {
            self.identity.into()
        }
        fn window(&self) -> Wid {
            1
        }
        fn bounds(&self) -> Option<(f64, f64, f64, f64)> {
            Some((10.0, 10.0, 20.0, 20.0))
        }
        fn enabled(&self) -> bool {
            true
        }
        fn alive(&self) -> bool {
            true
        }
        fn press(&self) -> Result<(), String> {
            self.note("press")
        }
        fn can_press(&self) -> bool {
            self.pressable
        }
        fn toggle_state(&self) -> Option<String> {
            None
        }
        fn expand_state(&self) -> Option<String> {
            self.expand.get().map(String::from)
        }
        fn set_expanded(&self, expanded: bool) -> Result<(), String> {
            self.expand.set(Some(if expanded { "Expanded" } else { "Collapsed" }));
            self.note("expand")
        }
        fn value(&self) -> Option<String> {
            self.value.map(String::from)
        }
        fn settable(&self) -> bool {
            false
        }
        fn set_value(&self, _: &str) -> Result<(), String> {
            Err("fake".into())
        }
        fn can_select(&self) -> bool {
            self.selectable
        }
        fn select(&self) -> Result<(), String> {
            self.note("select")
        }
        fn scroll(&self, _: bool, _: i32) -> Result<Option<(String, String)>, String> {
            Ok(None)
        }
        fn structure(&self) -> Obj {
            let ancestors: Vec<Value> = self.ancestors.iter().map(|(id, name)| json!({ "runtime_id": id, "role": "Group", "name": name })).collect();
            obj! { "runtime_id" => self.identity, "ancestors" => ancestors }
        }
        fn visible_lines(&self) -> Vec<String> {
            self.lines.iter().map(|line| line.to_string()).collect()
        }
        fn masked(&self) -> bool {
            self.masked
        }
        fn control_type(&self) -> String {
            self.role.into()
        }
        fn name(&self) -> String {
            self.name.into()
        }
    }

    /// The node a snapshot reads for `part`.
    pub fn part_node(part: Part) -> Node {
        let mut seen = node(part.role, part.name, (10.0, 10.0, 20.0, 20.0));
        seen.element = Rc::new(part);
        seen
    }

    pub fn named(role: &'static str, name: &'static str, identity: &'static str) -> Part {
        Part { role, name, identity, ..Part::default() }
    }

    /// Window 1, whose accessibility tree is a fixed list of nodes, whose
    /// process ranks above this host while `elevated`, and whose page is
    /// parked as `parked` says.
    struct Screen {
        nodes: Vec<Node>,
        elevated: Rc<Cell<bool>>,
        parked: Rc<Cell<Option<bool>>>,
    }

    impl Accessibility for Screen {
        fn available(&self) -> Result<(), String> {
            Ok(())
        }
        fn snapshot(&self, _: &WindowInfo, _: bool, limit: usize) -> Result<Vec<Node>, String> {
            Ok(self.nodes.iter().take(limit).cloned().collect())
        }
        fn focused_masked(&self) -> bool {
            false
        }
        fn invoke_menu(&self, _: &WindowInfo, _: &[String], _: crate::platform::Authorize<'_>) -> Result<MenuOutcome, String> {
            Err("fake".into())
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
            (handle == 1).then(|| WindowInfo { handle, title: "window 1".into(), width: 200, height: 200, ..Default::default() })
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
        fn content_parked(&self, _: Wid) -> Option<bool> {
            self.parked.get()
        }
        fn integrity(&self, _: Wid) -> Option<Integrity> {
            let elevated = self.elevated.get();
            Some(Integrity {
                own_rid: 0x2000,
                target_rid: if elevated { 0x3000 } else { 0x2000 },
                own_name: "medium",
                target_name: if elevated { "high" } else { "medium" },
            })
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
            None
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

    /// A host over window 1 with `nodes` as its tree, and the switch that
    /// raises the window above the host's integrity.
    pub fn host(nodes: Vec<Node>) -> (Host, Rc<Cell<bool>>) {
        let (host, elevated, _) = screen_host(nodes);
        (host, elevated)
    }

    /// [`host`], with what the desktop says of the window's page being parked.
    fn screen_host(nodes: Vec<Node>) -> (Host, Rc<Cell<bool>>, Rc<Cell<Option<bool>>>) {
        let (elevated, parked) = (Rc::new(Cell::new(false)), Rc::new(Cell::new(None)));
        let screen = Screen { nodes, elevated: elevated.clone(), parked: parked.clone() };
        let host = Host::new(
            Config {
                read_actions: Default::default(),
                retain_ref_actions: Default::default(),
                sequence_settle_ms: 0,
                max_foreground_text: 4000,
                input_marker: 0,
            },
            Box::new(screen),
            Observer::new(),
            Box::new(crate::lease_api::NoLease),
            crate::port::Scope::open(1),
        );
        (host, elevated, parked)
    }

    pub fn snapshot(host: &Host, request: Value) -> Obj {
        host.snapshot_window(&Req(request)).expect("snapshot")
    }

    fn elements(reply: &Obj) -> &Vec<Value> {
        reply["elements"].as_array().expect("elements")
    }

    fn keys(element: &Value) -> Vec<&str> {
        element.as_object().expect("element").keys().map(String::as_str).collect()
    }

    #[test]
    fn a_snapshot_marks_only_the_element_its_ref_named() {
        let (host, _) = host(vec![part_node(named("Edit", "user", "a")), part_node(Part { masked: true, ..named("Edit", "code", "b") })]);
        snapshot(&host, json!({}));
        let reply = snapshot(&host, json!({ "ref": "s1:e1" }));
        let listed = elements(&reply);
        assert_eq!(listed[0].get("bound_ref"), None);
        assert_eq!(listed[0].get("is_password"), None);
        assert_eq!(listed[1]["ref"], "s2:e1");
        // After the fields every element has.
        assert_eq!(keys(&listed[1])[15..], ["bound_ref", "is_password"]);
        assert_eq!(listed[1]["bound_ref"], true);
        assert_eq!(listed[1]["is_password"], true);
        // The other field, by the ref this capture gave it.
        let reply = snapshot(&host, json!({ "ref": "s2:e0" }));
        let listed = elements(&reply);
        assert_eq!(listed[0]["bound_ref"], true);
        assert_eq!(listed[0]["is_password"], false);
        assert_eq!(listed[1].get("bound_ref"), None);
        // A ref no capture of this session handed out.
        let reply = snapshot(&host, json!({ "ref": "s9:e0" }));
        assert!(elements(&reply).iter().all(|element| element.get("bound_ref").is_none()));
    }

    /// A field a secret goes into is known by its identity, which a read names before the write: it shows the marker in every later
    /// capture that names it, however short or reformatted its value, and a search for the value does not find it. Another field with
    /// the same text shows it.
    #[test]
    fn a_field_a_secret_went_into_does_not_show_its_value() {
        let valued = |identity, value: &str| {
            let mut field = part_node(named("Edit", "Code", identity));
            field.value = value.into();
            field
        };
        let mut other = valued("b", "48 21");
        other.y = 60.0;
        let (host, _) = host(vec![valued("a", "48 21"), other]);
        snapshot(&host, json!({}));
        let read = |reference: &str, secret: bool| {
            let mut request = json!({ "id": 1, "action": "window_predicates", "include_elements": false, "window_id": "hwnd:0x1", "ref": reference });
            // The helper's own configuration keeps the refs through this read; the test's has none.
            (request["secret"], request["retain_refs"]) = (json!(secret), json!(true));
            host.reply(&request.to_string())
        };
        assert_eq!(read("s1:e0", false)["result"].get("secret_field"), None, "an ordinary read");
        let gone = read("s1:e9", true);
        assert_eq!((&gone["ok"], gone.get("result")), (&json!(false), None), "no field, so its caller writes nothing: {gone}");
        let reply = read("s1:e0", true);
        let fields = json!([reply["result"]["secret_field"].as_str().expect("the field's key")]);
        assert!(!reply.to_string().contains("48 21"), "{reply}");

        let reply = snapshot(&host, json!({ "secret_fields": fields }));
        let values: Vec<&Value> = elements(&reply).iter().map(|element| &element["value"]).collect();
        assert_eq!(values, ["[redacted]", "48 21"]);
        assert_eq!(reply["text"].as_str().unwrap().matches("48 21").count(), 1, "{}", reply["text"]);
        let found = snapshot(&host, json!({ "secret_fields": fields, "query": "48 2" }));
        assert_eq!(elements(&found).len(), 1, "only the other field");
        assert_eq!(elements(&snapshot(&host, json!({}))).len(), 2);
    }

    /// The MSAA node of the same control, and a name that repeats the value, are the field's too.
    #[test]
    fn a_second_reading_of_a_secret_field_does_not_show_its_value() {
        let mut field = part_node(named("Edit", "hunter 2", "a"));
        field.value = "hunter 2".into();
        let mut twin = native("Edit", "", (11.0, 11.0, 18.0, 18.0), "");
        twin.value = "hunter 2".into();
        let mut apart = native("Edit", "", (11.0, 90.0, 18.0, 18.0), "");
        apart.value = "plain".into();
        let (keys, mut hidden) = ([secret_key("w", "a")], Hidden::default());
        let mut uia = [field];
        hidden.hide(&mut uia, "w", &keys);
        assert_eq!((uia[0].name.as_str(), uia[0].value.as_str()), (SECRET, SECRET));
        let mut msaa = [twin, apart];
        hidden.hide(&mut msaa, "w", &keys);
        assert_eq!([msaa[0].value.as_str(), msaa[1].value.as_str()], [SECRET, "plain"]);
        let mut elsewhere = [part_node(named("Edit", "x", "a"))];
        elsewhere[0].value = "shown".into();
        Hidden::default().hide(&mut elsewhere, "v", &keys);
        assert_eq!(elsewhere[0].value, "shown", "the key names one window's field");
    }

    /// In the read the field is in, what repeats its text around it or within it is hidden (an editable combo box, the text a page
    /// draws in it), and so is a text it is drawn with that its value does not have. Another field in the same place, a button in the
    /// field, and the same text elsewhere are not.
    #[test]
    fn what_shows_a_secret_in_its_fields_place_is_hidden_and_the_rest_is_not() {
        let at = |role, name, identity, value: &str, (x, y, width, height)| {
            let mut one = part_node(named(role, name, identity));
            (one.x, one.y, one.width, one.height, one.value) = (x, y, width, height, value.to_string());
            one
        };
        let (place, within) = ((100.0, 100.0, 80.0, 20.0), (102.0, 102.0, 30.0, 16.0));
        let mut nodes = [
            at("Edit", "Code", "a", "48 21", place),
            at("ComboBox", "Codes", "b", "48 21", (90.0, 95.0, 120.0, 30.0)),
            at("Text", "48 21", "c", "", within),
            at("Text", "4 8 2 1", "d", "", within),
            at("Edit", "Note", "e", "plain", place),
            at("Button", "Clear", "f", "", (160.0, 102.0, 16.0, 16.0)),
            at("ComboBox", "48 21", "g", "48 21", (100.0, 300.0, 80.0, 20.0)),
        ];
        let mut hidden = Hidden::default();
        hidden.hide(&mut nodes, "w", &[secret_key("w", "a")]);
        let shown: Vec<(&str, &str)> = nodes.iter().map(|node| (node.name.as_str(), node.value.as_str())).collect();
        assert_eq!(shown, [("Code", SECRET), ("Codes", SECRET), (SECRET, ""), (SECRET, ""), ("Note", "plain"), ("Clear", ""), ("48 21", "48 21")]);
        let texts = |role: &str| hidden.texts.iter().filter(|(shown, _)| shown == role).map(|(_, text)| text.as_str()).collect::<Vec<_>>();
        assert_eq!((texts("Edit"), texts("Text")), (vec!["48 21"], vec!["48 21", "4 8 2 1"]));
    }

    /// What else a field says of itself is hidden once its text is in it: help, alone or among other words, and the number of a range.
    /// Help that only repeats a hidden name is left out as any other, and the help of a control in the field stays.
    #[test]
    fn the_help_and_the_range_of_a_secret_field_do_not_show_its_value() {
        let field = |name, help: &str| {
            let mut field = part_node(named("Spinner", name, "a"));
            (field.value, field.range, field.extra.help) = ("4821".into(), "4821".into(), help.into());
            field
        };
        let mut clear = part_node(named("Button", "Clear", "b"));
        clear.extra.help = "Empties the boxes".into();
        let read = |nodes: Vec<Node>| elements(&snapshot(&host(nodes).0, json!({ "secret_fields": ["hwnd:0x1|a"] }))).clone();
        let shown = read(vec![field("Code", "Now 4821"), clear]);
        assert_eq!([&shown[0]["help"], &shown[0]["value"]], [SECRET, SECRET]);
        assert_eq!(shown[0]["state"], format!("range={SECRET}"));
        assert_eq!(shown[1]["help"], "Empties the boxes");
        assert_eq!(read(vec![field("Code", "Four digits")])[0]["help"], "Four digits");
        for help in ["4821", " 4821 "] {
            assert!(!json!(read(vec![field("4821", help)])).to_string().contains("4821"), "{help:?}");
        }
        // A text the field is drawn with, which its value has otherwise.
        let mut drawn = part_node(named("Text", "4 8 2 1", "c"));
        drawn.extra.help = "4 8 2 1".into();
        let (host, _) = host(vec![field("Code", ""), drawn]);
        let reply = snapshot(&host, json!({ "secret_fields": ["hwnd:0x1|a"], "include_noninteractive": true }));
        assert!(!Value::Object(reply).to_string().contains("4 8 2 1"));
    }

    /// A field and what is around it may be called by the text among other words, and so may an element's ancestors, a name cut at its
    /// limit within the text included. A field that says it is empty keeps its label.
    #[test]
    fn a_name_with_the_secret_among_other_words_is_hidden() {
        let field = |name, value: &str| {
            let mut field = part_node(named("Edit", name, "a"));
            field.value = value.into();
            field
        };
        let ancestors: &'static [(&str, &str)] = &[("a", "Code: 4821"), ("g", "Step 2, 4821 entered"), ("w", "Sign in")];
        let clear = part_node(Part { ancestors, ..named("Button", "Clear", "b") });
        let (host, _) = host(vec![field("Code: 4821", "4821"), clear, part_node(named("Group", "Step 2, 4821 entered", "g"))]);
        let reply = snapshot(&host, json!({ "secret_fields": ["hwnd:0x1|a"], "include_structure": true, "include_noninteractive": true }));
        assert_eq!(elements(&reply)[1]["ancestors"][2]["name"], "Sign in");
        assert!(!Value::Object(reply).to_string().contains("4821"));

        let mut hidden = Hidden::default();
        hidden.hide(&mut [field("Code", "made-up 4821")], "w", &[secret_key("w", "a")]);
        let (long, plain) = (format!("{}made-up 48", "x".repeat(190)), "x".repeat(200));
        let mut ancestors = json!([{ "runtime_id": "g", "name": long }, { "runtime_id": "g", "name": plain }]);
        hidden.hide_ancestors(&mut ancestors);
        assert_eq!([&ancestors[0]["name"], &ancestors[1]["name"]], [SECRET, plain.as_str()]);

        let mut empty = [part_node(Part { value: Some(""), ..named("Edit", "Code", "a") })];
        Hidden::default().hide(&mut empty, "w", &[secret_key("w", "a")]);
        assert_eq!(empty[0].name, "Code");
    }

    /// An edit or any other field that serves no value, or serves one the read missed, may be named after its text with nothing else
    /// that shows it: the name is not shown, in a capture or a predicate read.
    #[test]
    fn a_field_named_after_its_text_alone_does_not_show_it() {
        for role in ["Edit", "ComboBox", "Spinner", "Custom"] {
            for value in [None, Some("4821")] {
                let (host, _) = host(vec![part_node(Part { value, ..named(role, "4821", "a") })]);
                let reply = snapshot(&host, json!({ "secret_fields": ["hwnd:0x1|a"], "include_noninteractive": true }));
                assert_eq!(elements(&reply)[0]["name"], SECRET, "{role} {value:?}");
                assert!(!Value::Object(reply).to_string().contains("4821"), "{role} {value:?}");
                let read = host.window_predicates(&Req(json!({ "window_id": "hwnd:0x1", "secret_fields": ["hwnd:0x1|a"] }))).expect("a read");
                assert!(!Value::Object(read).to_string().contains("4821"), "{role} {value:?}");
            }
        }
    }

    /// A value the capture missed and the field serves when it is asked is hidden around the field, in a control within it and in a
    /// predicate read, and so are the texts the field is drawn with.
    #[test]
    fn a_value_the_field_serves_alone_is_hidden_around_it() {
        let ancestors: &'static [(&str, &str)] = &[("g", "Entered: 4821"), ("t", "Shown: 4 8 2 1"), ("w", "Sign in")];
        let field = part_node(Part { value: Some("4821"), ..named("Edit", "Code", "a") });
        let mut within = part_node(named("ComboBox", "Digits", "c"));
        within.value = "4821".into();
        let clear = part_node(Part { ancestors, ..named("Button", "Clear", "b") });
        let (host, _) = host(vec![field, within, part_node(named("Text", "4 8 2 1", "d")), clear]);
        let request = json!({ "window_id": "hwnd:0x1", "secret_fields": ["hwnd:0x1|a"], "include_structure": true, "include_noninteractive": true });
        let reply = snapshot(&host, request.clone());
        assert_eq!(elements(&reply).len(), 4);
        let shown = Value::Object(reply).to_string();
        assert!(shown.contains("Sign in") && shown.contains("Digits") && !shown.contains("4821") && !shown.contains("4 8 2 1"), "{shown}");

        let info = host.resolve_window(&Req(request.clone())).expect("the window");
        let texts = host.secret_texts(&Req(request), &info, host.accessibility().expect("a tree")).expect("a read");
        assert!(texts.contains(&("Edit".to_string(), "4821".to_string())), "{texts:?}");
    }

    /// A field no tree tells the value of (a page's editable part, a control of its own kind) may be named after its text, and the text
    /// it is drawn with describes itself: none of that is shown, in the capture or around the elements in it.
    #[test]
    fn a_field_that_does_not_tell_its_value_does_not_show_it() {
        for role in ["Custom", "Document"] {
            let mut field = part_node(named(role, "4821", "a"));
            (field.extra.help, field.extra.description) = ("Now 4821".into(), "4821".into());
            let ancestors: &'static [(&str, &str)] = &[("a", "4821"), ("g", "Entered: 4 8 2 1"), ("w", "Sign in")];
            let mut drawn = part_node(Part { ancestors, ..named("Text", "4 8 2 1", "c") });
            (drawn.extra.help, drawn.extra.description) = ("Shows 4 8 2 1".into(), "4 8 2 1".into());
            let mut nodes = [field.clone(), drawn.clone()];
            Hidden::default().hide(&mut nodes, "w", &[secret_key("w", "a")]);
            for node in &nodes {
                assert_eq!([&node.name, &node.extra.help, &node.extra.description], [SECRET; 3], "{role}");
            }
            let (host, _) = host(vec![field, drawn]);
            let reply = snapshot(&host, json!({ "secret_fields": ["hwnd:0x1|a"], "include_structure": true, "include_noninteractive": true }));
            assert_eq!(elements(&reply).len(), 2, "{role}");
            let shown = Value::Object(reply).to_string();
            assert!(shown.contains("Sign in") && !shown.contains("4821") && !shown.contains("4 8 2 1"), "{role}: {shown}");
        }
    }

    /// A structured capture reads the names around an element anew: a text that is hidden stays so there, and so does the name of a
    /// field that is called after its text and has another one by then. The other names are shown.
    #[test]
    fn the_names_around_an_element_do_not_show_a_secret() {
        let around: &'static [(&str, &str)] = &[("g", "hunter 2"), ("a", "hunter 23"), ("w", "Sign in")];
        let field = |name| {
            let mut field = part_node(named("Edit", name, "a"));
            field.value = "hunter 2".into();
            field
        };
        let names = |field: Node, ancestors: &'static [(&'static str, &'static str)], fields: Value| {
            let (host, _) = host(vec![field, part_node(Part { ancestors, ..named("Button", "Clear", "b") })]);
            let reply = snapshot(&host, json!({ "secret_fields": fields, "include_structure": true }));
            elements(&reply)[1]["ancestors"].as_array().expect("ancestors").iter().map(|one| one["name"].clone()).collect::<Vec<_>>()
        };
        assert_eq!(names(field("hunter 2"), around, json!(["hwnd:0x1|a"])), [SECRET, SECRET, "Sign in"]);
        assert_eq!(names(field("Password"), &[("a", "Password"), ("w", "Sign in")], json!(["hwnd:0x1|a"])), ["Password", "Sign in"]);
        assert_eq!(names(field("hunter 2"), around, json!([])), ["hunter 2", "hunter 23", "Sign in"]);
    }

    /// A field named after its own text shows the marker for its name; its ref is still checked against the name the field has.
    #[test]
    fn a_ref_of_a_hidden_name_is_checked_against_the_name_itself() {
        let mut field = part_node(named("Edit", "hunter 2", "a"));
        field.value = "hunter 2".into();
        let (host, _) = host(vec![field]);
        let reply = snapshot(&host, json!({ "secret_fields": ["hwnd:0x1|a"] }));
        assert_eq!([&elements(&reply)[0]["name"], &elements(&reply)[0]["value"]], [SECRET, SECRET]);
        assert!(!Value::Object(reply).to_string().contains("hunter 2"));
        host.session(|session| assert_eq!(session.refs["s1:e0"].name, "hunter 2"));
    }

    /// A search lists the buttons alone; what else the read found, which tells their rows, stays known until the next read.
    #[test]
    fn a_search_keeps_what_it_did_not_list() {
        let (host, _) = host(vec![part_node(named("ListItem", "one", "a")), part_node(named("Button", "Delete", "b"))]);
        let names = |host: &Host| host.session(|session| session.tree.iter().map(|node| node.name.clone()).collect::<Vec<_>>());
        let reply = snapshot(&host, json!({ "query": "delete" }));
        assert_eq!(elements(&reply).len(), 1);
        assert_eq!(names(&host), ["one", "Delete"]);
        host.session(|session| session.invalidate_refs());
        assert!(names(&host).is_empty());
    }

    #[test]
    fn an_element_without_an_identity_is_never_the_bound_one() {
        let (host, _) = host(vec![part_node(named("Edit", "one", "")), part_node(named("Edit", "two", ""))]);
        snapshot(&host, json!({}));
        let reply = snapshot(&host, json!({ "ref": "s1:e0" }));
        assert!(elements(&reply).iter().all(|element| element.get("bound_ref").is_none()));
    }

    #[test]
    fn a_focusable_text_surface_is_listed_in_every_view() {
        let surface = |role, name| {
            let mut seen = node(role, name, (10.0, 10.0, 20.0, 20.0));
            seen.extra.text_surface = true;
            seen
        };
        let (host, _) = host(vec![
            surface("Text", "buffer"),
            node("Text", "label", (10.0, 10.0, 20.0, 20.0)),
            // A role neither view asks for by name.
            surface("Window", "editor"),
        ]);
        let names = |request: Value| -> Vec<String> {
            elements(&snapshot(&host, request)).iter().map(|element| element["name"].as_str().unwrap_or_default().to_string()).collect()
        };
        assert_eq!(names(json!({})), ["buffer", "editor"]);
        assert_eq!(names(json!({ "include_noninteractive": true })), ["buffer", "label", "editor"]);
    }

    #[test]
    fn an_access_key_follows_the_accelerator() {
        let mut item = node("MenuItem", "File", (0.0, 0.0, 10.0, 10.0));
        item.automation_id = "file".into();
        item.accelerator = "Ctrl+F".into();
        item.extra.access_key = "Alt+F".into();
        item.value = "open".into();
        let (element, line) = element_entry(&item, "s1:e0", 1, "uia");
        assert_eq!(line, r#"[s1:e0] MenuItem "File" id="file" accelerator="Ctrl+F" access_key="Alt+F" value="open" @5,5"#);
        let keys: Vec<&str> = element.keys().map(String::as_str).collect();
        assert_eq!(keys[15..], ["accelerator", "access_key"]);
        assert_eq!(element["access_key"], "Alt+F");
    }

    #[test]
    fn help_text_shows_where_it_adds_to_the_name() {
        let mut item = node("Button", "Bold", (0.0, 0.0, 10.0, 10.0));
        item.extra.help = "Make the text bold".into();
        let (element, line) = element_entry(&item, "s1:e0", 1, "uia");
        assert_eq!(line, r#"[s1:e0] Button "Bold" help="Make the text bold" @5,5"#);
        assert_eq!(element["help"], "Make the text bold");
        item.extra.help = "bold".into();
        let (element, line) = element_entry(&item, "s1:e0", 1, "uia");
        assert_eq!(line, r#"[s1:e0] Button "Bold" @5,5"#);
        assert!(!element.contains_key("help"));
    }

    #[test]
    fn an_integrity_refusal_leaves_the_last_capture_usable() {
        let (host, elevated) = host(vec![part_node(named("Button", "OK", "a"))]);
        let first = snapshot(&host, json!({}));
        elevated.set(true);
        let error = host.snapshot_window(&Req(json!({}))).unwrap_err();
        assert!(error.starts_with("accessibility_blocked_by_integrity: this window runs at high integrity, above this host (medium)"), "{error}");
        host.session(|session| {
            assert_eq!(first["generation"], session.generation);
            assert_eq!(session.marks.get(&1).map(String::as_str), Some("s1:e0"));
        });
        assert!(host.ref_record("s1:e0").is_ok());
    }

    #[test]
    fn a_predicate_read_of_an_elevated_window_is_refused_before_its_maximum() {
        let (host, elevated) = host(Vec::new());
        elevated.set(true);
        let error = host.window_predicates(&Req(json!({ "max_elements": 0 }))).unwrap_err();
        assert!(error.starts_with("accessibility_blocked_by_integrity:"), "{error}");
        elevated.set(false);
        let error = host.window_predicates(&Req(json!({ "max_elements": 0 }))).unwrap_err();
        assert_eq!(error, "max_elements must be 1..1000");
    }

    #[test]
    fn a_read_past_the_candidate_limit_is_cut_with_a_warning() {
        let (host, _) = host(vec![node("Button", "OK", (10.0, 10.0, 20.0, 20.0)); CANDIDATE_LIMIT + 1]);
        let reply = snapshot(&host, json!({}));
        assert_eq!(reply["total_elements"], json!(1));
        let text = reply["text"].as_str().unwrap();
        assert!(text.contains(&format!("candidates={CANDIDATE_LIMIT} ")), "{text}");
        assert!(text.contains(&format!("Warning: {}", truncation_warning())), "{text}");
    }

    #[test]
    fn marks_name_the_refs_of_the_page_last_captured() {
        let (host, _) = host(vec![part_node(named("Button", "one", "a")), part_node(named("Button", "two", "b")), part_node(named("Button", "three", "c"))]);
        let marks = || -> Vec<(i64, String)> { host.session(|session| session.marks.iter().map(|(mark, reference)| (*mark, reference.clone())).collect()) };
        let first = snapshot(&host, json!({ "max_elements": 2 }));
        assert_eq!(marks(), [(1, "s1:e0".to_string()), (2, "s1:e1".to_string())]);
        // Each mark is the one its element shows.
        for element in elements(&first) {
            let shown = (element["mark"].as_i64().unwrap_or_default(), element["ref"].as_str().unwrap_or_default().to_string());
            assert!(marks().contains(&shown), "{shown:?}");
        }
        // The next page numbers its own elements from 1 again.
        snapshot(&host, json!({ "max_elements": 2, "continuation": first["continuation"] }));
        assert_eq!(marks(), [(1, "s2:e0".to_string())]);
    }

    /// A snapshot of a page its browser stopped drawing hands nothing out to address it by: a mark the model kept from the
    /// capture before names nothing, and neither do the refs of either capture.
    #[test]
    fn a_parked_page_leaves_no_ref_or_mark_to_reach_it() {
        let (host, _, parked) = screen_host(vec![part_node(named("Button", "one", "a")), part_node(named("Button", "two", "b"))]);
        snapshot(&host, json!({}));
        assert!(host.ref_record("s1:e0").is_ok());
        parked.set(Some(true));
        let reply = snapshot(&host, json!({}));
        assert_eq!(reply["content_parked"], true);
        host.session(|session| assert!(session.refs.is_empty() && session.marks.is_empty(), "{:?}", session.marks));
        for reference in ["s1:e0", "s2:e0"] {
            assert!(host.ref_record(reference).is_err(), "{reference}");
        }
        let Err(refused) = crate::host::marks::resolve(&host, &Req(json!({ "action": "click", "element": 1 }))) else { panic!("mark 1 still names a ref") };
        assert!(refused.starts_with("stale_element: element=1"), "{refused}");

        parked.set(Some(false));
        snapshot(&host, json!({}));
        assert!(host.ref_record("s3:e0").is_ok(), "a drawn page hands its refs out again");
    }

    #[test]
    fn a_default_node_extra_adds_no_snapshot_fields() {
        let plain = node("Button", "OK", (0.0, 0.0, 10.0, 10.0));
        let (element, line) = element_entry(&plain, "s1:e0", 1, "uia");
        let keys: Vec<&str> = element.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            ["mark", "ref", "source", "role", "name", "value", "state", "enabled", "x", "y", "width", "height", "center_x", "center_y", "actions",]
        );
        assert_eq!(element["source"], "uia");
        assert_eq!(line, "[s1:e0] Button \"OK\" @5,5");
    }

    #[test]
    fn a_node_that_names_its_source_keeps_it() {
        let mut named = node("Button", "OK", (0.0, 0.0, 10.0, 10.0));
        named.extra.source = "msaa";
        let (element, _) = element_entry(&named, "s1:e0", 1, "uia");
        assert_eq!(element["source"], "msaa");
    }

    /// An MSAA node of window 1 as `Accessibility::enrich` returns it.
    fn native(role: &str, name: &str, bounds: (f64, f64, f64, f64), action: &str) -> Node {
        let mut seen = node(role, name, bounds);
        seen.extra.source = MSAA;
        seen.extra.default_action = action.into();
        seen
    }

    type Row = (String, String, bool, bool);

    /// The nodes `merge_native` leaves after the UIA nodes `listed`, as
    /// (role, name, invoke, set_value).
    fn merged(listed: Vec<Node>, native: Vec<Node>, include_noninteractive: bool, role: &str, query: &str) -> Vec<Row> {
        let mut seen = HashMap::new();
        for (index, node) in listed.iter().enumerate() {
            seen.insert(dedupe_key(node), index);
        }
        let mut found = listed;
        let window = WindowInfo { width: 200, height: 200, ..Default::default() };
        let view = View { window: &window, visible_only: true, include_noninteractive, role, query };
        merge_native(&mut found, &mut seen, native, &view);
        found.into_iter().map(|node| (node.role, node.name, node.can_invoke, node.can_set_value)).collect()
    }

    fn rows(rows: &[(&str, &str, bool, bool)]) -> Vec<Row> {
        rows.iter().map(|(role, name, invoke, set)| (role.to_string(), name.to_string(), *invoke, *set)).collect()
    }

    #[test]
    fn an_msaa_node_at_the_place_of_a_uia_one_is_dropped_unless_it_adds_an_action() {
        let uia = || vec![node("Button", "OK", (10.0, 10.0, 20.0, 20.0))];
        // The same place, name and role, and nothing new.
        let same = native("Button", "OK", (10.0, 10.0, 20.0, 20.0), "");
        assert_eq!(merged(uia(), vec![same], false, "", ""), rows(&[("Button", "OK", false, false)]));
        // Its default action is an invoke the UIA node lacks.
        let acts = native("Button", "OK", (10.0, 10.0, 20.0, 20.0), "Press");
        assert_eq!(merged(uia(), vec![acts], false, "", ""), rows(&[("Button", "OK", false, false), ("Button", "OK", true, false)]));
        // A UIA node that already invokes needs no second one.
        let mut invokes = uia();
        invokes[0].can_invoke = true;
        let acts = native("Button", "OK", (10.0, 10.0, 20.0, 20.0), "Press");
        assert_eq!(merged(invokes, vec![acts], false, "", ""), rows(&[("Button", "OK", true, false)]));
        // An edit adds set_value to a UIA edit that lacks it.
        let edit = native("Edit", "Name", (10.0, 40.0, 20.0, 20.0), "");
        assert_eq!(
            merged(vec![node("Edit", "Name", (10.0, 40.0, 20.0, 20.0))], vec![edit], false, "", ""),
            rows(&[("Edit", "Name", false, false), ("Edit", "Name", false, true)])
        );
    }

    #[test]
    fn a_border_inside_a_uia_node_of_the_same_name_is_one_element() {
        let uia = || vec![node("Button", "OK", (10.0, 10.0, 50.0, 24.0))];
        let count = |native: Node| merged(uia(), vec![native], false, "", "").len();
        let inside = |bounds| native("Button", "OK", bounds, "");
        // Inside the window rect, 6 px smaller each way.
        assert_eq!(count(inside((12.0, 12.0, 44.0, 18.0))), 1);
        // One pixel of slack beyond the rect is still inside.
        assert_eq!(count(inside((9.0, 9.0, 52.0, 26.0))), 1);
        // More than 8 px smaller is another control.
        assert_eq!(count(inside((12.0, 12.0, 40.0, 18.0))), 2);
        // Outside the rect, or under another role.
        assert_eq!(count(inside((7.0, 10.0, 50.0, 24.0))), 2);
        assert_eq!(count(native("Edit", "OK", (12.0, 12.0, 44.0, 18.0), "")), 2);
    }

    #[test]
    fn the_views_filters_apply_to_msaa_nodes() {
        let at = (10.0, 10.0, 20.0, 20.0);
        let nodes = || {
            vec![
                native("Window", "dialog", at, ""),
                native("Client", "client", at, ""),
                native("Pane", "pane", (40.0, 10.0, 20.0, 20.0), ""),
                native("Button", "Save", (70.0, 10.0, 20.0, 20.0), "Press"),
                native("Edit", "Name", (100.0, 10.0, 20.0, 20.0), ""),
                native("Button", "away", (500.0, 10.0, 20.0, 20.0), "Press"),
            ]
        };
        let names = |list: Vec<Row>| -> Vec<String> { list.into_iter().map(|row| row.1).collect() };
        // Window and Client never list, a pane only in the wide view, and
        // what is outside the window not at all.
        assert_eq!(names(merged(Vec::new(), nodes(), false, "", "")), ["Save", "Name"]);
        assert_eq!(names(merged(Vec::new(), nodes(), true, "", "")), ["pane", "Save", "Name"]);
        assert_eq!(names(merged(Vec::new(), nodes(), false, "edit", "")), ["Name"]);
        // The query reads the name, the native texts, the default action and
        // the role.
        assert_eq!(names(merged(Vec::new(), nodes(), false, "", "press")), ["Save"]);
        assert_eq!(names(merged(Vec::new(), nodes(), false, "", "edit")), ["Name"]);
        let mut worded = nodes();
        worded[4].extra.native_state = "Focusable".into();
        assert_eq!(names(merged(Vec::new(), worded, false, "", "focusable")), ["Name"]);
        // A node that is off screen is dropped by a visible-only capture.
        let mut off = nodes();
        off[3].offscreen = true;
        assert_eq!(names(merged(Vec::new(), off, false, "", "")), ["Name"]);
    }

    #[test]
    fn an_msaa_list_item_shows_its_description_and_actions_follow_the_role() {
        let mut item = native("ListItem", "report.txt", (10.0, 10.0, 90.0, 18.0), "Double Click");
        item.extra.description = "Size: 3 KB".into();
        let mut valued = native("ListItem", "other", (10.0, 40.0, 90.0, 18.0), "");
        valued.value = "kept".into();
        valued.extra.description = "ignored".into();
        let edit = native("Edit", "Name", (10.0, 70.0, 90.0, 18.0), "");
        let combo = native("ComboBox", "Type", (10.0, 100.0, 90.0, 18.0), "Open");
        let window = WindowInfo { width: 200, height: 200, ..Default::default() };
        let view = View { window: &window, visible_only: true, include_noninteractive: false, role: "", query: "" };
        let mut found = Vec::new();
        merge_native(&mut found, &mut HashMap::new(), vec![item, valued, edit, combo], &view);
        let shown: Vec<(&str, bool, bool)> = found.iter().map(|node| (node.value.as_str(), node.can_invoke, node.can_set_value)).collect();
        assert_eq!(shown, [("Size: 3 KB", true, false), ("kept", false, false), ("", false, true), ("", true, true),]);
    }

    #[test]
    fn an_msaa_node_lists_its_own_role_state_and_action() {
        let mut shown = native("Button", "OK", (0.0, 0.0, 10.0, 10.0), "Press");
        shown.extra.native_role = "push button".into();
        shown.extra.native_state = "focusable".into();
        let (element, line) = element_entry(&shown, "s1:e0", 1, "uia");
        assert_eq!(element["source"], "msaa");
        assert_eq!(element["state"], "focusable");
        assert_eq!(line, "[s1:e0] Button \"OK\" source=msaa role=\"push button\" state=\"focusable\" default_action=\"Press\" @5,5");
    }
}
