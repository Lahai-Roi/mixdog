//! The settings bundle through the service: export, preview and import over real files and a real config.

#![allow(clippy::disallowed_methods, reason = "test setup: seeds and inspects the data folder on the test thread")]

use std::sync::Arc;
use std::sync::Mutex;

use async_trait::async_trait;
use mixdog_core_api::mock::MockStatePublisher;
use mixdog_core_base::support::testing::request;
use mixdog_core_base::support::testing::scopes;
use mixdog_core_base::support::testing::value;
use mixdog_core_base::support::testing::with_op;
use mixdog_core_config::config::ConfigLanes;
use mixdog_core_config::tool_modules::ToolModulesError;
use mixdog_protocol::Origin;

use super::super::InstructionFilesMode;
use super::super::InstructionsChanged;
use super::*;

/// The calls of `settings_imported` it has seen.
#[derive(Default)]
struct Modes(Arc<Mutex<usize>>);

#[async_trait]
impl InstructionFilesMode for Modes {
    async fn set(&self, _mode: &str) -> Result<Value, ToolModulesError> {
        Ok(json!({}))
    }

    async fn current(&self) -> Value {
        json!({})
    }

    async fn settings_imported(&self) {
        *self.0.lock().unwrap() += 1;
    }
}

#[derive(Default)]
struct Announced(Mutex<usize>);

#[async_trait]
impl InstructionsChanged for Announced {
    async fn changed(&self) {
        *self.0.lock().unwrap() += 1;
    }
}

struct Rig {
    service: Arc<InstructionsService>,
    config: Config,
    announced: Arc<Announced>,
    imported: Arc<Mutex<usize>>,
    data: tempfile::TempDir,
    next_op: u64,
}

const WORKFLOW: &str = "---\nid: my-flow\nname: My flow\n---\n\nDo the thing.\n";
const STYLE: &str = "---\nname: mine\ntitle: Mine\n---\nBe brief.\n";

async fn rig(initial: Value) -> Rig {
    let data = tempfile::tempdir().unwrap();
    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src");
    let config_path = data.path().join("mixdog-config.json");
    std::fs::write(&config_path, serde_json::to_vec_pretty(&initial).unwrap()).unwrap();
    let tokens = mixdog_rt::testing::tokens();
    let lanes = ConfigLanes { read: tokens.interactive_io, write: tokens.durability_io };
    let (config, _) = Config::open(config_path, Arc::new(MockStatePublisher::default()), lanes).await.unwrap();
    let announced = Arc::new(Announced::default());
    let modes = Modes::default();
    let imported = modes.0.clone();
    let service = InstructionsService::new(
        InstructionPaths {
            shipped_orchestration: shipped.join("orchestration"),
            shipped_output_styles: shipped.join("output-styles"),
            shipped_rules: shipped.join("rules"),
            shipped_harness: harness::shipped_presets_dir(&shipped),
            data_dir: data.path().to_owned(),
        },
        Arc::new(modes),
        announced.clone(),
        scopes(data.path(), "instructions").await,
        &tokens,
    );
    service.bind_settings_bundle(config.clone(), "9.9.9");
    Rig { service, config, announced, imported, data, next_op: 1 }
}

/// The source install: settings of every section, the secrets a bundle must not carry, and the files of each section.
async fn source() -> Rig {
    let mut rig = rig(json!({
        "defaultsVersion": 3,
        "providers": { "openai": { "apiKey": "sk-CANARY-provider" } },
        "mcpServers": { "files": { "env": { "TOKEN": "mcp-CANARY" } } },
        "networkProxy": { "url": "http://u:proxy-CANARY@h" },
        "remote": { "enabled": true, "token": "remote-CANARY" },
        "notifications": { "migratedAt": 1, "devices": { "p": { "key": "pair-CANARY" } } },
        "desktop": { "keepAwake": false, "computerControl": true, "workspaceRoot": "C:\\Users\\Hasu\\CANARY-path" },
        "outputStyle": "minimal",
        "ui": { "theme": "nord" },
        "agent": {
            "default": "sonnet-high",
            "agents": { "worker": { "provider": "openai", "model": "gpt-x", "effort": "low", "apiKey": "agent-CANARY" } },
            "workflow": { "active": "my-flow" },
            "heartbeat": true,
            "shell": { "command": "C:\\Program Files\\PowerShell\\pwsh.exe" }
        }
    }))
    .await;
    let data = rig.data.path().to_owned();
    std::fs::create_dir_all(data.join("orchestration")).unwrap();
    std::fs::write(data.join("orchestration/balanced.md"), "Custom balanced text\n").unwrap();
    std::fs::create_dir_all(data.join("output-styles")).unwrap();
    std::fs::write(data.join("output-styles/mine.md"), STYLE).unwrap();
    std::fs::create_dir_all(data.join("workflows/my-flow")).unwrap();
    std::fs::write(data.join("workflows/my-flow/WORKFLOW.md"), WORKFLOW).unwrap();
    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "mixdog", "label": "Lite" })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "active", "presetId": "my-lite" })).await.unwrap();
    rig
}

fn refusal(error: CoreError) -> (Option<String>, String) {
    match error {
        CoreError::DomainError { code, message: Some(message), .. } => (code.map(|c| c.to_string()), message.to_string()),
        other => panic!("unexpected error {other:?}"),
    }
}

impl Rig {
    async fn call(&mut self, method: &'static str, params: Value, origin: Origin) -> Result<Value, CoreError> {
        let mutating = method.contains("save");
        let (params, op) = if mutating {
            self.next_op += 1;
            (with_op(params, self.next_op), Some(self.next_op))
        } else {
            (params, None)
        };
        let mut req = request(method, params, op);
        req.ctx.origin = origin;
        value(&*self.service, req).await
    }

    async fn save(&mut self, input: Value) -> Result<Value, CoreError> {
        self.call("instructions/saveInstructionFile", json!({ "input": input }), Origin::Local).await
    }

    async fn export(&mut self) -> Value {
        self.call("instructions/getInstructionFile", json!({ "group": "settings", "id": "bundle" }), Origin::Local).await.unwrap()
    }

    async fn preview_as(&mut self, bundle: &Value, origin: Origin) -> Result<Value, CoreError> {
        let input = json!({ "group": "settings", "id": "bundle", "bundle": bundle, "dryRun": true });
        self.call("instructions/saveInstructionFile", json!({ "input": input }), origin).await
    }

    async fn preview(&mut self, bundle: &Value) -> Value {
        self.preview_as(bundle, Origin::Local).await.unwrap()
    }

    async fn apply_as(&mut self, bundle: &Value, sections: Option<Value>, expected: Option<&str>, origin: Origin) -> Result<Value, CoreError> {
        let mut input = json!({ "group": "settings", "id": "bundle", "bundle": bundle, "dryRun": false });
        if let Some(sections) = sections {
            input["sections"] = sections;
        }
        if let Some(expected) = expected {
            input["expectedRevision"] = json!(expected);
        }
        self.call("instructions/saveInstructionFile", json!({ "input": input }), origin).await
    }

    async fn apply(&mut self, bundle: &Value) -> Value {
        self.apply_as(bundle, None, None, Origin::Local).await.unwrap()
    }

    fn archives(&self) -> Vec<std::path::PathBuf> {
        let root = harness::archive_root(self.data.path());
        let mut found: Vec<_> = std::fs::read_dir(root).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
        found.sort();
        found
    }
}

fn status_of(preview: &Value, id: &str) -> (String, Option<String>) {
    let section = preview["preview"]["sections"].as_array().unwrap().iter().find(|section| section["id"] == id).unwrap();
    (section["status"].as_str().unwrap().to_owned(), section["reason"].as_str().map(str::to_owned))
}

fn sections_of(export: &Value) -> Value {
    export["bundle"]["sections"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn an_export_holds_the_allowed_settings_and_files_and_no_secret() {
    let mut source = source().await;
    let export = source.export().await;
    let text = serde_json::to_string(&export).unwrap();
    assert!(!text.contains("CANARY"), "{text}");
    assert!(!text.contains(&source.data.path().to_string_lossy().replace('\\', "\\\\")), "no absolute path");
    assert!(!text.contains("pwsh"));
    let bundle = &export["bundle"];
    assert_eq!((bundle["format"].clone(), bundle["schemaVersion"].clone()), (json!("freedog-settings-bundle"), json!(1)));
    assert_eq!(bundle["app"]["name"], "Freedog");
    assert_eq!(bundle["app"]["version"], "9.9.9");
    assert_eq!(bundle["app"]["defaultsVersion"], 3);
    assert!(bundle["exportedAt"].as_str().unwrap().ends_with('Z'));
    let sections = &bundle["sections"];
    assert_eq!(sections["routes"]["agent"]["agents"]["worker"], json!({ "provider": "openai", "model": "gpt-x", "effort": "low" }));
    assert_eq!(sections["style"]["files"]["orchestration/balanced.md"], "Custom balanced text\n");
    assert_eq!(sections["style"]["files"]["output-styles/mine.md"], STYLE);
    assert_eq!(sections["workflow"]["files"]["workflows/my-flow/WORKFLOW.md"], WORKFLOW);
    let harness_files = sections["harness"]["files"].as_object().unwrap();
    assert!(harness_files.contains_key("harness/presets/my-lite/preset.json"));
    assert_eq!(serde_json::from_str::<Value>(harness_files["harness/active.json"].as_str().unwrap()).unwrap(), json!({ "presetId": "my-lite" }));
    assert_eq!(sections["general"]["desktop"]["keepAwake"], false);
    assert_eq!(sections["general"]["desktop"]["sessionAutoDeleteDays"], 30, "a default is exported as the value in force");
    assert!(sections["general"]["desktop"].get("computerControl").is_none() && sections["general"]["desktop"].get("workspaceRoot").is_none());
    assert!(export["revision"].as_str().is_some_and(|revision| revision.len() == 24));
    assert_eq!(export["group"], "settings");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bundle_round_trips_into_an_empty_install_after_an_archive() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3, "providers": { "keep": { "apiKey": "keep-me" } } })).await;

    let preview = target.preview(&exported["bundle"]).await;
    for id in ["routes", "workflow", "style", "harness", "general"] {
        assert_eq!(status_of(&preview, id), ("change".into(), None), "{id}");
    }
    assert!(target.archives().is_empty(), "a preview writes nothing");
    assert!(!target.data.path().join("orchestration").exists());

    let result = target.apply(&exported["bundle"]).await;
    assert_eq!(result["applied"], json!(["routes", "workflow", "style", "harness", "general"]));
    assert!(result.get("failed").is_none(), "{result}");
    let archive = target.data.path().join(result["archive"].as_str().unwrap());
    assert!(archive.starts_with(harness::archive_root(target.data.path())));
    let undo: Value = serde_json::from_slice(&std::fs::read(archive.join("settings-bundle.json")).unwrap()).unwrap();
    assert_eq!(undo["format"], "freedog-settings-bundle");
    assert!(undo["sections"]["style"].get("files").is_none(), "the undo file holds the state that was replaced");
    assert!(archive.join("meta.json").exists());
    assert_eq!(*target.announced.0.lock().unwrap(), 1);

    let restored = target.export().await;
    assert_eq!(sections_of(&restored), sections_of(&exported), "the restored settings equal the exported ones");
    assert_eq!(target.config.get("providers.keep.apiKey"), Some(json!("keep-me")));
    assert!(std::fs::read_to_string(target.data.path().join("harness/active.json")).unwrap().contains("my-lite"));
    let again = target.preview(&exported["bundle"]).await;
    for id in ["routes", "workflow", "style", "harness", "general"] {
        assert_eq!(status_of(&again, id).0, "same", "{id} converges");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_replaced_files_are_archived_before_they_are_written() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let old = target.data.path().join("orchestration/balanced.md");
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    std::fs::write(&old, "Old balanced text\n").unwrap();
    target.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "mixdog", "label": "Old lite" })).await.unwrap();

    let result = target.apply_as(&exported["bundle"], Some(json!(["style", "harness"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!(["style", "harness"]));
    let archive = target.data.path().join(result["archive"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(archive.join("files/orchestration/balanced.md")).unwrap(), "Old balanced text\n");
    assert!(archive.join("files/harness/presets/my-lite/preset.json").exists(), "the replaced preset folder moved to the archive");
    let undo = std::fs::read_to_string(archive.join("settings-bundle.json")).unwrap();
    assert!(undo.contains("Old balanced text") && undo.contains("Old lite"), "the undo file is the replaced state");
    assert_eq!(std::fs::read_to_string(&old).unwrap(), "Custom balanced text\n");
    assert_eq!(target.config.get("agent.default"), None, "an unselected section stays");
    assert_eq!(target.archives().len(), 1);
    assert!(std::fs::read_dir(harness::user_presets_dir(target.data.path())).unwrap().all(|entry| !entry.unwrap().file_name().to_string_lossy().starts_with('.')));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stale_revision_conflicts_and_writes_nothing() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let preview = target.preview(&exported["bundle"]).await;
    let revision = preview["revision"].as_str().unwrap().to_owned();
    std::fs::create_dir_all(target.data.path().join("orchestration")).unwrap();
    std::fs::write(target.data.path().join("orchestration/none.md"), "changed meanwhile\n").unwrap();
    let error = target.apply_as(&exported["bundle"], None, Some(&revision), Origin::Local).await.unwrap_err();
    assert_eq!(refusal(error).0.as_deref(), Some("INSTRUCTION_FILE_CONFLICT"));
    assert!(target.archives().is_empty());
    assert_eq!(target.config.get("agent.default"), None);
    let fresh = target.preview(&exported["bundle"]).await["revision"].as_str().unwrap().to_owned();
    assert!(target.apply_as(&exported["bundle"], None, Some(&fresh), Origin::Local).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_phone_may_not_import_routes_or_workflow() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let preview = target.preview_as(&exported["bundle"], Origin::Relay).await.unwrap();
    for id in ["routes", "workflow"] {
        assert_eq!(status_of(&preview, id), ("refused".into(), Some("desktopOnly".into())), "{id}");
    }
    assert_eq!(status_of(&preview, "style").0, "change");
    assert_eq!(status_of(&preview, "harness").0, "change");
    assert_eq!(status_of(&preview, "general").0, "change");
    let warnings: Vec<&str> = preview["preview"]["warnings"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    assert!(warnings.iter().any(|warning| warning.contains("outputStyle") && warning.contains("desktopOnly")), "{warnings:?}");

    let error = target.apply_as(&exported["bundle"], Some(json!(["routes"])), None, Origin::Relay).await.unwrap_err();
    assert_eq!(refusal(error).0.as_deref(), Some("SETTINGS_BUNDLE_REFUSED"));
    assert_eq!(target.config.get("agent.default"), None);
    assert!(target.archives().is_empty());

    let result = target.apply_as(&exported["bundle"], Some(json!(["harness", "style", "general"])), None, Origin::Relay).await.unwrap();
    assert_eq!(result["applied"], json!(["style", "harness", "general"]));
    assert!(target.data.path().join("harness/presets/my-lite/preset.json").exists());
    assert!(!target.data.path().join("output-styles/mine.md").exists(), "a custom output style stays with the desktop");
    assert!(target.data.path().join("orchestration/balanced.md").exists());
    assert_eq!(target.config.get("ui.theme"), Some(json!("nord")));
    assert_eq!(target.config.get("outputStyle"), None, "the output style stays with the desktop");
    assert_eq!(target.config.get("desktop.keepAwake"), Some(json!(false)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_malformed_bundle_is_refused_or_marked_invalid_by_section() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    for broken in [
        json!("text"),
        json!({}),
        json!({ "format": "other", "schemaVersion": 1, "sections": {} }),
        json!({ "format": "freedog-settings-bundle", "schemaVersion": 2, "sections": {} }),
        json!({ "format": "freedog-settings-bundle", "schemaVersion": 1 }),
    ] {
        let error = target.preview_as(&broken, Origin::Local).await.unwrap_err();
        assert_eq!(refusal(error).0.as_deref(), Some("SETTINGS_BUNDLE_REFUSED"), "{broken}");
    }

    let mut bundle = exported["bundle"].clone();
    bundle["sections"]["client"] = json!({ "storage": { "key": "value" } });
    bundle["sections"]["telemetry"] = json!({});
    bundle["sections"]["general"]["providers"] = json!({ "openai": { "apiKey": "sk-x" } });
    bundle["sections"]["routes"]["agent"]["agents"]["worker"]["apiKey"] = json!("sk-y");
    bundle["sections"]["style"]["files"]["../escape.md"] = json!("x");
    bundle["sections"]["workflow"]["files"]["workflows/my-flow/WORKFLOW.md"] = json!("---\nid: my-flow\n---\n");
    bundle["sections"]["harness"]["files"]["harness/presets/freedog/preset.json"] = json!("{}");
    let preview = target.preview(&bundle).await;
    assert_eq!(preview["preview"]["skipped"], json!(["telemetry"]), "the renderer's client section is neither skipped nor listed");
    let listed: Vec<&str> = preview["preview"]["sections"].as_array().unwrap().iter().map(|section| section["id"].as_str().unwrap()).collect();
    assert_eq!(listed, ["routes", "workflow", "style", "harness", "general"]);
    for id in ["general", "routes", "style", "workflow", "harness"] {
        let (status, reason) = status_of(&preview, id);
        assert_eq!(status, "invalid", "{id}: {reason:?}");
        assert!(reason.is_some_and(|reason| !reason.is_empty()));
    }
    let error = target.apply_as(&bundle, Some(json!(["general"])), None, Origin::Local).await.unwrap_err();
    assert_eq!(refusal(error).0.as_deref(), Some("SETTINGS_BUNDLE_REFUSED"));
    assert!(target.archives().is_empty());

    let mut oversize = exported["bundle"].clone();
    oversize["sections"]["style"]["files"]["orchestration/none.md"] = json!("x".repeat(FILE_MAX_BYTES + 1));
    assert_eq!(status_of(&target.preview(&oversize).await, "style").0, "invalid");
    let mut newer = exported["bundle"].clone();
    newer["app"]["defaultsVersion"] = json!(cfg::defaults_version() + 1);
    let preview = target.preview(&newer).await;
    assert_eq!(status_of(&preview, "routes").0, "invalid");
    assert_eq!(status_of(&preview, "workflow").0, "invalid");
    assert_eq!(status_of(&preview, "style").0, "change");
    let mut absent = exported["bundle"].clone();
    absent["sections"].as_object_mut().unwrap().remove("general");
    assert_eq!(status_of(&target.preview(&absent).await, "general").0, "absent");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_import_that_stops_midway_reports_what_applied_and_converges_on_a_rerun() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let blocker = target.data.path().join("workflows");
    std::fs::write(&blocker, "not a folder").unwrap();

    let result = target.apply(&exported["bundle"]).await;
    assert_eq!(result["applied"], json!(["routes"]));
    assert_eq!(result["failed"]["section"], "workflow");
    assert!(result["failed"]["message"].as_str().is_some_and(|message| !message.is_empty()));
    assert!(target.data.path().join(result["archive"].as_str().unwrap()).join("settings-bundle.json").exists());
    assert_eq!(target.config.get("agent.default"), Some(json!("sonnet-high")));
    assert_eq!(target.config.get("ui.theme"), None, "the later sections were not started");

    std::fs::remove_file(&blocker).unwrap();
    let rerun = target.apply(&exported["bundle"]).await;
    assert_eq!(rerun["applied"], json!(["workflow", "style", "harness", "general"]));
    assert!(rerun.get("failed").is_none(), "{rerun}");
    assert_eq!(sections_of(&target.export().await), sections_of(&exported));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_without_dry_run_false_only_previews() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let input = json!({ "group": "settings", "id": "bundle", "bundle": exported["bundle"] });
    let answer = target.call("instructions/saveInstructionFile", json!({ "input": input }), Origin::Local).await.unwrap();
    assert!(answer.get("preview").is_some());
    assert!(target.archives().is_empty());
    assert_eq!(target.config.get("agent.default"), None);
}

const DETAILED: &str = "---\nname: detailed\ntitle: Detailed\n---\nBe thorough.\n";

fn style_only(files: Value) -> Value {
    json!({ "format": "freedog-settings-bundle", "schemaVersion": 1, "app": { "defaultsVersion": 3 }, "sections": { "style": { "files": files } } })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_phone_imports_only_the_output_styles_its_own_setter_writes() {
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let custom = style_only(json!({ "output-styles/mine.md": STYLE }));
    let preview = target.preview_as(&custom, Origin::Relay).await.unwrap();
    assert_eq!(status_of(&preview, "style"), ("refused".into(), Some("desktopOnly".into())));
    let result = target.apply_as(&custom, None, None, Origin::Relay).await.unwrap();
    assert_eq!(result["applied"], json!([]));
    assert!(!target.data.path().join("output-styles/mine.md").exists());
    assert_eq!(status_of(&target.preview_as(&custom, Origin::Local).await.unwrap(), "style").0, "change");

    let mixed = style_only(json!({ "output-styles/mine.md": STYLE, "output-styles/detailed.md": DETAILED }));
    let result = target.apply_as(&mixed, Some(json!(["style"])), None, Origin::Relay).await.unwrap();
    assert_eq!(result["applied"], json!(["style"]));
    assert!(target.data.path().join("output-styles/detailed.md").exists(), "a shipped style id is the phone's to write");
    assert!(!target.data.path().join("output-styles/mine.md").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_import_of_the_recap_switch_refreshes_what_the_setter_refreshes() {
    let mut source = source().await;
    let mut exported = source.export().await;
    exported["bundle"]["sections"]["general"]["agent"]["recap"]["enabled"] = json!(false);
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let result = target.apply_as(&exported["bundle"], Some(json!(["general"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!(["general"]));
    assert_eq!(target.config.get("agent.recap.enabled"), Some(json!(false)));
    assert_eq!(*target.imported.lock().unwrap(), 1);
    let again = target.apply_as(&exported["bundle"], Some(json!(["general"])), None, Origin::Local).await.unwrap();
    assert_eq!(again["applied"], json!(["general"]));
    assert_eq!(*target.imported.lock().unwrap(), 1, "nothing written, nothing refreshed");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_that_moved_a_folder_back_does_not_list_it_as_moved() {
    let rig = rig(json!({ "defaultsVersion": 3 })).await;
    let data = rig.data.path().to_owned();
    let dir = data.join("harness/presets/p");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("preset.json"), "{}").unwrap();
    let tokens = mixdog_rt::testing::tokens();
    let (root, folder) = (data.clone(), dir.clone());
    let meta = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
        let mut archive = Archive::for_import(lane, &root, "op");
        let moved = archive.take_to(&folder).unwrap().unwrap();
        assert!(!folder.exists());
        archive.untake(&moved, &folder).unwrap();
        let name = archive.reported();
        archive.finish().unwrap();
        std::fs::read_to_string(root.join(name).join("meta.json")).unwrap()
    })
    .await
    .unwrap();
    assert!(dir.join("preset.json").exists());
    assert_eq!(serde_json::from_str::<Value>(&meta).unwrap()["entries"], json!([]));
}