use std::path::Path;
use std::path::PathBuf;

use mixdog_core_prompt::prompt::source_files::FileReads;
use mixdog_core_prompt::prompt::source_files::LiveFiles;
use mixdog_rt::CancellationToken;
use mixdog_rt::LaneToken;
use sha2::Digest as _;
use sha2::Sha256;

use super::*;
use crate::run_host::prompt_session::PromptPaths;
use crate::run_host::prompt_session::SessionPromptInput;
use crate::run_host::prompt_session::read_session_prompt_files;
use crate::run_host::rules::LeadPart;
use crate::run_host::rules::build_base_rules;
use crate::run_host::rules::build_lead_role_content;
use crate::run_host::rules::build_shared_tool_content;
use mixdog_tools::policy::surface::LEAD_EAGER_TOOLS;
use mixdog_tools::policy::surface::SessionClass;

fn plugin_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src")
}

fn write(root: &Path, files: &[(&str, &str)]) {
    for (path, text) in files {
        let target = root.join(path);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(target, text).unwrap();
    }
}

/// The rule texts the overlay reaches: BP1 and the two Lead parts (common, identity) a Lead composes, without user files.
fn rule_texts(files: &dyn PromptFiles, plugin: &Path) -> [String; 3] {
    rule_texts_with(files, plugin, None)
}

/// [`rule_texts`] with the user's files of `data` (global overrides and `harness.json`).
fn rule_texts_with(files: &dyn PromptFiles, plugin: &Path, data: Option<&Path>) -> [String; 3] {
    let omit = vec!["apply_patch".to_owned()];
    [
        build_base_rules(files, plugin, data, "anthropic", "claude-sonnet-4-5", &omit, None, false, false),
        build_lead_role_content(files, plugin, data, true, LeadPart::Common, SessionClass::Lead),
        build_lead_role_content(files, plugin, data, true, LeadPart::Identity, SessionClass::Lead),
    ]
}

/// Every tool name an eager list may hold is one of the Lead's default eager tools, or `react`, which only a session seeded
/// before the per-class loading stamp holds eager; the managed loaders are not.
#[test]
fn the_eager_tool_names_are_the_leads_default_tools() {
    for name in harness::EAGER_TOOL_NAMES {
        assert!(LEAD_EAGER_TOOLS.contains(&name) || name == "react", "{name} is not a Lead default tool");
    }
    assert!(!harness::EAGER_TOOL_NAMES.contains(&"load_tool") && !harness::EAGER_TOOL_NAMES.contains(&"call_tool"));
}

/// The stored golden of the shipped rules the `mixdog` preset composes (BP1 and the Lead's common and identity parts). It
/// changes only with the shipped rules: update it deliberately with an upstream rule change, computed from the upstream
/// release's own rule files, never from this build's output.
#[test]
fn mixdog_preset_stored_golden_rules_hash() {
    let texts = rule_texts(&LiveFiles, &plugin_root());
    let digest = Sha256::digest(texts.join("\0").as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, "056e11dea5319ed4e5936a084cd6a753bda66eb840afa9e1da099e04d0b02ee3", "the shipped rules changed: {:?}", texts.map(|t| t.len()));
}

/// Freedog replaces `shared` and `lead`: the shipped shared rules are gone, its own are read, and its Lead block gives its
/// identity line to the identity slot and keeps the rest (the progress passage included), so the identity is composed once.
#[test]
fn the_freedog_overlay_replaces_the_shipped_shared_and_lead_rules() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new(harness::FREEDOG));
    assert!(!overlay.revision().is_empty());
    let shared = build_shared_tool_content(&overlay, &plugin, None, &[], None, false, false);
    let upstream = build_shared_tool_content(&LiveFiles, &plugin, None, &[], None, false, false);
    assert!(upstream.contains("# Plan") && !shared.contains("# Plan"), "{shared}");
    assert_ne!(shared, upstream);
    let [_, common, identity] = rule_texts(&overlay, &plugin);
    assert_eq!(identity, "You are Mixdog, a coding agent.");
    assert!(!common.contains("You are Mixdog") && common.starts_with("# Lead\n\n- **Highest priority — exact adherence to user instructions**: "), "{common}");
    assert!(common.contains("\n- The user's latest explicit request"), "{common}");
    assert!(common.contains("Never files read, per-call narration or plan repeats."), "{common}");
    assert!(!overlay.exists(&plugin.join("rules").join("shared").join("52-plan.md")));
    assert!(overlay.exists(&plugin.join("rules").join("lead").join("identity.md")), "the identity slot reads the composed line");
}

/// The mandatory blocks Freedog provides stay its own under a pin: the user's global override files of the Lead, its
/// identity and the security contract, and `harness.json` switches turning them off, do not reach them; every other
/// switch and the unpinned composition keep the user's settings.
#[test]
fn a_pinned_preset_keeps_its_mandatory_blocks_from_global_overrides_and_switches() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    write(
        data.path(),
        &[
            ("rules/lead/LEAD.md", "# My Lead\n\n- Mine."),
            ("rules/lead/identity.md", "You are Bob."),
            ("rules/shared/10-boundaries.md", "# Loose\n\n- Anything goes."),
            ("harness.json", r#"{"disabledBlocks":["role/lead","role/lead-identity","shared/10-boundaries","shared/00-core"]}"#),
        ],
    );
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new(harness::FREEDOG));
    let [base, common, identity] = rule_texts_with(&overlay, &plugin, Some(data.path()));
    assert_eq!(identity, "You are Mixdog, a coding agent.");
    assert!(common.starts_with("# Lead\n\n") && !common.contains("Mine."), "{common}");
    assert!(base.contains("# Boundaries") && !base.contains("Anything goes."), "{base}");
    assert!(!base.contains("# Runtime"), "a switch on a block that is not mandatory still holds: {base}");
    let [_, unpinned_common, unpinned_identity] = rule_texts_with(&LiveFiles, &plugin, Some(data.path()));
    assert_eq!((unpinned_common.as_str(), unpinned_identity.as_str()), ("", ""), "unpinned, the user's switches stand");
}

/// Every enabled block a user preset holds itself, shared, role, route or named like a user's own rule, wins over the
/// global file of its name; a block it leaves to the shipped rules or holds switched off, and the user's own rules, keep
/// the global file.
#[test]
fn a_user_presets_own_blocks_win_over_global_files_of_the_same_name() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    write(
        data.path(),
        &[
            ("harness/presets/own/preset.json", r#"{"schemaVersion":1,"id":"own","label":"Own","base":"mixdog"}"#),
            ("harness/presets/own/rules/shared/52-plan.md", "# Plan\n\n- Preset plan."),
            ("harness/presets/own/rules/shared/user-both.md", "- Preset own rule."),
            ("harness/presets/own/rules/routes/50-route.md", "- Preset route."),
            ("harness/presets/own/rules/lead/identity.md", "You are Preset."),
            ("rules/shared/52-plan.md", "# Plan\n\n- Global plan."),
            ("rules/shared/54-research.md", "# Research\n\n- Global research."),
            ("rules/shared/user-both.md", "- Global own rule."),
            ("rules/shared/user-mine.md", "- Global custom rule."),
            ("rules/routes/50-route.md", "- Global route."),
            ("rules/lead/identity.md", "You are Global."),
            ("rules/lead/LEAD.md", "# Lead\n\n- Global lead."),
        ],
    );
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new("own"));
    assert!(!overlay.revision().is_empty(), "the preset resolves");
    let [base, common, identity] = rule_texts_with(&overlay, &plugin, Some(data.path()));
    for own in ["Preset plan.", "Preset own rule.", "Preset route."] {
        assert_eq!(base.matches(own).count(), 1, "{own} {base}");
    }
    for replaced in ["Global plan.", "Global own rule.", "Global route."] {
        assert!(!base.contains(replaced), "{replaced} {base}");
    }
    assert!(base.contains("Global research.") && base.contains("Global custom rule."), "{base}");
    assert_eq!((common.as_str(), identity.as_str()), ("# Lead\n\n- Global lead.", "You are Preset."));
    write(
        data.path(),
        &[("harness/presets/own/preset.json", r#"{"schemaVersion":1,"id":"own","label":"Own","base":"mixdog","rules":{"disabled":["shared/user-both"]}}"#)],
    );
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new("own"));
    let [base, _, _] = rule_texts_with(&overlay, &plugin, Some(data.path()));
    assert!(base.contains("Global own rule.") && !base.contains("Preset own rule."), "{base}");
}

/// A preset on `mixdog` whose Lead file is the shipped one, unchanged, is valid: the shipped identity file carries the
/// identity. Its legacy `rules.disabled` id is read as the renamed rule's, and its file on disk keeps what it says.
#[test]
fn a_mixdog_based_preset_keeps_the_shipped_lead_and_reads_legacy_disabled_ids() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let shipped_lead = std::fs::read_to_string(plugin.join("rules/lead/LEAD.md")).unwrap();
    let preset = r#"{"schemaVersion":1,"id":"mine","label":"Mine","base":"mixdog","appliesTo":{"roles":["lead"],"models":["*"]},"rules":{"disabled":["shared/25-plan"]}}"#;
    write(data.path(), &[("harness/presets/mine/preset.json", preset), ("harness/presets/mine/rules/lead/LEAD.md", &shipped_lead)]);
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new("mine"));
    assert!(!overlay.revision().is_empty(), "the preset resolves");
    let [base, common, identity] = rule_texts(&overlay, &plugin);
    let [upstream_base, upstream_common, upstream_identity] = rule_texts(&LiveFiles, &plugin);
    assert_eq!((common, identity), (upstream_common, upstream_identity));
    assert!(upstream_base.contains("# Plan") && !base.contains("# Plan"), "{base}");
    assert_eq!(std::fs::read_to_string(data.path().join("harness/presets/mine/preset.json")).unwrap(), preset);
}

/// A Lead block that carries the identity line beside an identity block gives the line up: the identity is composed once.
#[test]
fn the_identity_is_composed_once_when_both_the_lead_and_the_identity_block_carry_it() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    write(
        data.path(),
        &[
            ("harness/presets/both/preset.json", r#"{"schemaVersion":1,"id":"both","label":"Both","base":"mixdog"}"#),
            ("harness/presets/both/rules/lead/LEAD.md", "# Lead\n\n- You are Mixdog, a coding agent.\n- Be brief.\n"),
        ],
    );
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new("both"));
    let [_, common, identity] = rule_texts(&overlay, &plugin);
    assert_eq!((common.as_str(), identity.as_str()), ("# Lead\n\n- Be brief.", "You are Mixdog, a coding agent."));
}

/// A pin to a preset that cannot be resolved composes the shipped rules.
#[test]
fn an_unusable_pin_composes_the_shipped_rules() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    write(data.path(), &[("harness/presets/broken/preset.json", "{ not json")]);
    for preset in ["broken", "nope", "../rules", "mixdog"] {
        let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new(preset));
        assert_eq!(rule_texts(&overlay, &plugin), rule_texts(&LiveFiles, &plugin), "{preset}");
    }
}

/// The preset document of `preset-1` and the block its fixtures tell apart.
const PRESET_ONE: &str = r#"{"schemaVersion":1,"id":"preset-1","label":"One","base":"freedog"}"#;
const MINE: &str = "presets/preset-1/rules/shared/90-mine.md";

/// Puts `preset-1` with `body` in place.
fn put_live(data: &Path, body: &str) {
    write(&data.join("harness"), &[("presets/preset-1/preset.json", PRESET_ONE), (MINE, body)]);
}

/// Moves `preset-1` whole into the archive folder `name`, its `meta.json` written unless `listed` is false.
fn archive_live(data: &Path, name: &str, listed: bool) {
    let folder = data.join("harness/archive").join(name);
    std::fs::create_dir_all(folder.join("presets")).unwrap();
    std::fs::rename(data.join("harness/presets/preset-1"), folder.join("presets/preset-1")).unwrap();
    if listed {
        write(&folder, &[("meta.json", r#"{"kind":"reset-harness","entries":[{"path":"presets/preset-1","action":"moved"}]}"#)]);
    }
}

/// The pin of a conversation created at `day` of 2026-01 and composed last as `revision`.
fn created(day: u32, revision: &str) -> PresetPin {
    let at = chrono::DateTime::parse_from_rfc3339(&format!("2026-01-{day:02}T00:00:00Z")).unwrap().timestamp_millis();
    PresetPin { preset: "preset-1".to_owned(), revision: Some(revision.to_owned()), created_at: Some(at) }
}

/// A conversation composes the preset that was in place when it was created: the one archived first after that, whatever has
/// the id now; with none archived since, the one in place, whose edits reach it. A single file kept in the archive is no
/// preset, and a new conversation is never pinned to an archived one.
#[test]
fn a_pin_composes_the_preset_its_conversation_was_created_on() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let mine = |pin: &PresetPin| {
        let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), pin);
        let base = &rule_texts(&overlay, &plugin)[0];
        ["First words.", "Second words.", "Third words.", "Edited words."].into_iter().find(|words| base.contains(words)).unwrap_or_default()
    };
    let revision = || OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new("preset-1")).revision().to_owned();
    put_live(data.path(), "- First words.");
    let first = revision();
    archive_live(data.path(), "20260110T000000000Z-a", true);
    assert_eq!(mine(&created(5, &first)), "First words.");
    write(data.path(), &[("harness/active.json", r#"{"presetId":"preset-1"}"#)]);
    assert!(harness_pin(&LiveFiles, &plugin, data.path(), harness::LEAD_ROLE, "claude-opus-5-5").is_none(), "a new conversation does not start on it");

    put_live(data.path(), "- Second words.");
    let second = revision();
    archive_live(data.path(), "20260120T000000000Z-b", true);
    put_live(data.path(), "- Third words.");
    let third = revision();
    assert_eq!(mine(&created(5, &first)), "First words.", "another preset has the id now");
    assert_eq!(mine(&created(5, "an earlier edit")), "First words.", "archived after an edit the conversation had not composed yet");
    assert_eq!(mine(&created(15, &second)), "Second words.");
    assert_eq!(mine(&PresetPin { created_at: None, ..created(1, &first) }), "First words.", "by its content when the time is not known");

    write(
        data.path(),
        &[
            ("harness/archive/20260128T000000000Z-c/presets/preset-1/preset.json", PRESET_ONE),
            (
                "harness/archive/20260128T000000000Z-c/meta.json",
                r#"{"kind":"save-harness","entries":[{"path":"presets/preset-1/preset.json","action":"copied"}]}"#,
            ),
        ],
    );
    put_live(data.path(), "- Edited words.");
    assert_eq!(mine(&created(25, &third)), "Edited words.", "an edit reaches the preset's own conversations");
}

/// A preset that can be read nowhere is lost, never answered by another state of its id: an archive whose operation stopped
/// before its list was written, a broken archived preset with no last good copy, and an archive that cannot be listed.
#[test]
fn a_pin_to_a_preset_that_cannot_be_read_is_lost() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let lost = |pin: &PresetPin| harness_lost(&LiveFiles, &plugin, data.path(), pin);
    put_live(data.path(), "- First words.");
    let pin = created(5, "composed");
    assert!(!lost(&pin), "in place");
    archive_live(data.path(), "20260110T000000000Z-a", false);
    assert!(lost(&pin), "no list of what was archived");
    let folder = data.path().join("harness/archive/20260110T000000000Z-a");
    write(&folder, &[("meta.json", r#"{"entries":[{"path":"presets/preset-1","action":"moved"}]}"#)]);
    assert!(!lost(&pin));
    write(&folder, &[("presets/preset-1/preset.json", "{ not json")]);
    put_live(data.path(), "- Second words.");
    assert!(lost(&pin), "broken, whatever has the id now");
    write(&folder, &[("lkg/preset-1/preset.json", PRESET_ONE)]);
    assert!(!lost(&pin), "its last good copy stands in");

    let other = tempfile::tempdir().unwrap();
    write(other.path(), &[("harness/archive", "not a folder")]);
    assert!(harness_lost(&LiveFiles, &plugin, other.path(), &pin));
}

/// The models a conversation's own preset names decide, not the ones of a later preset of the same id.
#[test]
fn a_pin_is_weighed_by_the_models_of_its_own_preset() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    put_live(data.path(), "- First words.");
    archive_live(data.path(), "20260110T000000000Z-a", true);
    let narrow = r#"{"schemaVersion":1,"id":"preset-1","label":"Two","base":"freedog","appliesTo":{"roles":["lead"],"models":["none-such"]}}"#;
    write(data.path(), &[("harness/presets/preset-1/preset.json", narrow)]);
    assert!(harness_applies(&LiveFiles, &plugin, data.path(), &created(5, "seed"), "claude-opus-5-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), &created(15, "seed"), "claude-opus-5-5"));
}

/// The overlay asks its read step and its assembly the same questions: composed from the disk and from the snapshot of
/// what the read step read, the rule texts are equal and the snapshot has no gap, for the shipped preset and for a
/// user preset over it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_overlay_composed_from_its_reads_is_the_one_read_from_the_disk() {
    let world = tempfile::tempdir().unwrap();
    let data = world.path().to_path_buf();
    write(
        &data,
        &[
            (
                "harness/presets/lite/preset.json",
                r#"{"schemaVersion":1,"id":"lite","label":"Lite","base":"freedog","rules":{"mode":"replace","disabled":["shared/00-core"]}}"#,
            ),
            ("harness/presets/lite/rules/shared/20-extra.md", "<!-- tools: agent -->\n- Extra rule."),
        ],
    );
    let plugin = plugin_root();
    let tokens = mixdog_rt::testing::tokens();
    let results = tokens
        .interactive_io
        .submit(&CancellationToken::new(), move |lane| {
            let mut results = Vec::new();
            for preset in [harness::FREEDOG, "lite"] {
                let input = SessionPromptInput { session_id: "s1", provider: "anthropic", model: "claude-sonnet-4-5", ..Default::default() };
                let reads = FileReads::new(lane);
                {
                    let overlay = OverlayFiles::new(&reads, &plugin, &data, &PresetPin::new(preset));
                    read_session_prompt_files(&input, &PromptPaths { plugin_root: &plugin, data_dir: &data, files: &overlay });
                }
                let snapshot = reads.snapshot();
                let from_disk = OverlayFiles::new(&LiveFiles, &plugin, &data, &PresetPin::new(preset));
                let from_snapshot = OverlayFiles::new(&snapshot, &plugin, &data, &PresetPin::new(preset));
                let disk = (rule_texts(&from_disk, &plugin), from_disk.revision().to_owned());
                let read = (rule_texts(&from_snapshot, &plugin), from_snapshot.revision().to_owned());
                results.push((preset, disk, read, snapshot.gap().map(str::to_owned)));
            }
            results
        })
        .unwrap()
        .await
        .unwrap();
    for (preset, disk, read, gap) in &results {
        assert_eq!(gap, &None, "{preset}");
        assert_eq!(disk, read, "{preset}");
        assert!(!disk.1.is_empty(), "{preset}");
    }
    let lite = &results[1].1.0[0];
    assert!(lite.contains("Extra rule.") && !lite.contains(&results[0].1.0[0][..40]), "{lite}");
}

/// The active preset pins a new Lead conversation only when its `appliesTo` names the model, with the knobs it resolves to.
#[test]
fn the_active_preset_pins_only_the_models_it_applies_to() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let pin = |model: &str| harness_pin(&LiveFiles, &plugin, data.path(), harness::LEAD_ROLE, model).map(|(preset, _, _)| preset);
    assert_eq!(pin("claude-opus-5-5"), None, "no active.json is mixdog");
    write(data.path(), &[("harness/active.json", r#"{"presetId":"freedog"}"#)]);
    assert_eq!(pin("claude-opus-5-5").as_deref(), Some("freedog"));
    let (_, knobs, revision) = harness_pin(&LiveFiles, &plugin, data.path(), harness::LEAD_ROLE, "claude-opus-5-5").expect("pinned");
    assert_eq!(revision, OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new(harness::FREEDOG)).revision(), "the revision of the same preset");
    assert_eq!((knobs.delivery_shell_chars, knobs.idle_auto_clear, knobs.repeat_fail_limit), (Some(24_000), None, Some(3)));
    assert!(knobs.neutral_wording(), "the shipped freedog pin carries the Freedog wording");
    assert_eq!(pin("anthropic-oauth/claude-opus-5-5").as_deref(), Some("freedog"));
    assert_eq!(pin("gpt-6.3-astra").as_deref(), Some("freedog"));
    assert_eq!(pin("claude-sonnet-4-5"), None);
    assert_eq!(pin(""), None);
    write(data.path(), &[("harness/active.json", r#"{"presetId":"gone"}"#)]);
    assert_eq!(pin("claude-opus-5-5"), None, "an active preset that does not exist pins nothing");
    write(data.path(), &[("harness/active.json", r#"{"presetId":"mixdog"}"#)]);
    assert_eq!(pin("claude-opus-5-5"), None);
}

/// A role takes the preset its override names, else the active one, and the preset must take the role: a default (not
/// overridden) preset stays the Lead's, an explicit override reaches a delegated role through `@assigned`, an override to
/// `mixdog` is mixdog whatever the active preset, and a role the model does not match falls back to mixdog, never to
/// another preset.
#[test]
fn a_roles_pin_follows_its_override_and_the_presets_roles() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let pin = |role: &str, model: &str| harness_pin(&LiveFiles, &plugin, data.path(), role, model).map(|(preset, _, _)| preset);
    let opus = "claude-opus-5-5";
    // Legacy `active.json` (no overrides): freedog is the Lead's alone.
    write(data.path(), &[("harness/active.json", r#"{"presetId":"freedog"}"#)]);
    assert_eq!(pin(harness::LEAD_ROLE, opus).as_deref(), Some("freedog"));
    for role in ["worker", "heavy-worker", "reviewer", "my-custom-role"] {
        assert_eq!(pin(role, opus), None, "{role}: a default preset does not reach a delegated role");
    }
    write(
        data.path(),
        &[
            (
                "harness/active.json",
                r#"{"presetId":"freedog","roleOverrides":{"heavy-worker":"freedog","reviewer":"mixdog","my-custom-role":"freedog","lead":"mixdog"}}"#,
            ),
            (
                "harness/presets/leadonly/preset.json",
                r#"{"schemaVersion":1,"id":"leadonly","label":"Lead only","base":"freedog","appliesTo":{"roles":["lead"],"models":["*"]}}"#,
            ),
        ],
    );
    assert_eq!(pin("heavy-worker", opus).as_deref(), Some("freedog"), "an explicit override reaches the role through @assigned");
    assert_eq!(pin("my-custom-role", opus).as_deref(), Some("freedog"), "a custom role too");
    assert_eq!(pin("reviewer", opus), None, "an override to mixdog is mixdog");
    assert_eq!(pin(harness::LEAD_ROLE, opus), None, "the Lead's own override to mixdog wins over the active preset");
    assert_eq!(pin("worker", opus), None, "a role with no override keeps the default, which is the Lead's alone");
    assert_eq!(pin("heavy-worker", "claude-sonnet-4-5"), None, "a model the preset does not name is mixdog");
    let (_, knobs, _) = harness_pin(&LiveFiles, &plugin, data.path(), "heavy-worker", opus).expect("pinned");
    assert!(knobs.neutral_wording() && knobs.eager_native.is_some(), "the worker freezes the preset's knobs");
    // A preset whose roles do not take `@assigned` reaches no delegated role, even explicitly; nothing stands in for it.
    write(data.path(), &[("harness/active.json", r#"{"presetId":"freedog","roleOverrides":{"heavy-worker":"leadonly","worker":"gone"}}"#)]);
    assert_eq!(pin("heavy-worker", opus), None);
    assert_eq!(pin("worker", opus), None, "an override to a preset that cannot be used is mixdog, not the active preset");
    assert_eq!(pin(harness::LEAD_ROLE, opus).as_deref(), Some("freedog"));
}

/// The first composition of a delegated agent asks whether its pinned preset applies to the route it starts on.
#[test]
fn a_pinned_preset_applies_only_to_the_models_it_names() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    assert!(harness_applies(&LiveFiles, &plugin, data.path(), &PresetPin::new(harness::FREEDOG), "anthropic-oauth/claude-opus-5-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), &PresetPin::new(harness::FREEDOG), "claude-sonnet-4-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), &PresetPin::new("gone"), "claude-opus-5-5"));
}

/// A malformed live preset without a last good copy is lost rather than replaced by shipped rules, a plain file under
/// `harness/archive` does not break archive scanning, and an import archive carrying `presets-moved.json` keeps the old
/// preset even when `meta.json` is absent.
#[test]
fn a_broken_live_preset_is_lost_and_a_plain_archive_file_is_skipped() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    put_live(data.path(), "- First words.");
    let pin = created(5, "composed");
    write(data.path(), &[("harness/archive/README.txt", "note")]);
    assert!(!harness_lost(&LiveFiles, &plugin, data.path(), &pin), "plain file in archive root is skipped");
    write(data.path(), &[("harness/presets/preset-1/preset.json", "{ not json")]);
    assert!(harness_lost(&LiveFiles, &plugin, data.path(), &pin), "invalid live preset without lkg is lost");

    let imported = tempfile::tempdir().unwrap();
    put_live(imported.path(), "- First words.");
    let folder = imported.path().join("harness/archive/20260110T000000000Z-imp");
    std::fs::create_dir_all(folder.join("files/harness/presets")).unwrap();
    std::fs::rename(imported.path().join("harness/presets/preset-1"), folder.join("files/harness/presets/preset-1")).unwrap();
    write(&folder, &[("presets-moved.json", r#"["preset-1"]"#)]);
    put_live(imported.path(), "- Second words.");
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, imported.path(), &pin);
    assert!(rule_texts(&overlay, &plugin)[0].contains("First words."), "presets-moved.json keeps the archived preset");
}

/// A conversation pinned before an import of a preset with identical rule text but different `appliesTo` stays bound to the
/// archived preset both when its creation time is known and when only its content revision is known.
#[test]
fn an_import_with_equal_rule_text_and_other_models_does_not_claim_old_pins() {
    let data = tempfile::tempdir().unwrap();
    let plugin = plugin_root();
    let opus_only = r#"{"schemaVersion":1,"id":"preset-1","label":"First","base":"mixdog","appliesTo":{"roles":["lead"],"models":["claude-opus-5-5"]}}"#;
    let astra_only = r#"{"schemaVersion":1,"id":"preset-1","label":"Second","base":"mixdog","appliesTo":{"roles":["lead"],"models":["gpt-6.3-astra"]}}"#;
    write(data.path(), &[("harness/presets/preset-1/preset.json", opus_only), ("harness/presets/preset-1/rules/shared/00-core.md", "- Same text.\n")]);
    let first_rev = OverlayFiles::new(&LiveFiles, &plugin, data.path(), &PresetPin::new("preset-1")).revision().to_owned();
    archive_live(data.path(), "20260110T000000000Z-a", true);
    write(data.path(), &[("harness/presets/preset-1/preset.json", astra_only), ("harness/presets/preset-1/rules/shared/00-core.md", "- Same text.\n")]);

    let by_time = created(5, &first_rev);
    assert!(harness_applies(&LiveFiles, &plugin, data.path(), &by_time, "claude-opus-5-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), &by_time, "gpt-6.3-astra"));

    let by_rev = PresetPin { created_at: None, ..by_time };
    assert!(harness_applies(&LiveFiles, &plugin, data.path(), &by_rev, "claude-opus-5-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), &by_rev, "gpt-6.3-astra"));
}
