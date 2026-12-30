//! What an MCP server editor's input becomes in the stored config: the name slug, the transport a URL or a command makes, the
//! per-server timeouts, and how a partial edit merges over the stored entry.

use std::path::Path;

use mixdog_mcp::mcp_error_codes::McpErrorCode;
use mixdog_mcp::mcp_server_input::HIDDEN_VALUE;
use mixdog_mcp::mcp_server_input::config_revision;
use mixdog_mcp::mcp_server_input::merge_mcp_server_config;
use mixdog_mcp::mcp_server_input::merged_server_input;
use mixdog_mcp::mcp_server_input::normalize_mcp_server_input;
use mixdog_mcp::mcp_server_input::refuse_cut_masks;
use mixdog_mcp::mcp_server_input::with_hidden_values;
use mixdog_mcp::mcp_server_input::with_stored_values;
use serde_json::Value;
use serde_json::json;

#[test]
fn a_partial_edit_keeps_the_stored_credentials_until_the_transport_itself_changes() {
    let existing = json!({"type": "http", "url": "https://x.example/", "headers": {"Authorization": "t"}, "note": "keep"});
    let patched = merged_server_input(&json!({"headers": {"X": "1"}}), &existing, "srv", true);
    assert_eq!(patched["headers"], json!({"Authorization": "t", "X": "1"}));
    assert_eq!((patched["url"].as_str(), patched["note"].as_str(), patched["name"].as_str()), (Some("https://x.example/"), Some("keep"), Some("srv")));
    let renamed = merged_server_input(&json!({"name": " New "}), &existing, "srv", true);
    assert_eq!(renamed["name"], "New");
    // A command on a server that was a URL one is a new transport: nothing of the old one is carried over.
    let switched = merged_server_input(&json!({"command": "run"}), &existing, "srv", true);
    assert_eq!(switched, json!({"command": "run", "name": "srv"}));
}

#[test]
fn an_editors_map_replaces_the_stored_one_and_a_map_it_leaves_out_stays() {
    let existing = json!({"type": "http", "url": "https://x.example/", "headers": {"Authorization": "t", "X": "0"}, "env_http_headers": {"K": "V"}});
    let saved = merged_server_input(&json!({"headers": {"X": "1"}, "env_http_headers": {}}), &existing, "srv", false);
    assert_eq!((&saved["headers"], &saved["env_http_headers"]), (&json!({"X": "1"}), &json!({})));
    let untouched = merged_server_input(&json!({"timeoutMs": 5}), &existing, "srv", false);
    assert_eq!((&untouched["headers"], &untouched["env_http_headers"]), (&existing["headers"], &existing["env_http_headers"]));
}

#[test]
fn a_hidden_value_sent_back_is_the_stored_one_and_one_typed_into_or_renamed_is_refused() {
    let stored = json!({"command": "run", "env": {"TOKEN": "secret", "MODE": "x"}, "accounts": [{"name": "a", "headers": {"H": "secret"}}]});
    let shown = with_hidden_values(&stored);
    assert_eq!(shown["env"], json!({"TOKEN": HIDDEN_VALUE, "MODE": HIDDEN_VALUE}));
    assert_eq!(shown["command"], "run");
    assert!(!shown.to_string().contains("secret"), "{shown}");

    let kept = with_stored_values(&json!({"env": {"TOKEN": HIDDEN_VALUE, "MODE": "y"}}), &stored).unwrap();
    assert_eq!(kept["env"], json!({"TOKEN": "secret", "MODE": "y"}));
    for input in [json!({"env": {"RENAMED": HIDDEN_VALUE}}), json!({"env": {"TOKEN": format!("{HIDDEN_VALUE}more")}})] {
        assert_eq!(with_stored_values(&input, &stored).unwrap_err().code, Some(McpErrorCode::HiddenValue));
    }
}

#[test]
fn what_is_left_of_a_mask_is_never_a_value() {
    let stored = json!({"command": "run", "env": {"TOKEN": "secret"}, "headers": {"Authorization": "secret"}});
    let dots = |count: usize| "\u{2022}".repeat(count);
    for map in ["env", "headers"] {
        for text in (1..=20).filter(|count| *count != 8).map(dots).chain([format!(" {} ", dots(7))]) {
            for name in ["TOKEN", "Authorization", "NEW"] {
                let input = json!({map: {name: text}});
                assert_eq!(with_stored_values(&input, &stored).unwrap_err().code, Some(McpErrorCode::HiddenValue), "{input}");
            }
        }
        // A phone was shown the mask, so any dot of it in a value is what is left of the mask.
        for text in [format!("{}new", dots(7)), format!("new{}", dots(1)), format!("{}new{}", dots(3), dots(4)), dots(7)] {
            assert_eq!(refuse_cut_masks(&json!({map: {"TOKEN": text}})).unwrap_err().code, Some(McpErrorCode::HiddenValue), "{text}");
        }
        assert!(refuse_cut_masks(&json!({map: {"TOKEN": HIDDEN_VALUE, "NEW": "typed"}})).is_ok());
    }
    let listed = json!({"env": {"LIST": "\u{2022} one"}});
    assert_eq!(with_stored_values(&listed, &stored).unwrap(), listed, "on this computer a dot beside text was typed");
}

/// Which config was edited is told by its revision, or else by where it connects: a stored credential goes nowhere else.
#[test]
fn a_mask_stands_for_the_stored_value_only_where_the_edited_config_connects() {
    let remote = json!({"type": "http", "url": "https://x.example/", "headers": {"A": "secret"}});
    let local = json!({"command": "run", "args": ["a", "b"], "cwd": "/work", "env": {"A": "secret"}});
    let refused = |input: Value, stored: &Value| with_stored_values(&input, stored).err().and_then(|error| error.code) == Some(McpErrorCode::HiddenValue);
    let masks = json!({"A": HIDDEN_VALUE});

    for same in [json!({"url": "https://x.example/", "headers": masks}), json!({"headers": masks})] {
        assert_eq!(with_stored_values(&same, &remote).unwrap()["headers"], json!({"A": "secret"}), "{same}");
    }
    let as_shown = json!({"command": "run", "args": ["a", "b"], "cwd": "/work", "env": masks});
    assert_eq!(with_stored_values(&as_shown, &local).unwrap()["env"], json!({"A": "secret"}));

    assert!(refused(json!({"url": "https://y.example/", "headers": masks}), &remote));
    assert!(refused(json!({"command": "run", "env": masks, "headers": masks}), &remote), "another transport");
    for (field, other) in [("command", json!("other")), ("args", json!(["a"])), ("args", json!("a c")), ("cwd", json!(""))] {
        let mut moved = as_shown.clone();
        moved[field] = other;
        assert!(refused(moved.clone(), &local), "{field}");
        moved["expectedRevision"] = json!(config_revision(&local));
        assert_eq!(with_stored_values(&moved, &local).unwrap()["env"], json!({"A": "secret"}), "{field}: the user moved the server they were shown");
    }
}

#[test]
fn a_revision_names_every_value_of_a_config_and_none_of_its_switches() {
    let config = json!({"url": "https://x.example/", "headers": {"A": "one"}, "accounts": [{"name": "a", "headers": {"B": "one"}}]});
    let of = |change: fn(&mut Value)| {
        let mut changed = config.clone();
        change(&mut changed);
        config_revision(&changed)
    };
    assert_eq!(of(|c| (c["enabled"], c["accounts"][0]["enabled"]) = (json!(false), json!(false))), config_revision(&config));
    let edits: [fn(&mut Value); 3] =
        [|c| c["url"] = json!("https://y.example/"), |c| c["headers"]["A"] = json!("two"), |c| c["accounts"][0]["headers"]["B"] = json!("two")];
    for change in edits {
        assert_ne!(of(change), config_revision(&config));
    }
}

#[test]
fn url_validation_failures_carry_typed_mcp_error_codes() {
    let run = |input: Value| normalize_mcp_server_input(&input, Path::new("/work"), Path::new("/home/user")).unwrap_err();
    assert_eq!(run(json!({"name": "s", "url": "https://u:p@example.com/mcp"})).code, Some(McpErrorCode::UrlCredentials));
    assert_eq!(run(json!({"name": "s", "url": "http://example.com/mcp"})).code, Some(McpErrorCode::InsecureUrl));
    assert_eq!(run(json!({"name": "s", "url": "ws://example.com/live"})).code, Some(McpErrorCode::InsecureWebSocketUrl));
    assert_eq!(run(json!({"name": "s", "url": "not a url"})).code, Some(McpErrorCode::InvalidUrl));
}
