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

struct Rig {
    service: Arc<InstructionsService>,
    announced: Arc<Announced>,
    modes: Arc<Modes>,
    data: tempfile::TempDir,
    next_op: u64,
}

impl Rig {
    async fn call(&mut self, method: &'static str, params: Value) -> Result<Value, CoreError> {
        let mutating = !method.contains("list") && !method.contains("get");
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
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("inner"), "x").unwrap();
    // Node: `rename '<tmp>' -> '<target>'`, EPERM on Windows (libuv's ACCESS_DENIED), EISDIR
    // elsewhere, over a directory that holds a file.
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

async fn rig() -> Rig {
    let data = tempfile::tempdir().unwrap();
    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src");
    let announced = Arc::new(Announced::default());
    let modes = Arc::new(Modes(Mutex::new("off".into())));
    let service = InstructionsService::new(
        InstructionPaths {
            shipped_orchestration: shipped.join("orchestration"),
            shipped_output_styles: shipped.join("output-styles"),
            shipped_rules: shipped.join("rules"),
            shipped_harness: mixdog_core_config::harness::shipped_presets_dir(&shipped),
            data_dir: data.path().to_owned(),
        },
        modes.clone(),
        announced.clone(),
        scopes(data.path(), "instructions").await,
        &mixdog_rt::testing::tokens(),
    );
    Rig { service, announced, modes, data, next_op: 1 }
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

/// The list carries the eight texts, then the active choice and one item per preset, without any rule body.
#[tokio::test]
async fn the_list_adds_the_active_choice_and_each_preset() {
    let mut rig = rig().await;
    let items = rig.call("instructions/listInstructionFiles", json!({})).await.unwrap();
    let items = items.as_array().unwrap();
    assert_eq!(items.len(), 8 + 3);
    let harness: Vec<&Value> = items.iter().filter(|item| item["group"] == "harness").collect();
    assert_eq!((harness[0]["id"].clone(), harness[0]["presetId"].clone()), (json!("active"), json!("mixdog")));
    assert_eq!(harness[0]["roleOverrides"], json!({}), "the capability signal is there even with no override");
    let mixdog = harness[1];
    assert_eq!((mixdog["id"].clone(), mixdog["label"].clone(), mixdog["mode"].clone(), mixdog["active"].clone()), (json!("mixdog"), json!("Mixdog 기본"), json!("none"), json!(true)));
    let freedog = harness[2];
    assert_eq!(freedog["id"], "freedog");
    assert_eq!((freedog["shipped"].clone(), freedog["readOnly"].clone(), freedog["active"].clone()), (json!(true), json!(true), json!(false)));
    assert_eq!((freedog["base"].clone(), freedog["mode"].clone(), freedog["disabled"].clone()), (json!("mixdog"), json!("replace"), json!(["shared/25-plan"])));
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
    let shipped_rule = rig.get("rule", "mixdog/shared/25-plan").await.unwrap();
    assert_eq!(shipped_rule["readOnly"], true);
    let refusals = [
        rig.save(json!({ "group": "rule", "id": "freedog/shared/00-core", "body": "Mine." })).await,
        rig.save(json!({ "group": "rule", "id": "mixdog/shared/25-plan", "body": "Mine." })).await,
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
    assert_eq!(patched["disabled"], json!(["shared/00-core", "shared/25-plan"]));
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
    assert_eq!(models["disabled"], json!(["shared/00-core", "shared/25-plan"]));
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
    assert_eq!((disabled["mode"].clone(), disabled["disabled"].clone()), (json!("replace"), json!(["shared/00-core", "shared/25-plan"])));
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
