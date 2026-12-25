//! Read-only window state: the texts a predicate waits on and whether the
//! window exposes any interactive element.

use super::{SECRET, source_or};
use crate::a11y::{PredicateObservation, observation_text};
use crate::host::{Host, Res};
use crate::obj;
use crate::platform::WindowInfo;
use crate::protocol::{Obj, Req};
use serde_json::{Value, json};

/// Get-WindowPredicates' reply for a window that exists. `read` is the
/// element read, absent when the caller asked for none; a read that returned
/// nothing proves no text absent, so it never counts as complete.
fn predicate_reply(info: WindowInfo, read: Option<(Vec<PredicateObservation>, bool)>) -> Obj {
    let mut reply = obj! {
        "text" => format!("window predicate state: {}", info.title),
        "window_id" => info.id(),
        "title" => info.title,
        "exists" => true,
    };
    let Some((observations, complete)) = read else {
        reply.insert("returned".into(), json!(0));
        reply.insert("elements".into(), json!([]));
        return reply;
    };
    let elements: Vec<Value> = observations
        .into_iter()
        .map(|seen| {
            json!({
                "role": seen.role,
                "name": seen.name,
                "value": seen.value,
                "enabled": seen.enabled,
            })
        })
        .collect();
    reply.insert("returned".into(), json!(elements.len()));
    reply.insert("text_complete".into(), json!(complete && !elements.is_empty()));
    reply.insert("elements".into(), json!(elements));
    reply
}

/// Probe-WindowAccessibility's reply: the tree that showed an interactive
/// element, where "" stands for the desktop's own.
fn probe_reply(source: Option<&'static str>, desktop: &'static str) -> Obj {
    match source {
        Some(source) => obj! {
            "interactive" => true,
            "source" => source_or(source, desktop),
        },
        None => obj! { "interactive" => false },
    }
}

/// Replaces each text of the observations that is one of `texts`, or a line of one, in a control of its role: a predicate read tells no
/// control from another one of its role with the same text, so both are hidden.
fn hide_texts(observations: &mut [PredicateObservation], texts: &[(String, String)]) {
    for seen in observations {
        let hidden = |shown: &str| {
            let reads = |text: &str| observation_text(text, 200) == shown;
            !shown.is_empty() && texts.iter().any(|(role, text)| *role == seen.role && (reads(text) || text.lines().any(reads)))
        };
        let (name, value) = (hidden(&seen.name), hidden(&seen.value));
        if name {
            seen.name = SECRET.into();
        }
        if value {
            seen.value = SECRET.into();
        }
    }
}

impl Host {
    /// Read-only predicate state. It leaves refs and generation untouched so
    /// waiting for a condition never invalidates what the caller holds.
    pub(in crate::host) fn window_predicates(&self, req: &Req) -> Res<Obj> {
        let info = match self.resolve_window(req) {
            Ok(info) => info,
            Err(error)
                if error.starts_with("window_id is stale or invalid:")
                    || error.starts_with("foreground window not found")
                    || error.starts_with("window not found:") =>
            {
                return Ok(obj! {
                    "text" => "window predicate state: absent",
                    "window_id" => req.str("window_id"),
                    "title" => "",
                    "exists" => false,
                    "returned" => 0,
                    "elements" => Vec::<Value>::new(),
                });
            }
            Err(error) => return Err(error),
        };
        let no_page = self.desktop.browser_frame(info.handle) == Some(false);
        let mut reply = if req.bool_false("include_elements") {
            predicate_reply(info, None)
        } else {
            // Refused before the maximum is read, as Get-WindowPredicates does.
            self.assert_accessible_integrity(info.handle)?;
            let max = req.int("max_elements").unwrap_or(400);
            if !(1..=1000).contains(&max) {
                return Err("max_elements must be 1..1000".into());
            }
            let a11y = self.accessibility()?;
            let texts = self.secret_texts(req, &info, a11y)?;
            let (mut observations, complete) = a11y.predicate_read(&info, max as usize)?;
            hide_texts(&mut observations, &texts);
            predicate_reply(info, Some((observations, complete)))
        };
        if no_page {
            reply.insert("browser_frame".into(), json!(false));
        }
        Ok(reply)
    }

    pub(in crate::host) fn accessibility_probe(&self, req: &Req) -> Res<Obj> {
        let info = self.resolve_window(req)?;
        let source = self.accessibility()?.probe(&info)?;
        let mut reply = probe_reply(source, self.desktop.element_source());
        self.note_content_parked(info.handle, &mut reply);
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::a11y::PredicateRead;

    fn window() -> WindowInfo {
        WindowInfo { handle: 0x2a, title: "Notes".into(), ..WindowInfo::default() }
    }

    fn reply(max: usize, texts: &[(&str, &str)], complete: bool) -> Obj {
        let mut read = PredicateRead::new(max);
        for (name, value) in texts {
            if read.full() {
                break;
            }
            read.add("Text", name, value, true);
        }
        predicate_reply(window(), Some((read.observations, read.complete && complete)))
    }

    #[test]
    fn a_whole_read_is_complete_and_lists_each_observation() {
        let reply = reply(5, &[("Saved", ""), ("", "draft")], true);
        let keys: Vec<&str> = reply.keys().map(String::as_str).collect();
        assert_eq!(keys, ["text", "window_id", "title", "exists", "returned", "text_complete", "elements"]);
        assert_eq!(reply["text"], "window predicate state: Notes");
        assert_eq!(reply["window_id"], window().id());
        assert_eq!(reply["title"], "Notes");
        assert_eq!(reply["exists"], true);
        assert_eq!(reply["returned"], 2);
        assert_eq!(reply["text_complete"], true);
        assert_eq!(reply["elements"][1], json!({ "role": "Text", "name": "", "value": "draft", "enabled": true }));
    }

    #[test]
    fn a_read_that_returned_nothing_is_never_complete() {
        let reply = reply(5, &[], true);
        assert_eq!(reply["returned"], 0);
        assert_eq!(reply["text_complete"], false);
    }

    #[test]
    fn an_overlong_name_a_reached_maximum_or_an_incomplete_source_is_incomplete() {
        let long = "x".repeat(201);
        assert_eq!(reply(5, &[(&long, "")], true)["text_complete"], false);
        let cut = reply(1, &[("a", ""), ("b", "")], true);
        assert_eq!(cut["returned"], 1);
        assert_eq!(cut["text_complete"], false);
        // What the MSAA walk reports when it was cut or failed.
        assert_eq!(reply(5, &[("a", "")], false)["text_complete"], false);
    }

    #[test]
    fn a_reply_without_an_element_read_carries_no_completeness() {
        let reply = predicate_reply(window(), None);
        let keys: Vec<&str> = reply.keys().map(String::as_str).collect();
        assert_eq!(keys, ["text", "window_id", "title", "exists", "returned", "elements"]);
        assert_eq!(reply["returned"], 0);
        assert_eq!(reply["elements"], json!([]));
    }

    /// A predicate read names no control, so the field a secret went into is told by its role and its text, cut as the read cuts it.
    #[test]
    fn a_predicate_read_does_not_show_the_value_of_a_secret_field() {
        use crate::host::semantic::tests::{host, named, part_node};
        let valued = |name, identity, value: &str| {
            let mut field = part_node(named("Edit", name, identity));
            field.value = value.into();
            field
        };
        let (host, _) = host(vec![valued("Code", "a", &"made \"up\"\n4821 ".repeat(20)), valued("Note", "b", "plain")]);
        let read = |fields: Value| host.window_predicates(&Req(json!({ "secret_fields": fields }))).expect("a read")["elements"].clone();
        assert!(read(json!([])).to_string().contains("4821"));
        let hidden = read(json!(["hwnd:0x1|a"]));
        assert_eq!([&hidden[0]["value"], &hidden[1]["value"]], [SECRET, "plain"]);
        assert!(!hidden.to_string().contains("4821"), "{hidden}");
    }

    /// A field without a value pattern is read by its visible lines, each a text of its role, and a page draws a field's text as one
    /// more element: those are hidden too, and the same words in a control of another role are not.
    #[test]
    fn the_lines_and_names_that_show_a_secret_are_hidden() {
        let seen = |role: &str, name: &str, value: &str| PredicateObservation { role: role.into(), name: name.into(), value: value.into(), enabled: true };
        let mut read =
            [seen("Document", "made up", ""), seen("Document", "48", ""), seen("Document", "Code", ""), seen("Text", "4821", ""), seen("Button", "4821", "")];
        hide_texts(&mut read, &[("Document".into(), "made up\n48".into()), ("Text".into(), "4821".into())]);
        let names: Vec<&str> = read.iter().map(|seen| seen.name.as_str()).collect();
        assert_eq!(names, [SECRET, SECRET, "Code", SECRET, "4821"]);
    }

    /// A text surface is read by its lines: a long text's first ones, which its value no longer has, and the ones a wrapped text breaks
    /// into are the field's as well.
    #[test]
    fn every_line_of_a_secret_text_surface_is_hidden() {
        use crate::host::semantic::tests::{Part, host, named, part_node};
        let mut field = part_node(Part { lines: &["the first line", "made up", "48 21"], ..named("Document", "Code", "a") });
        field.extra.text_surface = true;
        field.value = "\u{2026}up\n48 21".into();
        let (host, _) = host(vec![field]);
        let info = host.resolve_window(&Req(json!({ "window_id": "hwnd:0x1" }))).expect("the window");
        let texts = host.secret_texts(&Req(json!({ "secret_fields": ["hwnd:0x1|a"] })), &info, host.accessibility().expect("a tree")).expect("a read");
        let line = |name: &str| PredicateObservation { role: "Document".into(), name: name.into(), value: String::new(), enabled: true };
        let mut read = ["the first line", "made up", "48 21", "Code"].map(line);
        hide_texts(&mut read, &texts);
        assert_eq!(read.map(|seen| seen.name), [SECRET, SECRET, SECRET, "Code"]);
    }

    #[test]
    fn the_probe_reports_the_tree_that_answered() {
        assert_eq!(Value::Object(probe_reply(Some("uia"), "uia")), json!({ "interactive": true, "source": "uia" }));
        assert_eq!(probe_reply(Some("msaa"), "uia")["source"], "msaa");
        assert_eq!(probe_reply(Some(""), "atspi")["source"], "atspi");
        assert_eq!(Value::Object(probe_reply(None, "uia")), json!({ "interactive": false }));
    }
}
