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
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), harness::FREEDOG);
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
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), harness::FREEDOG);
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
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), "own");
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
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), "own");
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
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), "mine");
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
    let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), "both");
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
        let overlay = OverlayFiles::new(&LiveFiles, &plugin, data.path(), preset);
        assert_eq!(rule_texts(&overlay, &plugin), rule_texts(&LiveFiles, &plugin), "{preset}");
    }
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
                    let overlay = OverlayFiles::new(&reads, &plugin, &data, preset);
                    read_session_prompt_files(&input, &PromptPaths { plugin_root: &plugin, data_dir: &data, files: &overlay });
                }
                let snapshot = reads.snapshot();
                let from_disk = OverlayFiles::new(&LiveFiles, &plugin, &data, preset);
                let from_snapshot = OverlayFiles::new(&snapshot, &plugin, &data, preset);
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
    assert_eq!(revision, OverlayFiles::new(&LiveFiles, &plugin, data.path(), harness::FREEDOG).revision(), "the revision of the same preset");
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
    assert!(harness_applies(&LiveFiles, &plugin, data.path(), harness::FREEDOG, "anthropic-oauth/claude-opus-5-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), harness::FREEDOG, "claude-sonnet-4-5"));
    assert!(!harness_applies(&LiveFiles, &plugin, data.path(), "gone", "claude-opus-5-5"));
}
