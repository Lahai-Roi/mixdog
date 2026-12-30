pub(crate) mod clock;
pub(crate) mod deferred;
pub(crate) mod listing;
mod retained;
mod zone_names;

use mixdog_core_api::domain::harness_knobs::HarnessKnobs;
use mixdog_core_prompt::prompt::notice;
use mixdog_core_session::session::prompt_notice::Revisions;
use mixdog_core_session::session::reminders;
use mixdog_core_session::session::thread_switches::mode_notice_text;
use mixdog_store::schema::record::Header;
use serde_json::Value;

use super::tool_surface::grouped;

pub use self::clock::prompt_content_text;
pub use self::listing::AgentEntry;
pub use self::listing::agent_list_entries;
pub use self::retained::is_retained;
pub use self::retained::resubmit;

/// The name of the todo tool (`TODO_TOOL.name`).
const TODO_TOOL: &str = "todo";

/// What the turn's reminders are read from.
pub struct Facts<'a> {
    /// The session record at the turn's start, after its settings were reconciled.
    pub header: &'a Header,
    /// The conversation's stored rows before this turn (the system prefix is the header's).
    pub prior: &'a [Value],
    /// `promptContentText(input.prompt)`: the human's words as text, before any reminder.
    pub prompt_text: &'a str,
    /// `!turnPromptSource?.source`: a real prompt, not a Goal turn or a task notification.
    pub genuine: bool,
    /// `currentAgents`: the agents enabled at the turn's start; `None` for a session that gets no agent list reminder.
    pub current_agents: Option<&'a [AgentEntry]>,
    /// `orchestrationInstructions(mode)` of [`carried_mode`], when a pending mode notice needs it.
    pub mode_instructions: Option<&'a str>,
    /// The Goal reminder's text (`snapshotPendingGoalReminder`), read by the actor at the turn's start.
    pub goal: Option<&'a str>,
    /// The session's role is a hidden agent.
    pub hidden_agent: bool,
    /// `Date.now()` at the turn's preparation.
    pub now_ms: f64,
}

/// The block a turn carries and what it leaves on the user message.
#[derive(Clone, Debug, PartialEq)]
pub struct Reminders {
    /// The reminders joined by a blank line; empty when the turn carries none.
    pub block: String,
    /// `meta.agentListing`.
    pub agent_listing: Option<Value>,
    /// What the actor acknowledges once the turn is accepted.
    pub revisions: Revisions,
}

/// The mode whose notice text the host must supply: a pending orchestration mode switch with no overlay holding the
/// text (`orchestrationModeNoticeContent({ mode, carried: true })` needs `orchestrationInstructions(mode)`).
pub fn carried_mode(header: &Header) -> Option<String> {
    reminders::orchestration_notice(header).filter(|pending| pending.overlay.is_none()).map(|pending| pending.mode)
}

/// `todoStartReminder(session)` of a genuine prompt: a delegated agent's brief with no open list asks for one.
fn todo_start(header: &Header, hidden_agent: bool) -> Option<String> {
    let delegated = mixdog_store::agent_mode::is_agent_owner(header);
    let has_todo_tool =
        header.get("tools").and_then(Value::as_array).is_some_and(|tools| tools.iter().any(|tool| tool.get("name").and_then(Value::as_str) == Some(TODO_TOOL)));
    let open = mixdog_core_ports::ports::todo_list::list_of(header).open_items().len();
    mixdog_core_run::run_host::guards::todo_start_reminder(delegated, hidden_agent, has_todo_tool, open)
}

/// What a conversation whose prompt was built before the Scratch line named the kept folder's variable is told once: the prompt
/// itself stays as it is, so nothing of its cached prefix moves. A compaction that drops the message builds the prompt anew.
pub(crate) fn scratch_notice(header: &Header, prior: &[Value]) -> Option<String> {
    use mixdog_tools::exec::SCRATCH_VAR;
    let blocks = mixdog_core_prompt::prompt::blocks::SystemBlocks::from_header(header);
    let texts = [blocks.env.as_deref(), blocks.core.as_deref()];
    let presents = |needle: &str| texts.iter().flatten().any(|text| text.contains(needle));
    if !presents("- Scratch: ") || presents(SCRATCH_VAR) {
        return None;
    }
    let told = |row: &Value| row.pointer("/meta/runtimeUserContext/suffix").and_then(Value::as_str).is_some_and(|suffix| suffix.contains(SCRATCH_VAR));
    (!prior.iter().any(told)).then(|| {
        format!("<system-reminder>\nShell commands have the Scratch folder as {SCRATCH_VAR}: put what is to be kept or reported there, as their TEMP, TMP and TMPDIR are thrown away.\n</system-reminder>")
    })
}

impl Reminders {
    /// Adds `content` after the reminders there are.
    pub(crate) fn push(&mut self, content: &str) {
        if !self.block.is_empty() {
            self.block.push_str("\n\n");
        }
        self.block.push_str(content);
    }

    /// `withRuntimeUserContext(message, { suffix: suffixUserTurnReminders('', block) })` over the reminders' meta;
    /// `None` for content that is neither text nor blocks.
    pub fn carry(&self, message: &Value) -> Option<Value> {
        notice::carry_reminders(message, &self.block, self.agent_listing.as_ref(), self.revisions.settings)
    }
}

/// The turn's reminder block, in Node's order.
pub fn build(facts: &Facts<'_>) -> Result<Reminders, String> {
    let header = facts.header;
    let mut parts: Vec<String> = Vec::new();
    let mut revisions = Revisions::default();
    let mut push = |content: String| {
        if !content.is_empty() {
            parts.push(content);
        }
    };

    if let Some(workflow) = reminders::workflow_notice(header) {
        revisions.workflow = workflow.revision;
        push(workflow.content);
    }
    if let Some((revision, content)) = notice::snapshot_pending(header) {
        revisions.settings = Some(revision);
        push(content);
    }
    if let Some(mode) = reminders::orchestration_notice(header) {
        revisions.orchestration = mode.revision;
        match mode.overlay {
            Some(content) => push(content),
            None => {
                let instructions =
                    facts.mode_instructions.ok_or_else(|| format!("the {} orchestration mode notice has no instructions to carry", mode.mode))?;
                push(mode_notice_text(&mode.mode, true, &[], instructions));
            }
        }
    }
    let listed = listing::notice(header, facts.prior, facts.current_agents);
    if let Some(listed) = &listed {
        push(listed.content.clone());
    }
    if let Some(workspace) = reminders::workspace_notice(header) {
        revisions.workspace = workspace.revision;
        push(workspace.content);
    }
    if let Some(setup) = reminders::setup_notice(header) {
        revisions.setup = setup.revision;
        push(setup.content);
    }
    let time = clock::block(facts.prompt_text, facts.now_ms);
    if !time.is_empty() {
        push(format!("<system-reminder>\n# Current Time\n{time}\n</system-reminder>"));
    }
    if let Some(delta) = deferred::notice(header) {
        revisions.deferred = Some(delta.revision);
        push(delta.content);
    }
    if let Some(goal) = facts.goal {
        push(goal.to_owned());
    }
    if facts.genuine
        && let Some(start) = todo_start(header, facts.hidden_agent)
    {
        push(start);
    }
    if let Some(meter) = meter_line(header, facts.now_ms) {
        push(meter);
    }
    Ok(Reminders { block: parts.join("\n\n"), agent_listing: listed.map(|listed| listed.meta), revisions })
}

/// The turn meter a pinned preset with `meter.enabled` asks for: one line at the end of the user turn's reminders (never the
/// system prefix), with each configured field the record already holds. None on an Antigravity route, whose prompt the
/// meter would make differ on every turn, and when no field has a value.
fn meter_line(header: &Header, now_ms: f64) -> Option<String> {
    let knobs = HarnessKnobs::from_header(header).filter(|knobs| knobs.meter_enabled == Some(true))?;
    let provider = header.get("provider").and_then(Value::as_str).map(str::trim).unwrap_or_default();
    if matches!(provider, "acp-antigravity" | "acp-antigravity-cli") {
        return None;
    }
    let positive = |key: &str| header.get(key).and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 1.0).map(|n| n.floor() as u64);
    let used = positive("lastContextTokens").filter(|_| header.get("lastContextTokensStaleAfterCompact") != Some(&Value::Bool(true)));
    let window = positive("contextWindow").or_else(|| positive("rawContextWindow"));
    let fields = knobs.meter_fields.unwrap_or_else(|| vec!["context".to_owned(), "elapsed".to_owned()]);
    let shown: Vec<String> = fields
        .iter()
        .filter_map(|field| match field.as_str() {
            "context" => used.map(|used| match window {
                Some(window) => format!("context {}/{} ({}%)", grouped(used), grouped(window), used.saturating_mul(100) / window),
                None => format!("context {}", grouped(used)),
            }),
            "tokens" => used.map(|used| format!("tokens {}", grouped(used))),
            "cache" => positive("lastProviderCachedPrefixTokens").map(|cached| format!("cache {}", grouped(cached))),
            "elapsed" => positive("createdAt").map(|created| {
                let minutes = ((now_ms - created as f64).max(0.0) / 60_000.0).floor() as u64;
                if minutes < 60 { format!("elapsed {minutes}m") } else { format!("elapsed {}h{:02}m", minutes / 60, minutes % 60) }
            }),
            _ => None,
        })
        .collect();
    (!shown.is_empty()).then(|| format!("[meter] {}", shown.join(" · ")))
}

#[cfg(test)]
mod meter_tests {
    use serde_json::json;

    use super::*;

    fn header(value: Value) -> Header {
        value.as_object().cloned().unwrap_or_default()
    }

    /// The meter shows only for a pinned preset that enables it, off an Antigravity route, with the fields it names.
    #[test]
    fn the_meter_line_follows_the_pinned_knobs() {
        let record = |knobs: Value, provider: &str| {
            header(json!({
                "provider": provider,
                "harnessPresetId": "freedog",
                "harnessKnobs": knobs,
                "lastContextTokens": 50_000,
                "contextWindow": 200_000,
                "lastProviderCachedPrefixTokens": 40_000,
                "createdAt": 1_000_000,
            }))
        };
        let on = json!({ "meterEnabled": true, "meterFields": ["context", "cache", "elapsed"] });
        let now = 1_000_000.0 + 75.0 * 60_000.0;
        assert_eq!(meter_line(&record(on.clone(), "anthropic"), now).as_deref(), Some("[meter] context 50,000/200,000 (25%) · cache 40,000 · elapsed 1h15m"));
        assert_eq!(meter_line(&record(on.clone(), "acp-antigravity"), now), None);
        assert_eq!(meter_line(&record(json!({ "meterEnabled": false, "meterFields": ["context"] }), "anthropic"), now), None);
        let mut stray = record(on.clone(), "anthropic");
        stray.remove("harnessPresetId");
        assert_eq!(meter_line(&stray, now), None);
        assert_eq!(meter_line(&header(json!({ "provider": "anthropic" })), now), None);
    }

    /// A turn of an unpinned conversation carries the same block as before; an enabled meter is its last part.
    #[test]
    fn the_meter_is_the_last_reminder_and_absent_without_knobs() {
        let facts = |header: &Header| -> Reminders {
            build(&Facts {
                header,
                prior: &[],
                prompt_text: "",
                genuine: false,
                current_agents: None,
                mode_instructions: None,
                goal: Some("<system-reminder>goal</system-reminder>"),
                hidden_agent: false,
                now_ms: 0.0,
            })
            .expect("reminders")
        };
        let plain = header(json!({ "provider": "anthropic", "lastContextTokens": 10 }));
        let plain_block = facts(&plain).block;
        let mut metered = plain.clone();
        metered.insert("harnessPresetId".into(), json!("freedog"));
        metered.insert("harnessKnobs".into(), json!({ "meterEnabled": true, "meterFields": ["context"] }));
        assert_eq!(facts(&metered).block, format!("{plain_block}\n\n[meter] context 10"));
        metered.insert("harnessKnobs".into(), json!({ "meterEnabled": false }));
        assert_eq!(facts(&metered).block, plain_block);
    }
}
