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

/// A config stuffed with everything a bundle must never carry, beside the settings it may.
fn stuffed() -> Value {
    json!({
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
        "terminal": { "profiles": [{ "path": "C:\\Users\\Hasu\\terminal-CANARY.exe" }] },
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
        "quotaAutoResume": false,
        "agent": {
            "default": "sonnet-high",
            "presets": [{
                "id": "mine", "name": "mine", "type": "agent", "provider": "anthropic", "model": "claude-x", "effort": "high",
                "apiKey": "preset-CANARY-key", "account": "acct-CANARY", "tools": "full",
                "fallbacks": [{ "provider": "openai", "model": "gpt-x", "baseURL": "https://fallback-CANARY.example" }]
            }],
            "agents": { "worker": { "provider": "openai", "model": "gpt-x", "effort": "low", "apiKey": "agent-CANARY-key", "baseURL": "https://agent-CANARY.example" } },
            "maintenance": { "title": { "provider": "openai", "model": "mini", "fast": true, "token": "maint-CANARY-token" } },
            "webSearchRoute": { "provider": "openai", "model": "gpt-search", "apiKey": "web-CANARY-key" },
            "modelSettings": { "openai/gpt-x": { "favorite": true, "effort": "low", "secret": "model-CANARY-secret" } },
            "autoEffortBase": "medium",
            "disabledAgents": ["agent-a"],
            "workflow": { "active": "my-flow" },
            "orchestrationMode": "swarm",
            "profile": { "title": "Hasu", "language": "ko", "experienceLevel": "expert" },
            "autoClear": { "enabled": false, "idleMs": 3_600_000, "minContextPercent": 20 },
            "compaction": { "auto": false, "summaryMode": "smart", "unlisted": "compaction-CANARY" },
            "recap": { "enabled": false },
            "lineEdit": { "enabled": false },
            "heartbeat": true,
            "heartbeatIntervalMinutes": 30,
            "shell": { "command": "C:\\Program Files\\PowerShell\\pwsh.exe" },
            "developer": { "allowAllActions": true },
            "worktree": { "root": "C:\\worktrees-CANARY" },
            "networkProxy": { "password": "agent-proxy-CANARY" },
            "mcpServers": { "x": { "env": { "K": "agent-mcp-CANARY" } } }
        }
    })
}

fn exported(doc: &Doc) -> Value {
    Value::Object(export_sections(doc))
}

#[test]
fn an_export_carries_only_the_allowlist_and_leaks_nothing() {
    let doc = doc(stuffed());
    let text = serde_json::to_string(&exported(&doc)).unwrap();
    assert!(!text.contains("CANARY"), "{text}");
    assert!(!text.contains("pwsh") && !text.contains("C:\\"), "no path: {text}");
    let export = exported(&doc);
    assert_eq!(export["routes"]["agent"]["agents"]["worker"], json!({ "provider": "openai", "model": "gpt-x", "effort": "low" }));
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
    assert_eq!(export["general"]["agent"]["compaction"], json!({ "auto": false, "summaryMode": "smart" }));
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
    assert!(invalid("general", json!("not an object")).contains("object"));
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
fn a_key_the_bundle_lacks_goes_back_to_its_default() {
    let dir = tempfile::tempdir().unwrap();
    let config = open(&dir, json!({ "defaultsVersion": 3, "desktop": { "keepAwake": false, "notificationVolume": 20 }, "quotaAutoResume": false }));
    let bundle = json!({ "general": { "desktop": { "notificationVolume": 20 } } });
    let plan = plan_section("general", &config.full(), Some(&bundle["general"]), false, None);
    let keys: Vec<&str> = plan.changes.iter().map(|change| change.key.as_str()).collect();
    assert_eq!(keys, ["quotaAutoResume", "desktop.keepAwake"]);
    block_on(config.apply_bundle(vec![plan])).unwrap();
    assert_eq!(config.get("desktop.keepAwake"), None);
    assert_eq!(config.get("quotaAutoResume"), None);
    assert_eq!(config.get("desktop.notificationVolume"), Some(json!(20)));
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
                    "gone": { "provider": "openai", "model": "x", "account": "acct-gone" }
                },
                "presets": [
                    { "id": "mine", "name": "mine", "type": "agent", "provider": "openai", "model": "old", "effort": "high", "account": "acct-preset", "tools": "full" },
                    { "id": "other", "name": "other", "type": "agent", "provider": "openai", "model": "m", "account": "acct-other" }
                ]
            }
        }),
    );
    let bundle = json!({ "agent": {
        "agents": {
            "worker": { "provider": "anthropic", "model": "new" },
            "fresh": { "provider": "openai", "model": "f", "effort": "low" }
        },
        "presets": [
            { "id": "mine", "name": "mine", "type": "agent", "provider": "anthropic", "model": "new" },
            { "id": "added", "name": "added", "type": "agent", "provider": "openai", "model": "a" }
        ]
    } });
    let plan = plan_section("routes", &config.full(), Some(&bundle), false, None);
    assert_eq!(plan.status, Status::Change, "{:?}", plan.reason);
    let shown = serde_json::to_string(&plan.changes.iter().map(|change| (&change.key, &change.before, &change.after)).collect::<Vec<_>>()).unwrap();
    assert!(!shown.contains("acct-") && !shown.contains("note"), "the preview shows allowlisted fields only: {shown}");
    block_on(config.apply_bundle(vec![plan])).unwrap();

    let agents = config.get("agent.agents").unwrap();
    assert_eq!(agents["worker"], json!({ "provider": "anthropic", "model": "new", "account": "acct-local", "note": "mine" }));
    assert_eq!(agents["fresh"], json!({ "provider": "openai", "model": "f", "effort": "low" }), "a new route holds the allowlisted fields only");
    assert!(agents.get("gone").is_none(), "a route the bundle lacks goes with the snapshot");
    let presets = config.get("agent.presets").unwrap();
    assert_eq!(presets[0], json!({ "id": "mine", "name": "mine", "type": "agent", "provider": "anthropic", "model": "new", "account": "acct-preset" }));
    assert_eq!(presets[1], json!({ "id": "added", "name": "added", "type": "agent", "provider": "openai", "model": "a" }));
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
