use std::sync::Arc;
use std::sync::OnceLock;

use mixdog_core_api::mock::MockStatePublisher;
use serde_json::json;

use super::*;
use crate::config::ConfigLanes;

fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| tokio::runtime::Runtime::new().unwrap()).block_on(future)
}

fn open(dir: &tempfile::TempDir, initial: Value) -> Config {
    let path = dir.path().join("mixdog-config.json");
    std::fs::write(&path, serde_json::to_vec_pretty(&initial).unwrap()).unwrap();
    let tokens = mixdog_rt::testing::tokens();
    let lanes = ConfigLanes { read: tokens.interactive_io, write: tokens.durability_io };
    block_on(Config::open(path, Arc::new(MockStatePublisher::default()), lanes)).unwrap().0
}

fn doc(value: Value) -> Doc {
    value.as_object().unwrap().clone()
}

/// `json!` objects merged in order: one literal this large exceeds the macro's recursion limit.
fn merged(parts: impl IntoIterator<Item = Value>) -> Value {
    let mut map = serde_json::Map::new();
    for part in parts {
        map.extend(part.as_object().unwrap().clone());
    }
    Value::Object(map)
}

/// A config stuffed with everything a bundle must never carry, beside the settings it may.
fn stuffed() -> Value {
    let secrets = json!({
        "defaultsVersion": 3,
        "providers": { "openai": { "apiKey": "sk-CANARY-provider", "baseURL": "https://CANARY.example" } },
        "mcpServers": { "files": { "env": { "TOKEN": "mcp-CANARY-env" } } },
        "networkProxy": { "url": "http://user:proxy-CANARY-pass@proxy.example" },
        "channels": { "discord": { "token": "channel-CANARY-token" } },
        "voice": { "apiKey": "voice-CANARY-key" },
        "memory": { "user": { "name": "memory-CANARY" } },
        "remote": { "enabled": true, "token": "remote-CANARY-token" },
        "notifications": { "migratedAt": 5, "devices": { "phone1": { "pairKey": "pair-CANARY-key", "scope": "all" } } },
        "toolPolicy": { "shell": "allow-CANARY" },
        "terminal": { "profiles": [{ "path": "C:\\Users\\Hasu\\terminal-CANARY.exe" }] }
    });
    let desktop = json!({
        "desktop": {
            "keepAwake": false,
            "notificationVolume": 50,
            "computerControl": true,
            "browserControl": true,
            "browserCookieAutoImport": { "enabled": true, "profileId": "cookie-CANARY-profile" },
            "workspaceRoot": "C:\\Users\\Hasu\\path-CANARY",
            "sessionAutoDeleteCheckpoints": false,
            "activityRailPins": { "pins": ["sessions", "search"], "revision": 4 },
            "editor": { "markdownDefaultView": "source" }
        },
        "ui": { "theme": "nord", "token": "ui-CANARY-token" },
        "outputStyle": "minimal",
        "quotaAutoResume": false
    });
    let routes = json!({
        "default": "sonnet-high",
        "presets": [{
            "id": "mine", "name": "mine", "type": "agent", "provider": "anthropic", "model": "claude-x", "effort": "high",
            "apiKey": "preset-CANARY-key", "account": "acct-CANARY", "tools": "full",
            "fallbacks": [{ "provider": "openai", "model": "gpt-x", "baseURL": "https://fallback-CANARY.example" }]
        }],
        "agents": { "worker": {
            "provider": "openai", "model": "gpt-x", "effort": "low", "apiKey": "agent-CANARY-key", "baseURL": "https://agent-CANARY.example",
            "modelParameters": { "temperature": 0.2, "max_output_tokens": 100, "api_key": "param-CANARY-key", "authToken": "param-CANARY-token", "bearer_token": "param-CANARY-bearer" },
            "fallbacks": [{ "provider": "anthropic", "model": "fb", "account": "fallback-CANARY-account" }]
        } }
    });
    let side_routes = json!({
        "maintenance": { "title": { "provider": "openai", "model": "mini", "fast": true, "token": "maint-CANARY-token" } },
        "webSearchRoute": { "provider": "openai", "model": "gpt-search", "apiKey": "web-CANARY-key" },
        "modelSettings": { "openai/gpt-x": { "favorite": true, "effort": "low", "secret": "model-CANARY-secret" } },
        "autoEffortBase": "medium",
        "disabledAgents": ["agent-a"]
    });
    let settings = json!({
        "workflow": { "active": "my-flow" },
        "orchestrationMode": "swarm",
        "profile": { "title": "Hasu", "language": "ko", "experienceLevel": "expert" },
        "autoClear": { "enabled": false, "idleMs": 3_600_000, "minContextPercent": 20 },
        "compaction": { "auto": false, "summaryMode": "smart", "unlisted": "compaction-CANARY" },
        "recap": { "enabled": false },
        "lineEdit": { "enabled": false },
        "heartbeat": true,
        "heartbeatIntervalMinutes": 30
    });
    let local = json!({
        "shell": { "command": "C:\\Program Files\\PowerShell\\pwsh.exe" },
        "developer": { "allowAllActions": true },
        "worktree": { "root": "C:\\worktrees-CANARY" },
        "networkProxy": { "password": "agent-proxy-CANARY" },
        "mcpServers": { "x": { "env": { "K": "agent-mcp-CANARY" } } }
    });
    merged([secrets, desktop, json!({ "agent": merged([routes, side_routes, settings, local]) })])
}

fn exported(doc: &Doc) -> Value {
    Value::Object(export_sections(doc))
}

/// `section` without the settings it says are unset.
fn named(section: &Value) -> Value {
    Value::Object(section.as_object().unwrap().iter().filter(|(_, value)| !value.is_null()).map(|(key, value)| (key.clone(), value.clone())).collect())
}

#[test]
fn an_export_carries_only_the_allowlist_and_leaks_nothing() {
    let doc = doc(stuffed());
    let text = serde_json::to_string(&exported(&doc)).unwrap();
    assert!(!text.contains("CANARY"), "{text}");
    assert!(!text.contains("pwsh") && !text.contains("C:\\"), "no path: {text}");
    let export = exported(&doc);
    assert_eq!(
        export["routes"]["agent"]["agents"]["worker"],
        json!({
            "provider": "openai", "model": "gpt-x", "effort": "low",
            "modelParameters": { "temperature": 0.2, "max_output_tokens": 100 },
            "fallbacks": [{ "provider": "anthropic", "model": "fb" }]
        })
    );
    assert_eq!(export["routes"]["agent"]["presets"][0]["fallbacks"][0], json!({ "provider": "openai", "model": "gpt-x" }));
    assert_eq!(export["routes"]["agent"]["default"], "sonnet-high");
    assert_eq!(export["workflow"], json!({ "agent": { "workflow": { "active": "my-flow" }, "orchestrationMode": "swarm" } }));
    assert_eq!(export["style"]["outputStyle"], "minimal");
    assert_eq!(export["style"]["ui"], json!({ "theme": "nord" }));
    assert_eq!(export["general"]["desktop"]["activityRailPins"], json!(["sessions", "search"]));
    assert_eq!(export["general"]["desktop"]["keepAwake"], false);
    for denied in [
        &export["general"]["desktop"]["computerControl"],
        &export["general"]["desktop"]["browserCookieAutoImport"],
        &export["general"]["desktop"]["sessionAutoDeleteCheckpoints"],
        &export["general"]["notifications"],
        &export["general"]["remote"],
        &export["general"]["agent"]["shell"],
        &export["general"]["agent"]["developer"],
        &export["general"]["agent"]["worktree"],
    ] {
        assert!(denied.is_null(), "{denied}");
    }
    assert_eq!(named(&export["general"]["agent"]["compaction"]), json!({ "auto": false, "idlePrecompute": false, "summaryMode": "smart" }));
}

#[test]
fn a_bundle_carrying_what_is_denied_is_invalid_in_that_section() {
    let local = Doc::new();
    let invalid = |id: &str, section: Value| {
        let plan = plan_section(id, &local, Some(&section), false, None);
        assert_eq!(plan.status, Status::Invalid, "{id}: {section}");
        assert!(plan.writes.is_empty() && plan.changes.is_empty());
        plan.reason.unwrap()
    };
    assert!(invalid("general", json!({ "agent": { "providers": { "openai": { "apiKey": "sk-x" } } } })).contains("agent.providers"));
    assert!(invalid("general", json!({ "providers": { "openai": { "apiKey": "sk-x" } } })).contains("providers"));
    assert!(invalid("general", json!({ "desktop": { "computerControl": true } })).contains("desktop.computerControl"));
    assert!(invalid("general", json!({ "desktop": { "browserCookieAutoImport": { "enabled": true, "profileId": "Default" } } })).contains("browserCookieAutoImport"));
    assert!(invalid("general", json!({ "remote": { "enabled": true } })).contains("remote"));
    assert!(invalid("general", json!({ "notifications": { "devices": { "p": {} } } })).contains("notifications"));
    assert!(invalid("general", json!({ "agent": { "shell": { "command": "pwsh" } } })).contains("agent.shell"));
    assert!(invalid("general", json!({ "agent": { "developer": { "allowAllActions": true } } })).contains("agent.developer"));
    assert!(invalid("general", json!({ "agent": { "mcpServers": {} } })).contains("agent.mcpServers"));
    assert!(invalid("general", json!({ "agent": { "networkProxy": {} } })).contains("agent.networkProxy"));
    assert!(invalid("routes", json!({ "agent": { "agents": { "w": { "provider": "p", "model": "m", "apiKey": "sk-x" } } } })).contains("apiKey"));
    assert!(invalid("routes", json!({ "agent": { "agents": { "w": { "provider": "p", "model": "m", "baseURL": "https://x" } } } })).contains("baseURL"));
    assert!(invalid("routes", json!({ "agent": { "default": "C:\\Users\\x" } })).contains("agent.default"));
    assert!(invalid("routes", json!({ "agent": { "default": "/home/x/key" } })).contains("agent.default"));
    assert!(invalid("style", json!({ "agent": { "profile": { "title": "t", "token": "x" } } })).contains("token"));
    assert!(invalid("style", json!({ "ui": { "theme": "nord", "token": "x" } })).contains("ui.token"));
    assert!(invalid("workflow", json!({ "agent": { "workflow": { "active": "a", "path": "x" } } })).contains("path"));
    assert!(invalid("general", json!({ "desktop": { "notificationVolume": 9_999 } })).contains("desktop.notificationVolume"));
    assert!(invalid("routes", json!({ "agent": { "agents": { "w": { "provider": "p", "model": "m", "modelParameters": { "apiKey": "x" } } } } })).contains("apiKey"));
    assert!(invalid("general", json!("not an object")).contains("object"));
}

#[test]
fn the_compaction_bounds_hold_on_import() {
    let local = Doc::new();
    let status = |compaction: Value| plan_section("general", &local, Some(&json!({ "agent": { "compaction": compaction } })), false, None);
    for refused in [json!({ "timeoutMs": 0 }), json!({ "timeoutMs": 3_600_001 }), json!({ "summaryMode": "fast" }), json!({ "summaryMode": 1 })] {
        let plan = status(refused.clone());
        assert_eq!(plan.status, Status::Invalid, "{refused}");
        assert!(plan.writes.is_empty() && plan.changes.is_empty());
    }
    for accepted in [
        json!({ "timeoutMs": 1 }),
        json!({ "timeoutMs": 3_600_000 }),
        json!({ "summaryMode": "smart" }),
        json!({ "summaryMode": "maintainer" }),
        json!({ "summaryMode": "self" }),
    ] {
        let plan = status(accepted.clone());
        assert_ne!(plan.status, Status::Invalid, "{accepted}: {:?}", plan.reason);
    }
}

#[test]
fn a_custom_summary_mode_travels_with_its_route() {
    let route = json!({ "provider": "openai", "model": "gpt-x", "effort": "low" });
    let held = doc(json!({ "agent": { "compaction": { "summaryMode": "custom", "summaryRoute": merged([route.clone(), json!({ "apiKey": "route-CANARY" })]) } } }));
    let export = exported(&held);
    assert_eq!(named(&export["general"]["agent"]["compaction"]), json!({ "auto": true, "idlePrecompute": false, "summaryMode": "custom", "summaryRoute": route }));

    let local = Doc::new();
    let plan = |compaction: Value| plan_section("general", &local, Some(&json!({ "agent": { "compaction": compaction } })), false, None);
    let accepted = plan(json!({ "summaryMode": "custom", "summaryRoute": { "provider": "openai", "model": "gpt-x" } }));
    assert_eq!(accepted.status, Status::Change, "{:?}", accepted.reason);
    assert_eq!(accepted.writes.len(), 2);
    for refused in [
        json!({ "summaryMode": "custom" }),
        json!({ "summaryMode": "custom", "summaryRoute": { "provider": "openai" } }),
        json!({ "summaryRoute": { "provider": "", "model": "gpt-x" } }),
        json!({ "summaryRoute": { "provider": "openai", "model": "gpt-x", "apiKey": "x" } }),
    ] {
        let plan = plan(refused.clone());
        assert_eq!(plan.status, Status::Invalid, "{refused}");
    }
    // A route held here already serves a custom mode the bundle brings alone.
    let with_route = plan_section("general", &held, Some(&json!({ "agent": { "compaction": { "summaryMode": "custom" } } })), false, None);
    assert_ne!(with_route.status, Status::Invalid, "{:?}", with_route.reason);

    // If a concurrent edit swaps the stored route between preview and apply when route was unchanged, apply must conflict.
    let dir = tempfile::tempdir().unwrap();
    let cfg = open(&dir, json!({ "agent": { "compaction": { "summaryMode": "self", "summaryRoute": route } } }));
    let plan = plan_section("general", &cfg.full(), Some(&json!({ "agent": { "compaction": { "summaryMode": "custom", "summaryRoute": route } } })), false, None);
    assert_eq!(plan.status, Status::Change);
    assert_eq!(plan.writes.len(), 1);
    let other_route = json!({ "provider": "anthropic", "model": "claude-y" });
    let swap = plan_section("general", &cfg.full(), Some(&json!({ "agent": { "compaction": { "summaryRoute": other_route } } })), false, None);
    block_on(cfg.apply_bundle(vec![swap])).unwrap();
    let (section, err) = block_on(cfg.apply_bundle_section(vec![plan])).unwrap_err();
    assert_eq!(section, Some("general"));
    assert!(matches!(&err, ConfigError::Rejected(CoreError::DomainError { code: Some(code), .. }) if code.to_string() == "INSTRUCTION_FILE_CONFLICT"), "{err}");
    assert_eq!(cfg.get("agent.compaction.summaryMode"), Some(json!("self")));
    assert_eq!(cfg.get("agent.compaction.summaryRoute"), Some(other_route));
}

#[test]
fn an_import_makes_the_allowed_settings_equal_and_touches_nothing_else() {
    let from = tempfile::tempdir().unwrap();
    let source = open(&from, stuffed());
    let to = tempfile::tempdir().unwrap();
    let target = open(
        &to,
        json!({
            "defaultsVersion": 3,
            "providers": { "anthropic": { "apiKey": "keep-me" } },
            "desktop": { "notificationVolume": 300, "computerControl": true },
            "agent": { "default": "other", "lineEdit": { "enabled": true }, "heartbeat": false }
        }),
    );
    let bundle = exported(&source.full());
    let plans: Vec<SectionPlan> = CONFIG_SECTIONS
        .iter()
        .map(|id| {
            let plan = plan_section(id, &target.full(), Some(&bundle[*id]), false, Some(defaults_version()));
            assert_eq!(plan.status, Status::Change, "{id}: {:?}", plan.reason);
            plan
        })
        .collect();
    block_on(target.apply_bundle(plans)).unwrap();
    assert_eq!(exported(&target.full()), bundle, "the restored settings equal the exported ones");
    assert_eq!(target.get("providers.anthropic.apiKey"), Some(json!("keep-me")), "credentials stay");
    assert_eq!(target.get("desktop.computerControl"), Some(json!(true)), "capability switches stay");
    assert_eq!(target.get("desktop.keepAwake"), Some(json!(false)));
    assert_eq!(target.get("quotaAutoResume"), Some(json!(false)));
    for id in CONFIG_SECTIONS {
        let again = plan_section(id, &target.full(), Some(&bundle[id]), false, None);
        assert_eq!(again.status, Status::Same, "{id} converges");
    }
}

#[test]
fn the_statuses_of_a_preview() {
    let local = doc(json!({ "agent": { "default": "a" }, "ui": { "theme": "nord" } }));
    let routes = json!({ "agent": { "default": "a" } });
    assert_eq!(plan_section("routes", &local, Some(&routes), false, None).status, Status::Same);
    let changed = json!({ "agent": { "default": "b" } });
    let plan = plan_section("routes", &local, Some(&changed), false, None);
    assert_eq!(plan.status, Status::Change);
    assert_eq!(plan.changes, [Change { key: "agent.default".into(), before: Some(json!("a")), after: Some(json!("b")) }]);
    assert_eq!(plan_section("style", &local, None, false, None).status, Status::Absent);
    assert_eq!(plan_section("style", &local, Some(&Value::Null), false, None).status, Status::Absent);
    assert_eq!(plan_section("routes", &local, Some(&changed), false, Some(defaults_version() + 1)).status, Status::Invalid);
    assert_eq!(plan_section("style", &local, Some(&json!({ "ui": { "theme": "dracula" } })), false, Some(defaults_version() + 1)).status, Status::Change);
}

#[test]
fn a_phone_imports_only_what_its_own_setters_change() {
    let local = doc(json!({ "desktop": { "keepAwake": true }, "agent": { "lineEdit": { "enabled": true } } }));
    for id in ["routes", "workflow"] {
        let plan = plan_section(id, &local, Some(&json!({})), true, None);
        assert_eq!((plan.status, plan.reason.as_deref()), (Status::Refused, Some("desktopOnly")), "{id}");
    }
    let section = json!({ "desktop": { "keepAwake": false, "notificationVolume": 10 }, "agent": { "lineEdit": { "enabled": false }, "heartbeat": true } });
    let plan = plan_section("general", &local, Some(&section), true, None);
    assert_eq!(plan.status, Status::Change);
    let keys: Vec<&str> = plan.changes.iter().map(|change| change.key.as_str()).collect();
    assert_eq!(keys, ["agent.heartbeat", "desktop.keepAwake"]);
    assert!(plan.blocked);
    assert_eq!(plan.warnings.len(), 2, "{:?}", plan.warnings);
    assert!(plan.warnings.iter().all(|warning| warning.contains("desktopOnly")));
    let desk_only = json!({ "desktop": { "notificationVolume": 10 } });
    let blocked = plan_section("general", &local, Some(&desk_only), true, None);
    assert_eq!((blocked.status, blocked.blocked, blocked.writes.len()), (Status::Same, true, 0));
    let style = json!({ "outputStyle": "minimal", "ui": { "theme": "nord" }, "agent": { "profile": { "title": "x", "language": "ko", "experienceLevel": "expert" } } });
    let plan = plan_section("style", &local, Some(&style), true, None);
    let keys: Vec<&str> = plan.changes.iter().map(|change| change.key.as_str()).collect();
    assert_eq!(keys, ["agent.profile", "ui.theme"]);
    assert!(plan.blocked, "the output style stays with the desktop");
}

#[test]
fn an_import_keeps_the_local_only_fields_of_the_routes_and_presets_it_replaces() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(
        &dir,
        json!({
            "defaultsVersion": 3,
            "agent": {
                "agents": {
                    "worker": { "provider": "openai", "model": "old", "effort": "low", "account": "acct-local", "note": "mine" },
                    "keeper": { "provider": "openai", "model": "old", "effort": "low", "account": "acct-keep", "note": "n" },
                    "gone": { "provider": "openai", "model": "x", "account": "acct-gone" }
                },
                "presets": [
                    { "id": "mine", "name": "mine", "type": "agent", "provider": "openai", "model": "old", "effort": "high", "account": "acct-preset", "tools": "full" },
                    { "id": "same", "name": "same", "type": "agent", "provider": "openai", "model": "m", "account": "acct-same", "tools": "full" },
                    { "id": "other", "name": "other", "type": "agent", "provider": "openai", "model": "m", "account": "acct-other" }
                ]
            }
        }),
    );
    let bundle = json!({ "agent": {
        "agents": {
            "worker": { "provider": "anthropic", "model": "new" },
            "keeper": { "provider": "openai", "model": "new" },
            "fresh": { "provider": "openai", "model": "f", "effort": "low" }
        },
        "presets": [
            { "id": "mine", "name": "mine", "type": "agent", "provider": "anthropic", "model": "new" },
            { "id": "same", "name": "same", "type": "agent", "provider": "openai", "model": "m2" },
            { "id": "added", "name": "added", "type": "agent", "provider": "openai", "model": "a" }
        ]
    } });
    let plan = plan_section("routes", &config.full(), Some(&bundle), false, None);
    assert_eq!(plan.status, Status::Change, "{:?}", plan.reason);
    let shown = serde_json::to_string(&plan.changes.iter().map(|change| (&change.key, &change.before, &change.after)).collect::<Vec<_>>()).unwrap();
    assert!(!shown.contains("acct-") && !shown.contains("note"), "the preview shows allowlisted fields only: {shown}");
    block_on(config.apply_bundle(vec![plan])).unwrap();

    let agents = config.get("agent.agents").unwrap();
    assert_eq!(agents["worker"], json!({ "provider": "anthropic", "model": "new" }), "a changed provider drops the old provider's pin and extras");
    assert_eq!(agents["keeper"], json!({ "provider": "openai", "model": "new", "account": "acct-keep", "note": "n" }));
    assert_eq!(agents["fresh"], json!({ "provider": "openai", "model": "f", "effort": "low" }), "a new route holds the allowlisted fields only");
    assert_eq!(agents["gone"]["account"], "acct-gone", "a route the bundle does not name stays");
    let presets = config.get("agent.presets").unwrap();
    assert_eq!(presets[0], json!({ "id": "mine", "name": "mine", "type": "agent", "provider": "anthropic", "model": "new" }));
    assert_eq!(presets[1], json!({ "id": "same", "name": "same", "type": "agent", "provider": "openai", "model": "m2", "account": "acct-same" }));
    assert_eq!(presets[2], json!({ "id": "added", "name": "added", "type": "agent", "provider": "openai", "model": "a" }));
    assert_eq!(presets[3]["account"], "acct-other");
    assert_eq!(plan_section("routes", &config.full(), Some(&bundle), false, None).status, Status::Same);
}

#[test]
fn an_imported_route_carrying_an_account_is_refused() {
    let local = Doc::new();
    let route = json!({ "agent": { "agents": { "worker": { "provider": "openai", "model": "m", "account": "acct-x" } } } });
    let plan = plan_section("routes", &local, Some(&route), false, None);
    assert_eq!(plan.status, Status::Invalid);
    assert!(plan.reason.unwrap().contains("account"));
    let preset = json!({ "agent": { "presets": [{ "id": "p", "name": "p", "provider": "openai", "model": "m", "account": "acct-x" }] } });
    assert_eq!(plan_section("routes", &local, Some(&preset), false, None).status, Status::Invalid);
}

#[test]
fn the_maintenance_and_web_search_routes_keep_their_local_only_fields() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(
        &dir,
        json!({
            "defaultsVersion": 3,
            "agent": {
                "maintenance": { "title": { "provider": "openai", "model": "mini", "account": "acct-m", "modelParameters": { "temperature": 1 }, "contextTokens": 5000 } },
                "webSearchRoute": { "provider": "openai", "model": "s", "account": "acct-w", "contextTokens": 7 },
                "modelSettings": { "openai/gpt-x": { "favorite": true, "account": "acct-ms" } }
            }
        }),
    );
    let bundle = json!({ "agent": {
        "maintenance": { "title": { "provider": "openai", "model": "mid" } },
        "webSearchRoute": { "provider": "openai", "model": "s2" },
        "modelSettings": { "openai/gpt-x": { "favorite": false } }
    } });
    let plan = plan_section("routes", &config.full(), Some(&bundle), false, None);
    assert_eq!(plan.status, Status::Change, "{:?}", plan.reason);
    let shown = serde_json::to_string(&plan.changes.iter().map(|change| (&change.key, &change.before, &change.after)).collect::<Vec<_>>()).unwrap();
    assert!(!shown.contains("acct-") && !shown.contains("contextTokens"), "{shown}");
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(
        config.get("agent.maintenance.title").unwrap(),
        json!({ "provider": "openai", "model": "mid", "account": "acct-m", "modelParameters": { "temperature": 1 }, "contextTokens": 5000 })
    );
    assert_eq!(config.get("agent.webSearchRoute").unwrap(), json!({ "provider": "openai", "model": "s2", "account": "acct-w", "contextTokens": 7 }));
    assert_eq!(config.get("agent.modelSettings").unwrap(), json!({ "openai/gpt-x": { "favorite": false, "account": "acct-ms" } }));
}

#[test]
fn a_route_that_changes_provider_drops_the_local_account_and_extras() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(
        &dir,
        json!({ "defaultsVersion": 3, "agent": { "webSearchRoute": { "provider": "openai", "model": "s", "account": "acct-w", "contextTokens": 7 } } }),
    );
    let bundle = json!({ "agent": { "webSearchRoute": { "provider": "anthropic", "model": "s2" } } });
    let plan = plan_section("routes", &config.full(), Some(&bundle), false, None);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("agent.webSearchRoute").unwrap(), json!({ "provider": "anthropic", "model": "s2" }));
}

#[test]
fn the_fallbacks_fast_and_parameters_of_a_route_are_compared() {
    let local = doc(json!({ "agent": { "agents": { "w": {
        "provider": "openai", "model": "m", "fast": true, "effortAuto": true, "modelParameters": { "temperature": 0.5 },
        "fallbacks": [{ "provider": "anthropic", "model": "a", "account": "acct-f" }]
    } } } }));
    let same = exported(&local);
    assert_eq!(
        same["routes"]["agent"]["agents"]["w"],
        json!({ "provider": "openai", "model": "m", "fast": true, "effortAuto": true, "modelParameters": { "temperature": 0.5 }, "fallbacks": [{ "provider": "anthropic", "model": "a" }] })
    );
    assert_eq!(plan_section("routes", &local, Some(&same["routes"]), false, None).status, Status::Same);
    for (key, value) in [("fast", json!(false)), ("effortAuto", json!(false)), ("modelParameters", json!({ "temperature": 0.9 })), ("fallbacks", json!([{ "provider": "anthropic", "model": "b" }]))] {
        let mut other = same["routes"].clone();
        other["agent"]["agents"]["w"][key] = value;
        let plan = plan_section("routes", &local, Some(&other), false, None);
        assert_eq!(plan.status, Status::Change, "{key}");
    }
}

#[test]
fn an_absent_key_is_left_alone_and_an_export_names_the_value_in_force() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, json!({ "defaultsVersion": 3, "desktop": { "keepAwake": false, "notificationVolume": 20, "sessionAutoDeleteDays": 0 }, "quotaAutoResume": false }));
    let general = exported(&config.full())["general"].clone();
    assert_eq!(general["desktop"]["sessionAutoDeleteDays"], 0);
    assert_eq!(general["desktop"]["sessionAutoArchiveDays"], schema::SESSION_AUTO_ARCHIVE_DAYS_DEFAULT, "a default is exported as the value in force");
    assert_eq!(general["quotaAutoResume"], false);

    let fresh = Doc::new();
    let export = exported(&fresh);
    assert_eq!(export["general"]["desktop"]["sessionAutoDeleteDays"], schema::SESSION_AUTO_DELETE_DAYS_DEFAULT);
    assert_eq!(export["general"]["desktop"]["keepAwake"], true);
    assert_eq!(export["general"]["agent"]["recap"]["enabled"], true);
    assert!(export["style"]["ui"]["theme"].is_string());

    let bundle = json!({ "desktop": { "notificationVolume": 30 } });
    let plan = plan_section("general", &config.full(), Some(&bundle), false, None);
    assert_eq!(plan.changes, [Change { key: "desktop.notificationVolume".into(), before: Some(json!(20)), after: Some(json!(30)) }]);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("desktop.keepAwake"), Some(json!(false)));
    assert_eq!(config.get("quotaAutoResume"), Some(json!(false)));
    assert_eq!(config.get("desktop.sessionAutoDeleteDays"), Some(json!(0)), "no import turns on a deletion the target had off");

    let before_default = plan_section("general", &fresh, Some(&json!({ "desktop": { "keepAwake": false } })), false, None);
    assert_eq!(before_default.changes, [Change { key: "desktop.keepAwake".into(), before: Some(json!(true)), after: Some(json!(false)) }]);
}

#[test]
fn an_edit_made_after_the_preview_is_a_conflict_not_an_overwrite() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, json!({ "defaultsVersion": 3, "desktop": { "notificationVolume": 20 } }));
    let plan = plan_section("general", &config.full(), Some(&json!({ "desktop": { "notificationVolume": 30 } })), false, None);
    block_on(config.write("desktop.notificationVolume", json!(40), ConfigWriteMode::Replace)).unwrap();
    let error = block_on(config.apply_bundle(vec![plan])).unwrap_err();
    assert!(matches!(&error, ConfigError::Rejected(CoreError::DomainError { code: Some(code), .. }) if code.to_string() == "INSTRUCTION_FILE_CONFLICT"), "{error}");
    assert_eq!(config.get("desktop.notificationVolume"), Some(json!(40)));
}

#[test]
fn an_unknown_theme_is_refused_and_the_recap_switch_follows_its_setter() {
    let local = Doc::new();
    let unknown = plan_section("style", &local, Some(&json!({ "ui": { "theme": "not-a-theme" } })), false, None);
    assert_eq!(unknown.status, Status::Invalid);
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, json!({ "defaultsVersion": 3, "agent": { "modules": { "memory": false } } }));
    let plan = plan_section("general", &config.full(), Some(&json!({ "agent": { "recap": { "enabled": false } } })), false, None);
    assert!(plan.touches_published());
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("agent.recap.enabled"), Some(json!(false)));
    assert_eq!(config.get("agent.modules.memory"), None, "the setter's own write drops the legacy flag");
}

#[test]
fn a_secret_looking_model_parameter_is_dropped_on_export_and_refused_on_import() {
    let local = doc(json!({ "agent": { "agents": { "w": {
        "provider": "openai", "model": "m",
        "modelParameters": { "temperature": 0.2, "max_output_tokens": 100, "api_key": "p-CANARY", "Authorization": "p-CANARY", "accessToken": "p-CANARY", "token_value": "p-CANARY", "client_secret": "p-CANARY", "sessionCookie": "p-CANARY", "credentials": "p-CANARY", "passwd_password": "p-CANARY" }
    } } } }));
    let export = exported(&local);
    assert!(!export.to_string().contains("CANARY"), "{export}");
    assert_eq!(export["routes"]["agent"]["agents"]["w"]["modelParameters"], json!({ "temperature": 0.2, "max_output_tokens": 100 }));
    for name in ["api_key", "Authorization", "accessToken", "token_value", "client_secret", "sessionCookie", "credentials", "passwd_password"] {
        let route = json!({ "agent": { "agents": { "w": { "provider": "p", "model": "m", "modelParameters": { name: "x" } } } } });
        let plan = plan_section("routes", &Doc::new(), Some(&route), false, None);
        assert_eq!(plan.status, Status::Invalid, "{name}");
        assert!(plan.reason.unwrap().contains(name));
    }
}

#[test]
fn a_partial_profile_merge_preserves_omitted_fields() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(
        &dir,
        json!({
            "defaultsVersion": 3,
            "agent": { "profile": { "title": "Hasu", "language": "ko", "experienceLevel": "expert" } }
        }),
    );
    let partial = json!({ "agent": { "profile": { "title": "New" } } });
    let plan = plan_section("style", &config.full(), Some(&partial), false, None);
    assert_eq!(plan.status, Status::Change, "{:?}", plan.reason);
    assert_eq!(plan.changes, [Change { key: "agent.profile.title".into(), before: Some(json!("Hasu")), after: Some(json!("New")) }]);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("agent.profile"), Some(json!({ "title": "New", "language": "ko", "experienceLevel": "expert" })));

    assert_eq!(plan_section("style", &config.full(), Some(&partial), false, None).status, Status::Same);
    let padded = json!({ "agent": { "profile": { "title": "  New  " } } });
    assert_eq!(plan_section("style", &config.full(), Some(&padded), false, None).status, Status::Same);

    let lang_only = json!({ "agent": { "profile": { "language": "en" } } });
    let plan = plan_section("style", &config.full(), Some(&lang_only), false, None);
    assert_eq!(plan.status, Status::Change);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("agent.profile"), Some(json!({ "title": "New", "language": "en", "experienceLevel": "expert" })));
}

#[test]
fn agent_workflow_import_preserves_sibling_keys() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(
        &dir,
        json!({
            "defaultsVersion": 3,
            "agent": { "workflow": { "active": "old-flow", "extra": "keep-me", "nested": { "flag": true } } }
        }),
    );
    let incoming = json!({ "agent": { "workflow": { "active": "new-flow" } } });
    let plan = plan_section("workflow", &config.full(), Some(&incoming), false, None);
    assert_eq!(plan.status, Status::Change, "{:?}", plan.reason);
    assert_eq!(plan.changes, [Change { key: "agent.workflow.active".into(), before: Some(json!("old-flow")), after: Some(json!("new-flow")) }]);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("agent.workflow"), Some(json!({ "active": "new-flow", "extra": "keep-me", "nested": { "flag": true } })));
    assert_eq!(plan_section("workflow", &config.full(), Some(&incoming), false, None).status, Status::Same);
}

#[test]
fn apply_bundle_section_reports_the_actual_conflicting_section() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, json!({ "defaultsVersion": 3, "agent": { "default": "a" }, "desktop": { "notificationVolume": 20 } }));
    let routes_plan = plan_section("routes", &config.full(), Some(&json!({ "agent": { "default": "b" } })), false, None);
    let general_plan = plan_section("general", &config.full(), Some(&json!({ "desktop": { "notificationVolume": 30 } })), false, None);
    block_on(config.write("desktop.notificationVolume", json!(99), ConfigWriteMode::Replace)).unwrap();
    let (section, error) = block_on(config.apply_bundle_section(vec![routes_plan, general_plan])).unwrap_err();
    assert_eq!(section, Some("general"));
    assert!(matches!(&error, ConfigError::Rejected(CoreError::DomainError { code: Some(code), .. }) if code.to_string() == "INSTRUCTION_FILE_CONFLICT"), "{error}");
    assert_eq!(config.get("agent.default"), Some(json!("a")));
    assert_eq!(config.get("desktop.notificationVolume"), Some(json!(99)));
}

/// A backup taken while settings stood at their defaults, imported after each was changed, puts every one of them back.
#[test]
fn a_backup_restores_what_stood_at_its_default() {
    let backup = exported(&doc(json!({ "defaultsVersion": 3 })));
    let changed = json!({
        "defaultsVersion": 3,
        "agent": {
            "compaction": { "precompute": false, "idlePrecompute": true, "summaryMode": "custom", "timeoutMs": 5000, "summaryRoute": { "provider": "openai", "model": "m" } },
            "promptCacheWarming": true,
            "instructionFiles": "all",
            "orchestrationMode": "swarm",
            "default": "changed",
            "workflow": { "active": "mine", "extra": "keep-me" },
            "agents": { "worker": { "provider": "openai", "model": "m" } }
        },
        "desktop": { "keepAwake": false }
    });
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, changed);
    let plans: Vec<SectionPlan> = CONFIG_SECTIONS.iter().map(|id| plan_section(id, &config.full(), Some(&backup[*id]), false, None)).collect();
    assert!(plans.iter().all(|plan| plan.status != Status::Invalid), "{:?}", plans.iter().map(|plan| plan.reason.clone()).collect::<Vec<_>>());
    block_on(config.apply_bundle(plans)).unwrap();
    for path in ["agent.compaction.precompute", "agent.compaction.summaryMode", "agent.compaction.timeoutMs", "agent.compaction.summaryRoute", "agent.default"] {
        assert_eq!(config.get(path), None, "{path} is unset again");
    }
    assert_eq!(config.get("agent.promptCacheWarming"), Some(json!(false)));
    assert_eq!(config.get("agent.instructionFiles"), backup["general"]["agent"].get("instructionFiles").cloned());
    assert_eq!(config.get("agent.compaction.idlePrecompute"), Some(json!(false)));
    let general = exported(&config.full())["general"].clone();
    assert_eq!(general["desktop"]["keepAwake"], json!(true), "the value in force, whether or not the writer stores a default");
    assert_eq!(config.get("agent.workflow"), Some(json!({ "extra": "keep-me" })), "what no bundle carries stays");
    for id in CONFIG_SECTIONS {
        assert_eq!(plan_section(id, &config.full(), Some(&backup[id]), false, None).status, Status::Same, "{id}");
    }
    assert_eq!(config.get("agent.agents"), Some(json!({ "worker": { "provider": "openai", "model": "m" } })), "a map is laid over, never cleared");
}

/// A file of a version that did not name unset settings leaves them alone.
#[test]
fn an_older_file_without_the_unset_settings_still_imports() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, json!({ "defaultsVersion": 3, "agent": { "compaction": { "precompute": false, "timeoutMs": 5000 }, "promptCacheWarming": true } }));
    let old = json!({ "agent": { "compaction": { "auto": false } } });
    let plan = plan_section("general", &config.full(), Some(&old), false, Some(defaults_version()));
    assert_eq!(plan.status, Status::Change, "{:?}", plan.reason);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("agent.compaction"), Some(json!({ "auto": false, "precompute": false, "timeoutMs": 5000 })));
    assert_eq!(config.get("agent.promptCacheWarming"), Some(json!(true)));
}
