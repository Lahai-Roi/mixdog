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

use super::super::HarnessPreview;
use super::super::HarnessPreviewRequest;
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

/// No harness preview: the bundle never asks for one.
struct NoPreview;

#[async_trait]
impl HarnessPreview for NoPreview {
    async fn preview(&self, _request: HarnessPreviewRequest) -> Result<Value, String> {
        Ok(Value::Null)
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
        Arc::new(NoPreview),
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
    assert_eq!(result["applied"], json!([]));
    assert_eq!(result["failed"]["section"], "workflow");
    assert!(result["failed"]["message"].as_str().is_some_and(|message| !message.is_empty()));
    assert!(target.data.path().join(result["archive"].as_str().unwrap()).join("settings-bundle.json").exists());
    assert_eq!(target.config.get("agent.default"), None, "config does not run when file apply fails");
    assert_eq!(target.config.get("ui.theme"), None, "the later sections were not started");

    std::fs::remove_file(&blocker).unwrap();
    let rerun = target.apply(&exported["bundle"]).await;
    assert_eq!(rerun["applied"], json!(["routes", "workflow", "style", "harness", "general"]));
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
        let name = archive.reported();
        let mut pending = archive.into_pending();
        pending.untake(lane, &moved, &folder).unwrap();
        Archive::write_meta(lane, &pending).unwrap();
        std::fs::read_to_string(root.join(name).join("meta.json")).unwrap()
    })
    .await
    .unwrap();
    assert!(dir.join("preset.json").exists());
    assert_eq!(serde_json::from_str::<Value>(&meta).unwrap()["entries"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_mid_file_failure_rolls_back_prior_written_files_and_presets() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let old = target.data.path().join("orchestration/balanced.md");
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    std::fs::write(&old, "Old balanced text\n").unwrap();
    let presets_blocker = target.data.path().join("harness/presets");
    std::fs::create_dir_all(presets_blocker.parent().unwrap()).unwrap();
    std::fs::write(&presets_blocker, "not a folder").unwrap();

    let result = target.apply_as(&exported["bundle"], Some(json!(["style", "harness"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!([]));
    assert_eq!(result["failed"]["section"], "harness");
    assert_eq!(std::fs::read_to_string(&old).unwrap(), "Old balanced text\n", "overwritten file is restored");
    assert!(!target.data.path().join("output-styles/mine.md").exists(), "newly created file is removed on rollback");
    assert!(!target.data.path().join("output-styles").exists(), "empty newly created directory is pruned");
    assert_eq!(target.config.get("ui.theme"), None, "config update does not run after file failure");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_config_conflict_rolls_back_written_files_presets_and_lkg_and_reports_conflicting_section() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3, "agent": { "default": "old-default" }, "desktop": { "notificationVolume": 20 } })).await;
    let old_style = target.data.path().join("orchestration/balanced.md");
    std::fs::create_dir_all(old_style.parent().unwrap()).unwrap();
    std::fs::write(&old_style, "Old balanced text\n").unwrap();
    target.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "mixdog", "label": "Old lite" })).await.unwrap();
    let stale_lkg = target.data.path().join("harness/lkg/my-lite/rules/shared/stale.md");
    std::fs::create_dir_all(stale_lkg.parent().unwrap()).unwrap();
    std::fs::write(&stale_lkg, "stale lkg\n").unwrap();
    let unrelated_staging = target.data.path().join("harness/presets/.staging-other/keep.txt");
    std::fs::create_dir_all(unrelated_staging.parent().unwrap()).unwrap();
    std::fs::write(&unrelated_staging, "keep").unwrap();

    let paths = InstructionPaths {
        shipped_orchestration: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/orchestration"),
        shipped_output_styles: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/output-styles"),
        shipped_rules: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/rules"),
        shipped_harness: harness::shipped_presets_dir(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src")),
        data_dir: target.data.path().to_owned(),
    };
    let plans = on_lane(mixdog_rt::testing::tokens().interactive_io, &tokio_util::sync::CancellationToken::new(), {
        let paths = paths.clone();
        let doc = target.config.full();
        let bundle = exported["bundle"].clone();
        move |lane| {
            let parsed = parse_bundle(&bundle).unwrap();
            plan_all(lane, &paths, &doc, &parsed, false)
        }
    })
    .await
    .unwrap();
    let work: Vec<Plan> = plans.into_iter().filter(|plan| plan.status == cfg::Status::Change).collect();
    let tokens = mixdog_rt::testing::tokens();
    let outcome = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), {
        let paths = paths.clone();
        let work = work.clone();
        move |lane| exclusive(&paths, || apply_files(lane, &paths, "op", &work, b"{}", Vec::new(), Some(ConfigPart::default())))
    })
    .await
    .unwrap()
    .unwrap();
    assert!(outcome.stopped.is_none());
    assert!(target.data.path().join("output-styles/mine.md").exists());
    assert!(target.data.path().join("harness/lkg/my-lite/preset.json").exists());
    assert!(!target.data.path().join(&outcome.archive).join("meta.json").exists(), "meta.json is deferred until commit or rollback");

    target.config.write("desktop.notificationVolume", json!(77), mixdog_protocol::ConfigWriteMode::Replace).await.unwrap();
    let writing: Vec<cfg::SectionPlan> = work.iter().filter(|plan| plan.config.writes_config()).map(|plan| plan.config.clone()).collect();
    let (failing_section, _) = target.config.apply_bundle_section(writing).await.unwrap_err();
    assert_eq!(failing_section, Some("general"), "reports the actual conflicting section instead of writing[0]");

    let journal = outcome.journal.unwrap();
    let warnings = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
        exclusive(&paths, || finalize_rollback(lane, &paths.data_dir, true, &journal))
    })
    .await
    .unwrap();
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(std::fs::read_to_string(&old_style).unwrap(), "Old balanced text\n");
    assert!(!target.data.path().join("output-styles/mine.md").exists());
    assert!(!target.data.path().join("workflows/my-flow/WORKFLOW.md").exists());
    assert!(std::fs::read_to_string(target.data.path().join("harness/presets/my-lite/preset.json")).unwrap().contains("Old lite"));
    assert!(std::fs::read_to_string(target.data.path().join("harness/lkg/my-lite/preset.json")).unwrap().contains("Old lite"));
    assert_eq!(std::fs::read_to_string(&stale_lkg).unwrap(), "stale lkg\n");
    assert_eq!(std::fs::read_to_string(&unrelated_staging).unwrap(), "keep", "unrelated staging dir is untouched");
    assert!(std::fs::read_dir(harness::lkg_root(target.data.path())).unwrap().all(|entry| !entry.unwrap().file_name().to_string_lossy().starts_with(".lkg-bak-")));
    let meta: Value = serde_json::from_slice(&std::fs::read(target.data.path().join(&outcome.archive).join("meta.json")).unwrap()).unwrap();
    let moved_entries: Vec<&Value> = meta["entries"].as_array().unwrap().iter().filter(|e| e["action"] == "moved").collect();
    assert!(moved_entries.is_empty(), "meta.json must not reference restored paths: {meta}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_imported_user_preset_syncs_its_lkg_copy() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let stale_lkg = target.data.path().join("harness/lkg/my-lite/rules/shared/stale.md");
    std::fs::create_dir_all(stale_lkg.parent().unwrap()).unwrap();
    std::fs::write(&stale_lkg, "stale rule\n").unwrap();

    let result = target.apply_as(&exported["bundle"], Some(json!(["harness"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!(["harness"]));
    let preset_bytes = std::fs::read(target.data.path().join("harness/presets/my-lite/preset.json")).unwrap();
    let lkg_bytes = std::fs::read(target.data.path().join("harness/lkg/my-lite/preset.json")).unwrap();
    assert_eq!(preset_bytes, lkg_bytes, "LKG copy matches imported user preset");
    assert!(!stale_lkg.exists(), "stale LKG rule file was archived on sync");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bundle_exceeding_total_byte_budget_is_invalid_and_refused() {
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let mut workflow_files = serde_json::Map::new();
    let body = format!("---\nid: w\nname: W\n---\n\n{}", "a".repeat(250 * 1024));
    for i in 0..20 {
        workflow_files.insert(format!("workflows/wf-{i}/WORKFLOW.md"), json!(body.replace("id: w", &format!("id: wf-{i}"))));
    }
    let mut style_files = serde_json::Map::new();
    for i in 0..16 {
        let stem = format!("style-{i}");
        let text = format!("---\nname: {stem}\n---\n{}", "b".repeat(250 * 1024));
        style_files.insert(format!("output-styles/{stem}.md"), json!(text));
    }
    let mut sections = serde_json::Map::new();
    sections.insert("workflow".into(), json!({ "files": Value::Object(workflow_files) }));
    sections.insert("style".into(), json!({ "files": Value::Object(style_files) }));
    let bundle = json!({
        "format": "freedog-settings-bundle",
        "schemaVersion": 1,
        "app": { "defaultsVersion": 3 },
        "sections": Value::Object(sections)
    });
    let preview = target.preview(&bundle).await;
    assert_eq!(status_of(&preview, "workflow").0, "change");
    let (style_status, style_reason) = status_of(&preview, "style");
    assert_eq!(style_status, "invalid");
    assert!(style_reason.unwrap().contains("8 MB"));
    let error = target.apply_as(&bundle, Some(json!(["style"])), None, Origin::Local).await.unwrap_err();
    assert_eq!(refusal(error).0.as_deref(), Some("SETTINGS_BUNDLE_REFUSED"));
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_reserved_and_unsafe_path_segments_are_refused() {
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let long_name = "a".repeat(129);
    for bad in [
        long_name.as_str(),
        "foo.",
        "foo..bar",
        "con",
        "PRN",
        "aux",
        "nul",
        "com1",
        "COM9",
        "lpt1",
        "LPT9",
        "con.extra",
        "NUL.1",
    ] {
        let mut wf_files = serde_json::Map::new();
        wf_files.insert(format!("workflows/{bad}/WORKFLOW.md"), json!(WORKFLOW));
        let wf = json!({
            "format": "freedog-settings-bundle",
            "schemaVersion": 1,
            "app": { "defaultsVersion": 3 },
            "sections": { "workflow": { "files": Value::Object(wf_files) } }
        });
        assert_eq!(status_of(&target.preview(&wf).await, "workflow").0, "invalid", "workflow {bad}");

        let mut st_files = serde_json::Map::new();
        st_files.insert(format!("output-styles/{bad}.md"), json!(format!("---\nname: {bad}\n---\nBody.\n")));
        let st = json!({
            "format": "freedog-settings-bundle",
            "schemaVersion": 1,
            "app": { "defaultsVersion": 3 },
            "sections": { "style": { "files": Value::Object(st_files) } }
        });
        assert_eq!(status_of(&target.preview(&st).await, "style").0, "invalid", "style {bad}");
    }
    for ok in ["con1", "a.con"] {
        let mut wf_files = serde_json::Map::new();
        wf_files.insert(format!("workflows/{ok}/WORKFLOW.md"), json!(WORKFLOW));
        let wf = json!({
            "format": "freedog-settings-bundle",
            "schemaVersion": 1,
            "app": { "defaultsVersion": 3 },
            "sections": { "workflow": { "files": Value::Object(wf_files) } }
        });
        assert_eq!(status_of(&target.preview(&wf).await, "workflow").0, "change", "workflow {ok}");
    }
}
#[tokio::test(flavor = "multi_thread")]
async fn instruction_overrides_share_the_data_dir_lock_with_bundle_import() {
    let rig = rig(json!({ "defaultsVersion": 3 })).await;
    let data_dir = rig.data.path().to_owned();
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let holder = std::thread::spawn(move || {
        let lock = mixdog_core_base::support::path_lock(&data_dir);
        let _held = lock.lock().unwrap();
        held_tx.send(()).unwrap();
        release_rx.recv().unwrap();
    });
    held_rx.recv().unwrap();
    let service = rig.service.clone();
    let mut save = tokio::spawn(async move {
        let params = with_op(json!({ "input": { "group": "delegation", "id": "none", "body": "Locked" } }), 11);
        value(&*service, request("instructions/saveInstructionFile", params, Some(11))).await
    });
    assert!(mixdog_rt::time::timeout(std::time::Duration::from_millis(200), &mut save).await.is_err());
    release_tx.send(()).unwrap();
    holder.join().unwrap();
    assert_eq!(save.await.unwrap().unwrap()["body"], "Locked");
}

#[tokio::test(flavor = "multi_thread")]
async fn export_warnings_are_preserved_in_apply_response() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let bad = target.data.path().join("orchestration/focused.md");
    std::fs::create_dir_all(bad.parent().unwrap()).unwrap();
    std::fs::write(&bad, b"bad\0file").unwrap();

    let result = target.apply_as(&exported["bundle"], Some(json!(["routes"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!(["routes"]));
    let warnings = result["warnings"].as_array().expect("warnings preserved");
    assert!(warnings.iter().any(|warning| warning.as_str().is_some_and(|text| text.contains("orchestration/focused.md"))), "{warnings:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn harness_windows_reserved_ids_and_rule_stems_are_refused() {
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    for bad_id in ["con", "nul", "prn", "aux", "com1", "lpt9"] {
        let mut files = serde_json::Map::new();
        files.insert(format!("harness/presets/{bad_id}/preset.json"), json!("{}"));
        let bundle = json!({
            "format": "freedog-settings-bundle",
            "schemaVersion": 1,
            "app": { "defaultsVersion": 3 },
            "sections": { "harness": { "files": Value::Object(files) } }
        });
        assert_eq!(status_of(&target.preview(&bundle).await, "harness").0, "invalid", "preset id {bad_id}");
    }
    for bad_stem in ["con", "NUL", "con.1", "COM2.extra"] {
        let mut files = serde_json::Map::new();
        files.insert("harness/presets/my-lite/preset.json".into(), json!("{}"));
        files.insert(format!("harness/presets/my-lite/rules/shared/{bad_stem}.md"), json!("rule\n"));
        let bundle = json!({
            "format": "freedog-settings-bundle",
            "schemaVersion": 1,
            "app": { "defaultsVersion": 3 },
            "sections": { "harness": { "files": Value::Object(files) } }
        });
        assert_eq!(status_of(&target.preview(&bundle).await, "harness").0, "invalid", "rule stem {bad_stem}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn status_same_sections_are_excluded_from_applied_on_rollback() {
    let mut source = source().await;
    let exported = source.export().await;
    let routes = exported["bundle"]["sections"]["routes"].clone();
    let mut target = rig(json!({
        "defaultsVersion": 3,
        "agent": {
            "default": routes["agent"]["default"],
            "agents": routes["agent"]["agents"]
        }
    }))
    .await;
    assert_eq!(status_of(&target.preview(&exported["bundle"]).await, "routes").0, "same");
    std::fs::write(target.data.path().join("workflows"), "not a folder").unwrap();

    let result = target.apply_as(&exported["bundle"], Some(json!(["routes", "workflow", "style"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!([]), "Status::Same section is not reported applied on rollback");
    assert_eq!(result["failed"]["section"], "workflow");
}

#[tokio::test(flavor = "multi_thread")]
async fn mid_file_rollback_preserves_unrelated_staging_and_updates_meta_json() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    target.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "mixdog", "label": "Old lite" })).await.unwrap();
    let unrelated_staging = target.data.path().join("harness/presets/.staging-other/keep.txt");
    std::fs::create_dir_all(unrelated_staging.parent().unwrap()).unwrap();
    std::fs::write(&unrelated_staging, "keep").unwrap();
    std::fs::create_dir_all(target.data.path().join("harness/active.json")).unwrap();

    let result = target.apply_as(&exported["bundle"], Some(json!(["style", "harness"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!([]));
    assert_eq!(result["failed"]["section"], "harness");
    assert!(std::fs::read_to_string(target.data.path().join("harness/presets/my-lite/preset.json")).unwrap().contains("Old lite"));
    assert_eq!(std::fs::read_to_string(&unrelated_staging).unwrap(), "keep");
    let meta: Value = serde_json::from_slice(&std::fs::read(target.data.path().join(result["archive"].as_str().unwrap()).join("meta.json")).unwrap()).unwrap();
    let moved_entries: Vec<&Value> = meta["entries"].as_array().unwrap().iter().filter(|e| e["action"] == "moved").collect();
    assert!(moved_entries.is_empty(), "meta.json must not list restored preset moves: {meta}");
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_edit_during_rollback_is_preserved() {
    let mut source = source().await;
    let exported = source.export().await;
    let target = rig(json!({ "defaultsVersion": 3 })).await;
    let balanced = target.data.path().join("orchestration/balanced.md");
    std::fs::create_dir_all(balanced.parent().unwrap()).unwrap();
    std::fs::write(&balanced, "Old balanced text\n").unwrap();

    let paths = InstructionPaths {
        shipped_orchestration: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/orchestration"),
        shipped_output_styles: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/output-styles"),
        shipped_rules: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/rules"),
        shipped_harness: harness::shipped_presets_dir(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src")),
        data_dir: target.data.path().to_owned(),
    };
    let tokens = mixdog_rt::testing::tokens();
    let plans = on_lane(tokens.interactive_io, &tokio_util::sync::CancellationToken::new(), {
        let paths = paths.clone();
        let doc = target.config.full();
        let bundle = exported["bundle"].clone();
        move |lane| {
            let parsed = parse_bundle(&bundle).unwrap();
            plan_all(lane, &paths, &doc, &parsed, false)
        }
    })
    .await
    .unwrap();
    let work: Vec<Plan> = plans.into_iter().filter(|plan| plan.id == "style" && plan.status == cfg::Status::Change).collect();
    let outcome = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), {
        let paths = paths.clone();
        move |lane| exclusive(&paths, || apply_files(lane, &paths, "op", &work, b"{}", Vec::new(), Some(ConfigPart::default())))
    })
    .await
    .unwrap()
    .unwrap();

    std::fs::write(&balanced, "Concurrent save\n").unwrap();
    let journal = outcome.journal.unwrap();
    let warnings = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
        exclusive(&paths, || finalize_rollback(lane, &paths.data_dir, true, &journal))
    })
    .await
    .unwrap();
    assert_eq!(std::fs::read_to_string(&balanced).unwrap(), "Concurrent save\n");
    assert!(warnings.iter().any(|warning| warning.contains("modified concurrently")), "{warnings:?}");
    assert!(!target.data.path().join("output-styles/mine.md").exists());
}

const ROLE_ACTIVE: &str = "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"lead\":\"freedog\",\"reviewer\":\"my-lite\"}}";

fn with_active(bundle: &Value, text: &str) -> Value {
    let mut changed = bundle.clone();
    changed["sections"]["harness"]["files"]["harness/active.json"] = json!(text);
    changed
}

fn changes_of(preview: &Value, id: &str) -> Value {
    preview["preview"]["sections"].as_array().unwrap().iter().find(|section| section["id"] == id).unwrap()["changes"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_role_only_change_is_previewed_applied_and_converges() {
    let mut source = source().await;
    let exported = source.export().await;
    let bundle = with_active(&exported["bundle"], ROLE_ACTIVE);
    let mut target = source_like().await;
    let before = std::fs::read(target.data.path().join("harness/active.json")).unwrap();

    let preview = target.preview(&bundle).await;
    assert_eq!(status_of(&preview, "harness").0, "change");
    assert_eq!(
        changes_of(&preview, "harness"),
        json!([{ "key": "harness/active.json", "before": "my-lite", "after": { "presetId": "my-lite", "roleOverrides": { "lead": "freedog", "reviewer": "my-lite" } } }])
    );
    assert_eq!(std::fs::read(target.data.path().join("harness/active.json")).unwrap(), before, "a preview writes nothing");

    let result = target.apply_as(&bundle, Some(json!(["harness"])), None, Origin::Local).await.unwrap();
    assert_eq!(result["applied"], json!(["harness"]));
    let want = json!({ "presetId": "my-lite", "roleOverrides": { "lead": "freedog", "reviewer": "my-lite" } });
    for rel in ["harness/active.json", "harness/lkg/active.json"] {
        let stored: Value = serde_json::from_slice(&std::fs::read(target.data.path().join(rel)).unwrap()).unwrap();
        assert_eq!(stored, want, "{rel}");
    }
    let archive = target.data.path().join(result["archive"].as_str().unwrap());
    assert!(std::fs::read_to_string(archive.join("files/harness/active.json")).unwrap().contains("my-lite"), "the replaced selection is archived");
    assert_eq!(status_of(&target.preview(&bundle).await, "harness").0, "same");
    let restored = target.export().await;
    let files = restored["bundle"]["sections"]["harness"]["files"].as_object().unwrap();
    assert_eq!(serde_json::from_str::<Value>(files["harness/active.json"].as_str().unwrap()).unwrap(), want);

    let legacy = with_active(&exported["bundle"], "{\"presetId\":\"my-lite\"}");
    let back = target.preview(&legacy).await;
    assert_eq!(status_of(&back, "harness").0, "change", "a legacy active.json is a whole selection: it clears the overrides");
    assert_eq!(changes_of(&back, "harness")[0]["after"], json!("my-lite"));
}

#[tokio::test(flavor = "multi_thread")]
async fn role_overrides_naming_bad_roles_or_unknown_presets_make_the_harness_section_invalid() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    for text in [
        "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"Worker\":\"freedog\"}}",
        "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"../x\":\"freedog\"}}",
        "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"@assigned\":\"freedog\"}}",
        "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"reviewer\":\"absent-preset\"}}",
        "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"reviewer\":\"con\"}}",
        "{\"presetId\":\"my-lite\",\"roleOverrides\":{\"reviewer\":5}}",
        "{\"presetId\":\"my-lite\",\"roleOverrides\":null}",
        "{\"presetId\":\"my-lite\",\"other\":1}",
    ] {
        let (status, reason) = status_of(&target.preview(&with_active(&exported["bundle"], text)).await, "harness");
        assert_eq!(status, "invalid", "{text}: {reason:?}");
        assert!(reason.is_some_and(|reason| !reason.is_empty()), "{text}");
    }
    assert!(!target.data.path().join("harness/active.json").exists());
    let ok = target.preview(&with_active(&exported["bundle"], ROLE_ACTIVE)).await;
    assert_eq!(status_of(&ok, "harness").0, "change", "a role may take a shipped preset or one the bundle brings");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_keeps_a_preset_a_role_override_selected_meanwhile() {
    let concurrent = "{\"presetId\":\"mixdog\",\"roleOverrides\":{\"reviewer\":\"my-lite\"}}";
    let (target, warnings) = rollback_after_concurrent_selection(concurrent, concurrent).await;
    assert!(warnings.iter().any(|warning| warning.contains("activated concurrently")), "{warnings:?}");
    assert!(target.data.path().join("harness/presets/my-lite/preset.json").exists(), "the preset a role selects stays");
    assert_eq!(std::fs::read_to_string(target.data.path().join("harness/active.json")).unwrap(), concurrent);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_keeps_a_preset_selected_through_the_last_good_copy_of_a_malformed_active_file() {
    let selected = "{\"presetId\":\"mixdog\",\"roleOverrides\":{\"reviewer\":\"my-lite\"}}";
    let (target, warnings) = rollback_after_concurrent_selection("{ not json", selected).await;
    assert!(warnings.iter().any(|warning| warning.contains("activated concurrently")), "{warnings:?}");
    assert!(target.data.path().join("harness/presets/my-lite/preset.json").exists(), "runtime still serves the preset from the last good copy");
    assert_eq!(std::fs::read_to_string(target.data.path().join("harness/active.json")).unwrap(), "{ not json");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_removes_the_imported_preset_when_the_malformed_active_file_has_no_last_good_selection_of_it() {
    let (target, warnings) = rollback_after_concurrent_selection("{ not json", "{\"presetId\":\"mixdog\"}").await;
    assert!(!warnings.iter().any(|warning| warning.contains("activated concurrently")), "{warnings:?}");
    assert!(!target.data.path().join("harness/presets/my-lite").exists());
}

/// Imports the source's harness section into an empty install, then replaces `active.json` and its last good copy as a
/// concurrent save would, and rolls the import back. Returns the install and the rollback's warnings.
async fn rollback_after_concurrent_selection(active: &str, lkg: &str) -> (Rig, Vec<String>) {
    let mut source = source().await;
    let exported = source.export().await;
    let target = rig(json!({ "defaultsVersion": 3 })).await;
    let paths = InstructionPaths {
        shipped_orchestration: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/orchestration"),
        shipped_output_styles: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/output-styles"),
        shipped_rules: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/rules"),
        shipped_harness: harness::shipped_presets_dir(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src")),
        data_dir: target.data.path().to_owned(),
    };
    let tokens = mixdog_rt::testing::tokens();
    let plans = on_lane(tokens.interactive_io, &tokio_util::sync::CancellationToken::new(), {
        let paths = paths.clone();
        let doc = target.config.full();
        let bundle = exported["bundle"].clone();
        move |lane| {
            let parsed = parse_bundle(&bundle).unwrap();
            plan_all(lane, &paths, &doc, &parsed, false)
        }
    })
    .await
    .unwrap();
    let work: Vec<Plan> = plans.into_iter().filter(|plan| plan.id == "harness" && plan.status == cfg::Status::Change).collect();
    assert_eq!(work.len(), 1);
    let outcome = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), {
        let paths = paths.clone();
        move |lane| exclusive(&paths, || apply_files(lane, &paths, "op", &work, b"{}", Vec::new(), Some(ConfigPart::default())))
    })
    .await
    .unwrap()
    .unwrap();
    assert!(outcome.stopped.is_none());

    std::fs::write(target.data.path().join("harness/active.json"), active).unwrap();
    std::fs::write(target.data.path().join("harness/lkg/active.json"), lkg).unwrap();
    let journal = outcome.journal.unwrap();
    let warnings = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
        exclusive(&paths, || finalize_rollback(lane, &paths.data_dir, true, &journal))
    })
    .await
    .unwrap();
    (target, warnings)
}

/// An install in the state `source()` leaves its harness files in, with nothing else of it.
async fn source_like() -> Rig {
    let mut rig = rig(json!({ "defaultsVersion": 3 })).await;
    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "mixdog", "label": "Lite" })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "active", "presetId": "my-lite" })).await.unwrap();
    rig
}
fn paths_of(rig: &Rig) -> InstructionPaths {
    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src");
    InstructionPaths {
        shipped_orchestration: shipped.join("orchestration"),
        shipped_output_styles: shipped.join("output-styles"),
        shipped_rules: shipped.join("rules"),
        shipped_harness: harness::shipped_presets_dir(&shipped),
        data_dir: rig.data.path().to_owned(),
    }
}

/// Every file and folder an import writes, by path below the data folder.
fn written_state(rig: &Rig) -> BTreeMap<String, String> {
    fn walk(root: &Path, path: &Path, out: &mut BTreeMap<String, String>) {
        if path.is_dir() {
            for entry in std::fs::read_dir(path).unwrap() {
                walk(root, &entry.unwrap().path(), out);
            }
        }
        if path.exists() {
            let rel = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            out.insert(rel, std::fs::read_to_string(path).unwrap_or_default());
        }
    }
    let mut out = BTreeMap::new();
    for part in ["orchestration", "output-styles", "workflows", "harness/presets", "harness/lkg", "harness/active.json", "harness/import-journal.json"] {
        walk(rig.data.path(), &rig.data.path().join(part), &mut out);
    }
    out
}

/// Where a run was cut short.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Cut {
    Listed,
    SomeFiles,
    Staged,
    LkgMoved,
    OldPresetMoved,
    Published,
    AllFiles,
    ConfigLanded,
}

/// An install that already holds other files under the names of the import, and the import of `bundle` into it cut at `cut`.
async fn cut_import(bundle: &Value, cut: Cut) -> (Rig, BTreeMap<String, String>) {
    let mut target = rig(json!({ "defaultsVersion": 3, "agent": { "default": "old-default" } })).await;
    let data = target.data.path().to_owned();
    std::fs::create_dir_all(data.join("orchestration")).unwrap();
    std::fs::write(data.join("orchestration/balanced.md"), "Old balanced text\n").unwrap();
    target.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "mixdog", "label": "Old lite" })).await.unwrap();
    target.save(json!({ "group": "harness", "id": "active", "presetId": "freedog" })).await.unwrap();
    let before = written_state(&target);
    let (paths, doc) = (paths_of(&target), target.config.full());
    let parsed_bundle = bundle.clone();
    let writing = on_lane(mixdog_rt::testing::tokens().durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
        let parsed = parse_bundle(&parsed_bundle).unwrap();
        let work: Vec<Plan> = plan_all(lane, &paths, &doc, &parsed, false).into_iter().filter(|plan| plan.status == cfg::Status::Change).collect();
        let writing: Vec<cfg::SectionPlan> = work.iter().filter(|plan| plan.config.writes_config()).map(|plan| plan.config.clone()).collect();
        let mut sections = parsed.sections.clone();
        sections.values_mut().for_each(|section| drop(section.as_object_mut().unwrap().shift_remove(cfg::FILES_KEY)));
        let config = ConfigPart { sections, relay: false, defaults: parsed.defaults };
        if matches!(cut, Cut::AllFiles | Cut::ConfigLanded) {
            assert!(apply_files(lane, &paths, "op", &work, b"{}", Vec::new(), Some(config)).unwrap().journal.is_some());
            return writing;
        }
        let mut archive = Archive::for_import(lane, &paths.data_dir, "op");
        archive.record("settings-bundle.json", b"{}").unwrap();
        let mut journal = Journal { op: "op".into(), archive: archive.folder().unwrap(), stage: Stage::Files, config, steps: Vec::new() };
        for plan in &work {
            prepare(lane, &paths.data_dir, &mut archive, plan, "op", &mut journal.steps).unwrap();
        }
        journal.write(lane, &paths.data_dir).unwrap();
        if cut == Cut::Listed {
            return writing;
        }
        for plan in work.iter().filter(|plan| plan.id != "harness") {
            write_files(lane, &paths, &mut archive, plan, &journal.steps).unwrap();
        }
        if cut == Cut::SomeFiles {
            return writing;
        }
        let preset = &work.iter().find(|plan| plan.id == "harness").unwrap().presets[0];
        let (staging, backup) = journal
            .steps
            .iter()
            .find_map(|step| match step {
                UndoStep::Preset { staging, lkg_backup, .. } => Some((staging.clone(), lkg_backup.clone().unwrap())),
                UndoStep::File { .. } => None,
            })
            .unwrap();
        if cut == Cut::Published {
            publish_preset(lane, &paths, &mut archive, preset, &staging, Some(&backup)).unwrap();
            return writing;
        }
        put(lane, &staging.join(PRESET_FILE), b"half").unwrap();
        if cut == Cut::Staged {
            return writing;
        }
        move_to(lane, &harness::lkg_root(&paths.data_dir).join("my-lite"), &backup).unwrap();
        if cut == Cut::LkgMoved {
            return writing;
        }
        archive.take_to(&harness::user_presets_dir(&paths.data_dir).join("my-lite")).unwrap();
        writing
    })
    .await
    .unwrap();
    if cut == Cut::ConfigLanded {
        target.config.apply_bundle_section(writing).await.unwrap();
    }
    (target, before)
}

#[tokio::test(flavor = "multi_thread")]
async fn an_import_a_crash_cut_short_is_undone_or_whole_at_the_next_start() {
    let mut source = source().await;
    let exported = source.export().await;
    for cut in [Cut::Listed, Cut::SomeFiles, Cut::Staged, Cut::LkgMoved, Cut::OldPresetMoved, Cut::Published, Cut::AllFiles] {
        let (target, before) = cut_import(&exported["bundle"], cut).await;
        assert!(target.data.path().join("harness/import-journal.json").exists(), "{cut:?}");
        let warnings = recover_settings_import(target.data.path().to_owned(), &target.config, &mixdog_rt::testing::tokens()).await.unwrap();
        assert!(warnings.is_empty(), "{cut:?}: {warnings:?}");
        assert_eq!(written_state(&target), before, "{cut:?}");
        assert_eq!(target.config.get("agent.default"), Some(json!("old-default")), "{cut:?}");
        assert!(target.archives().iter().any(|archive| archive.join("settings-bundle.json").exists() && archive.join("meta.json").exists()), "{cut:?}");
    }

    let (mut target, _) = cut_import(&exported["bundle"], Cut::ConfigLanded).await;
    let warnings = recover_settings_import(target.data.path().to_owned(), &target.config, &mixdog_rt::testing::tokens()).await.unwrap();
    assert!(warnings.is_empty(), "{warnings:?}");
    let state = written_state(&target);
    assert!(state.keys().all(|rel| !rel.contains("import-journal") && !rel.contains(".lkg-bak-") && !rel.contains(".staging-")), "{:?}", state.keys());
    for id in ["routes", "workflow", "style", "harness", "general"] {
        assert_eq!(status_of(&target.preview(&exported["bundle"]).await, id).0, "same", "{id}");
    }
}

/// The journal of an import that landed could not be removed, or not even written again (`stale`): what is changed since does not
/// make it an import to undo.
#[tokio::test(flavor = "multi_thread")]
async fn an_import_that_landed_is_not_undone_when_its_journal_stayed_and_a_setting_changed() {
    let mut source = source().await;
    let exported = source.export().await;
    for stale in [false, true] {
        let (mut target, _) = cut_import(&exported["bundle"], Cut::ConfigLanded).await;
        let (data, tokens) = (target.data.path().to_owned(), mixdog_rt::testing::tokens());
        let file = data.join("harness/import-journal.json");
        let left = std::fs::read(&file).unwrap();
        let mut journal: Journal = serde_json::from_slice(&left).unwrap();
        let root = data.clone();
        let done = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), move |lane| {
            assert!(finalize_commit(lane, &root, &mut journal).is_empty());
            serde_json::to_vec(&journal).unwrap()
        })
        .await
        .unwrap();
        assert!(serde_json::from_slice::<Journal>(&done).unwrap().stage == Stage::Done);
        let landed = written_state(&target);
        if stale {
            std::fs::write(&file, left).unwrap();
        } else {
            std::fs::write(&file, done).unwrap();
            for archive in target.archives() {
                let _ = std::fs::remove_file(archive.join("meta.json"));
            }
        }
        target.save(json!({ "group": "harness", "id": "active", "presetId": "mixdog" })).await.unwrap();
        let mut changed = target.export().await["bundle"].clone();
        changed["sections"]["routes"]["agent"]["default"] = json!("newer-default");
        let writing = on_lane(tokens.durability_io, &tokio_util::sync::CancellationToken::new(), {
            let (paths, doc, changed) = (paths_of(&target), target.config.full(), changed.clone());
            move |lane| {
                let parsed = parse_bundle(&changed).unwrap();
                plan_all(lane, &paths, &doc, &parsed, false).into_iter().filter(|plan| plan.config.writes_config()).map(|plan| plan.config).collect::<Vec<_>>()
            }
        })
        .await
        .unwrap();
        assert!(!writing.is_empty());
        target.config.apply_bundle_section(writing).await.unwrap();

        let warnings = recover_settings_import(data.clone(), &target.config, &tokens).await.unwrap();
        assert!(warnings.is_empty(), "stale {stale}: {warnings:?}");
        assert!(!file.exists());
        let mut now = written_state(&target);
        let mut then = landed;
        for state in [&mut now, &mut then] {
            state.retain(|path, _| !path.contains("active.json"));
        }
        assert_eq!(now, then, "stale {stale}");
    }
}

/// A recovery is itself cut short: what it did not reach is undone by the next one, what it did is left alone.
#[tokio::test(flavor = "multi_thread")]
async fn an_undo_that_is_cut_short_is_ended_by_the_next_one() {
    let mut source = source().await;
    let exported = source.export().await;
    let (target, before) = cut_import(&exported["bundle"], Cut::AllFiles).await;
    let journal = std::fs::read(target.data.path().join("harness/import-journal.json")).unwrap();
    let tokens = mixdog_rt::testing::tokens();
    recover_settings_import(target.data.path().to_owned(), &target.config, &tokens).await.unwrap();
    std::fs::write(target.data.path().join("harness/import-journal.json"), journal).unwrap();
    for archive in target.archives() {
        let _ = std::fs::remove_file(archive.join("meta.json"));
    }
    let warnings = recover_settings_import(target.data.path().to_owned(), &target.config, &tokens).await.unwrap();
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(written_state(&target), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_import_first_ends_the_one_a_stopped_run_left() {
    let mut source = source().await;
    let exported = source.export().await;
    let (mut target, _) = cut_import(&exported["bundle"], Cut::SomeFiles).await;
    let stale = target.apply_as(&exported["bundle"], None, None, Origin::Local).await.unwrap_err();
    assert_eq!(refusal(stale).0.as_deref(), Some("INSTRUCTION_FILE_CONFLICT"), "the undone files are not those that were planned over");
    let result = target.apply(&exported["bundle"]).await;
    assert_eq!(result["applied"], json!(["routes", "workflow", "style", "harness", "general"]));
    assert!(!target.data.path().join("harness/import-journal.json").exists());
}

/// The settings page sends the bundle as text, which a blob reference can stand for; a file of the version before is an object.
#[tokio::test(flavor = "multi_thread")]
async fn a_bundle_given_as_text_is_the_bundle() {
    let mut source = source().await;
    let exported = source.export().await;
    let mut target = rig(json!({ "defaultsVersion": 3 })).await;
    let text = Value::String(serde_json::to_string(&exported["bundle"]).unwrap());
    assert_eq!(target.preview(&text).await["preview"], target.preview(&exported["bundle"]).await["preview"]);
    let result = target.apply(&text).await;
    assert_eq!(result["applied"], json!(["routes", "workflow", "style", "harness", "general"]));
    assert_eq!(sections_of(&target.export().await), sections_of(&exported));
    let broken = target.preview_as(&json!("{ not json"), Origin::Local).await.unwrap_err();
    assert_eq!(refusal(broken).0.as_deref(), Some("SETTINGS_BUNDLE_REFUSED"));
}

/// Cancels the call once its settings have landed.
struct CancelOnLanding(tokio_util::sync::CancellationToken);

#[async_trait]
impl InstructionsChanged for CancelOnLanding {
    async fn changed(&self) {
        self.0.cancel();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_import_that_landed_is_not_reported_failed_when_its_call_is_cancelled() {
    let mut source = source().await;
    let exported = source.export().await;
    let target = rig(json!({ "defaultsVersion": 3 })).await;
    let tokens = mixdog_rt::testing::tokens();
    let cancel = tokio_util::sync::CancellationToken::new();
    let job = Job {
        paths: paths_of(&target),
        config: target.config.clone(),
        version: "9.9.9".into(),
        bundle: exported["bundle"].clone(),
        selected: None,
        expected: None,
        relay: false,
        op: "op".into(),
        interactive: tokens.interactive_io,
        durability: tokens.durability_io,
        cancel: cancel.clone(),
        changed: Arc::new(CancelOnLanding(cancel)),
        mode: Arc::new(Modes::default()),
        importing: Arc::default(),
    };
    let result = job.run().await.unwrap();
    assert_eq!(result["applied"], json!(["routes", "workflow", "style", "harness", "general"]));
    assert!(result["revision"].as_str().is_some_and(|revision| revision.len() == 24));
}
