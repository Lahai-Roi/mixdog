//! Replays the scenario of `goldens/instructions.json`, which
//! `tools/gen-instructions-golden.mjs` recorded from the 1.4.5 Node API over the same shipped
//! files (`goldens/instructions-shipped`).

#![allow(clippy::disallowed_methods, reason = "test setup: seeds and inspects the instruction files on the test thread")]

use std::sync::Arc;
use std::sync::Mutex;

use async_trait::async_trait;
use mixdog_core_api::CoreError;
use serde_json::Value;
use serde_json::json;

use super::*;
use mixdog_core_base::support::testing::request;
use mixdog_core_base::support::testing::scopes;
use mixdog_core_base::support::testing::value;
use mixdog_core_base::support::testing::with_op;

mod setup_actions;

struct Modes(Mutex<String>);

#[async_trait]
impl InstructionFilesMode for Modes {
    async fn set(&self, mode: &str) -> Result<Value, ToolModulesError> {
        if !["all", "agents", "claude", "off"].contains(&mode) {
            return Err(ToolModulesError::InvalidArgument("Instruction files must be one of all, agents, claude, off.".to_owned()));
        }
        *self.0.lock().unwrap() = mode.to_owned();
        Ok(json!({ "instructionFiles": mode }))
    }

    async fn current(&self) -> Value {
        json!({ "instructionFiles": *self.0.lock().unwrap() })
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

struct StubPreview;

#[async_trait]
impl HarnessPreview for StubPreview {
    async fn preview(&self, request: HarnessPreviewRequest) -> Result<Value, String> {
        Ok(json!({
            "role": request.role.unwrap_or_else(|| "lead".into()),
            "model": request.model,
            "projectId": request.project_id,
            "text": "preview",
            "sections": [],
            "tailReminders": [],
        }))
    }

    async fn list_tools(&self) -> Result<Value, String> {
        let row = |id: &str| json!({ "id": id, "group": "files", "automatic": false, "disabled": false, "featureBlocked": false });
        Ok(json!([row("read"), row("shell"), row("memory"), row("mcp__srv__x")]))
    }
}

struct Rig {
    service: Arc<InstructionsService>,
    announced: Arc<Announced>,
    modes: Arc<Modes>,
    data: tempfile::TempDir,
    _shipped: Option<tempfile::TempDir>,
    next_op: u64,
}

impl Rig {
    async fn call(&mut self, method: &'static str, params: Value) -> Result<Value, CoreError> {
        let mutating = !method.contains("list") && !method.contains("get") && !method.contains("preview");
        let (params, op) = if mutating {
            self.next_op += 1;
            (with_op(params, self.next_op), Some(self.next_op))
        } else {
            (params, None)
        };
        value(&*self.service, request(method, params, op)).await
    }
}

/// The code and the message of a refusal, as the wire carries them.
fn refusal(error: CoreError) -> (Option<String>, String) {
    match error {
        CoreError::DomainError { code, message: Some(message), detail: None, .. } => (code.map(|c| c.to_string()), message.to_string()),
        other => panic!("unexpected error {other:?}"),
    }
}

/// Node's `rmSync` refuses a directory with `ERR_FS_EISDIR` before any syscall.
#[test]
fn removing_a_directory_is_refused_as_node_refuses_it() {
    let dir = tempfile::tempdir().unwrap();
    let failure = mixdog_core_base::support::remove_file_forced(dir.path()).unwrap_err();
    let (code, message) = refusal(mixdog_core_base::support::io_failure("instructions", &failure));
    assert_eq!(code.as_deref(), Some("ERR_FS_EISDIR"));
    assert_eq!(message, format!("Path is a directory: rm returned EISDIR (is a directory) {}", dir.path().display()));
}

/// [`write_atomic`] as a durability-lane job.
fn write_on_lane(path: &std::path::Path, bytes: &[u8], backup: bool) -> Result<(), mixdog_core_base::support::FsFailure> {
    use mixdog_rt::LaneToken;
    let (path, bytes) = (path.to_owned(), bytes.to_vec());
    tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(async {
        mixdog_rt::testing::tokens()
            .durability_io
            .submit(&tokio_util::sync::CancellationToken::new(), move |lane| write_atomic(lane, &path, &bytes, backup))
            .unwrap()
            .await
            .unwrap()
    })
}
#[test]
fn writers_of_one_file_never_collide_on_a_temp_name() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("orchestration").join("none.md");
    let barrier = Arc::new(std::sync::Barrier::new(16));
    let writers: Vec<_> = (0..16)
        .map(|n| {
            let (path, barrier) = (path.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                (0..25).try_for_each(|i| write_on_lane(&path, format!("writer {n} round {i}\n").as_bytes(), true))
            })
        })
        .collect();
    for writer in writers {
        writer.join().unwrap().unwrap();
    }
    assert!(std::fs::read_to_string(&path).unwrap().starts_with("writer "));
    let mut names: Vec<String> =
        std::fs::read_dir(path.parent().unwrap()).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    assert_eq!(names, ["none.md", "none.md.bak"]);
}

#[test]
fn a_failed_write_reads_as_the_node_error_of_the_same_step() {
    use mixdog_core_base::support::FsFailure;
    use mixdog_core_base::support::FsStep;
    use mixdog_core_base::support::io_failure;

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("none.md");
    // Node: `rename '<tmp>' -> '<target>'`, EPERM on Windows (libuv's ACCESS_DENIED) over a read-only file, EISDIR elsewhere
    // over a directory that holds a file. (On Windows the rename over a directory is retried for seconds first.)
    if cfg!(windows) {
        std::fs::write(&target, "x").unwrap();
        mixdog_testkit::set_readonly(&target, true);
    } else {
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("inner"), "x").unwrap();
    }
    let failure = write_on_lane(&target, b"text", false).unwrap_err();
    let (code, description) = if cfg!(windows) { ("EPERM", "operation not permitted") } else { ("EISDIR", "illegal operation on a directory") };
    let (got_code, message) = refusal(io_failure("instructions", &failure));
    assert_eq!(got_code.as_deref(), Some(code));
    let shape = regex::Regex::new(&format!(
        "^{code}: {description}, rename '{}\\.mixdog-tmp-[0-9a-f]{{16}}' -> '{}'$",
        regex::escape(&target.display().to_string()),
        regex::escape(&target.display().to_string()),
    ))
    .unwrap();
    assert!(shape.is_match(&message), "{message}");
    // No temp file is left behind.
    let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(left, ["none.md"]);

    // The other steps, with the syscall each is in Node.
    let denied = |step| FsFailure { error: std::io::ErrorKind::NotFound.into(), step };
    let said = |step| refusal(io_failure("instructions", &denied(step))).1;
    let p = || std::path::PathBuf::from("/d/none.md");
    assert_eq!(said(FsStep::Mkdir(p())), "ENOENT: no such file or directory, mkdir '/d/none.md'");
    assert_eq!(said(FsStep::Open(p())), "ENOENT: no such file or directory, open '/d/none.md'");
    assert_eq!(said(FsStep::Read), "ENOENT: no such file or directory, read");
    assert_eq!(said(FsStep::Write), "ENOENT: no such file or directory, write");
    assert_eq!(said(FsStep::Fsync), "ENOENT: no such file or directory, fsync");
    assert_eq!(said(FsStep::Unlink(p())), "ENOENT: no such file or directory, unlink '/d/none.md'");
    assert_eq!(said(FsStep::Rename(p(), "/d/b".into())), "ENOENT: no such file or directory, rename '/d/none.md' -> '/d/b'");
}

const SAMPLE_SHIPPED_MODEL_RULE: &str = "---\nid: sample-shipped\nlabel: Sample Shipped\nmodel: sample-model\nrole: lead, bot\n---\n\nKeep replies concise.\n";

async fn rig_with_shipped_rules(shipped_rules: std::path::PathBuf, _shipped: Option<tempfile::TempDir>) -> Rig {
    let data = tempfile::tempdir().unwrap();
    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src");
    let announced = Arc::new(Announced::default());
    let modes = Arc::new(Modes(Mutex::new("off".into())));
    let service = InstructionsService::new(
        InstructionPaths {
            shipped_orchestration: shipped.join("orchestration"),
            shipped_output_styles: shipped.join("output-styles"),
            shipped_rules,
            shipped_harness: mixdog_core_config::harness::shipped_presets_dir(&shipped),
            data_dir: data.path().to_owned(),
        },
        modes.clone(),
        announced.clone(),
        Arc::new(StubPreview),
        scopes(data.path(), "instructions").await,
        &mixdog_rt::testing::tokens(),
    );
    Rig { service, announced, modes, data, _shipped, next_op: 1 }
}

async fn rig() -> Rig {
    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/rules");
    rig_with_shipped_rules(shipped, None).await
}

async fn rig_with_shipped_model_rule(id: &str, markdown: &str) -> Rig {
    let shipped = tempfile::tempdir().unwrap();
    let rules = shipped.path().join("rules");
    std::fs::create_dir_all(rules.join("models")).unwrap();
    std::fs::write(rules.join(format!("models/{id}.md")), markdown).unwrap();
    rig_with_shipped_rules(rules, Some(shipped)).await
}
#[tokio::test(flavor = "multi_thread")]
async fn a_mutation_waits_for_the_lock_of_its_file() {
    let rig = rig().await;
    let user = rig.data.path().join("orchestration/none.md");
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let holder = std::thread::spawn(move || {
        let lock = path_lock(&user);
        let _held = lock.lock().unwrap();
        held_tx.send(()).unwrap();
        release_rx.recv().unwrap();
    });
    held_rx.recv().unwrap();
    let service = rig.service.clone();
    let mut save = tokio::spawn(async move {
        let params = with_op(json!({ "input": { "group": "delegation", "id": "none", "body": "Locked" } }), 3);
        value(&*service, request("instructions/saveInstructionFile", params, Some(3))).await
    });
    // The check and the write of another mutation of the same file are in progress.
    assert!(mixdog_rt::time::timeout(std::time::Duration::from_millis(200), &mut save).await.is_err());
    release_tx.send(()).unwrap();
    holder.join().unwrap();
    assert_eq!(save.await.unwrap().unwrap()["body"], "Locked");
}
#[tokio::test]
async fn a_replayed_result_too_large_to_store_is_read_on_the_lane() {
    let rig = rig().await;
    let params = with_op(json!({ "input": { "group": "delegation", "id": "none", "body": "a".repeat(20_000) } }), 4);
    value(&*rig.service, request("instructions/saveInstructionFile", params.clone(), Some(4))).await.unwrap();
    // The lane drops a job whose caller is gone before it starts; a read made on the runtime
    // worker instead would not notice.
    let duplicate = request("instructions/saveInstructionFile", params, Some(4));
    duplicate.ctx.cancel.cancel();
    let error = value(&*rig.service, duplicate).await.unwrap_err();
    assert!(matches!(error, CoreError::Cancelled { .. }), "{error:?}");
}
#[tokio::test]
async fn a_repeated_op_changes_once_and_answers_the_same() {
    let mut rig = rig().await;
    let params = with_op(json!({ "input": { "group": "delegation", "id": "none", "body": "Once" } }), 9);
    let first = value(&*rig.service, request("instructions/saveInstructionFile", params.clone(), Some(9))).await.unwrap();
    let again = value(&*rig.service, request("instructions/saveInstructionFile", params, Some(9))).await.unwrap();
    assert_eq!(first, again);
    assert_eq!(*rig.announced.0.lock().unwrap(), 1);
    let _ = &mut rig;
}
#[tokio::test]
async fn the_mode_is_validated_and_stored_by_the_tool_modules() {
    let mut rig = rig().await;
    let set = rig.call("instructions/setInstructionFiles", json!({ "mode": "claude" })).await.unwrap();
    assert_eq!(set, json!({ "instructionFiles": "claude" }));
    assert_eq!(*rig.modes.0.lock().unwrap(), "claude");
    let refused = rig.call("instructions/setInstructionFiles", json!({ "mode": "everything" })).await.unwrap_err();
    assert_eq!(refusal(refused).1, "Instruction files must be one of all, agents, claude, off.");
}

impl Rig {
    async fn save(&mut self, input: Value) -> Result<Value, CoreError> {
        self.call("instructions/saveInstructionFile", json!({ "input": input })).await
    }

    async fn get(&mut self, group: &str, id: &str) -> Result<Value, CoreError> {
        self.call("instructions/getInstructionFile", json!({ "group": group, "id": id })).await
    }

    async fn reset(&mut self, group: &str, id: &str, expected: Option<&Value>) -> Result<Value, CoreError> {
        let mut params = json!({ "group": group, "id": id });
        if let Some(expected) = expected {
            params["expectedRevision"] = expected.clone();
        }
        self.call("instructions/resetInstructionFile", params).await
    }

    /// Every file under the archive, as paths below its operation folder.
    fn archived(&self) -> Vec<String> {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() { walk(&path, out) } else { out.push(path) }
            }
        }
        let root = self.data.path().join("harness").join("archive");
        let mut files = Vec::new();
        walk(&root, &mut files);
        files
            .iter()
            .filter_map(|path| path.strip_prefix(&root).ok())
            .map(|relative| relative.components().skip(1).map(|part| part.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
            .collect()
    }
}

fn code_of(error: CoreError) -> String {
    refusal(error).0.unwrap_or_default()
}

/// The unfiltered list carries the upstream groups, then the active choice and one item per preset, without any rule
/// body; the `harness` group lists those alone.
#[tokio::test]
async fn the_list_adds_the_active_choice_and_each_preset() {
    let mut rig = rig().await;
    let items = rig.call("instructions/listInstructionFiles", json!({})).await.unwrap();
    let items = items.as_array().unwrap();
    let harness: Vec<&Value> = items.iter().filter(|item| item["group"] == "harness").collect();
    assert_eq!(harness.len(), 3);
    assert!(items[items.len() - 3..].iter().all(|item| item["group"] == "harness"), "the presets close the list");
    assert!(items.iter().any(|item| item["group"] == "delegation") && items.iter().any(|item| item["group"] == "shared"));
    let only = rig.call("instructions/listInstructionFiles", json!({ "group": "harness" })).await.unwrap();
    assert_eq!(only.as_array().map(Vec::len), Some(3));
    assert_eq!(rig.call("instructions/listInstructionFiles", json!({ "group": "delegation" })).await.unwrap().as_array().map(Vec::len), Some(4));
    assert_eq!((harness[0]["id"].clone(), harness[0]["presetId"].clone()), (json!("active"), json!("mixdog")));
    assert_eq!(harness[0]["roleOverrides"], json!({}), "the capability signal is there even with no override");
    let mixdog = harness[1];
    assert_eq!((mixdog["id"].clone(), mixdog["label"].clone(), mixdog["mode"].clone(), mixdog["active"].clone()), (json!("mixdog"), json!("Mixdog 기본"), json!("none"), json!(true)));
    let freedog = harness[2];
    assert_eq!(freedog["id"], "freedog");
    assert_eq!((freedog["shipped"].clone(), freedog["readOnly"].clone(), freedog["active"].clone()), (json!(true), json!(true), json!(false)));
    assert_eq!((freedog["base"].clone(), freedog["mode"].clone(), freedog["disabled"].clone()), (json!("mixdog"), json!("replace"), json!(["shared/52-plan"])));
    assert_eq!(freedog["inertKeys"], json!(["skills", "compaction.auto", "compaction.autoCompactTokenLimit", "compaction.timeoutMs"]));
    assert!(freedog["contentRevision"].as_str().is_some_and(|revision| revision.len() == 24));
    assert!(freedog.get("blocks").is_none() && freedog.get("problem").is_none(), "{freedog}");
    assert!(items.iter().all(|item| item.get("body").is_none() || item["group"] != "harness"));
}

/// Preset and rule ids outside the allowlist, or naming nothing listed, are refused; nothing is written for them.
#[tokio::test]
async fn ids_outside_the_allowlist_are_refused() {
    let mut rig = rig().await;
    for (group, id) in [
        ("harness", "../x"),
        ("harness", "Bad"),
        ("harness", "nope"),
        ("rule", "../freedog/shared/00-core"),
        ("rule", "freedog/shared/../../x"),
        ("rule", "freedog/agent/AGENT"),
        ("rule", "freedog/shared/nope"),
        ("rule", "freedog"),
    ] {
        assert!(rig.get(group, id).await.is_err(), "{group} {id}");
    }
    assert!(rig.save(json!({ "group": "harness", "id": "active", "presetId": "../x" })).await.is_err());
    assert!(rig.save(json!({ "group": "harness", "id": "lkg", "cloneFrom": "mixdog" })).await.is_err());
    assert!(rig.save(json!({ "group": "harness", "id": "../evil", "cloneFrom": "mixdog" })).await.is_err());
    assert!(rig.save(json!({ "group": "rule", "id": "../evil/shared/a", "body": "x" })).await.is_err());
    assert!(!rig.data.path().join("harness").exists(), "a refused write leaves no file");
}

/// The shipped presets are read-only: their rules are read with their own text and every write is refused.
#[tokio::test]
async fn the_shipped_presets_are_read_only() {
    let mut rig = rig().await;
    let lead = rig.get("rule", "freedog/lead/LEAD").await.unwrap();
    assert_eq!((lead["readOnly"].clone(), lead["userOverride"].clone(), lead["modified"].clone()), (json!(true), json!(false), json!(false)));
    assert!(lead["body"].as_str().unwrap().contains("- You are Mixdog, a coding agent."));
    assert_eq!(lead["body"], lead["defaultBody"]);
    let shipped_rule = rig.get("rule", "mixdog/shared/52-plan").await.unwrap();
    assert_eq!(shipped_rule["readOnly"], true);
    let refusals = [
        rig.save(json!({ "group": "rule", "id": "freedog/shared/00-core", "body": "Mine." })).await,
        rig.save(json!({ "group": "rule", "id": "mixdog/shared/52-plan", "body": "Mine." })).await,
        rig.save(json!({ "group": "harness", "id": "freedog", "preset": { "label": "Mine" } })).await,
        rig.reset("rule", "freedog/shared/00-core", None).await,
        rig.reset("harness", "freedog", None).await,
        rig.reset("harness", "mixdog", None).await,
    ];
    for refused in refusals {
        assert_eq!(code_of(refused.unwrap_err()), "HARNESS_PRESET_READONLY");
    }
    let freedog = rig.get("harness", "freedog").await.unwrap();
    let blocks: Vec<&str> = freedog["blocks"].as_array().unwrap().iter().map(|block| block["id"].as_str().unwrap()).collect();
    assert_eq!(blocks, ["shared/00-core", "shared/10-boundaries", "lead/LEAD"]);
    assert_eq!(freedog["blocks"][2]["locked"], true);
    assert_eq!(freedog["blocks"][2]["tools"], json!(["agent"]));
}

/// A clone is edited block by block: a stale revision is a conflict, a broken identity line is refused, every replaced or
/// reset copy is archived (never deleted), and the last good files are mirrored.
#[tokio::test]
async fn a_cloned_preset_is_edited_with_conflicts_invariants_and_archives() {
    let mut rig = rig().await;
    let cloned = rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog", "label": "My Lite" })).await.unwrap();
    assert_eq!((cloned["label"].clone(), cloned["base"].clone(), cloned["readOnly"].clone(), cloned["mode"].clone()), (json!("My Lite"), json!("freedog"), json!(false), json!("replace")));
    assert_eq!(rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog" })).await.map(drop).map_err(code_of), Err("INSTRUCTION_FILE_CONFLICT".to_owned()));

    let id = "my-lite/shared/00-core";
    let shipped = rig.get("rule", id).await.unwrap();
    assert_eq!((shipped["userOverride"].clone(), shipped["readOnly"].clone()), (json!(false), json!(false)));
    let saved = rig.save(json!({ "group": "rule", "id": id, "body": "Lite core.", "expectedRevision": shipped["revision"] })).await.unwrap();
    assert_eq!((saved["body"].clone(), saved["userOverride"].clone(), saved["modified"].clone()), (json!("Lite core."), json!(true), json!(true)));
    assert_eq!(saved["defaultBody"], shipped["body"]);
    assert!(saved["path"].is_string());
    let stale = rig.save(json!({ "group": "rule", "id": id, "body": "Other.", "expectedRevision": shipped["revision"] })).await.unwrap_err();
    assert_eq!(code_of(stale), "INSTRUCTION_FILE_CONFLICT");
    let lost = rig.save(json!({ "group": "rule", "id": "my-lite/lead/LEAD", "body": "# Lead\n\n- You are someone else.\n- More." })).await.unwrap_err();
    assert_eq!(code_of(lost), "HARNESS_INVARIANT");
    let marker = rig.save(json!({ "group": "rule", "id": id, "body": "<!-- tools: agent\n- Broken marker." })).await.unwrap_err();
    assert_eq!(code_of(marker), "HARNESS_INVARIANT");

    let again = rig.save(json!({ "group": "rule", "id": id, "body": "Lite core, again.", "expectedRevision": saved["revision"] })).await.unwrap();
    assert_eq!(again["body"], "Lite core, again.");
    assert!(rig.archived().iter().any(|path| path == "presets/my-lite/rules/shared/00-core.md"), "{:?}", rig.archived());
    assert_eq!(std::fs::read_to_string(rig.data.path().join("harness/lkg/my-lite/rules/shared/00-core.md")).unwrap(), "Lite core, again.\n");

    let reset = rig.reset("rule", id, Some(&again["revision"])).await.unwrap();
    assert_eq!((reset["userOverride"].clone(), reset["body"].clone()), (json!(false), shipped["body"].clone()));
    assert!(!rig.data.path().join("harness/presets/my-lite/rules/shared/00-core.md").exists());
    let archived = rig.archived();
    assert_eq!(archived.iter().filter(|path| *path == "presets/my-lite/rules/shared/00-core.md").count(), 2, "{archived:?}");
    assert!(archived.iter().any(|path| path == "lkg/my-lite/rules/shared/00-core.md"), "the stale last good copy is archived: {archived:?}");
    assert!(rig.reset("rule", id, None).await.is_err(), "no copy is left to reset");

    let same = rig.save(json!({ "group": "rule", "id": id, "body": shipped["body"].clone() })).await.unwrap();
    assert_eq!(same["userOverride"], false, "a text equal to the default writes no copy");
}

/// A user-only rule listed in `rules.disabled` cannot be reset: its removal would leave the preset naming a block it lacks.
#[tokio::test]
async fn resetting_a_disabled_user_only_rule_is_refused_and_leaves_the_preset_valid() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog", "label": "Lite" })).await.unwrap();
    let rule = rig.data.path().join("harness/presets/lite/rules/shared/90-custom.md");
    std::fs::create_dir_all(rule.parent().unwrap()).unwrap();
    std::fs::write(&rule, "Custom rule.\n").unwrap();
    rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": ["shared/90-custom"] } } })).await.unwrap();

    let refused = rig.reset("rule", "lite/shared/90-custom", None).await.unwrap_err();
    assert_eq!(code_of(refused), "HARNESS_INVARIANT");
    assert!(rule.exists(), "a refused reset leaves the copy in place");
    assert!(rig.archived().iter().all(|path| !path.ends_with("shared/90-custom.md")), "{:?}", rig.archived());
    assert!(rig.save(json!({ "group": "rule", "id": "lite/shared/00-core", "body": "Lite core." })).await.is_ok(), "the preset still takes edits");
}

/// `preset` changes the label, `appliesTo` and `rules` and keeps every other key; a protected block cannot be disabled.
#[tokio::test]
async fn a_preset_patch_keeps_the_other_keys_and_validates_the_result() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog", "label": "Lite" })).await.unwrap();
    let before = rig.get("harness", "lite").await.unwrap();
    let patched = rig
        .save(json!({ "group": "harness", "id": "lite", "preset": { "label": "Renamed", "rules": { "disabled": ["shared/00-core"] } }, "expectedRevision": before["revision"] }))
        .await
        .unwrap();
    assert_eq!(patched["label"], "Renamed");
    assert_eq!(patched["disabled"], json!(["shared/00-core", "shared/52-plan"]));
    assert_eq!(patched["blocks"][0]["disabled"], true);
    assert_ne!(patched["contentRevision"], before["contentRevision"]);
    let stored: Value = serde_json::from_str(&std::fs::read_to_string(rig.data.path().join("harness/presets/lite/preset.json")).unwrap()).unwrap();
    assert_eq!((stored["rules"]["mode"].clone(), stored["tools"]["eager"]["native"][0].clone()), (json!("replace"), json!("shell")));
    let stale = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "label": "X" }, "expectedRevision": before["revision"] })).await.unwrap_err();
    assert_eq!(code_of(stale), "INSTRUCTION_FILE_CONFLICT");
    let protected = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": ["lead/LEAD"] } } })).await.unwrap_err();
    assert_eq!(code_of(protected), "HARNESS_INVARIANT");
    let models = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "appliesTo": { "models": ["claude-opus-5*"] } } })).await.unwrap();
    assert_eq!(models["appliesTo"], json!({ "roles": ["lead", "@assigned"], "models": ["claude-opus-5*"] }), "a partial appliesTo keeps its roles");
    assert_eq!(models["disabled"], json!(["shared/00-core", "shared/52-plan"]));
    assert!(rig.save(json!({ "group": "harness", "id": "lite", "preset": { "tools": {} } })).await.is_err());
    assert!(rig.archived().iter().any(|path| path == "presets/lite/preset.json"));
}

/// Activation names the preset new conversations take; the active preset cannot be reset; a preset whose own files break
/// is read from its last good copy with the problem shown and cannot be edited until it is reset.
#[tokio::test]
async fn activation_reset_and_last_known_good_fallback() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog", "label": "My Lite" })).await.unwrap();
    let active = rig.save(json!({ "group": "harness", "id": "active", "presetId": "my-lite" })).await.unwrap();
    assert_eq!(active["presetId"], "my-lite");
    assert_eq!(code_of(rig.reset("harness", "my-lite", None).await.unwrap_err()), "HARNESS_PRESET_ACTIVE");
    assert!(rig.save(json!({ "group": "harness", "id": "active", "presetId": "nope" })).await.is_err());

    std::fs::write(rig.data.path().join("harness/presets/my-lite/preset.json"), "{ broken").unwrap();
    let fallback = rig.get("harness", "my-lite").await.unwrap();
    assert_eq!(fallback["problem"], "invalid");
    assert!(fallback["diagnostics"].as_array().is_some_and(|lines| !lines.is_empty()));
    assert_eq!(fallback["blocks"].as_array().map(Vec::len), Some(3), "the last good copy still composes");
    let edit = rig.save(json!({ "group": "rule", "id": "my-lite/shared/00-core", "body": "Edit." })).await.unwrap_err();
    assert_eq!(code_of(edit), "HARNESS_INVARIANT");

    rig.save(json!({ "group": "harness", "id": "active", "presetId": "mixdog" })).await.unwrap();
    let archived = rig.reset("harness", "my-lite", None).await.unwrap();
    assert_eq!(archived, json!({ "group": "harness", "id": "my-lite", "archived": true }), "a whole preset is answered as archived, not read back");
    let listed: Vec<String> = rig.archived();
    assert!(!rig.data.path().join("harness/presets/my-lite").exists());
    assert!(listed.iter().any(|path| path == "presets/my-lite/preset.json") && listed.iter().any(|path| path == "lkg/my-lite/preset.json"), "{listed:?}");
    assert!(rig.get("harness", "my-lite").await.is_err());
    let back = rig.reset("harness", "active", None).await.unwrap();
    assert_eq!(back["presetId"], "mixdog");
    assert!(!rig.data.path().join("harness/active.json").exists());
}

/// A change is validated as the preset will stand before anything is written: a mixdog clone cannot switch to replace,
/// a protected block cannot be dropped, and a refused change leaves the files and the archive as they were.
#[tokio::test]
async fn a_refused_change_writes_and_archives_nothing() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "plain", "cloneFrom": "mixdog" })).await.unwrap();
    let file = rig.data.path().join("harness/presets/plain/preset.json");
    let before = std::fs::read(&file).unwrap();
    let replace = rig.save(json!({ "group": "harness", "id": "plain", "preset": { "rules": { "mode": "replace" } } })).await.unwrap_err();
    assert_eq!(code_of(replace), "HARNESS_INVARIANT");
    assert_eq!(std::fs::read(&file).unwrap(), before);

    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog" })).await.unwrap();
    let boundaries = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": ["shared/10-boundaries"] } } })).await.unwrap_err();
    assert_eq!(code_of(boundaries), "HARNESS_INVARIANT");
    let lead = rig.save(json!({ "group": "rule", "id": "lite/lead/LEAD", "body": "# Lead\n\n- Someone else." })).await.unwrap_err();
    assert_eq!(code_of(lead), "HARNESS_INVARIANT");
    assert!(!rig.data.path().join("harness/presets/lite/rules").exists());
    assert!(rig.archived().is_empty(), "{:?}", rig.archived());
}

/// The id of an archived preset is not given again: conversations still run on it. The list names it for the editor.
#[tokio::test]
async fn an_archived_presets_id_is_not_given_again() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "preset-1", "cloneFrom": "freedog", "label": "하나" })).await.unwrap();
    rig.reset("harness", "preset-1", None).await.unwrap();
    let again = rig.save(json!({ "group": "harness", "id": "preset-1", "cloneFrom": "freedog", "label": "둘" })).await.unwrap_err();
    assert_eq!(code_of(again), "INSTRUCTION_FILE_CONFLICT");
    assert!(!rig.data.path().join("harness/presets/preset-1").exists());
    let listed = rig.call("instructions/listInstructionFiles", json!({ "group": "harness" })).await.unwrap();
    assert_eq!(listed[0]["archivedIds"], json!(["preset-1"]));
    assert!(rig.save(json!({ "group": "harness", "id": "preset-2", "cloneFrom": "freedog" })).await.is_ok());
    assert!(rig.save(json!({ "group": "harness", "id": "aux", "cloneFrom": "freedog" })).await.is_err(), "a device name cannot be exported");
}

/// A rule the preset switched off and an update took away leaves the preset usable and editable, and is named; a change
/// that adds an id naming no rule is refused.
#[tokio::test]
async fn a_switched_off_rule_an_update_took_away_leaves_the_preset_editable() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog" })).await.unwrap();
    let file = rig.data.path().join("harness/presets/lite/preset.json");
    let mut raw: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    raw["rules"]["disabled"] = json!(["shared/99-gone"]);
    std::fs::write(&file, raw.to_string()).unwrap();
    let item = rig.get("harness", "lite").await.unwrap();
    assert!(item.get("problem").is_none(), "{item}");
    assert_eq!(item["unknownDisabled"], json!(["shared/99-gone"]));
    rig.save(json!({ "group": "rule", "id": "lite/shared/00-core", "body": "Lite core." })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": ["shared/99-gone", "shared/00-core"] } } })).await.unwrap();
    let typo = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": ["shared/98-typo"] } } })).await.unwrap_err();
    assert_eq!(code_of(typo), "HARNESS_INVARIANT");
    let repaired = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": [] } } })).await.unwrap();
    assert!(repaired.get("unknownDisabled").is_none(), "{repaired}");
}

/// A section the preset does not hold starts from what it inherits: a partial `appliesTo` keeps the inherited roles and
/// a `disabled` list keeps the inherited mode. A document with a byte-order mark is patched like any other.
#[tokio::test]
async fn a_patch_starts_from_the_inherited_sections() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog" })).await.unwrap();
    let file = rig.data.path().join("harness/presets/lite/preset.json");
    let mut raw: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    let fields = raw.as_object_mut().unwrap();
    fields.remove("appliesTo");
    fields.remove("rules");
    std::fs::write(&file, format!("\u{feff}{raw}")).unwrap();
    let inherited = rig.get("harness", "lite").await.unwrap();
    assert!(inherited.get("problem").is_none(), "{inherited}");

    let models = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "appliesTo": { "models": ["claude-opus-5*"] } } })).await.unwrap();
    assert_eq!(models["appliesTo"], json!({ "roles": ["lead", "@assigned"], "models": ["claude-opus-5*"] }));
    let disabled = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "rules": { "disabled": ["shared/00-core"] } } })).await.unwrap();
    assert_eq!((disabled["mode"].clone(), disabled["disabled"].clone()), (json!("replace"), json!(["shared/00-core", "shared/52-plan"])));
    let stored: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert!(stored["rules"].get("mode").is_none(), "the inherited mode is not written: {stored}");
}

/// A clone of a user preset takes every file of it; the last good copy holds only validated files; each archiving
/// operation gets a folder of its own.
#[tokio::test]
async fn clones_last_good_copies_and_archive_folders_hold_whole_states() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog" })).await.unwrap();
    for body in ["One.", "Two.", "Three."] {
        rig.save(json!({ "group": "rule", "id": "lite/shared/00-core", "body": body })).await.unwrap();
    }
    let metas = rig.archived().iter().filter(|path| *path == "meta.json").count();
    assert_eq!(metas, 2, "two replaced copies, two folders: {:?}", rig.archived());

    let copy = rig.save(json!({ "group": "harness", "id": "lite-copy", "cloneFrom": "lite" })).await.unwrap();
    assert!(copy.get("problem").is_none(), "{copy}");
    assert_eq!(std::fs::read_to_string(rig.data.path().join("harness/presets/lite-copy/rules/shared/00-core.md")).unwrap(), "Three.\n");
    let presets: Vec<String> = std::fs::read_dir(rig.data.path().join("harness/presets")).unwrap().flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    assert!(presets.iter().all(|name| !name.starts_with(".staging")), "{presets:?}");

    let lkg = rig.data.path().join("harness/lkg/lite/rules/shared/10-boundaries.md");
    std::fs::write(rig.data.path().join("harness/presets/lite/rules/shared/10-boundaries.md"), "<!-- tools: agent\n- Broken marker.\n").unwrap();
    let refused = rig.save(json!({ "group": "harness", "id": "lite", "preset": { "label": "Renamed" } })).await.unwrap_err();
    assert_eq!(code_of(refused), "HARNESS_INVARIANT");
    assert!(!lkg.exists(), "an invalid file never enters the last good copy");
}

/// A rule folder that is there but cannot be listed is a failure, never an empty folder: a clone of the preset is refused
/// and its last good copy stays as it was.
#[tokio::test]
async fn an_unlistable_rule_folder_refuses_the_clone() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog" })).await.unwrap();
    rig.save(json!({ "group": "rule", "id": "lite/shared/00-core", "body": "Mine." })).await.unwrap();
    let lkg_core = rig.data.path().join("harness/lkg/lite/rules/shared/00-core.md");
    assert_eq!(std::fs::read_to_string(&lkg_core).unwrap(), "Mine.\n");
    // A file where a rule folder belongs: listing it fails, and the failure is not that nothing is there.
    let lead = rig.data.path().join("harness/presets/lite/rules/lead");
    std::fs::write(&lead, "not a folder").unwrap();
    let error = std::fs::read_dir(&lead).expect_err("a file is not listed as a folder");
    assert_ne!(error.kind(), std::io::ErrorKind::NotFound, "the platform reports the file as absent: {error}");

    let refused = rig.save(json!({ "group": "harness", "id": "lite-copy", "cloneFrom": "lite" })).await.unwrap_err();
    assert_eq!(code_of(refused), "HARNESS_INVARIANT");
    assert!(!rig.data.path().join("harness/presets/lite-copy").exists());
    let edit = rig.save(json!({ "group": "rule", "id": "lite/shared/00-core", "body": "Other." })).await.unwrap_err();
    assert_eq!(code_of(edit), "HARNESS_INVARIANT");
    assert_eq!(std::fs::read_to_string(&lkg_core).unwrap(), "Mine.\n");
}

/// Only a shipped or user preset id can be the active one; `lkg` and `archive` are folders, not presets.
#[tokio::test]
async fn reserved_ids_are_never_active() {
    let mut rig = rig().await;
    for reserved in ["lkg", "archive"] {
        assert!(rig.save(json!({ "group": "harness", "id": "active", "presetId": reserved })).await.is_err(), "{reserved}");
        std::fs::create_dir_all(rig.data.path().join("harness")).unwrap();
        std::fs::write(rig.data.path().join("harness/active.json"), format!("{{\"presetId\":\"{reserved}\"}}")).unwrap();
        let active = rig.get("harness", "active").await.unwrap();
        assert_eq!(active["presetId"], "mixdog", "{reserved}");
        assert!(active.get("problem").is_some(), "{active}");
    }
}

fn stored_active(rig: &Rig, rel: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(rig.data.path().join(rel)).unwrap()).unwrap()
}

/// A caller that sends no `roleOverrides` keeps the stored ones; an empty object clears them; both files are published
/// together and the listing shows which roles each preset serves.
#[tokio::test]
async fn a_legacy_activation_keeps_role_overrides_and_an_empty_object_clears_them() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog", "label": "My Lite" })).await.unwrap();
    let saved = rig
        .save(json!({ "group": "harness", "id": "active", "presetId": "mixdog", "roleOverrides": { "reviewer": "my-lite", "lead": "freedog" } }))
        .await
        .unwrap();
    assert_eq!((saved["presetId"].clone(), saved["roleOverrides"].clone()), (json!("mixdog"), json!({ "lead": "freedog", "reviewer": "my-lite" })));
    let want = json!({ "presetId": "mixdog", "roleOverrides": { "lead": "freedog", "reviewer": "my-lite" } });
    assert_eq!(stored_active(&rig, "harness/active.json"), want);
    assert_eq!(stored_active(&rig, "harness/lkg/active.json"), want);

    let items = rig.call("instructions/listInstructionFiles", json!({})).await.unwrap();
    let roles_of = |id: &str| items.as_array().unwrap().iter().find(|item| item["group"] == "harness" && item["id"] == id).unwrap()["activeRoles"].clone();
    assert_eq!((roles_of("freedog"), roles_of("my-lite"), roles_of("mixdog")), (json!(["lead"]), json!(["reviewer"]), json!([])));

    let legacy = rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog" })).await.unwrap();
    assert_eq!((legacy["presetId"].clone(), legacy["roleOverrides"].clone()), (json!("freedog"), json!({ "lead": "freedog", "reviewer": "my-lite" })));
    assert_eq!(stored_active(&rig, "harness/active.json")["roleOverrides"], json!({ "lead": "freedog", "reviewer": "my-lite" }));

    let cleared = rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog", "roleOverrides": {} })).await.unwrap();
    assert_eq!(cleared["roleOverrides"], json!({}));
    assert_eq!(stored_active(&rig, "harness/active.json"), json!({ "presetId": "freedog" }));
    assert_eq!(stored_active(&rig, "harness/lkg/active.json"), json!({ "presetId": "freedog" }));
}

/// A role key that is not a canonical agent id, a target that is not a usable preset and a `roleOverrides` that is not an
/// object are refused whole; a preset that only its last good copy serves is no target.
#[tokio::test]
async fn role_overrides_naming_bad_roles_or_unusable_presets_are_refused() {
    let mut rig = rig().await;
    for overrides in [
        json!({ "Worker": "freedog" }),
        json!({ "../x": "freedog" }),
        json!({ "a b": "freedog" }),
        json!({ "": "freedog" }),
        json!({ "@assigned": "freedog" }),
        json!({ "maintainer": "freedog" }),
        json!({ "worker": "nope" }),
        json!({ "worker": "../x" }),
        json!({ "worker": 7 }),
        json!([]),
        json!(null),
    ] {
        let refused = rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog", "roleOverrides": overrides.clone() })).await;
        assert!(refused.is_err(), "{overrides}");
    }
    assert!(!rig.data.path().join("harness/active.json").exists(), "a refused write leaves no file");

    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog" })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "active", "presetId": "mixdog", "roleOverrides": { "reviewer": "my-lite" } })).await.unwrap();
    let before = std::fs::read(rig.data.path().join("harness/active.json")).unwrap();
    std::fs::write(rig.data.path().join("harness/presets/my-lite/preset.json"), "{ broken").unwrap();
    let kept = rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog" })).await.unwrap_err();
    assert_eq!(code_of(kept), "HARNESS_INVARIANT", "the kept override names a preset only its last good copy serves");
    let named = rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog", "roleOverrides": { "worker": "my-lite" } })).await.unwrap_err();
    assert_eq!(code_of(named), "HARNESS_INVARIANT");
    assert_eq!(std::fs::read(rig.data.path().join("harness/active.json")).unwrap(), before);
    let cleared = rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog", "roleOverrides": {} })).await.unwrap();
    assert_eq!(cleared["roleOverrides"], json!({}));
}

/// A preset a role override names cannot be reset, as the active one cannot; resetting `active` drops the overrides with
/// it, archiving both files.
#[tokio::test]
async fn a_preset_named_by_a_role_override_cannot_be_reset() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog" })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "active", "presetId": "mixdog", "roleOverrides": { "reviewer": "my-lite" } })).await.unwrap();
    assert_eq!(code_of(rig.reset("harness", "my-lite", None).await.unwrap_err()), "HARNESS_PRESET_ACTIVE");
    assert!(rig.data.path().join("harness/presets/my-lite").exists());

    rig.save(json!({ "group": "harness", "id": "active", "presetId": "mixdog", "roleOverrides": {} })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "other", "cloneFrom": "freedog" })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "active", "presetId": "freedog", "roleOverrides": { "worker": "other" } })).await.unwrap();
    assert_eq!(code_of(rig.reset("harness", "other", None).await.unwrap_err()), "HARNESS_PRESET_ACTIVE");
    assert_eq!(rig.reset("harness", "my-lite", None).await.unwrap(), json!({ "group": "harness", "id": "my-lite", "archived": true }));

    let back = rig.reset("harness", "active", None).await.unwrap();
    assert_eq!((back["presetId"].clone(), back["roleOverrides"].clone()), (json!("mixdog"), json!({})));
    assert!(!rig.data.path().join("harness/active.json").exists());
    let archived = rig.archived();
    assert!(archived.iter().any(|path| path == "active.json") && archived.iter().any(|path| path == "lkg/active.json"), "{archived:?}");
    assert_eq!(rig.reset("harness", "other", None).await.unwrap(), json!({ "group": "harness", "id": "other", "archived": true }));
}

/// Activation waits for the harness folder's lock, which a preset reset holds too.
#[tokio::test(flavor = "multi_thread")]
async fn activation_and_reset_share_one_lock() {
    let rig = rig().await;
    let root = rig.data.path().join("harness");
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let holder = std::thread::spawn(move || {
        let lock = path_lock(&root);
        let _held = lock.lock().unwrap();
        held_tx.send(()).unwrap();
        release_rx.recv().unwrap();
    });
    held_rx.recv().unwrap();
    let service = rig.service.clone();
    let mut activate = tokio::spawn(async move {
        let params = with_op(json!({ "input": { "group": "harness", "id": "active", "presetId": "freedog" } }), 5);
        value(&*service, request("instructions/saveInstructionFile", params, Some(5))).await
    });
    assert!(mixdog_rt::time::timeout(std::time::Duration::from_millis(200), &mut activate).await.is_err());
    release_tx.send(()).unwrap();
    holder.join().unwrap();
    assert_eq!(activate.await.unwrap().unwrap()["presetId"], "freedog");
}

#[tokio::test]
async fn new_groups_model_rule_crud_and_category_reset_work() {
    let mut rig = rig().await;
    let all = rig.call("instructions/listInstructionFiles", json!({})).await.unwrap();
    let entries = all.as_array().unwrap();
    assert!(entries.iter().any(|item| item["group"] == "outputStyle" && item["id"] == "common"));
    assert!(entries.iter().any(|item| item["group"] == "shared" && item["id"] == "05-tool-calls"));
    assert!(entries.iter().any(|item| item["group"] == "role" && item["id"] == "lead"));
    assert!(
        !entries
            .iter()
            .any(|item| item["group"] == "role" && ["lead-identity", "mixy", "lead-persona", "explorer"].contains(&item["id"].as_str().unwrap_or_default()))
    );
    let shipped_models: Vec<&str> = entries.iter().filter(|item| item["group"] == "model").filter_map(|item| item["id"].as_str()).collect();
    assert_eq!(shipped_models, ["opus-5-5-language"], "only the shipped opus language rule starts present");

    let roles_only = rig.call("instructions/listInstructionFiles", json!({ "group": "role" })).await.unwrap();
    assert_eq!(roles_only.as_array().unwrap().len(), 2);

    // Output style `common` override round-trips and removes user file when equal to shipped.
    let common_default = rig.call("instructions/getInstructionFile", json!({ "group": "outputStyle", "id": "common" })).await.unwrap();
    let common_saved = rig
        .call(
            "instructions/saveInstructionFile",
            json!({ "input": { "group": "outputStyle", "id": "common", "body": "Custom shared format.", "expectedRevision": common_default["revision"] } }),
        )
        .await
        .unwrap();
    assert_eq!(common_saved["modified"], true);
    assert_eq!(common_saved["userOverride"], true);
    assert!(common_saved.get("problem").is_none());
    let common_reverted = rig
        .call("instructions/saveInstructionFile", json!({ "input": { "group": "outputStyle", "id": "common", "body": common_default["defaultBody"] } }))
        .await
        .unwrap();
    assert_eq!(common_reverted["userOverride"], false);

    // Custom model rule CRUD and shipped refusal (using a temporary shipped-rule fixture).
    let mut shipped_rig = rig_with_shipped_model_rule("sample-shipped", SAMPLE_SHIPPED_MODEL_RULE).await;
    let listed = shipped_rig.call("instructions/listInstructionFiles", json!({ "group": "model" })).await.unwrap();
    let sample = listed.as_array().unwrap().iter().find(|item| item["id"] == "sample-shipped").expect("fixture shipped rule");
    assert_eq!(sample["shipped"], true);
    assert_eq!(sample["model"], json!(["sample-model"]));

    let created = shipped_rig
        .call(
            "instructions/saveModelRule",
            json!({ "input": { "id": "custom-gpt", "label": "Custom GPT", "model": ["gpt-5"], "body": "Keep answers short." } }),
        )
        .await
        .unwrap();
    assert_eq!(created["shipped"], false);
    assert_eq!(created["label"], "Custom GPT");
    assert!(shipped_rig.call("instructions/saveModelRule", json!({ "input": { "id": "../bad", "body": "x" } })).await.is_err());
    assert!(shipped_rig.call("instructions/deleteModelRule", json!({ "id": "sample-shipped" })).await.is_err());

    // Override shipped model rule + harness meta, then reset `model` category preserving custom rule.
    let _ = shipped_rig
        .call(
            "instructions/saveModelRule",
            json!({ "input": { "id": "sample-shipped", "label": "Sample Shipped", "model": ["sample-model"], "body": "Override." } }),
        )
        .await
        .unwrap();
    std::fs::write(shipped_rig.data.path().join("rules/models/sample-shipped.md.bak"), "bak").unwrap();
    let meta = shipped_rig
        .call(
            "instructions/saveHarnessMeta",
            json!({ "input": { "disabledBlocks": ["model/sample-shipped", "model/custom-gpt", "shared/05-tool-calls"], "order": { "model": ["custom-gpt"] }, "disabledTools": ["shell"] } }),
        )
        .await
        .unwrap();
    assert_eq!(meta["disabledTools"], json!(["shell"]));

    let reset_model = shipped_rig.call("instructions/resetHarnessCategory", json!({ "category": "model" })).await.unwrap();
    assert_eq!(reset_model["removed"], json!(["model/sample-shipped"]));
    assert!(!shipped_rig.data.path().join("rules/models/sample-shipped.md").exists());
    assert!(!shipped_rig.data.path().join("rules/models/sample-shipped.md.bak").exists());
    assert!(shipped_rig.data.path().join("rules/models/custom-gpt.md").exists(), "custom model rule preserved");
    assert_eq!(reset_model["meta"]["disabledBlocks"], json!(["model/custom-gpt", "shared/05-tool-calls"]));
    assert!(reset_model["meta"]["order"].as_object().unwrap().is_empty());

    // Idempotent second reset succeeds with empty `removed`.
    let reset_again = shipped_rig.call("instructions/resetHarnessCategory", json!({ "category": "model" })).await.unwrap();
    assert_eq!(reset_again["removed"], json!([]));

    let deleted = shipped_rig.call("instructions/deleteModelRule", json!({ "id": "custom-gpt" })).await.unwrap();
    assert_eq!(deleted, json!({ "id": "custom-gpt", "deleted": true }));
    assert!(!shipped_rig.data.path().join("rules/models/custom-gpt.md").exists());

    let preview = rig.call("instructions/previewHarness", json!({ "options": { "role": "explorer", "model": "claude-opus-5-5" } })).await.unwrap();
    assert_eq!(preview["role"], "explorer");
}

#[tokio::test]
async fn project_instructions_crud_bridge_strip_catalog_and_reset_preservation() {
    let mut rig = rig().await;

    // `listInstructionFiles` lists `common` even before any file exists on disk.
    let initial = rig.call("instructions/listInstructionFiles", json!({ "group": "project" })).await.unwrap();
    let rows = initial.as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], "common");
    assert_eq!(rows[0]["shipped"], false);
    assert_eq!(rows[0]["custom"], false);
    assert_eq!(rows[0]["body"], "");
    let initial_rev = rows[0]["revision"].as_str().unwrap().to_owned();

    // Save `common`, enforce optimistic-concurrency revision conflict, and save custom project.
    let saved_common = rig
        .call("instructions/saveProjectInstruction", json!({ "input": { "id": "common", "body": "Shared coding rule.", "expectedRevision": initial_rev } }))
        .await
        .unwrap();
    assert_eq!(saved_common["body"], "Shared coding rule.");
    assert_eq!(saved_common["modified"], true);
    assert!(*rig.announced.0.lock().unwrap() >= 1);

    let conflict = rig
        .call("instructions/saveProjectInstruction", json!({ "input": { "id": "common", "body": "Stale.", "expectedRevision": initial_rev } }))
        .await
        .unwrap_err();
    assert_eq!(refusal(conflict).0.as_deref(), Some("INSTRUCTION_FILE_CONFLICT"));

    let alpha_dir = tempfile::tempdir().unwrap();
    let alpha_path = alpha_dir.path().to_str().unwrap().to_owned();
    let saved_alpha = rig
        .call("instructions/saveProjectInstruction", json!({ "input": { "id": "alpha", "label": "Alpha", "projectPath": alpha_path, "body": "Alpha rule." } }))
        .await
        .unwrap();
    assert_eq!(saved_alpha["custom"], true);
    assert_eq!(saved_alpha["path"], alpha_path);
    assert!(rig.call("instructions/saveProjectInstruction", json!({ "input": { "id": "../bad", "body": "x" } })).await.is_err());
    assert!(rig.call("instructions/saveProjectInstruction", json!({ "input": { "id": "alpha", "body": "   " } })).await.is_err());
    assert!(rig.call("instructions/resetInstructionFile", json!({ "group": "project", "id": "alpha" })).await.is_err());

    // `saveHarnessMeta` strips automatic bridge tools; `project/*` disabled blocks survive category resets.
    let meta = rig
        .call("instructions/saveHarnessMeta", json!({ "input": { "disabledBlocks": ["project/alpha"], "disabledTools": ["load_tool", "CALL_TOOL", "grep"] } }))
        .await
        .unwrap();
    assert_eq!(meta["disabledTools"], json!(["grep"]));
    // `classDisabledTools` is accepted as a whole object: unknown classes and bridge tools dropped, a key left out of
    // the patch is gone, other fields kept.
    let meta = rig
        .call("instructions/saveHarnessMeta", json!({ "input": { "classDisabledTools": { "agent": ["shell", "load_tool"], "bot": [], "worker": ["read"] } } }))
        .await
        .unwrap();
    assert_eq!(meta["classDisabledTools"], json!({ "agent": ["shell"], "bot": [] }));
    assert_eq!(meta["disabledTools"], json!(["grep"]));
    // `classToolLoading` round-trips as a whole object holding only overrides: a key the catalog knows takes its exact tool
    // id, one it does not (a server's tool while offline) is kept as given, as `classDisabledTools` keeps names; an unknown
    // class, a bridge tool and an entry equal to the class default are dropped; a value other than `eager`/`deferred` is refused.
    let meta = rig
        .call(
            "instructions/saveHarnessMeta",
            json!({ "input": { "classToolLoading": {
                "lead": { "Memory": "eager", "read": "eager", "load_tool": "deferred", "mcp__srv__x": "eager", "mcp__offline__tool": "eager" },
                "bot": { "react": "deferred" },
                "agent": { " SHELL ": "deferred" },
                "worker": { "read": "deferred" },
            } } }),
        )
        .await
        .unwrap();
    let lead = json!({ "mcp__offline__tool": "eager", "mcp__srv__x": "eager", "memory": "eager" });
    assert_eq!(meta["classToolLoading"], json!({ "agent": { "shell": "deferred" }, "lead": lead }));
    assert_eq!(meta["classDisabledTools"], json!({ "agent": ["shell"], "bot": [] }));
    let read_back = rig.call("instructions/getHarnessMeta", json!({})).await.unwrap();
    assert_eq!(read_back["classToolLoading"], meta["classToolLoading"]);
    // Another class's change saved while that server is still disconnected keeps its override.
    let mut whole = meta["classToolLoading"].clone();
    whole["bot"] = json!({ "shell": "deferred" });
    let meta = rig.call("instructions/saveHarnessMeta", json!({ "input": { "classToolLoading": whole } })).await.unwrap();
    assert_eq!(meta["classToolLoading"]["lead"], lead, "the offline server's override survives");
    assert_eq!(meta["classToolLoading"]["bot"], json!({ "shell": "deferred" }));
    assert!(rig.call("instructions/saveHarnessMeta", json!({ "input": { "classToolLoading": { "lead": { "read": "lazy" } } } })).await.is_err());
    assert!(rig.call("instructions/saveHarnessMeta", json!({ "input": { "classToolLoading": { "lead": ["read"] } } })).await.is_err());

    // Every accepted reset category (including `flow`) leaves user project instructions and `project/*` intact.
    for category in ["system", "model", "tools", "style", "mode", "flow", "roles"] {
        let res = rig.call("instructions/resetHarnessCategory", json!({ "category": category })).await.unwrap();
        if category == "tools" {
            assert!(res["meta"].get("classDisabledTools").is_none(), "the tools reset clears classDisabledTools: {}", res["meta"]);
            assert!(res["meta"].get("classToolLoading").is_none(), "the tools reset clears classToolLoading: {}", res["meta"]);
        }
        assert_eq!(res["category"], category);
        assert!(rig.data.path().join("projects/common.md").is_file(), "category {category} deleted common.md");
        assert!(rig.data.path().join("projects/alpha.md").is_file(), "category {category} deleted alpha.md");
        assert_eq!(res["meta"]["disabledBlocks"], json!(["project/alpha"]), "category {category} touched project/alpha");
    }

    // `listHarnessTools` and `previewHarness` `projectId` route through `HarnessPreview`.
    let tools = rig.call("instructions/listHarnessTools", json!({})).await.unwrap();
    assert_eq!(tools.as_array().unwrap().len(), 4);
    let preview = rig.call("instructions/previewHarness", json!({ "options": { "projectId": "alpha" } })).await.unwrap();
    assert_eq!(preview["projectId"], "alpha");

    // Delete custom project and clear `common`; `common` stays listed.
    let del_alpha = rig.call("instructions/deleteProjectInstruction", json!({ "id": "alpha" })).await.unwrap();
    assert_eq!(del_alpha, json!({ "id": "alpha", "deleted": true, "cleared": false }));
    assert!(rig.call("instructions/deleteProjectInstruction", json!({ "id": "alpha" })).await.is_err());

    let del_common = rig.call("instructions/deleteProjectInstruction", json!({ "id": "common" })).await.unwrap();
    assert_eq!(del_common, json!({ "id": "common", "deleted": true, "cleared": true }));
    let del_common_again = rig.call("instructions/deleteProjectInstruction", json!({ "id": "common" })).await.unwrap();
    assert_eq!(del_common_again, json!({ "id": "common", "deleted": false, "cleared": true }));
    let after = rig.call("instructions/listInstructionFiles", json!({ "group": "project" })).await.unwrap();
    assert_eq!(after.as_array().unwrap().len(), 1);
    assert_eq!(after[0]["body"], "");
}

#[tokio::test]
async fn a_project_instruction_for_a_folder_is_saved_under_the_id_its_turns_read() {
    let mut rig = rig().await;
    let work = tempfile::tempdir().unwrap();
    let save = |id: &str, path: &std::path::Path| json!({ "input": { "id": id, "projectPath": path.to_str().unwrap(), "body": "Only here." } });

    // A folder with an id: the file takes the slug of that id, whatever the caller named it.
    let marked = work.path().join("marked");
    std::fs::create_dir_all(marked.join(".mixdog")).unwrap();
    std::fs::write(marked.join(".mixdog/project.id"), "Beta App\n").unwrap();
    let saved = rig.call("instructions/saveProjectInstruction", save("other", &marked)).await.unwrap();
    assert_eq!(saved["id"], "beta-app");
    assert!(rig.data.path().join("projects/beta-app.md").is_file());
    assert!(!rig.data.path().join("projects/other.md").exists());

    // A folder without one gets the requested id as its marker, which is what its turns then resolve.
    let bare = work.path().join("bare");
    std::fs::create_dir_all(&bare).unwrap();
    let saved = rig.call("instructions/saveProjectInstruction", save("gamma", &bare)).await.unwrap();
    assert_eq!(saved["id"], "gamma");
    let lane = mixdog_rt::testing::tokens().durability_io;
    assert_eq!(mixdog_services::memory::project::resolve_project_id(lane, &bare).await.unwrap().as_deref(), Some("gamma"));

    // A folder that cannot hold an id is refused rather than saved under a key no turn reads.
    assert!(rig.call("instructions/saveProjectInstruction", save("delta", &work.path().join("missing"))).await.is_err());
    assert!(rig.call("instructions/saveProjectInstruction", save("delta", std::path::Path::new("relative"))).await.is_err());
    assert!(!rig.data.path().join("projects/delta.md").exists());

    // A missing folder or a file inside a marked project never borrows that project's id.
    let repo = work.path().join("repo");
    std::fs::create_dir_all(repo.join(".mixdog")).unwrap();
    std::fs::write(repo.join(".mixdog/project.id"), "repo\n").unwrap();
    std::fs::write(repo.join("notes.txt"), "text").unwrap();
    assert!(rig.call("instructions/saveProjectInstruction", save("delta", &repo.join("missing"))).await.is_err());
    assert!(rig.call("instructions/saveProjectInstruction", save("delta", &repo.join("notes.txt"))).await.is_err());
    assert!(!rig.data.path().join("projects/repo.md").exists());

    // An unmarked folder inside a marked one becomes a project of its own, as adding it to the catalog does.
    let subapp = repo.join("subapp");
    std::fs::create_dir_all(&subapp).unwrap();
    let saved = rig.call("instructions/saveProjectInstruction", save("subapp", &subapp)).await.unwrap();
    assert_eq!(saved["id"], "subapp");
    assert_eq!(std::fs::read_to_string(subapp.join(".mixdog/project.id")).unwrap(), "subapp\n");
    assert!(!rig.data.path().join("projects/repo.md").exists());

    // The all-projects instruction takes no folder.
    assert!(rig.call("instructions/saveProjectInstruction", save("common", &marked)).await.is_err());
    assert!(!rig.data.path().join("projects/common.md").exists());
    assert_eq!(rig.call("instructions/getInstructionFile", json!({ "group": "project", "id": "beta-app" })).await.unwrap()["body"], "Only here.");

    // A refused save leaves no marker behind.
    let refused = work.path().join("refused");
    std::fs::create_dir_all(&refused).unwrap();
    let oversized = json!({ "input": { "id": "refused", "projectPath": refused.to_str().unwrap(), "body": "x".repeat(300_000) } });
    assert!(rig.call("instructions/saveProjectInstruction", oversized).await.is_err());
    assert!(!refused.join(".mixdog").exists());
}

#[test]
fn a_drive_root_or_the_home_folder_is_no_project_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().ancestors().last().unwrap();
    assert!(too_broad(root, None));
    assert!(too_broad(dir.path(), Some(dir.path())));
    assert!(!too_broad(&dir.path().join("app"), Some(dir.path())));
}

#[tokio::test]
async fn resetting_the_all_projects_instruction_clears_it() {
    let mut rig = rig().await;
    rig.call("instructions/saveProjectInstruction", json!({ "input": { "id": "common", "body": "Everywhere." } })).await.unwrap();
    let reset = rig.call("instructions/resetInstructionFile", json!({ "group": "project", "id": "common" })).await.unwrap();
    assert_eq!(reset["body"], "");
    assert_eq!(reset["userOverride"], false);
    assert!(!rig.data.path().join("projects/common.md").exists());
    assert!(rig.call("instructions/resetInstructionFile", json!({ "group": "project", "id": "common" })).await.is_err());
}

#[tokio::test]
async fn concurrent_create_only_model_and_project_saves_keep_one_winner() {
    for (method, group) in [("instructions/saveModelRule", "model"), ("instructions/saveProjectInstruction", "project")] {
        let mut rig = rig().await;
        let create = |body: &str, op| {
            let params = with_op(json!({ "input": { "id": "race", "body": body, "expectedRevision": "" } }), op);
            value(&*rig.service, request(method, params, Some(op)))
        };
        let (first, second) = tokio::join!(create("First", 21), create("Second", 22));
        let (winner, conflict) = match (first, second) {
            (Ok(_), Err(error)) => ("First", error),
            (Err(error), Ok(_)) => ("Second", error),
            other => panic!("{method}: expected exactly one create, got {other:?}"),
        };
        assert_eq!(refusal(conflict).0.as_deref(), Some(CONFLICT));
        assert_eq!(*rig.announced.0.lock().unwrap(), 1);
        let saved = rig.call("instructions/getInstructionFile", json!({ "group": group, "id": "race" })).await.unwrap();
        assert_eq!(saved["body"], winner, "{method}");
        let legacy = rig.call(method, json!({ "input": { "id": "race", "body": "Legacy update" } })).await.unwrap();
        assert_eq!(legacy["body"], "Legacy update");
    }
}

#[tokio::test]
async fn create_only_model_save_cannot_override_a_shipped_id() {
    let mut rig = rig_with_shipped_model_rule("sample-shipped", SAMPLE_SHIPPED_MODEL_RULE).await;
    let id = "sample-shipped";
    let method = "instructions/saveModelRule";
    let error = rig.call(method, json!({ "input": { "id": id, "body": "Collision", "expectedRevision": "" } })).await.unwrap_err();
    assert_eq!(refusal(error).0.as_deref(), Some(CONFLICT));
    let shipped = rig.call("instructions/getInstructionFile", json!({ "group": "model", "id": id })).await.unwrap();
    assert_eq!(shipped["userOverride"], false);
    let edited = rig.call(method, json!({ "input": { "id": id, "body": "Override", "expectedRevision": shipped["revision"] } })).await.unwrap();
    assert_eq!(edited["body"], "Override");
}

#[tokio::test]
async fn model_and_project_mutations_reject_stale_explicit_null_and_underscore_slugs() {
    let mut rig = rig().await;

    let bad_model = rig.call("instructions/saveModelRule", json!({ "input": { "id": "bad_slug", "body": "x" } })).await.unwrap_err();
    assert!(!refusal(bad_model).1.contains('_'));
    let bad_proj = rig.call("instructions/saveProjectInstruction", json!({ "input": { "id": "bad_slug", "body": "x" } })).await.unwrap_err();
    assert!(!refusal(bad_proj).1.contains('_'));

    let model = rig.call("instructions/saveModelRule", json!({ "input": { "id": "rev-model", "body": "Initial model." } })).await.unwrap();
    let model_rev = model["revision"].as_str().unwrap().to_owned();
    let stale = "000000000000000000000000";

    for (method, params) in [
        ("instructions/saveModelRule", json!({ "input": { "id": "rev-model", "body": "Stale.", "expectedRevision": stale } })),
        ("instructions/deleteModelRule", json!({ "id": "rev-model", "expectedRevision": stale })),
        ("instructions/saveModelRule", json!({ "input": { "id": "rev-model", "body": "Null.", "expectedRevision": Value::Null } })),
        ("instructions/deleteModelRule", json!({ "id": "rev-model", "expectedRevision": Value::Null })),
    ] {
        let err = rig.call(method, params).await.unwrap_err();
        assert_eq!(refusal(err).0.as_deref(), Some("INSTRUCTION_FILE_CONFLICT"), "{method}");
    }
    assert_eq!(rig.call("instructions/getInstructionFile", json!({ "group": "model", "id": "rev-model" })).await.unwrap()["body"], "Initial model.");
    rig.call("instructions/deleteModelRule", json!({ "id": "rev-model", "expectedRevision": model_rev })).await.unwrap();

    let proj = rig.call("instructions/saveProjectInstruction", json!({ "input": { "id": "rev-proj", "body": "Initial project." } })).await.unwrap();
    let proj_rev = proj["revision"].as_str().unwrap().to_owned();
    for (method, params) in [
        ("instructions/saveProjectInstruction", json!({ "input": { "id": "rev-proj", "body": "Null.", "expectedRevision": Value::Null } })),
        ("instructions/deleteProjectInstruction", json!({ "id": "rev-proj", "expectedRevision": Value::Null })),
        ("instructions/deleteProjectInstruction", json!({ "id": "rev-proj", "expectedRevision": stale })),
    ] {
        let err = rig.call(method, params).await.unwrap_err();
        assert_eq!(refusal(err).0.as_deref(), Some("INSTRUCTION_FILE_CONFLICT"), "{method}");
    }
    assert_eq!(rig.call("instructions/getInstructionFile", json!({ "group": "project", "id": "rev-proj" })).await.unwrap()["body"], "Initial project.");
    rig.call("instructions/deleteProjectInstruction", json!({ "id": "rev-proj", "expectedRevision": proj_rev })).await.unwrap();
}

#[tokio::test]
async fn reset_harness_category_with_malformed_meta_preserves_overrides_and_notifies_on_partial_failure() {
    let mut rig = rig().await;
    rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "shared", "id": "05-tool-calls", "body": "Override 1." } })).await.unwrap();
    let user = rig.data.path().join("rules/shared/05-tool-calls.md");
    let bak = rig.data.path().join("rules/shared/05-tool-calls.md.bak");
    std::fs::write(&bak, "backup").unwrap();
    let meta_path = rig.data.path().join("harness.json");
    std::fs::write(&meta_path, "{malformed").unwrap();

    let announced_before = *rig.announced.0.lock().unwrap();
    assert!(rig.call("instructions/resetHarnessCategory", json!({ "category": "system" })).await.is_err());
    assert!(user.is_file(), "override must stay intact when harness.json is malformed");
    assert!(bak.is_file(), "backup must stay intact when harness.json is malformed");
    assert_eq!(*rig.announced.0.lock().unwrap(), announced_before);

    // Valid metadata is validated first and committed only after all file removals succeed:
    // if the first `.bak` fails, nothing changes, the disabled override stays disabled, and `changed()` does not fire.
    std::fs::write(&meta_path, r#"{"disabledBlocks":["shared/05-tool-calls","shared/10-tool-workflow"]}"#).unwrap();
    std::fs::remove_file(&bak).unwrap();
    std::fs::create_dir_all(&bak).unwrap();
    std::fs::write(bak.join("keep"), "x").unwrap();

    assert!(rig.call("instructions/resetHarnessCategory", json!({ "category": "system" })).await.is_err());
    assert!(user.is_file(), "primary must stay intact when removing .bak fails");
    let meta_after_fail = rig.call("instructions/getHarnessMeta", json!({})).await.unwrap();
    assert_eq!(meta_after_fail["disabledBlocks"], json!(["shared/05-tool-calls", "shared/10-tool-workflow"]));
    assert_eq!(*rig.announced.0.lock().unwrap(), announced_before);

    // Partial failure (first override archived, later `.bak` fails): the archived override goes back, the metadata stays,
    // nothing is announced and the archive keeps no files.
    std::fs::remove_dir_all(&bak).unwrap();
    rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "shared", "id": "10-tool-workflow", "body": "Override 2." } })).await.unwrap();
    let user2 = rig.data.path().join("rules/shared/10-tool-workflow.md");
    let bak2 = rig.data.path().join("rules/shared/10-tool-workflow.md.bak");
    std::fs::create_dir_all(&bak2).unwrap();
    std::fs::write(bak2.join("keep"), "x").unwrap();
    let announced_before_partial = *rig.announced.0.lock().unwrap();

    assert!(rig.call("instructions/resetHarnessCategory", json!({ "category": "system" })).await.is_err());
    assert!(std::fs::read_to_string(&user).unwrap().contains("Override 1."), "the first override is put back when a later one cannot be archived");
    assert!(user2.is_file(), "second override stays intact when its .bak fails");
    let meta_after_partial = rig.call("instructions/getHarnessMeta", json!({})).await.unwrap();
    assert_eq!(meta_after_partial["disabledBlocks"], json!(["shared/05-tool-calls", "shared/10-tool-workflow"]));
    assert_eq!(*rig.announced.0.lock().unwrap(), announced_before_partial);
    assert!(rig.archived().is_empty(), "{:?}", rig.archived());

    std::fs::remove_dir_all(&bak2).unwrap();
    let retried = rig.call("instructions/resetHarnessCategory", json!({ "category": "system" })).await.unwrap();
    assert_eq!(retried["removed"], json!(["shared/05-tool-calls", "shared/10-tool-workflow"]));
    assert!(!user.exists() && !user2.exists());
    assert!(!meta_path.exists());
    // Reset never deletes a user's file: both overrides are in the harness archive, listed beside them.
    let mut archived = rig.archived();
    archived.sort();
    assert_eq!(archived, ["files/rules/shared/05-tool-calls.md", "files/rules/shared/10-tool-workflow.md", "meta.json"]);
}

#[tokio::test]
async fn equal_to_shipped_save_removes_stale_backup() {
    let mut rig = rig().await;

    let orig = rig.call("instructions/getInstructionFile", json!({ "group": "delegation", "id": "none" })).await.unwrap();
    rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "delegation", "id": "none", "body": "Edit 1." } })).await.unwrap();
    rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "delegation", "id": "none", "body": "Edit 2." } })).await.unwrap();
    let none = rig.data.path().join("orchestration/none.md");
    let none_bak = rig.data.path().join("orchestration/none.md.bak");
    assert!(none.is_file() && none_bak.is_file());
    rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "delegation", "id": "none", "body": orig["defaultBody"] } })).await.unwrap();
    assert!(!none.exists());
    assert!(!none_bak.exists(), "stale .bak must be removed on equal-to-shipped save");

    let mut model_rig = rig_with_shipped_model_rule("sample-shipped", SAMPLE_SHIPPED_MODEL_RULE).await;
    let orig_model = model_rig.call("instructions/getInstructionFile", json!({ "group": "model", "id": "sample-shipped" })).await.unwrap();
    model_rig
        .call("instructions/saveModelRule", json!({ "input": { "id": "sample-shipped", "label": orig_model["label"], "body": "Edit 1." } }))
        .await
        .unwrap();
    let sample = model_rig.data.path().join("rules/models/sample-shipped.md");
    let sample_bak = model_rig.data.path().join("rules/models/sample-shipped.md.bak");
    std::fs::write(&sample_bak, "stale").unwrap();
    model_rig
        .call(
            "instructions/saveModelRule",
            json!({
                "input": {
                    "id": "sample-shipped",
                    "label": orig_model["label"],
                    "provider": orig_model["provider"],
                    "model": orig_model["model"],
                    "language": orig_model["language"],
                    "role": orig_model["role"],
                    "body": orig_model["defaultBody"],
                }
            }),
        )
        .await
        .unwrap();
    assert!(!sample.exists());
    assert!(!sample_bak.exists(), "stale model .bak must be removed on equal-to-shipped save");
}

#[tokio::test]
async fn delete_and_reset_remove_backup_before_primary_for_retryability() {
    let mut rig = rig().await;
    let block_bak = |bak: &std::path::Path| {
        let _ = std::fs::remove_file(bak);
        std::fs::create_dir_all(bak).unwrap();
        std::fs::write(bak.join("keep"), "x").unwrap();
    };

    rig.call("instructions/saveModelRule", json!({ "input": { "id": "retry-model", "body": "Keep." } })).await.unwrap();
    let model = rig.data.path().join("rules/models/retry-model.md");
    let model_bak = rig.data.path().join("rules/models/retry-model.md.bak");
    block_bak(&model_bak);
    assert!(rig.call("instructions/deleteModelRule", json!({ "id": "retry-model" })).await.is_err());
    assert!(model.is_file(), "model file must stay intact if .bak removal fails");
    std::fs::remove_dir_all(&model_bak).unwrap();
    rig.call("instructions/deleteModelRule", json!({ "id": "retry-model" })).await.unwrap();
    assert!(!model.exists());

    rig.call("instructions/saveProjectInstruction", json!({ "input": { "id": "retry-proj", "body": "Keep." } })).await.unwrap();
    let proj = rig.data.path().join("projects/retry-proj.md");
    let proj_bak = rig.data.path().join("projects/retry-proj.md.bak");
    block_bak(&proj_bak);
    assert!(rig.call("instructions/deleteProjectInstruction", json!({ "id": "retry-proj" })).await.is_err());
    assert!(proj.is_file(), "project file must stay intact if .bak removal fails");
    std::fs::remove_dir_all(&proj_bak).unwrap();
    rig.call("instructions/deleteProjectInstruction", json!({ "id": "retry-proj" })).await.unwrap();
    assert!(!proj.exists());

    rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "delegation", "id": "none", "body": "Override." } })).await.unwrap();
    let none = rig.data.path().join("orchestration/none.md");
    let none_bak = rig.data.path().join("orchestration/none.md.bak");
    block_bak(&none_bak);
    assert!(rig.call("instructions/resetInstructionFile", json!({ "group": "delegation", "id": "none" })).await.is_err());
    assert!(none.is_file(), "override must stay intact if .bak removal fails during reset");
    std::fs::remove_dir_all(&none_bak).unwrap();
    rig.call("instructions/resetInstructionFile", json!({ "group": "delegation", "id": "none" })).await.unwrap();
    assert!(!none.exists());
}

/// The bot conduct an earlier version kept as the `bot` role file moves once to the bot-mode shared rule; an edited
/// shared rule already there is kept and the old copy is retired.
#[tokio::test]
async fn an_edited_bot_role_file_moves_to_the_bot_mode_rule_once() {
    let tokens = mixdog_rt::testing::tokens();
    let data = tempfile::tempdir().unwrap();
    let old = data.path().join("rules/agent-mode/AGENT_MODE.md");
    let new = data.path().join("rules/shared/90-bot-mode.md");
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    std::fs::write(&old, "# Bot Mode\n\n- Mine.\n").unwrap();
    let cancel = mixdog_rt::CancellationToken::new();
    let run_move = || {
        let root = data.path().to_path_buf();
        on_lane(tokens.durability_io, &cancel, move |lane| move_shared_rule_files(lane, &root))
    };
    run_move().await.unwrap().unwrap();
    assert!(!old.exists());
    assert_eq!(std::fs::read_to_string(&new).unwrap(), "# Bot Mode\n\n- Mine.\n");
    run_move().await.unwrap().unwrap();
    assert!(new.is_file(), "a second run leaves the moved copy alone");

    std::fs::write(&old, "older").unwrap();
    run_move().await.unwrap().unwrap();
    assert_eq!(std::fs::read_to_string(&new).unwrap(), "# Bot Mode\n\n- Mine.\n", "the shared rule's own edit wins");
    assert!(!old.exists(), "the stale copy is retired so a later reset cannot bring it back");
}

/// Mixy's rule edited under the old `agent-mode` folder moves to `bot-mode` once; an edit already there wins.
#[tokio::test]
async fn an_edited_mixy_rule_moves_to_the_bot_mode_folder_once() {
    let tokens = mixdog_rt::testing::tokens();
    let data = tempfile::tempdir().unwrap();
    let old = data.path().join("rules/agent-mode/MIXY.md");
    let new = data.path().join("rules/bot-mode/MIXY.md");
    std::fs::create_dir_all(old.parent().unwrap()).unwrap();
    std::fs::write(&old, "- Mine.\n").unwrap();
    let cancel = mixdog_rt::CancellationToken::new();
    let run_move = || {
        let root = data.path().to_path_buf();
        on_lane(tokens.durability_io, &cancel, move |lane| move_shared_rule_files(lane, &root))
    };
    run_move().await.unwrap().unwrap();
    assert!(!old.exists());
    assert_eq!(std::fs::read_to_string(&new).unwrap(), "- Mine.\n");

    std::fs::write(&old, "older").unwrap();
    run_move().await.unwrap().unwrap();
    assert_eq!(std::fs::read_to_string(&new).unwrap(), "- Mine.\n", "the bot-mode edit wins");
    assert!(!old.exists());
}

/// A renumbered shared rule keeps the user's edit, its backup, its switch and its place in a dragged order.
#[tokio::test]
async fn a_renumbered_shared_rule_keeps_the_users_edit_switch_and_order() {
    let tokens = mixdog_rt::testing::tokens();
    let data = tempfile::tempdir().unwrap();
    let shared = data.path().join("rules/shared");
    std::fs::create_dir_all(&shared).unwrap();
    std::fs::write(shared.join("25-plan.md"), "Mine.").unwrap();
    std::fs::write(shared.join("25-plan.md.bak"), "Before.").unwrap();
    std::fs::write(shared.join("72-bot-mode.md"), "Bots.").unwrap();
    std::fs::write(shared.join("90-bot-mode.md.bak"), "Stale orphan.").unwrap();
    std::fs::write(shared.join("40-editing.md"), "Stale.").unwrap();
    std::fs::write(shared.join("25-editing.md"), "Current.").unwrap();
    std::fs::write(shared.join("52-plan.md.bak"), "Orphan.").unwrap();
    // A harness preset's own rule of a legacy id is the preset's: the migration reads only `<data>/rules`.
    let preset_rule = data.path().join("harness/presets/mine/rules/shared/25-plan.md");
    std::fs::create_dir_all(preset_rule.parent().unwrap()).unwrap();
    std::fs::write(&preset_rule, "Preset plan.").unwrap();
    let root = data.path().to_path_buf();
    on_lane(tokens.durability_io, &mixdog_rt::CancellationToken::new(), move |lane| move_shared_rule_files(lane, &root)).await.unwrap().unwrap();
    assert_eq!(std::fs::read_to_string(shared.join("52-plan.md")).unwrap(), "Mine.");
    assert_eq!(std::fs::read_to_string(shared.join("52-plan.md.bak")).unwrap(), "Before.");
    assert_eq!(std::fs::read_to_string(shared.join("90-bot-mode.md")).unwrap(), "Bots.");
    assert!(!shared.join("90-bot-mode.md.bak").exists(), "orphaned backup beside absent target is dropped");
    assert_eq!(std::fs::read_to_string(shared.join("25-editing.md")).unwrap(), "Current.", "an edit under the new id wins");
    for gone in ["25-plan.md", "25-plan.md.bak", "72-bot-mode.md", "40-editing.md"] {
        assert!(!shared.join(gone).exists(), "{gone} is retired");
    }
    assert_eq!(std::fs::read_to_string(&preset_rule).unwrap(), "Preset plan.");
    assert!(!data.path().join("harness/presets/mine/rules/shared/52-plan.md").exists());
    // What the migration drops is never deleted: the stale and orphaned files are in the harness archive.
    let mut archived = Vec::new();
    for folder in std::fs::read_dir(data.path().join("harness/archive")).unwrap().flatten() {
        for name in ["40-editing.md", "52-plan.md.bak", "90-bot-mode.md.bak"] {
            if folder.path().join("files/rules/shared").join(name).is_file() {
                archived.push(name);
            }
        }
    }
    archived.sort_unstable();
    assert_eq!(archived, ["40-editing.md", "52-plan.md.bak", "90-bot-mode.md.bak"]);

    let mut meta = HarnessMeta {
        disabled_blocks: vec!["shared/80-memory".into(), "shared/05-tool-calls".into(), "model/80-memory".into(), "role/bot".into()],
        order: [("shared".to_owned(), vec!["72-bot-mode".to_owned(), "10-tool-workflow".to_owned(), "15-skills".to_owned()])].into(),
        disabled_tools: Vec::new(),
        class_disabled_tools: Default::default(),
        class_tool_loading: Default::default(),
    };
    rename_shared_ids(&mut meta);
    assert_eq!(meta.disabled_blocks, ["shared/72-memory", "shared/05-tool-calls", "model/80-memory", "shared/90-bot-mode"]);
    assert_eq!(meta.order["shared"], ["90-bot-mode", "10-tool-workflow", "50-skills"]);
}

#[test]
fn a_shared_rule_states_who_it_is_for() {
    let condition = shared_rule_condition("---\ntools: agent, session\nfor: bots\n---\n# Body\n");
    assert_eq!(condition.tools, ["agent", "session"]);
    assert_eq!(condition.roles, ["bots"]);
    assert_eq!(shared_rule_condition("# No frontmatter\n"), SharedRuleCondition::default());
}

#[tokio::test]
async fn shared_override_fences_roles_reset_and_partial_migration_hold() {
    let mut rig = rig().await;
    let saved =
        rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "shared", "id": "05-tool-calls", "body": "---\nfoo\n---" } })).await.unwrap();
    assert_eq!(saved["body"], "---\nfoo\n---");
    assert_eq!(saved["userOverride"], true);
    assert_eq!(saved["modified"], true);
    assert!(saved.get("problem").is_none_or(Value::is_null));

    rig.call(
        "instructions/saveHarnessMeta",
        json!({ "input": { "disabledBlocks": ["role/lead", "role/mixy", "role/bot"], "order": { "role": ["agent", "lead"] }, "disabledTools": [] } }),
    )
    .await
    .unwrap();
    let shared = rig.data.path().join("rules/shared");
    std::fs::create_dir_all(&shared).unwrap();
    std::fs::write(shared.join("25-plan.md"), "Blocked.").unwrap();
    std::fs::create_dir_all(shared.join("52-plan.md.bak")).unwrap();
    std::fs::write(shared.join("52-plan.md.bak/keep"), "x").unwrap();
    std::fs::write(shared.join("72-bot-mode.md"), "Still moves.").unwrap();
    assert!(migrate_shared_rules(rig.data.path().to_path_buf(), &mixdog_rt::testing::tokens()).await.is_err());
    assert_eq!(std::fs::read_to_string(shared.join("90-bot-mode.md")).unwrap(), "Still moves.", "later moves still run after an error");

    let reset_roles = rig.call("instructions/resetHarnessCategory", json!({ "category": "roles" })).await.unwrap();
    assert_eq!(reset_roles["meta"]["disabledBlocks"], json!(["role/mixy", "shared/90-bot-mode"]));
    assert!(reset_roles["meta"]["order"].as_object().unwrap().get("role").is_none());
}

/// A user's own system rule: created under a `user-` id from its title and placed last in the written-out order, listed
/// among the shared rules with `custom`, edited under its revision, switched and reordered like a shipped rule, never
/// reset (one rule or the category), and deleted with its place and switch; a shipped id is refused throughout.
#[tokio::test]
async fn custom_system_rules_are_created_edited_kept_on_reset_and_deleted() {
    let mut rig = rig().await;
    let shipped = shipped_shared_ids(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src/rules"));
    let shared = rig.data.path().join("rules/shared");
    let meta = |rig: &Rig| load_harness_meta(rig.data.path()).unwrap();

    let created = rig.call("instructions/saveSystemRule", json!({ "input": { "label": " My  Rule! ", "body": "Always cite sources.\r\n" } })).await.unwrap();
    assert_eq!(
        (created["id"].as_str(), created["label"].as_str(), created["body"].as_str()),
        (Some("user-my-rule"), Some("My Rule!"), Some("Always cite sources."))
    );
    assert_eq!((created["group"].as_str(), created["custom"].as_bool()), (Some("shared"), Some(true)));
    assert_eq!(std::fs::read_to_string(shared.join("user-my-rule.md")).unwrap(), "---\nlabel: \"My Rule!\"\n---\n\nAlways cite sources.\n");
    let order = meta(&rig).order["shared"].clone();
    assert_eq!(order[..shipped.len()], shipped[..], "the order the prompt had is written out before the new rule");
    assert_eq!(order[shipped.len()..], ["user-my-rule"]);
    assert_eq!(*rig.announced.0.lock().unwrap(), 1);

    // An order the user already set keeps its place; the second rule of the same title takes the next free id, last.
    let mut moved = order.clone();
    moved.rotate_right(1);
    rig.call("instructions/saveHarnessMeta", json!({ "input": { "order": { "shared": moved } } })).await.unwrap();
    let second = rig.call("instructions/saveSystemRule", json!({ "input": { "label": "My rule", "body": "Second." } })).await.unwrap();
    let second_id = second["id"].as_str().unwrap().to_owned();
    assert!(second_id.starts_with("user-my-rule-") && second_id != "user-my-rule", "{second_id}");
    let order = meta(&rig).order["shared"].clone();
    assert_eq!(order[0], "user-my-rule");
    assert_eq!(order.last(), Some(&second_id));

    let listed = rig.call("instructions/listInstructionFiles", json!({ "group": "shared" })).await.unwrap();
    let rows = listed.as_array().unwrap();
    assert_eq!(rows.len(), shipped.len() + 2);
    assert!(rows[..shipped.len()].iter().all(|row| row.get("custom").is_none()), "shipped rows carry no custom flag");
    assert_eq!(rows[shipped.len()]["label"], "My Rule!");

    // Edit: under its revision, through either method, the title kept by the plain-text save.
    let stale =
        rig.call("instructions/saveSystemRule", json!({ "input": { "id": "user-my-rule", "label": "X", "body": "Y", "expectedRevision": "stale" } })).await;
    assert_eq!(refusal(stale.unwrap_err()).0.as_deref(), Some(CONFLICT));
    let edited = rig
        .call(
            "instructions/saveSystemRule",
            json!({ "input": { "id": "user-my-rule", "label": "Sources", "body": "Cite.", "expectedRevision": created["revision"] } }),
        )
        .await
        .unwrap();
    assert_eq!((edited["label"].as_str(), edited["body"].as_str()), (Some("Sources"), Some("Cite.")));
    let plain =
        rig.call("instructions/saveInstructionFile", json!({ "input": { "group": "shared", "id": "user-my-rule", "body": "Cite always." } })).await.unwrap();
    assert_eq!((plain["label"].as_str(), plain["custom"].as_bool()), (Some("Sources"), Some(true)));
    assert!(rig.call("instructions/saveSystemRule", json!({ "input": { "id": "user-missing", "label": "A", "body": "B" } })).await.is_err());

    // A shipped id is never created, replaced or deleted here; a custom rule is never reset.
    let first_shipped = shipped[0].clone();
    assert!(rig.call("instructions/saveSystemRule", json!({ "input": { "id": first_shipped, "label": "A", "body": "B" } })).await.is_err());
    assert!(rig.call("instructions/deleteSystemRule", json!({ "id": first_shipped })).await.is_err());
    assert!(rig.call("instructions/resetInstructionFile", json!({ "group": "shared", "id": "user-my-rule" })).await.is_err());
    assert!(shared.join("user-my-rule.md").is_file());

    rig.call("instructions/saveHarnessMeta", json!({ "input": { "disabledBlocks": ["shared/user-my-rule", format!("shared/{first_shipped}")] } }))
        .await
        .unwrap();
    let reset = rig.call("instructions/resetHarnessCategory", json!({ "category": "system" })).await.unwrap();
    assert_eq!(reset["meta"]["disabledBlocks"], json!(["shared/user-my-rule"]));
    let order = meta(&rig).order["shared"].clone();
    assert_eq!(order[..shipped.len()], shipped[..]);
    assert_eq!(order[shipped.len()..], ["user-my-rule".to_owned(), second_id.clone()]);
    assert!(shared.join("user-my-rule.md").is_file() && shared.join(format!("{second_id}.md")).is_file());

    let deleted = rig.call("instructions/deleteSystemRule", json!({ "id": "user-my-rule" })).await.unwrap();
    assert_eq!(deleted, json!({ "id": "user-my-rule", "deleted": true }));
    assert!(!shared.join("user-my-rule.md").exists());
    let after = meta(&rig);
    assert!(after.disabled_blocks.is_empty());
    assert!(!after.order["shared"].contains(&"user-my-rule".to_owned()));
    assert!(rig.call("instructions/getInstructionFile", json!({ "group": "shared", "id": "user-my-rule" })).await.is_err());
    assert!(rig.call("instructions/deleteSystemRule", json!({ "id": "user-my-rule" })).await.is_err());
    assert!(rig.call("instructions/saveSystemRule", json!({ "input": { "label": " ", "body": "B" } })).await.is_err());
}

#[test]
fn custom_system_rule_ids_come_from_the_title() {
    let none = |_: &str| false;
    assert_eq!(new_custom_system_rule_id("Cite Sources!", "op-1", none), "user-cite-sources");
    let [base, own] = custom_system_rule_id_candidates("a", "op-1");
    assert_eq!(base, "user-a");
    assert!(own.starts_with("user-a-") && own.len() == "user-a-".len() + 8, "{own}");
    assert_eq!(new_custom_system_rule_id("a", "op-1", |id| id == base), own, "a taken title takes the op's own id");
    assert_ne!(own, custom_system_rule_id_candidates("a", "op-2")[1], "another op, another id");
    assert_eq!(new_custom_system_rule_id("a", "op-1", |id| id == base || id == own), format!("{own}-2"));
    assert!(is_custom_system_rule_id(&new_custom_system_rule_id(&"x".repeat(300), "op-1", none)));
    // Titles with nothing to spell an id from get one of their own creation, never a shared `user-rule`.
    let (first, second) = (new_custom_system_rule_id("한국어 규칙", "op-1", none), new_custom_system_rule_id("다른 규칙", "op-2", none));
    assert!(first.starts_with("user-rule-") && second.starts_with("user-rule-") && first != second, "{first} {second}");
    assert!(is_custom_system_rule_id(&first));
    assert_eq!(first, new_custom_system_rule_id("한국어 규칙", "op-1", none), "one creation, one id");
}

/// A failed `harness.json` leaves no half change: an unreadable one writes no rule file on create and deletes none.
#[tokio::test]
async fn a_custom_rule_is_created_or_deleted_with_its_order_or_not_at_all() {
    let mut rig = rig().await;
    let shared = rig.data.path().join("rules/shared");
    let created = rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Kept", "body": "Kept." } })).await.unwrap();
    std::fs::write(rig.data.path().join("harness.json"), "{ not json").unwrap();
    assert!(rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Lost", "body": "Lost." } })).await.is_err());
    assert!(!shared.join("user-lost.md").exists(), "no rule without its place in the order");
    assert!(rig.call("instructions/deleteSystemRule", json!({ "id": "user-kept" })).await.is_err());
    assert!(shared.join("user-kept.md").is_file(), "no deletion without its order change");
    assert_eq!(created["id"], "user-kept");
}

/// A delete confirmed against an older revision does not take a rule changed or recreated since.
#[tokio::test]
async fn a_stale_delete_of_a_custom_rule_is_refused() {
    let mut rig = rig().await;
    let created = rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Mine", "body": "First." } })).await.unwrap();
    let stale = created["revision"].clone();
    rig.call("instructions/deleteSystemRule", json!({ "id": "user-mine", "expectedRevision": stale })).await.unwrap();
    let again = rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Mine", "body": "Recreated." } })).await.unwrap();
    assert_eq!(again["id"], "user-mine");
    let refused = rig.call("instructions/deleteSystemRule", json!({ "id": "user-mine", "expectedRevision": stale })).await.unwrap_err();
    assert_eq!(refusal(refused).0.as_deref(), Some(CONFLICT));
    assert!(rig.data.path().join("rules/shared/user-mine.md").is_file());
    rig.call("instructions/deleteSystemRule", json!({ "id": "user-mine", "expectedRevision": again["revision"] })).await.unwrap();
}

/// A duplicate of a create whose result was too large to keep answers the rule that op created, not a look-alike.
#[tokio::test]
async fn a_replayed_large_create_answers_its_own_rule() {
    let rig = rig().await;
    let params = |op| with_op(json!({ "input": { "label": "Big", "body": "b".repeat(20_000) } }), op);
    let first = value(&*rig.service, request("instructions/saveSystemRule", params(21), Some(21))).await.unwrap();
    let second = value(&*rig.service, request("instructions/saveSystemRule", params(22), Some(22))).await.unwrap();
    let second_id = second["id"].as_str().unwrap().to_owned();
    assert_eq!(first["id"], "user-big");
    assert!(second_id.starts_with("user-big-"), "{second_id}");
    let replayed = value(&*rig.service, request("instructions/saveSystemRule", params(21), Some(21))).await.unwrap();
    assert_eq!(replayed["id"], "user-big");
    let replayed = value(&*rig.service, request("instructions/saveSystemRule", params(22), Some(22))).await.unwrap();
    assert_eq!(replayed["id"], second_id.as_str());
    assert_eq!(list_custom_system_rule_ids(rig.data.path()), ["user-big".to_owned(), second_id], "the duplicates created nothing");
}

/// Makes `harness.json` read but not write, until dropped; `None` where this user can write regardless (root).
struct ReadOnlyMeta {
    path: std::path::PathBuf,
}

impl ReadOnlyMeta {
    fn deny(data_dir: &std::path::Path) -> Option<Self> {
        let meta = data_dir.join("harness.json");
        let guard = Self { path: if cfg!(windows) { meta.clone() } else { data_dir.to_owned() } };
        guard.set_read_only(true);
        let writable =
            if cfg!(windows) { std::fs::OpenOptions::new().write(true).open(&meta).is_ok() } else { std::fs::write(data_dir.join("probe"), b"").is_ok() };
        (!writable).then_some(guard)
    }

    fn set_read_only(&self, read_only: bool) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(if read_only { 0o555 } else { 0o755 })).unwrap();
        }
        #[cfg(not(unix))]
        {
            let mut permissions = std::fs::metadata(&self.path).unwrap().permissions();
            permissions.set_readonly(read_only);
            std::fs::set_permissions(&self.path, permissions).unwrap();
        }
    }
}

impl Drop for ReadOnlyMeta {
    fn drop(&mut self) {
        self.set_read_only(false);
    }
}

/// A `harness.json` that reads but cannot be written takes no rule away: the file set aside for the delete comes back.
#[tokio::test]
async fn a_delete_whose_order_cannot_be_written_keeps_the_rule() {
    let mut rig = rig().await;
    let created = rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Kept", "body": "Kept." } })).await.unwrap();
    let shared = rig.data.path().join("rules/shared");
    let rule = shared.join("user-kept.md");
    let before = std::fs::read(&rule).unwrap();
    let Some(denied) = ReadOnlyMeta::deny(rig.data.path()) else {
        return;
    };
    assert!(rig.call("instructions/deleteSystemRule", json!({ "id": "user-kept", "expectedRevision": created["revision"] })).await.is_err());
    drop(denied);
    assert_eq!(std::fs::read(&rule).unwrap(), before, "the rule is back in place");
    let left: Vec<String> = std::fs::read_dir(&shared).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(left.iter().all(|name| !name.ends_with(".deleting")), "{left:?}");
    assert!(load_harness_meta(rig.data.path()).unwrap().order["shared"].contains(&"user-kept".to_owned()));
}

/// A title keeps its quotes, colons and inner spacing through the file; only its ends are trimmed and its whitespace
/// runs become one space, as the settings show it.
#[tokio::test]
async fn a_custom_rule_title_round_trips_exactly() {
    let mut rig = rig().await;
    for (given, shown) in [("\"English\" only", "\"English\" only"), ("  'Quoted'  ", "'Quoted'"), ("Rule: one \\ two", "Rule: one \\ two"), ("\"", "\"")] {
        let saved = rig.call("instructions/saveSystemRule", json!({ "input": { "label": given, "body": "Text." } })).await.unwrap();
        assert_eq!(saved["label"], shown, "{given}");
        let id = saved["id"].as_str().unwrap().to_owned();
        let read = rig.call("instructions/getInstructionFile", json!({ "group": "shared", "id": id })).await.unwrap();
        assert_eq!(read["label"], shown, "{given}");
    }
}

/// A category reset and a custom rule delete wait for the data folder's lock, as the other override writers do.
#[tokio::test(flavor = "multi_thread")]
async fn category_reset_and_rule_delete_hold_the_data_folder_lock() {
    let mut rig = rig().await;
    rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Mine", "body": "Mine." } })).await.unwrap();
    for (method, params) in [("instructions/resetHarnessCategory", json!({ "category": "system" })), ("instructions/deleteSystemRule", json!({ "id": "user-mine" }))] {
        let data = rig.data.path().to_owned();
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            let lock = path_lock(&data);
            let _held = lock.lock().unwrap();
            held_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        held_rx.recv().unwrap();
        let service = rig.service.clone();
        rig.next_op += 1;
        let op = rig.next_op;
        let mut call = tokio::spawn(async move { value(&*service, request(method, with_op(params, op), Some(op))).await });
        assert!(mixdog_rt::time::timeout(std::time::Duration::from_millis(200), &mut call).await.is_err(), "{method}");
        release_tx.send(()).unwrap();
        holder.join().unwrap();
        call.await.unwrap().unwrap();
    }
    assert!(!rig.data.path().join("rules/shared/user-mine.md").exists());
}

/// A deleted custom rule and its backup go straight into the archive; nothing is left beside the rules.
#[tokio::test]
async fn a_deleted_custom_rule_is_archived_with_its_backup() {
    let mut rig = rig().await;
    rig.call("instructions/saveSystemRule", json!({ "input": { "label": "Mine", "body": "Mine." } })).await.unwrap();
    let shared = rig.data.path().join("rules/shared");
    std::fs::write(shared.join("user-mine.md.bak"), "backup").unwrap();
    rig.call("instructions/deleteSystemRule", json!({ "id": "user-mine" })).await.unwrap();
    let left: Vec<String> = std::fs::read_dir(&shared).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(left.iter().all(|name| !name.starts_with("user-mine")), "{left:?}");
    let archived = rig.archived();
    assert!(archived.iter().any(|path| path == "files/rules/shared/user-mine.md"), "{archived:?}");
    assert!(archived.iter().any(|path| path == "files/rules/shared/user-mine.md.bak"), "{archived:?}");
}

/// An `active.json` that cannot be read or parsed leaves the active preset unknown: no user preset is reset.
#[tokio::test]
async fn an_unreadable_active_file_refuses_a_preset_reset() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "my-lite", "cloneFrom": "freedog" })).await.unwrap();
    rig.save(json!({ "group": "harness", "id": "active", "presetId": "my-lite" })).await.unwrap();
    let active = rig.data.path().join("harness/active.json");
    std::fs::write(&active, "{ broken").unwrap();
    assert_eq!(code_of(rig.reset("harness", "my-lite", None).await.unwrap_err()), "HARNESS_INVARIANT");
    std::fs::remove_file(&active).unwrap();
    std::fs::create_dir_all(&active).unwrap();
    assert_eq!(code_of(rig.reset("harness", "my-lite", None).await.unwrap_err()), "HARNESS_INVARIANT");
    assert!(rig.data.path().join("harness/presets/my-lite/preset.json").is_file());
}

/// A user-only rule with nothing under it is answered as archived once its copy is reset.
#[tokio::test]
async fn resetting_a_user_only_rule_answers_it_archived() {
    let mut rig = rig().await;
    rig.save(json!({ "group": "harness", "id": "lite", "cloneFrom": "freedog" })).await.unwrap();
    let rule = rig.data.path().join("harness/presets/lite/rules/shared/90-custom.md");
    std::fs::create_dir_all(rule.parent().unwrap()).unwrap();
    std::fs::write(&rule, "Custom rule.\n").unwrap();
    let reset = rig.reset("rule", "lite/shared/90-custom", None).await.unwrap();
    assert_eq!(reset, json!({ "group": "rule", "id": "lite/shared/90-custom", "archived": true }));
    assert!(!rule.exists());
}
