//! The setup tool's harness text actions over the service: read with a revision, a save against it, and a save against
//! a moved-on or missing revision that writes nothing.

use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use mixdog_core_config::harness::PresetPin;
use mixdog_core_ports::ports::setup_actions::SetupActions;
use mixdog_core_ports::ports::setup_actions::SetupCall;
use mixdog_protocol::ThreadId;
use mixdog_tools::orch::util::PortError;

use super::super::setup_actions::HarnessTextSetup;
use super::super::setup_actions::InstructionCalls;
use super::super::setup_actions::PresetPins;
use super::*;

/// The service as the setup tool reaches it: a save is an operation of its own.
struct Calls {
    service: Arc<InstructionsService>,
    next_op: AtomicU64,
    /// Runs once a save has left the setup action, before the service takes it.
    before_save: Option<Box<dyn Fn() + Send + Sync>>,
}

#[async_trait]
impl InstructionCalls for Calls {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value, CoreError> {
        if method.contains("save") {
            if let Some(before) = &self.before_save {
                before();
            }
            let n = self.next_op.fetch_add(1, Ordering::SeqCst) + 100;
            return value(&*self.service, request(method, with_op(params, n), Some(n))).await;
        }
        value(&*self.service, request(method, params, None)).await
    }
}

/// The pin every conversation answers with.
struct Pinned(Result<Option<PresetPin>, &'static str>);

#[async_trait]
impl PresetPins for Pinned {
    async fn pinned_preset(&self, _: &ThreadId) -> Result<Option<PresetPin>, String> {
        self.0.clone().map_err(str::to_owned)
    }
}

type Setup = HarnessTextSetup<Calls, Pinned>;

async fn act(setup: &Setup, action: &str, text: Value) -> Result<Value, String> {
    let (args, thread) = (json!({ "action": action, "harnessText": text }), ThreadId::from("sess_lead"));
    match setup.run(&SetupCall { action, args: &args, thread: &thread }).await {
        Ok(value) => Ok(value),
        Err(PortError::Failed { message, .. }) => Err(message),
        Err(other) => panic!("{other:?}"),
    }
}

fn pinned(rig: &Rig, pin: Result<Option<&'static str>, &'static str>) -> Setup {
    pinned_with(rig, pin.map(|preset| preset.map(PresetPin::new)), None)
}

fn pinned_with(rig: &Rig, pin: Result<Option<PresetPin>, &'static str>, before_save: Option<Box<dyn Fn() + Send + Sync>>) -> Setup {
    // Setups over one service must not repeat each other's operation ids.
    static SETUPS: AtomicU64 = AtomicU64::new(0);
    let next_op = AtomicU64::new(SETUPS.fetch_add(1, Ordering::SeqCst) * 100);
    HarnessTextSetup::new(Calls { service: rig.service.clone(), next_op, before_save }, Pinned(pin))
}

async fn setup_rig() -> (Rig, Setup) {
    let rig = rig().await;
    let setup = pinned(&rig, Ok(None));
    (rig, setup)
}

fn listed(list: &Value) -> Vec<String> {
    list["texts"].as_array().unwrap().iter().map(|row| format!("{}/{}", row["group"].as_str().unwrap(), row["id"].as_str().unwrap())).collect()
}

/// Reads a text over an unpinned conversation and saves `body` against that revision from `setup`'s.
async fn save_from(rig: &Rig, setup: &Setup, group: &str, id: &str, body: &str) -> Result<Value, String> {
    let read = act(&pinned(rig, Ok(None)), "read_harness_text", json!({ "group": group, "id": id })).await.unwrap();
    act(setup, "save_harness_text", json!({ "group": group, "id": id, "body": body, "expectedRevision": read["revision"] })).await
}

#[tokio::test]
async fn a_text_reads_with_its_revision_and_the_list_names_mixys_file() {
    let (_rig, setup) = setup_rig().await;
    let read = act(&setup, "read_harness_text", json!({ "group": "delegation", "id": "none" })).await.unwrap();
    assert!(!read["body"].as_str().unwrap().is_empty());
    assert_eq!(read["revision"].as_str().unwrap().len(), 24);
    let listed = act(&setup, "list_harness_texts", json!({ "group": "role" })).await.unwrap();
    let rows = listed["texts"].as_array().unwrap();
    assert!(rows.iter().any(|row| row["id"] == "lead" && row["revision"].is_string()));
    let mixy = rows.iter().find(|row| row["id"] == "mixy").expect("Mixy's instructions are listed");
    assert!(mixy.get("body").is_none(), "a listed row carries no body");
    let all = act(&setup, "list_harness_texts", json!({})).await.unwrap();
    assert!(all["texts"].as_array().unwrap().iter().any(|row| row["group"] == "outputStyle" && row["id"] == "common"));
}

#[tokio::test]
async fn a_save_against_the_current_revision_writes_and_answers_the_new_revision() {
    let (rig, setup) = setup_rig().await;
    let read = act(&setup, "read_harness_text", json!({ "group": "delegation", "id": "none" })).await.unwrap();
    let text = json!({ "group": "delegation", "id": "none", "body": "Work alone.", "expectedRevision": read["revision"] });
    let saved = act(&setup, "save_harness_text", text).await.unwrap();
    assert_ne!(saved["revision"], read["revision"]);
    assert_eq!(saved["modified"], true);
    let file = std::fs::read_to_string(rig.data.path().join("orchestration/none.md")).unwrap();
    assert_eq!(file.trim(), "Work alone.");
    let again = act(&setup, "read_harness_text", json!({ "group": "delegation", "id": "none" })).await.unwrap();
    assert_eq!(again["body"].as_str().unwrap().trim(), "Work alone.");
    assert_eq!(again["revision"], saved["revision"]);
}

#[tokio::test]
async fn a_stale_or_missing_revision_is_refused_and_nothing_is_written() {
    let (rig, setup) = setup_rig().await;
    let read = act(&setup, "read_harness_text", json!({ "group": "delegation", "id": "none" })).await.unwrap();
    let first = json!({ "group": "delegation", "id": "none", "body": "First.", "expectedRevision": read["revision"] });
    act(&setup, "save_harness_text", first).await.unwrap();
    // A save made against the text as it read before the first one.
    let stale = json!({ "group": "delegation", "id": "none", "body": "Second.", "expectedRevision": read["revision"] });
    let refused = act(&setup, "save_harness_text", stale).await.unwrap_err();
    assert!(refused.starts_with("INSTRUCTION_FILE_CONFLICT"), "{refused}");
    let missing = act(&setup, "save_harness_text", json!({ "group": "delegation", "id": "none", "body": "Third." })).await.unwrap_err();
    assert!(missing.starts_with("harnessText.expectedRevision is required"), "{missing}");
    let file = std::fs::read_to_string(rig.data.path().join("orchestration/none.md")).unwrap();
    assert_eq!(file.trim(), "First.");
    assert_eq!(*rig.announced.0.lock().unwrap(), 1, "only the first save announced a change");
}

/// A conversation pinned to the shipped preset cannot save, is not listed and does not read as its own the global texts the
/// preset takes the place of, whatever the active choice says; the texts no preset lays over save as ever.
#[tokio::test]
async fn a_text_the_pinned_preset_takes_the_place_of_is_refused_and_not_listed() {
    let (rig, unpinned) = setup_rig().await;
    let setup = pinned(&rig, Ok(Some("freedog")));
    for (group, id) in [("shared", "52-plan"), ("role", "lead"), ("role", "lead-identity")] {
        let refused = save_from(&rig, &setup, group, id, "Mine.").await.unwrap_err();
        assert!(refused.starts_with("Nothing was saved.") && refused.contains("\"Freedog\" (freedog)"), "{refused}");
        assert!(refused.contains("clone it in Settings"), "{refused}");
        let read = act(&setup, "read_harness_text", json!({ "group": group, "id": id })).await.unwrap();
        assert_eq!((read["presetId"].clone(), read.get("revision")), (json!("freedog"), None), "{read}");
        assert!(read["note"].as_str().unwrap().contains("does not use the global"), "{read}");
        // Only the Lead has a block of its own in Freedog.
        assert_eq!(read["body"].as_str().is_some_and(|body| body.contains("Highest priority")), id == "lead", "{read}");
    }
    assert!(!rig.data.path().join("rules").exists() && *rig.announced.0.lock().unwrap() == 0);

    let list = act(&setup, "list_harness_texts", json!({})).await.unwrap();
    let texts = listed(&list);
    assert!(texts.iter().all(|text| !text.starts_with("shared/") && text != "role/lead" && text != "role/lead-identity"), "{texts:?}");
    assert!(list["note"].as_str().unwrap().contains("shared/52-plan"), "{list}");
    for text in &texts {
        let (group, id) = text.split_once('/').unwrap();
        let read = act(&setup, "read_harness_text", json!({ "group": group, "id": id })).await.unwrap();
        assert!(read["revision"].is_string() && read.get("note").is_none(), "{text}");
    }
    for (group, id) in
        [("delegation", "none"), ("outputStyle", "common"), ("model", "opus-5-5-language"), ("project", "common"), ("role", "mixy"), ("role", "lead-persona")]
    {
        assert_eq!(save_from(&rig, &setup, group, id, "Mine.").await.unwrap()["modified"], true, "{group}/{id}");
    }

    // The pin decides, not the active choice: an unpinned or `mixdog` conversation reads and saves the global text.
    std::fs::create_dir_all(rig.data.path().join("harness")).unwrap();
    std::fs::write(rig.data.path().join("harness/active.json"), r#"{"presetId":"freedog"}"#).unwrap();
    save_from(&rig, &unpinned, "shared", "52-plan", "Unpinned.").await.unwrap();
    save_from(&rig, &pinned(&rig, Ok(Some("mixdog"))), "shared", "52-plan", "Mixdog.").await.unwrap();
    let all = act(&unpinned, "list_harness_texts", json!({})).await.unwrap();
    assert!(all.get("note").is_none() && listed(&all).iter().any(|text| text == "shared/52-plan"));
    assert!(listed(&all).iter().all(|text| !text.starts_with("harness/")), "{all}");
}

/// Under a user preset only the blocks it holds are refused: a text it leaves to the shipped rules and the user's own rule
/// are part of the conversation. A preset that is gone or cannot be used lays nothing over the global texts.
#[tokio::test]
async fn a_user_preset_refuses_only_what_it_holds() {
    let (rig, _) = setup_rig().await;
    let preset = rig.data.path().join("harness/presets/mine");
    std::fs::create_dir_all(preset.join("rules/shared")).unwrap();
    let document = r#"{"schemaVersion":1,"id":"mine","label":"My preset","base":"mixdog","rules":{"disabled":["shared/70-recall"]}}"#;
    std::fs::write(preset.join("preset.json"), document).unwrap();
    std::fs::write(preset.join("rules/shared/52-plan.md"), "- Preset plan.\n").unwrap();
    std::fs::create_dir_all(rig.data.path().join("rules/shared")).unwrap();
    std::fs::write(rig.data.path().join("rules/shared/user-mine.md"), "- My rule.\n").unwrap();
    let setup = pinned(&rig, Ok(Some("mine")));
    for id in ["52-plan", "70-recall"] {
        let refused = save_from(&rig, &setup, "shared", id, "Mine.").await.unwrap_err();
        assert!(refused.contains("\"My preset\" (mine)") && refused.contains("Change the preset itself in Settings"), "{refused}");
    }
    let read = act(&setup, "read_harness_text", json!({ "group": "shared", "id": "52-plan" })).await.unwrap();
    assert_eq!(read["body"], "- Preset plan.");
    for (group, id) in [("shared", "54-research"), ("shared", "user-mine"), ("role", "lead"), ("role", "lead-identity")] {
        save_from(&rig, &setup, group, id, "Mine.").await.unwrap();
    }
    save_from(&rig, &pinned(&rig, Ok(Some("gone"))), "shared", "52-plan", "Gone.").await.unwrap();
    std::fs::write(preset.join("preset.json"), "{ not json").unwrap();
    save_from(&rig, &setup, "shared", "52-plan", "Broken.").await.unwrap();
}

/// A conversation whose preset was archived is judged by the preset's own blocks: the texts it takes the place of are
/// refused and read from the archive, the ones the conversation reads from the global files save as ever. The preset that
/// has the id now is another one.
#[tokio::test]
async fn an_archived_preset_refuses_the_global_texts_it_takes_the_place_of() {
    let (mut rig, _) = setup_rig().await;
    rig.save(json!({ "group": "harness", "id": "mine", "cloneFrom": "mixdog" })).await.unwrap();
    let preset = rig.data.path().join("harness/presets/mine");
    std::fs::create_dir_all(preset.join("rules/shared")).unwrap();
    std::fs::write(preset.join("rules/shared/52-plan.md"), "- Archived plan.\n").unwrap();
    rig.reset("harness", "mine", None).await.unwrap();
    std::fs::create_dir_all(preset.join("rules/shared")).unwrap();
    std::fs::write(preset.join("preset.json"), r#"{"schemaVersion":1,"id":"mine","label":"Other","base":"mixdog"}"#).unwrap();
    std::fs::write(preset.join("rules/shared/54-research.md"), "- Other research.\n").unwrap();
    let pin = PresetPin { preset: "mine".into(), revision: Some("composed".into()), created_at: Some(1) };
    let setup = pinned_with(&rig, Ok(Some(pin)), None);
    let refused = save_from(&rig, &setup, "shared", "52-plan", "Mine.").await.unwrap_err();
    assert!(refused.contains("archived harness preset \"mine\""), "{refused}");
    let read = act(&setup, "read_harness_text", json!({ "group": "shared", "id": "52-plan" })).await.unwrap();
    assert_eq!((read["body"].clone(), read.get("revision")), (json!("- Archived plan."), None), "{read}");
    for (group, id) in [("shared", "54-research"), ("role", "lead"), ("role", "lead-persona")] {
        save_from(&rig, &setup, group, id, "Mine.").await.unwrap();
    }
}

/// A conversation whose preset can be read nowhere any more, a single file kept in the archive included, keeps the prompt it
/// has: a global text a preset may take the place of is refused, and what holds is said.
#[tokio::test]
async fn a_lost_preset_refuses_the_global_texts() {
    let (rig, _) = setup_rig().await;
    let kept = rig.data.path().join("harness/archive/20260101T000000000Z-a");
    std::fs::create_dir_all(kept.join("presets/mine")).unwrap();
    std::fs::write(kept.join("presets/mine/preset.json"), r#"{"schemaVersion":1,"id":"mine","label":"Mine","base":"mixdog"}"#).unwrap();
    std::fs::write(kept.join("meta.json"), r#"{"kind":"save-harness","entries":[{"path":"presets/mine/preset.json","action":"copied"}]}"#).unwrap();
    let pin = PresetPin { preset: "mine".into(), revision: Some("composed".into()), created_at: Some(1) };
    let setup = pinned_with(&rig, Ok(Some(pin)), None);
    let refused = save_from(&rig, &setup, "shared", "52-plan", "Mine.").await.unwrap_err();
    assert!(refused.contains("\"mine\" can no longer be read"), "{refused}");
}

/// A composed conversation whose live preset is damaged (invalid, no last good copy) keeps its prompt and refuses edits to
/// the global texts a preset may replace.
#[tokio::test]
async fn a_broken_live_preset_on_a_composed_conversation_refuses_global_texts() {
    let (rig, _) = setup_rig().await;
    let preset = rig.data.path().join("harness/presets/mine");
    std::fs::create_dir_all(&preset).unwrap();
    std::fs::write(preset.join("preset.json"), "{ not json").unwrap();
    let pin = PresetPin { preset: "mine".into(), revision: Some("composed".into()), created_at: Some(1) };
    let setup = pinned_with(&rig, Ok(Some(pin)), None);
    let refused = save_from(&rig, &setup, "shared", "52-plan", "Mine.").await.unwrap_err();
    assert!(refused.contains("\"mine\" can no longer be read"), "{refused}");
}

/// The persona a user preset holds is the conversation's; one it holds switched off leaves the global persona in place.
#[tokio::test]
async fn a_presets_own_persona_takes_the_place_of_the_global_one() {
    let (rig, _) = setup_rig().await;
    let preset = rig.data.path().join("harness/presets/mine");
    std::fs::create_dir_all(preset.join("rules/lead")).unwrap();
    std::fs::write(preset.join("preset.json"), r#"{"schemaVersion":1,"id":"mine","label":"Mine","base":"mixdog"}"#).unwrap();
    std::fs::write(preset.join("rules/lead/PERSONA.md"), "Preset persona.\n").unwrap();
    let setup = pinned(&rig, Ok(Some("mine")));
    let refused = save_from(&rig, &setup, "role", "lead-persona", "Mine.").await.unwrap_err();
    assert!(refused.contains("does not use the global role/lead-persona"), "{refused}");
    let read = act(&setup, "read_harness_text", json!({ "group": "role", "id": "lead-persona" })).await.unwrap();
    assert_eq!((read["body"].clone(), read.get("revision")), (json!("Preset persona."), None));
    let list = act(&setup, "list_harness_texts", json!({ "group": "role" })).await.unwrap();
    assert!(!listed(&list).iter().any(|text| text == "role/lead-persona"), "{list}");
    let off = r#"{"schemaVersion":1,"id":"mine","label":"Mine","base":"mixdog","rules":{"disabled":["lead/PERSONA"]}}"#;
    std::fs::write(preset.join("preset.json"), off).unwrap();
    save_from(&rig, &setup, "role", "lead-persona", "Mine.").await.unwrap();
}

/// The service decides on the preset as it is when the text is written: an override of the preset saved after the setup
/// action sent its save refuses it, and nothing is written.
#[tokio::test]
async fn a_preset_override_saved_before_the_write_refuses_it() {
    let (rig, _) = setup_rig().await;
    let preset = rig.data.path().join("harness/presets/mine");
    std::fs::create_dir_all(preset.join("rules/shared")).unwrap();
    std::fs::write(preset.join("preset.json"), r#"{"schemaVersion":1,"id":"mine","label":"Mine","base":"mixdog"}"#).unwrap();
    let block = preset.join("rules/shared/52-plan.md");
    let setup = pinned_with(&rig, Ok(Some(PresetPin::new("mine"))), Some(Box::new(move || std::fs::write(&block, "- Preset plan.\n").unwrap())));
    let refused = save_from(&rig, &setup, "shared", "52-plan", "Mine.").await.unwrap_err();
    assert!(refused.starts_with("Nothing was saved."), "{refused}");
    assert!(!rig.data.path().join("rules/shared/52-plan.md").exists() && *rig.announced.0.lock().unwrap() == 0);
}

/// A pin that cannot be read refuses the texts a preset may take the place of, and says what is known.
#[tokio::test]
async fn an_unreadable_pin_is_the_safe_side() {
    let (rig, _) = setup_rig().await;
    let setup = pinned(&rig, Err("no record"));
    // The active choice is not what new conversations of an overridden role take, so it is not named.
    std::fs::create_dir_all(rig.data.path().join("harness")).unwrap();
    std::fs::write(rig.data.path().join("harness/active.json"), r#"{"presetId":"freedog","roleOverrides":{"lead":"mixdog"}}"#).unwrap();
    for (group, id) in [("shared", "52-plan"), ("role", "lead-persona")] {
        let refused = save_from(&rig, &setup, group, id, "Mine.").await.unwrap_err();
        assert!(refused.starts_with("Nothing was saved.") && refused.contains("could not be read (no record)"), "{refused}");
        assert!(!refused.contains("freedog") && !refused.contains("mixdog"), "{refused}");
        let read = act(&setup, "read_harness_text", json!({ "group": group, "id": id })).await.unwrap();
        assert!(read["note"].as_str().unwrap().contains("is unknown") && read.get("revision").is_none(), "{read}");
    }
    save_from(&rig, &setup, "delegation", "none", "Mine.").await.unwrap();
}
