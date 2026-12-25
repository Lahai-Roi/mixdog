#![allow(clippy::disallowed_methods, reason = "tests read the shipped tree on the test thread")]

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;

use serde_json::json;

use super::*;

/// Files held in memory: a path's bytes, and a folder's names derived from the paths under it.
#[derive(Default)]
struct Mem(BTreeMap<PathBuf, Vec<u8>>);

impl Mem {
    fn put(&mut self, path: impl AsRef<Path>, text: &str) {
        self.0.insert(path.as_ref().to_owned(), text.as_bytes().to_vec());
    }
}

impl HarnessFiles for Mem {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        self.0.get(path).cloned()
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        let mut names: Vec<String> = self
            .0
            .keys()
            .filter_map(|path| path.strip_prefix(dir).ok())
            .filter_map(|rest| rest.components().next())
            .map(|first| first.as_os_str().to_string_lossy().into_owned())
            .collect();
        names.dedup();
        Ok((!names.is_empty()).then_some(names))
    }
}

/// `Mem` with one folder that is there but cannot be listed.
struct Unlistable<'a>(&'a Mem, PathBuf);

impl HarnessFiles for Unlistable<'_> {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        self.0.read(path)
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        if dir == self.1 { Err(format!("{} cannot be listed", dir.display())) } else { self.0.names(dir) }
    }
}

/// The disk.
struct Disk;

impl HarnessFiles for Disk {
    fn read(&self, path: &Path) -> Option<Vec<u8>> {
        std::fs::read(path).ok()
    }

    fn names(&self, dir: &Path) -> Result<Option<Vec<String>>, String> {
        match std::fs::read_dir(dir) {
            Ok(entries) => Ok(Some(entries.flatten().filter_map(|entry| entry.file_name().into_string().ok()).collect())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }
}

const LEAD: &str = "# Lead\n\n- You are Mixdog, a coding agent.\n- Be brief.\n";

fn roots() -> (PathBuf, PathBuf, PathBuf) {
    (PathBuf::from("/plugin/rules"), PathBuf::from("/plugin/harness/presets"), PathBuf::from("/data"))
}

/// Shipped rules `shared/{05-a,25-plan}` and `lead/LEAD`, and a shipped `freedog` that replaces `shared` and `lead`.
fn world() -> Mem {
    let (rules, shipped, _) = roots();
    let mut mem = Mem::default();
    mem.put(rules.join("shared/05-a.md"), "Upstream A.");
    mem.put(rules.join("shared/25-plan.md"), "<!-- tools: todo -->\n- Plan.");
    mem.put(rules.join("lead/LEAD.md"), LEAD);
    mem.put(
        shipped.join("freedog/preset.json"),
        &json!({ "schemaVersion": 1, "id": "freedog", "label": "Freedog", "base": "mixdog", "rules": { "mode": "replace", "disabled": ["shared/25-plan"] } })
            .to_string(),
    );
    mem.put(shipped.join("freedog/rules/shared/00-core.md"), "Core.");
    mem.put(shipped.join("freedog/rules/shared/10-boundaries.md"), "Boundaries.");
    mem.put(shipped.join("freedog/rules/lead/LEAD.md"), LEAD);
    mem
}

fn user(mem: &mut Mem, id: &str, preset: serde_json::Value) {
    mem.put(user_presets_dir(Path::new("/data")).join(id).join(PRESET_FILE), &preset.to_string());
}

fn enabled_ids(loaded: &Loaded) -> Vec<String> {
    loaded.blocks.iter().filter(|block| !block.disabled).map(|block| block.id.clone()).collect()
}

fn layout<'a>(roots: &'a (PathBuf, PathBuf, PathBuf)) -> Layout<'a> {
    Layout { upstream_rules: &roots.0, shipped_presets: &roots.1, data_dir: &roots.2 }
}

#[test]
fn preset_ids_are_a_lowercase_allowlist_and_reserved_ids_are_refused() {
    for id in ["my-lite", "a", "0x", "abcdefghijklmnopqrstuvwxyz012345"] {
        assert!(valid_preset_id(id), "{id}");
    }
    for id in ["", "-a", "My", "a_b", "a/b", "..", "../x", "a.b", "abcdefghijklmnopqrstuvwxyz0123456", "a b", "a\\b"] {
        assert!(!valid_preset_id(id), "{id}");
    }
    for id in RESERVED_IDS {
        assert!(!user_preset_id(id), "{id}");
    }
    assert!(user_preset_id("my-lite"));
}

#[test]
fn block_ids_name_a_rule_dir_and_a_safe_file_stem() {
    assert_eq!(parse_block_id("shared/00-core"), Some(("shared", "00-core")));
    assert_eq!(parse_block_id("lead/LEAD"), Some(("lead", "LEAD")));
    for id in ["agent/AGENT", "shared/../x", "shared/a/b", "shared/", "shared/.hidden", "shared/a..b", "lead"] {
        assert_eq!(parse_block_id(id), None, "{id}");
    }
    assert_eq!(block_stem("00-core.md"), Some("00-core"));
    assert_eq!(block_stem("notes.txt"), None);
}

/// The preset the build ships parses and validates as it stands.
#[test]
fn the_shipped_freedog_preset_parses_cleanly() {
    let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src");
    let bytes = std::fs::read(shipped_presets_dir(&plugin).join("freedog").join(PRESET_FILE)).expect("the shipped freedog preset");
    let (preset, raw) = parse_preset(&bytes, FREEDOG).expect("valid");
    assert_eq!(preset.base, MIXDOG);
    assert_eq!(preset.rules.as_ref().and_then(|rules| rules.mode), Some(RulesMode::Replace));
    assert_eq!(inert_keys(&raw), INERT_KEYS.to_vec());
    assert_eq!(inert_keys(&raw), ["skills", "compaction.auto", "compaction.autoCompactTokenLimit", "compaction.timeoutMs"]);
    // The user's saved idle auto-clear and summary mode stand: the shipped preset leaves both out.
    let compaction = preset.compaction.as_ref().expect("compaction");
    assert_eq!((compaction.summary_mode, compaction.idle_auto_clear), (None, None));
    assert_eq!(preset.offload.as_ref().and_then(|offload| offload.preview_chars), Some(8000));
    assert_eq!(preset.delivery.as_ref().and_then(|delivery| delivery.shell_chars), Some(24000));
    assert_eq!(preset.guards.as_ref().map(|guards| (guards.todo_nudges, guards.shell_file_read_note)), Some((Some(false), Some(false))));
    assert_eq!(preset.meter.as_ref().and_then(|meter| meter.fields.clone()), Some(vec!["context".to_owned(), "elapsed".to_owned()]));
    let eager = preset.tools.as_ref().and_then(|tools| tools.eager.clone()).expect("eager");
    assert_eq!((eager.native.as_ref().map(Vec::len), eager.bridge.as_ref().map(Vec::len)), (Some(16), Some(16)));
    assert!(preset.applies_to.as_ref().is_some_and(|applies| applies.models.iter().any(|model| model == "gemini-4-carbon*")));
    let applies = preset.applies_to.as_ref().expect("appliesTo");
    assert_eq!(applies.roles, ["lead", ASSIGNED_ROLE]);
    assert!(role_matches(applies, "lead", false) && !role_matches(applies, "worker", false) && role_matches(applies, "worker", true));
    let rules = plugin.join("rules");
    let shipped = shipped_presets_dir(&plugin);
    let loaded = load(&Disk, &Layout { upstream_rules: &rules, shipped_presets: &shipped, data_dir: Path::new("/no-data") }, FREEDOG).expect("freedog resolves");
    assert_eq!(enabled_ids(&loaded), ["shared/00-core", "shared/10-boundaries", "lead/LEAD"]);
    assert!(loaded.fallback.is_none());
    assert_eq!(loaded.disabled.iter().collect::<Vec<_>>(), ["shared/52-plan"], "the shipped id names the renamed rule");
    let (identity, lead) = loaded.lead_identity_split().expect("the Freedog Lead carries the identity line");
    assert_eq!(identity.as_deref(), Some("You are Mixdog, a coding agent."));
    assert!(!lead.contains("You are Mixdog") && lead.starts_with("# Lead\n\n- "), "{lead}");
    let knobs = loaded.knobs();
    assert_eq!(knobs.eager_native.as_ref().map(Vec::len), Some(16));
    assert_eq!((knobs.offload_grep_chars, knobs.offload_preview_chars, knobs.delivery_shell_chars), (Some(50_000), Some(8000), Some(24_000)));
    assert_eq!((knobs.idle_auto_clear, knobs.summary_mode.as_deref(), knobs.repeat_fail_limit), (None, None, Some(3)));
    assert_eq!((knobs.todo_nudges, knobs.shell_file_read_note, knobs.meter_enabled), (Some(false), Some(false), Some(false)));
    assert!(knobs.neutral_wording(), "the shipped freedog takes the Freedog wording");
}

#[test]
fn inert_keys_are_dotted_and_only_the_ones_a_document_sets() {
    assert!(inert_keys(&json!({ "tools": {}, "offload": { "grepChars": 1 }, "compaction": { "summaryMode": "self" } })).is_empty());
    assert_eq!(inert_keys(&json!({ "compaction": { "autoCompactTokenLimit": null } })), ["compaction.autoCompactTokenLimit"]);
    assert_eq!(inert_keys(&json!({ "skills": { "listing": "trigger" }, "compaction": { "timeoutMs": 1 } })), ["skills", "compaction.timeoutMs"]);
    // A `null` counts only where it is a value (no limit); elsewhere it sets nothing.
    assert!(inert_keys(&json!({ "skills": null, "compaction": { "auto": null, "timeoutMs": null } })).is_empty());
}

/// `loopGuard.repeatFailLimit` stays where a repeated 5-call failure cycle still fits the guard's 25-failure history.
#[test]
fn the_repeat_fail_limit_is_bounded_by_the_guards_history() {
    let with = |limit: u32| json!({ "schemaVersion": 1, "id": "x", "label": "X", "base": "mixdog", "loopGuard": { "repeatFailLimit": limit } });
    for limit in 1..=REPEAT_FAIL_LIMIT_MAX {
        assert!(preset_from_value(&with(limit), "x").is_ok(), "{limit}");
    }
    for limit in [0, REPEAT_FAIL_LIMIT_MAX + 1, 25, 1000] {
        let refused = preset_from_value(&with(limit), "x").unwrap_err().join("\n");
        assert!(refused.contains("loopGuard.repeatFailLimit must be a whole number from 1 to 5"), "{limit}: {refused}");
    }
}

/// Each knob comes from the nearest layer that sets it: a user preset's own field over its `freedog` base's, the base's
/// where the user preset leaves the field (or its whole section) out; `mixdog` has none.
#[test]
fn knobs_inherit_field_by_field_down_the_chain() {
    let mut mem = world();
    let roots = roots();
    mem.put(
        roots.1.join("freedog/preset.json"),
        &json!({
            "schemaVersion": 1, "id": "freedog", "label": "Freedog", "base": "mixdog",
            "rules": { "mode": "replace" },
            "tools": { "eager": { "native": ["shell", "read"], "bridge": ["shell"] } },
            "offload": { "grepChars": 50000, "previewChars": 8000 },
            "compaction": { "idleAutoClear": false, "summaryMode": "self" },
            "guards": { "todoNudges": false, "shellFileReadNote": false }
        })
        .to_string(),
    );
    user(
        &mut mem,
        "lite",
        json!({
            "schemaVersion": 1, "id": "lite", "label": "Lite", "base": "freedog",
            "tools": { "eager": { "native": ["read"] } },
            "offload": { "grepChars": 20000 },
            "compaction": { "summaryMode": "smart" },
            "loopGuard": { "repeatFailLimit": 5 }
        }),
    );
    let knobs = load(&mem, &layout(&roots), "lite").expect("lite").knobs();
    assert_eq!((knobs.eager_native, knobs.eager_bridge), (Some(vec!["read".to_owned()]), Some(vec!["shell".to_owned()])));
    assert_eq!((knobs.offload_grep_chars, knobs.offload_preview_chars, knobs.offload_default_chars), (Some(20_000), Some(8000), None));
    assert_eq!((knobs.idle_auto_clear, knobs.summary_mode.as_deref(), knobs.repeat_fail_limit), (Some(false), Some("smart"), Some(5)));
    assert_eq!((knobs.todo_nudges, knobs.shell_file_read_note, knobs.meter_enabled), (Some(false), Some(false), None));
    assert_eq!(knobs.freedog_wording, Some(true), "a preset on freedog keeps its base's wording");
    assert_eq!(load(&mem, &layout(&roots), MIXDOG).expect("mixdog").knobs(), HarnessKnobs::default());
    // A preset on `mixdog` that only turns the meter on takes upstream wording.
    user(&mut mem, "meter", json!({ "schemaVersion": 1, "id": "meter", "label": "Meter", "base": "mixdog", "meter": { "enabled": true } }));
    let knobs = load(&mem, &layout(&roots), "meter").expect("meter").knobs();
    assert_eq!(knobs, HarnessKnobs { meter_enabled: Some(true), ..HarnessKnobs::default() });
    assert!(!knobs.neutral_wording());
}

#[test]
fn unknown_keys_tools_and_protected_blocks_are_refused() {
    let base = json!({ "schemaVersion": 1, "id": "x", "label": "X", "base": "mixdog" });
    assert!(preset_from_value(&base, "x").is_ok());
    let with = |key: &str, value: serde_json::Value| {
        let mut doc = base.clone();
        doc[key] = value;
        preset_from_value(&doc, "x").unwrap_err().join("\n")
    };
    assert!(with("extra", json!(1)).contains("unknown field"));
    assert!(with("rules", json!({ "mode": "replace", "extra": true })).contains("unknown field"));
    assert!(with("rules", json!({ "mode": "sideways" })).contains("unknown variant"));
    assert!(with("tools", json!({ "eager": { "native": ["shell", "load_tool"] } })).contains("unknown name \"load_tool\""));
    assert!(with("rules", json!({ "disabled": ["lead/LEAD"] })).contains("cannot be disabled"));
    assert!(with("rules", json!({ "disabled": ["shared/10-boundaries"] })).contains("cannot be disabled"));
    assert!(with("rules", json!({ "disabled": ["agent/AGENT"] })).contains("is not a block id"));
    assert!(with("meter", json!({ "fields": ["context", "mood"] })).contains("unknown name \"mood\""));
    assert!(with("meter", json!({ "fields": [] })).contains("at least one"));
    assert!(with("offload", json!({ "previewChars": 0 })).contains("offload.previewChars"));
    assert!(with("delivery", json!({ "shellChars": 0 })).contains("delivery.shellChars"));
    assert!(with("delivery", json!({ "shellChars": 1, "extra": 1 })).contains("unknown field"));
    assert!(with("guards", json!({ "todoNudges": "no" })).contains("invalid type"));
    assert!(with("guards", json!({ "other": true })).contains("unknown field"));
    assert!(with("compaction", json!({ "summaryMode": "others" })).contains("unknown variant"));
    assert!(with("compaction", json!({ "idleAutoClear": 1 })).contains("invalid type"));
    for (key, value) in [
        ("meter", json!({ "enabled": true, "fields": ["elapsed"] })),
        ("compaction", json!({ "summaryMode": "smart", "idleAutoClear": true })),
        ("compaction", json!({ "summaryMode": "maintainer" })),
        ("guards", json!({ "todoNudges": true })),
        ("delivery", json!({})),
        ("tools", json!({ "eager": { "native": ["find", "list", "code_graph", "explore", "web_search"] } })),
    ] {
        let mut doc = base.clone();
        doc[key] = value;
        assert!(preset_from_value(&doc, "x").is_ok(), "{doc}");
    }
    assert!(with("compaction", json!({ "autoCompactTokenLimit": 0 })).contains("autoCompactTokenLimit"));
    let mut no_limit = base.clone();
    no_limit["compaction"] = json!({ "autoCompactTokenLimit": null, "timeoutMs": 300000 });
    assert_eq!(preset_from_value(&no_limit, "x").expect("null is no limit").compaction.and_then(|c| c.auto_compact_token_limit), Some(None));
    for (key, value) in [
        ("offload", json!({ "previewChars": null })),
        ("delivery", json!({ "shellChars": null })),
        ("compaction", json!({ "summaryMode": null })),
        ("compaction", json!({ "idleAutoClear": null })),
        ("guards", json!({ "todoNudges": null })),
        ("meter", json!({ "fields": null })),
        ("rules", json!({ "mode": null })),
        ("tools", json!({ "eager": { "native": null } })),
        ("loopGuard", json!({ "repeatFailLimit": null })),
        ("guards", serde_json::Value::Null),
        ("appliesTo", serde_json::Value::Null),
    ] {
        assert!(with(key, value.clone()).contains("invalid type: null"), "{key}: {value}");
    }
    assert!(preset_from_value(&base, "y").unwrap_err().join("\n").contains("must equal its folder"));
    let mut wrong_base = base.clone();
    wrong_base["base"] = json!("other");
    assert!(preset_from_value(&wrong_base, "x").is_err());
}

#[test]
fn replace_drops_the_shipped_listing_of_a_provided_dir_only() {
    let mem = world();
    let roots = roots();
    let loaded = load(&mem, &layout(&roots), FREEDOG).expect("freedog");
    assert_eq!(enabled_ids(&loaded), ["shared/00-core", "shared/10-boundaries", "lead/LEAD"]);
    assert_eq!(loaded.mode_name(), "replace");
    assert!(loaded.disabled.contains("shared/25-plan"), "a disabled shipped block is still known");
}

#[test]
fn merge_shadows_by_name_and_disabled_blocks_drop_out() {
    let mut mem = world();
    let roots = roots();
    user(&mut mem, "mine", json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog", "rules": { "mode": "merge", "disabled": ["shared/25-plan"] } }));
    mem.put(user_presets_dir(Path::new("/data")).join("mine/rules/shared/05-a.md"), "Mine A.");
    let loaded = load(&mem, &layout(&roots), "mine").expect("mine");
    assert_eq!(enabled_ids(&loaded), ["shared/05-a", "lead/LEAD"]);
    let shadowed = loaded.block("shared/05-a").expect("block");
    assert_eq!(shadowed.layer, Some(0));
    assert_eq!(loaded.bodies["shared/05-a"], b"Mine A.");
    assert_eq!(loaded.below(shadowed), Some(roots.0.join("shared/05-a.md")));
    assert!(loaded.block("shared/25-plan").expect("listed").disabled);
}

#[test]
fn a_user_preset_over_freedog_accumulates_disabled_ids_and_validates_them() {
    let mut mem = world();
    let roots = roots();
    user(&mut mem, "lite", json!({ "schemaVersion": 1, "id": "lite", "label": "Lite", "base": "freedog", "rules": { "mode": "replace", "disabled": ["shared/00-core"] } }));
    let loaded = load(&mem, &layout(&roots), "lite").expect("lite");
    assert_eq!(enabled_ids(&loaded), ["shared/10-boundaries", "lead/LEAD"]);
    assert!(loaded.disabled.contains("shared/25-plan") && loaded.disabled.contains("shared/00-core"));
    user(&mut mem, "lite", json!({ "schemaVersion": 1, "id": "lite", "label": "Lite", "base": "freedog", "rules": { "disabled": ["shared/99-none"] } }));
    let gone = load(&mem, &layout(&roots), "lite").expect("a disabled rule an update took away leaves the preset usable");
    assert_eq!(gone.unknown_disabled, ["shared/99-none"]);
    assert_eq!(enabled_ids(&gone), ["shared/00-core", "shared/10-boundaries", "lead/LEAD"]);
}

#[test]
fn a_broken_preset_falls_back_to_its_last_known_good_copy() {
    let mut mem = world();
    let roots = roots();
    mem.put(user_presets_dir(Path::new("/data")).join("mine").join(PRESET_FILE), "{ not json");
    assert_eq!(load(&mem, &layout(&roots), "mine").unwrap_err().problem, "invalid");
    mem.put(lkg_root(Path::new("/data")).join("mine").join(PRESET_FILE), &json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog" }).to_string());
    let loaded = load(&mem, &layout(&roots), "mine").expect("the last good copy");
    assert_eq!(loaded.fallback.as_ref().map(|failure| failure.problem), Some("invalid"));
    assert_eq!(enabled_ids(&loaded), ["shared/05-a", "shared/25-plan", "lead/LEAD"]);
}

/// A rule folder that is there but cannot be listed makes the preset unusable, never one with fewer blocks; an absent one
/// is a folder with no blocks.
#[test]
fn an_unlistable_rule_folder_is_a_failure_not_an_empty_one() {
    let mut mem = world();
    let roots = roots();
    user(&mut mem, "mine", json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog" }));
    let shared = user_presets_dir(Path::new("/data")).join("mine").join(RULES_DIR).join("shared");
    mem.put(shared.join("05-a.md"), "Mine A.");
    assert!(load(&mem, &layout(&roots), "mine").is_ok());
    let broken = Unlistable(&mem, shared.clone());
    let failure = load(&broken, &layout(&roots), "mine").unwrap_err();
    assert_eq!(failure.problem, "invalid");
    assert!(failure.diagnostics.join("\n").contains("cannot be listed"), "{failure:?}");
    assert!(Staged::over(&broken).names(&shared).is_err(), "a staged view keeps the failure");
}

#[test]
fn a_broken_tool_marker_or_an_empty_block_is_invalid() {
    assert!(rule_body_problems(LEAD_BLOCK, LEAD).is_empty());
    assert!(rule_body_problems("shared/a", "<!-- tools: agent -->\n- ok").is_empty());
    assert!(!rule_body_problems("shared/a", "<!-- tools: agent\n- broken").is_empty());
    assert!(!rule_body_problems("shared/a", "  ").is_empty());
    assert_eq!(marked_tools("<!-- tools: Skill, agent -->\n- a\n<!-- tools: agent -->\n- b"), ["Skill", "agent"]);
}

/// The Lead identity is a property of the composition: a preset whose Lead block drops the identity line is invalid unless
/// an enabled `lead/identity` block carries it, as the shipped one of a `mixdog`-based preset does for an unchanged Lead.
#[test]
fn the_lead_identity_must_survive_the_composition() {
    let roots = roots();
    let mut mem = world();
    mem.put(roots.1.join("freedog/rules/lead/LEAD.md"), "# Lead\n\n- You are someone else.\n");
    let failure = load(&mem, &layout(&roots), FREEDOG).unwrap_err();
    assert!(failure.diagnostics.join("\n").contains(LEAD_IDENTITY_TEXT), "{failure:?}");
    // Upstream v1.5.8 layout: the identity in its own file, the Lead without the line.
    let mut mem = world();
    mem.put(roots.0.join("lead/LEAD.md"), "# Working With the User\n\n- Be brief.\n");
    mem.put(roots.0.join("lead/identity.md"), "You are Mixdog, a coding agent.");
    user(&mut mem, "mine", json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog" }));
    mem.put(user_presets_dir(Path::new("/data")).join("mine/rules/lead/LEAD.md"), "# Working With the User\n\n- Be brief.\n");
    let loaded = load(&mem, &layout(&roots), "mine").expect("an unchanged shipped Lead is valid on mixdog");
    assert_eq!(loaded.lead_identity_split(), None, "the identity block carries it alone");
    user(&mut mem, "mine", json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog", "rules": { "disabled": ["lead/identity"] } }));
    assert!(load(&mem, &layout(&roots), "mine").unwrap_err().diagnostics.join("\n").contains(LEAD_IDENTITY_TEXT));
    // Freedog's Lead carries the line in replace mode: the line goes to the identity slot and the Lead keeps the rest.
    let loaded = load(&mem, &layout(&roots), FREEDOG).expect("freedog");
    assert_eq!(loaded.lead_identity_split(), Some((Some("You are Mixdog, a coding agent.".to_owned()), "# Lead\n\n- Be brief.".to_owned())));
    // A Lead with the line beside an identity block gives the line up to it.
    user(&mut mem, "both", json!({ "schemaVersion": 1, "id": "both", "label": "Both", "base": "mixdog" }));
    mem.put(user_presets_dir(Path::new("/data")).join("both/rules/lead/LEAD.md"), "# Lead\r\n\r\n- You are Mixdog, a coding agent.\r\n- Be brief.\r\n");
    let loaded = load(&mem, &layout(&roots), "both").expect("both");
    assert_eq!(loaded.lead_identity_split(), Some((None, "# Lead\n\n- Be brief.".to_owned())));
}

/// A legacy shared-rule id in `rules.disabled` reads as the id upstream renamed it to, from the preset's own file and from
/// its last good copy alike, without rewriting either; an id a block of the composition still has is that block.
#[test]
fn legacy_disabled_ids_read_as_their_renamed_rules_in_memory_only() {
    let roots = roots();
    let mut mem = world();
    mem.0.remove(&roots.0.join("shared/25-plan.md"));
    mem.put(roots.0.join("shared/52-plan.md"), "<!-- tools: todo -->\n- Plan.");
    let loaded = load(&mem, &layout(&roots), FREEDOG).expect("the shipped freedog's legacy id");
    assert!(loaded.disabled.contains("shared/52-plan") && !loaded.disabled.contains("shared/25-plan"), "{:?}", loaded.disabled);
    let legacy = json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog", "rules": { "disabled": ["shared/25-plan", "shared/52-plan"] } });
    user(&mut mem, "mine", legacy.clone());
    let loaded = load(&mem, &layout(&roots), "mine").expect("mine");
    assert!(loaded.block("shared/52-plan").expect("listed").disabled);
    assert_eq!(loaded.disabled.iter().collect::<Vec<_>>(), ["shared/52-plan"]);
    let file = user_presets_dir(Path::new("/data")).join("mine").join(PRESET_FILE);
    assert_eq!(mem.read(&file), Some(legacy.to_string().into_bytes()), "the preset file keeps what it says");
    // A preset's own block of the legacy name is that block, never the renamed rule.
    mem.put(user_presets_dir(Path::new("/data")).join("mine/rules/shared/25-plan.md"), "Own plan.");
    user(&mut mem, "mine", json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "mixdog", "rules": { "disabled": ["shared/25-plan"] } }));
    let loaded = load(&mem, &layout(&roots), "mine").expect("mine");
    assert!(loaded.block("shared/25-plan").expect("own").disabled && !loaded.block("shared/52-plan").expect("shipped").disabled);
    // The last good copy is read the same way.
    mem.0.remove(&user_presets_dir(Path::new("/data")).join("mine/rules/shared/25-plan.md"));
    mem.put(&file, "{ not json");
    mem.put(lkg_root(Path::new("/data")).join("mine").join(PRESET_FILE), &legacy.to_string());
    let loaded = load(&mem, &layout(&roots), "mine").expect("the last good copy");
    assert!(loaded.fallback.is_some() && loaded.block("shared/52-plan").expect("listed").disabled);
    assert_eq!(normalize_disabled(BTreeSet::from(["shared/99-none".to_owned()]), &BTreeSet::new()), BTreeSet::from(["shared/99-none".to_owned()]), "an unknown id is kept");
}

#[test]
fn the_active_choice_falls_back_to_its_last_good_copy_then_mixdog() {
    let mut mem = Mem::default();
    let data = Path::new("/data");
    assert_eq!(read_active(&mem, data).preset_id, MIXDOG);
    mem.put(active_file(data), &String::from_utf8(active_bytes("freedog")).expect("utf8"));
    assert_eq!(
        read_active(&mem, data),
        Active { preset_id: FREEDOG.to_owned(), role_overrides: BTreeMap::new(), raw: Some(active_bytes("freedog")), failure: None }
    );
    mem.put(active_file(data), "{\"presetId\":\"../x\"}");
    let broken = read_active(&mem, data);
    assert_eq!((broken.preset_id.as_str(), broken.failure.as_ref().map(|failure| failure.problem)), (MIXDOG, Some("invalid")));
    mem.put(lkg_root(data).join(ACTIVE_FILE), "{\"presetId\":\"freedog\"}");
    assert_eq!(read_active(&mem, data).preset_id, FREEDOG);
}

fn overrides(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(role, preset)| ((*role).to_owned(), (*preset).to_owned())).collect()
}

#[test]
fn a_plain_active_file_has_no_role_overrides_and_serializes_without_them() {
    assert_eq!(active_bytes("freedog"), active_selection_bytes("freedog", &BTreeMap::new()));
    let text = String::from_utf8(active_bytes("freedog")).expect("utf8");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&text).expect("json"), json!({ "presetId": "freedog" }));
    assert!(!text.contains("roleOverrides"));
    assert_eq!(parse_active_selection(text.as_bytes()), Ok((FREEDOG.to_owned(), BTreeMap::new())));
}

#[test]
fn role_overrides_round_trip_and_belong_to_one_selection() {
    let chosen = overrides(&[("heavy-worker", "freedog"), ("lead", "freedog"), ("reviewer", "my-lite")]);
    let bytes = active_selection_bytes(MIXDOG, &chosen);
    let value: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
    assert_eq!(value, json!({ "presetId": "mixdog", "roleOverrides": { "heavy-worker": "freedog", "lead": "freedog", "reviewer": "my-lite" } }));
    assert_eq!(parse_active_selection(&bytes), Ok((MIXDOG.to_owned(), chosen.clone())));
    let mut mem = Mem::default();
    let data = Path::new("/data");
    mem.put(active_file(data), &String::from_utf8(bytes.clone()).expect("utf8"));
    let active = read_active(&mem, data);
    assert_eq!((active.preset_id.as_str(), &active.role_overrides, active.failure.is_none()), (MIXDOG, &chosen, true));
    assert_eq!(active.preset_for_role("reviewer"), ("my-lite", true));
    assert_eq!(active.preset_for_role("lead"), (FREEDOG, true));
    assert_eq!(active.preset_for_role("worker"), (MIXDOG, false));
    assert_eq!(active.referenced_presets().into_iter().collect::<Vec<_>>(), ["freedog", "mixdog", "my-lite"]);
    let default_only = Active { preset_id: FREEDOG.to_owned(), role_overrides: BTreeMap::new(), raw: None, failure: None };
    assert_eq!(default_only.preset_for_role("lead"), (FREEDOG, false));
    assert_eq!(default_only.referenced_presets().into_iter().collect::<Vec<_>>(), ["freedog"]);
}

#[test]
fn a_malformed_active_file_falls_back_to_the_whole_last_good_selection() {
    let mut mem = Mem::default();
    let data = Path::new("/data");
    let chosen = overrides(&[("reviewer", "freedog")]);
    mem.put(lkg_root(data).join(ACTIVE_FILE), &String::from_utf8(active_selection_bytes("my-lite", &chosen)).expect("utf8"));
    for broken in ["{ not json", "{\"presetId\":\"freedog\",\"roleOverrides\":{\"../x\":\"freedog\"}}", "{\"presetId\":\"freedog\",\"extra\":1}"] {
        mem.put(active_file(data), broken);
        let active = read_active(&mem, data);
        assert_eq!((active.preset_id.as_str(), &active.role_overrides), ("my-lite", &chosen), "{broken}");
        assert_eq!(active.failure.as_ref().map(|failure| failure.problem), Some("invalid"), "{broken}");
    }
    mem.put(lkg_root(data).join(ACTIVE_FILE), "{ not json");
    let active = read_active(&mem, data);
    assert_eq!((active.preset_id.as_str(), active.role_overrides.is_empty()), (MIXDOG, true));
}

#[test]
fn role_override_keys_are_canonical_agent_ids_and_never_folded() {
    for role in ["lead", "worker", "heavy-worker", "front-worker", "reviewer", "custom-x", "a.b", "a1"] {
        assert!(validate_role_override_key(role), "{role}");
    }
    for role in ["", " ", "Lead", "Worker", "my agent", "a_b", "-bad", "../x", "a/b", "a\\b", "a..b", "..", "@assigned", "memory", "maint", "maintainer", "explore"] {
        assert!(!validate_role_override_key(role), "{role:?}");
    }
}

#[test]
fn an_active_file_with_a_bad_role_key_target_or_unknown_field_is_refused() {
    let refuse = |text: &str| parse_active_selection(text.as_bytes()).unwrap_err().join("\n");
    assert!(refuse("{\"presetId\":\"mixdog\",\"roleOverrides\":{\"Worker\":\"freedog\"}}").contains("\"Worker\" is not a role id"));
    assert!(refuse("{\"presetId\":\"mixdog\",\"roleOverrides\":{\"../x\":\"freedog\"}}").contains("is not a role id"));
    assert!(refuse("{\"presetId\":\"mixdog\",\"roleOverrides\":{\"worker\":\"../x\"}}").contains("roleOverrides.worker: \"../x\" is not a preset id"));
    assert!(refuse("{\"presetId\":\"mixdog\",\"roleOverrides\":{\"worker\":\"Bad\"}}").contains("is not a preset id"));
    assert!(refuse("{\"presetId\":\"mixdog\",\"roleOverrides\":null}").contains("invalid type"));
    assert!(refuse("{\"presetId\":\"mixdog\",\"roleOverrides\":[]}").contains("invalid type"));
    assert!(refuse("{\"presetId\":\"mixdog\",\"other\":1}").contains("unknown field"));
    assert!(refuse("{\"roleOverrides\":{}}").contains("presetId"));
    assert!(refuse("{\"presetId\":\"archive\"}").contains("is not a preset id"));
    assert_eq!(parse_active_selection(b"{\"presetId\":\"mixdog\",\"roleOverrides\":{}}"), Ok((MIXDOG.to_owned(), BTreeMap::new())));
}

#[test]
fn applies_to_roles_take_lead_the_assigned_marker_and_canonical_agent_ids() {
    let with = |roles: serde_json::Value| {
        let doc = json!({ "schemaVersion": 1, "id": "x", "label": "X", "base": "mixdog", "appliesTo": { "roles": roles } });
        preset_from_value(&doc, "x").map_err(|diagnostics| diagnostics.join("\n"))
    };
    assert!(with(json!(["lead", "@assigned"])).is_ok());
    assert!(with(json!(["worker", "custom-x", "@assigned"])).is_ok());
    assert!(with(json!([])).is_ok());
    for roles in [json!(["Lead"]), json!(["../x"]), json!([""]), json!(["maintainer"]), json!(["a_b"]), json!(["@other"]), json!(["worker", "worker"]), json!(["@assigned", "@assigned"])] {
        assert!(with(roles.clone()).is_err(), "{roles}");
    }
    assert!(with(json!(["Lead"])).unwrap_err().contains("appliesTo.roles: unknown name \"Lead\""));
    assert!(with(json!(["worker", "worker"])).unwrap_err().contains("listed twice"));
}

#[test]
fn assigned_roles_match_only_an_explicit_override_and_never_widen_lead() {
    let applies = |roles: &[&str]| AppliesTo { roles: roles.iter().map(|role| (*role).to_owned()).collect(), models: vec!["*".to_owned()] };
    let freedog = applies(&["lead", ASSIGNED_ROLE]);
    assert!(role_matches(&freedog, "lead", false));
    assert!(role_matches(&freedog, "lead", true));
    assert!(!role_matches(&freedog, "worker", false), "a legacy default stays Lead-only");
    assert!(role_matches(&freedog, "worker", true));
    assert!(role_matches(&freedog, "my-custom", true));
    let lead_only = applies(&["lead"]);
    assert!(role_matches(&lead_only, "lead", false));
    assert!(!role_matches(&lead_only, "worker", true));
    let named = applies(&["reviewer"]);
    assert!(role_matches(&named, "reviewer", false));
    assert!(!role_matches(&named, "worker", true));
    let assigned_only = applies(&[ASSIGNED_ROLE]);
    assert!(!role_matches(&assigned_only, "lead", true), "lead is matched by name only");
    assert!(role_matches(&assigned_only, "worker", true));
    assert!(!role_matches(&AppliesTo::default(), "worker", true));
}

#[test]
fn revisions_follow_their_inputs() {
    assert_eq!(revision(&["a", "b"]).len(), 24);
    assert_ne!(rule_revision("p", "shared/a", "preset", false, "", "x"), rule_revision("p", "shared/a", "preset", true, "", "x"));
    assert_ne!(preset_revision("p", Some(b"{}"), ""), preset_revision("p", None, ""));
    let mem = world();
    let roots = roots();
    let mixdog = load(&mem, &layout(&roots), MIXDOG).expect("mixdog");
    let freedog = load(&mem, &layout(&roots), FREEDOG).expect("freedog");
    assert_ne!(mixdog.content_revision, freedog.content_revision);
    assert_eq!(mixdog.mode_name(), "none");
}

#[test]
fn content_revision_includes_applies_to() {
    let mut mem = world();
    let roots = roots();
    user(&mut mem, "a", json!({ "schemaVersion": 1, "id": "a", "label": "A", "base": "mixdog", "appliesTo": { "roles": ["lead"], "models": ["claude-opus-5-5"] } }));
    user(&mut mem, "b", json!({ "schemaVersion": 1, "id": "b", "label": "B", "base": "mixdog", "appliesTo": { "roles": ["lead"], "models": ["gpt-6.3-astra"] } }));
    let a = load(&mem, &layout(&roots), "a").expect("a");
    let b = load(&mem, &layout(&roots), "b").expect("b");
    assert_ne!(a.content_revision, b.content_revision);
}

/// The mode conflict names the base the user's preset declares, not the one under it.
#[test]
fn a_mode_conflict_names_the_presets_own_base() {
    let mut mem = world();
    let roots = roots();
    user(&mut mem, "mine", json!({ "schemaVersion": 1, "id": "mine", "label": "Mine", "base": "freedog", "rules": { "mode": "merge" } }));
    let failure = load(&mem, &layout(&roots), "mine").unwrap_err();
    let text = failure.diagnostics.join("\n");
    assert!(text.contains("a preset based on freedog keeps"), "{text}");
}

/// A file written where an archived one stood is not replaced when the archive is put back.
#[test]
fn restoring_an_archive_never_overwrites_a_file_written_since() {
    let data = tempfile::tempdir().unwrap();
    let path = data.path().join("rules/shared/a.md");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "old").unwrap();
    let mut archive = UserFileArchive::new(data.path(), "test");
    assert!(archive.take(&path).unwrap());
    std::fs::write(&path, "new").unwrap();
    assert!(archive.restore().is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
    assert!(!archive.is_empty(), "the archived copy stays archived");
    archive.finish().unwrap();
}
