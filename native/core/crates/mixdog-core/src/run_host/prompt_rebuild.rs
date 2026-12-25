//! The prompt of an empty thread composed again from the settings as they stand: the prompt half
//! of Node's turn-start reconcile (`tool-policy/policy-stage.mjs` `stagePolicy` + `applyPolicy`):
//! BP1 rules without the denied tools, BP2's stable context (meta, workflow, skills), BP3's core
//! (instruction files, core memory) and environment, and the prompt settings record.

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use mixdog_agent::compact::blob_reads::turn_cancel;
use mixdog_core_api::domain::harness_knobs::HarnessKnobs;
use mixdog_core_api::domain::tool::ToolIo;
use mixdog_core_base::support::on_lane;
use mixdog_core_config::harness;
use mixdog_core_config::harness::PresetPin;
use mixdog_core_prompt::prompt::compose::ProfileSkip;
use mixdog_core_prompt::prompt::notice::OwnedSections;
use mixdog_core_prompt::prompt::real_sources::RealSources;
use mixdog_core_prompt::prompt::real_sources::SourceWants;
use mixdog_core_prompt::prompt::source_files::LiveFiles;
use mixdog_core_session::session::UserCwd;
use mixdog_core_session::session::thread_switches::WorkflowTarget;
use mixdog_mcp::skill_catalog::SkillCatalog;
use mixdog_mcp::skills::Skill;
use mixdog_mcp::skills::build_manifest;
use mixdog_services::memory::core::context::CoreMemoryContext;
use mixdog_store::agent_mode::session_mode_of;
use mixdog_store::schema::record::Header;
use serde_json::Value;

use super::harness_overlay::OverlayFiles;
use super::harness_overlay::harness_applies;
use super::harness_overlay::harness_lost;
use super::harness_overlay::harness_pin;
use super::prewarm::ComposeJob;
use super::prewarm::PromptFacts;
use super::prewarm::StartupProbes;
use super::prewarm::compose;
use super::prompt_session::PromptPaths;
use super::prompt_session::SessionPrompt;
use super::prompt_session::SessionPromptInput;
use super::prompt_session::compose_session_prompt;
use super::prompt_session::compose_session_prompt_sections;
use super::prompt_session::read_session_prompt_files;
use super::prompt_session::read_session_prompt_sections_files;
use super::prompt_session::session_prompt_sections_wants;
use super::prompt_session::session_prompt_wants;
use super::route_surface::is_agent_owner;
use super::tool_pool::model_surface::workflow_disallows_agent_tool;
use super::tool_surface::unused_model_edit_tool_name;
use mixdog_core_prompt::prompt::probes::StartupObservations;

/// What a rebuild is composed from, besides the settings the composer reads itself.
#[derive(Clone)]
pub struct RebuildRequest {
    /// The thread's header: its prompt identity, folder, owner and workflow as they stand.
    pub header: Header,
    /// The workflow and orchestration texts the config gives now.
    pub target: WorkflowTarget,
    /// `liveDeniedTools`: the tools BP1 must not describe.
    pub denied: Vec<String>,
    /// `honoredSchemaAllowlist`.
    pub allow: Option<Vec<String>>,
    pub provider: String,
    pub model: String,
    /// The Git feature is on for the thread (`workflow_surface::denials::git_feature_on`): the startup Git facts are given.
    pub git_context: bool,
    /// The project whose instructions the prompt carries; `None` resolves it from the thread's folder.
    pub project: Option<String>,
    /// A harness preview's composition, which must not move the shared startup observations.
    pub preview: bool,
}

/// Composes a thread's prompt from the settings as they stand.
#[async_trait]
pub trait PromptRebuild: Send + Sync + 'static {
    async fn rebuild(&self, request: RebuildRequest) -> Result<SessionPrompt, String>;

    /// Lightweight prompt-settings sections without rebuilding the full prompt or running
    /// shell/git/cwd startup probes. Returns `Ok(None)` when the implementation does not offer a
    /// separate lightweight path (callers fall back to [`Self::rebuild`]).
    async fn sections(&self, _request: &RebuildRequest) -> Result<Option<OwnedSections>, String> {
        Ok(None)
    }

    /// The harness preset a new conversation of `role` (the Lead's [`harness::LEAD_ROLE`] or a delegated agent's id) on this
    /// route is pinned to, with the knobs frozen with it and the preset's content revision; `None` composes the shipped rules.
    async fn harness_pin(&self, _provider: &str, _model: &str, _role: &str) -> Option<(String, HarnessKnobs, String)> {
        None
    }

    /// Whether the preset of `pin` applies to this route's model: a thread's first turn may start on another route than the
    /// one its pin was decided on.
    async fn harness_applies(&self, _pin: &PresetPin, _provider: &str, _model: &str) -> bool {
        true
    }

    /// Whether the preset of `pin` can no longer be read, so that a composition would leave its rules out.
    async fn harness_lost(&self, _pin: &PresetPin) -> bool {
        false
    }
}

/// `buildSkillManifest(collectPromptSkillsCached(cwd, config))`: the manifest of the skills a session working in `cwd` may see.
#[async_trait]
pub trait PromptSkills: Send + Sync + 'static {
    async fn manifest(&self, cwd: &str) -> Result<String, String>;
}

/// [`PromptSkills`] over the skill catalog: the skills not switched off, with their feature available
/// and inside their project scope for `cwd`, less those only the user invokes (the catalog reads the live
/// config for its gates), listed by `build_manifest`. A catalog that cannot be read is the error, not an empty list.
pub struct CatalogPromptSkills(pub Arc<SkillCatalog>);

#[async_trait]
impl PromptSkills for CatalogPromptSkills {
    async fn manifest(&self, cwd: &str) -> Result<String, String> {
        let visible = self.0.model_skills(Path::new(cwd)).await.map_err(|error| error.to_string())?;
        let listed: Vec<&Skill> = visible.iter().map(Arc::as_ref).collect();
        Ok(build_manifest(&listed))
    }
}

/// [`PromptRebuild`] over the prompt composition with the startup probes (`prewarm::compose`): read on
/// the io-interactive lane, assembled on the cpu-interactive lane, under the token of the turn it runs in.
pub struct ComposedPrompt {
    pub io: ToolIo,
    pub probes: Arc<StartupProbes>,
    pub observed: Arc<StartupObservations>,
    pub facts: Arc<PromptFacts>,
    /// `promptConfigSlice(config)`: the runtime's config as the prompt reads it.
    pub config: Arc<dyn Fn() -> Value + Send + Sync>,
    pub core_memory: CoreMemoryContext,
    pub skills: Arc<dyn PromptSkills>,
    /// `captureOriginalUserCwd()`: the prompt's env cwd of a session whose header names none.
    pub user_cwd: UserCwd,
}

/// The composition input, owned so the lane jobs can borrow it.
struct Owned {
    request: RebuildRequest,
    config: Value,
    session_id: String,
    cwd: String,
    project_id: Option<String>,
    agent: Option<String>,
    owner_is_agent: bool,
    agent_mode: bool,
    tool_free_role: bool,
    skip_agent_rules: bool,
    delegation_free: bool,
    system_prompt: String,
    profile_skip: ProfileSkip,
    omit: Vec<String>,
    core_memory: String,
    skill_manifest: String,
    isolated_worktree_root: Option<String>,
    /// The harness preset the header pins, `None` for none or `mixdog`.
    harness: Option<PresetPin>,
}

impl Owned {
    fn input(&self) -> SessionPromptInput<'_> {
        SessionPromptInput {
            session_id: &self.session_id,
            provider: &self.request.provider,
            model: &self.request.model,
            agent_mode: self.agent_mode,
            owner_is_agent: self.owner_is_agent,
            agent: self.agent.as_deref(),
            tool_free_role: self.tool_free_role,
            skip_agent_rules: self.skip_agent_rules,
            rule_omit_tools: &self.omit,
            allow_tools: self.request.allow.as_deref(),
            git_context: self.request.git_context,
            delegation_free: self.delegation_free,
            system_prompt: &self.system_prompt,
            profile_skip: self.profile_skip,
            cwd: Some(self.cwd.as_str()).filter(|cwd| !cwd.is_empty()),
            project_id: self.project_id.as_deref(),
            cwd_startup_entries: None,
            config: Some(&self.config),
            workflow_context: &self.request.target.pack_context,
            workflow_id: self.request.target.summary.get("id").and_then(Value::as_str).unwrap_or_default(),
            orchestration_context: &self.request.target.orchestration_context,
            agent_catalog_context: &self.request.target.agent_catalog_context,
            contact_catalog_context: &self.request.target.contact_catalog_context,
            orchestration_mode: &self.request.target.orchestration_mode,
            core_memory_context: &self.core_memory,
            instruction_files_context: None,
            skill_manifest: &self.skill_manifest,
            isolated_worktree_root: self.isolated_worktree_root.as_deref(),
        }
    }
}

/// The header key naming the folder an isolated worker's copy was made from.
pub const ISOLATED_SOURCE_CWD: &str = "isolatedSourceCwd";

/// The Core Memory a session's prompt carries at `cwd`, `None` when it carries none (a tool-free role, a profile that
/// skips memory). The prompt composition and a workspace move both take it from here.
pub async fn session_core_memory(memory: &CoreMemoryContext, header: &Header, cwd: &str, agent_id: &str, tool_free_role: bool) -> Option<String> {
    session_core_memory_of(memory, header, cwd, None, agent_id, tool_free_role).await
}

/// [`session_core_memory`] of the project `project` when one is named, else of the project at `cwd`.
async fn session_core_memory_of(
    memory: &CoreMemoryContext,
    header: &Header,
    cwd: &str,
    project: Option<&str>,
    agent_id: &str,
    tool_free_role: bool,
) -> Option<String> {
    let skipped = header.get("promptIdentity").and_then(|identity| identity.pointer("/profileSkip/memory")).and_then(Value::as_bool).unwrap_or(false);
    if tool_free_role || skipped {
        return None;
    }
    if let Some(project) = project {
        return Some(memory.load_project(project, agent_id).await);
    }
    // An isolated copy holds no project marker: its project is the one it was copied from.
    let source = header.get(ISOLATED_SOURCE_CWD).and_then(Value::as_str).map(str::trim).filter(|source| !source.is_empty());
    Some(memory.load(source.unwrap_or(cwd), agent_id).await)
}

impl ComposedPrompt {
    async fn prepare_owned(&self, request: RebuildRequest) -> Result<(Arc<Owned>, Option<String>), String> {
        let header = &request.header;
        let text = |key: &str| header.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
        let identity = header.get("promptIdentity").cloned().unwrap_or(Value::Null);
        let flag = |key: &str| identity.get(key).and_then(Value::as_bool).unwrap_or(false);
        let skip = |key: &str| identity.pointer(&format!("/profileSkip/{key}")).and_then(Value::as_bool).unwrap_or(false);
        let owner_is_agent = is_agent_owner(&Value::Object(header.clone()));
        let agent = identity.get("agent").and_then(Value::as_str).filter(|agent| !agent.is_empty()).map(str::to_owned);
        let agent_mode = session_mode_of(header) == "agent";
        let no_tools = request.allow.as_ref().is_some_and(Vec::is_empty);
        let tool_free_role = owner_is_agent && no_tools;
        let cwd = text("cwd");
        let config = (self.config)();
        // `delegationDisabled(session, ownerIsAgent)` reads the workflow the session holds now.
        let delegation_free = !owner_is_agent && header.get("workflow").is_some_and(|workflow| workflow_disallows_agent_tool(workflow, agent_mode));
        // A delegated worker acts as no agent (`resolveSessionMode`): it carries the common and project entries, never an agent's own pool.
        let memory_agent = if owner_is_agent { "" } else { agent.as_deref().unwrap_or_default() };
        // A named project is the one the project instructions are read for (none in agent mode), and so the memory's.
        let memory_project = request.project.as_deref().filter(|_| !agent_mode);
        let core_memory_fut =
            async { session_core_memory_of(&self.core_memory, header, &cwd, memory_project, memory_agent, tool_free_role).await.unwrap_or_default() };
        // `opts.cwd || captureOriginalUserCwd()`.
        let prompt_cwd_fut = async {
            if cwd.is_empty() {
                self.user_cwd.captured_cwd(None).await.map_err(|error| error.to_string()).map(Option::unwrap_or_default)
            } else {
                Ok(cwd.clone())
            }
        };
        let skill_manifest_fut = async { if no_tools { Ok(String::new()) } else { self.skills.manifest(&cwd).await } };
        let (core_memory, prompt_cwd, skill_manifest) = tokio::join!(core_memory_fut, prompt_cwd_fut, skill_manifest_fut);
        let prompt_cwd = prompt_cwd?;
        let skill_manifest = skill_manifest?;
        let project_id = if tool_free_role || agent_mode {
            None
        } else if let Some(project) = request.project.clone() {
            Some(project)
        } else {
            let source = header.get(ISOLATED_SOURCE_CWD).and_then(Value::as_str).map(str::trim).filter(|source| !source.is_empty()).unwrap_or(&prompt_cwd);
            if source.is_empty() {
                None
            } else {
                mixdog_services::memory::project::resolve_project_scope(self.io.durability, Some(source), None).await.ok().flatten()
            }
        };
        let mut omit = request.denied.clone();
        omit.push(unused_model_edit_tool_name(&request.model).to_owned());
        // `summary?.name || summary?.id || null`: the workflow the notice names.
        let workflow_name =
            ["name", "id"].iter().find_map(|key| request.target.summary.get(*key).and_then(Value::as_str).filter(|name| !name.is_empty())).map(str::to_owned);
        let isolated_worktree_root =
            header.get("isolatedWorktreeRoot").and_then(Value::as_str).map(str::trim).filter(|root| !root.is_empty()).map(str::to_owned);
        let harness = PresetPin::of(header).filter(|pin| pin.preset != harness::MIXDOG);
        let owned = Arc::new(Owned {
            session_id: text("id"),
            system_prompt: identity.get("systemPrompt").and_then(Value::as_str).unwrap_or_default().to_owned(),
            skip_agent_rules: flag("skipAgentRules"),
            profile_skip: ProfileSkip { skills: skip("skills"), claudemd: skip("claudemd"), memory: skip("memory") },
            cwd: prompt_cwd,
            project_id,
            agent,
            owner_is_agent,
            agent_mode,
            tool_free_role,
            delegation_free,
            omit,
            core_memory,
            skill_manifest,
            isolated_worktree_root,
            harness,
            config,
            request,
        });
        Ok((owned, workflow_name))
    }

    /// The startup observations a composition for `request` reads and records: a preview's is a private copy, so it
    /// neither moves the shared cache nor drains the probes a live thread is waiting on.
    fn observations(&self, request: &RebuildRequest) -> Arc<StartupObservations> {
        if request.preview { Arc::new(self.observed.detached()) } else { self.observed.clone() }
    }
}

#[async_trait]
impl PromptRebuild for ComposedPrompt {
    async fn rebuild(&self, request: RebuildRequest) -> Result<SessionPrompt, String> {
        let observed = self.observations(&request);
        let (owned, workflow_name) = self.prepare_owned(request).await?;
        let reads = {
            let owned = owned.clone();
            Arc::new(move |paths: PromptPaths<'_>| match &owned.harness {
                None => read_session_prompt_files(&owned.input(), &paths),
                Some(pin) => {
                    let overlay = OverlayFiles::new(paths.files, paths.plugin_root, paths.data_dir, pin);
                    read_session_prompt_files(&owned.input(), &PromptPaths { plugin_root: paths.plugin_root, data_dir: paths.data_dir, files: &overlay });
                }
            })
        };
        // The stamp of the profile the prompt is composed from. An agent's own session keeps no stamp.
        let stamp = owned.agent.clone().filter(|_| !owned.owner_is_agent).map(|agent| (agent, owned.agent_mode));
        let wants = SourceWants { profile_revision: stamp.clone(), ..session_prompt_wants(&owned.input()) };
        let assemble = Arc::new(move |paths: PromptPaths<'_>, sources: &RealSources<'_>| {
            let profile_revision = stamp.as_ref().map(|(agent, mixy)| sources.agent_profile_revision(agent, *mixy)).unwrap_or_default();
            let mut prompt = match &owned.harness {
                None => compose_session_prompt(&owned.input(), &paths, sources),
                Some(pin) => {
                    let overlay = OverlayFiles::new(paths.files, paths.plugin_root, paths.data_dir, pin);
                    let overlaid = PromptPaths { plugin_root: paths.plugin_root, data_dir: paths.data_dir, files: &overlay };
                    let mut prompt = compose_session_prompt(&owned.input(), &overlaid, sources);
                    prompt.harness_revision = overlay.revision().to_owned();
                    prompt
                }
            };
            prompt.profile_revision = profile_revision;
            prompt
        });
        let job: ComposeJob<SessionPrompt> = ComposeJob { wants, reads, assemble };
        let mut composed = compose(&self.io, &self.probes, &observed, self.facts.clone(), &turn_cancel(), job).await?;
        composed.sections.workflow_name = workflow_name;
        Ok(composed)
    }

    async fn sections(&self, request: &RebuildRequest) -> Result<Option<OwnedSections>, String> {
        let observed = self.observations(request);
        let (owned, workflow_name) = self.prepare_owned(request.clone()).await?;
        let reads = {
            let owned = owned.clone();
            Arc::new(move |paths: PromptPaths<'_>| read_session_prompt_sections_files(&owned.input(), &paths))
        };
        let wants = session_prompt_sections_wants(&owned.input());
        let assemble = Arc::new(move |paths: PromptPaths<'_>, sources: &RealSources<'_>| compose_session_prompt_sections(&owned.input(), &paths, sources));
        let job: ComposeJob<OwnedSections> = ComposeJob { wants, reads, assemble };
        let mut sections = compose(&self.io, &self.probes, &observed, self.facts.clone(), &turn_cancel(), job).await?;
        sections.workflow_name = workflow_name;
        Ok(Some(sections))
    }

    async fn harness_pin(&self, _provider: &str, model: &str, role: &str) -> Option<(String, HarnessKnobs, String)> {
        let (facts, model, role) = (self.facts.clone(), model.to_owned(), role.to_owned());
        on_lane(self.io.interactive, &turn_cancel(), move |_lane| harness_pin(&LiveFiles, &facts.plugin_root, &facts.data_dir, &role, &model)).await.ok().flatten()
    }

    async fn harness_applies(&self, pin: &PresetPin, _provider: &str, model: &str) -> bool {
        let (facts, pin, model) = (self.facts.clone(), pin.clone(), model.to_owned());
        on_lane(self.io.interactive, &turn_cancel(), move |_lane| harness_applies(&LiveFiles, &facts.plugin_root, &facts.data_dir, &pin, &model))
            .await
            .unwrap_or(false)
    }

    async fn harness_lost(&self, pin: &PresetPin) -> bool {
        let (facts, pin) = (self.facts.clone(), pin.clone());
        on_lane(self.io.interactive, &turn_cancel(), move |_lane| harness_lost(&LiveFiles, &facts.plugin_root, &facts.data_dir, &pin)).await.unwrap_or(false)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::path::PathBuf;

    use mixdog_mcp::skill_deps::SkillToolDependencies;
    use mixdog_mcp::skills::SkillSource;

    use super::*;

    /// `buildSkillManifest(skills)` over an already filtered list.
    fn manifest_of(skills: &[Skill]) -> String {
        let listed: Vec<&Skill> = skills.iter().collect();
        build_manifest(&listed)
    }

    fn skill(name: &str, when: &str) -> Skill {
        Skill {
            name: name.to_owned(),
            description: String::new(),
            when_to_use: when.to_owned(),
            file_path: PathBuf::new(),
            source: SkillSource::Global,
            plugin: None,
            requires: Vec::new(),
            tool_dependencies: SkillToolDependencies::none(),
            user_only: false,
        }
    }

    /// `buildSkillManifest` over the prompt's skills (its text is `build_manifest`'s own Node golden):
    /// none is no manifest, names are sorted, and every skill is listed however many there are.
    #[test]
    fn the_prompt_lists_the_visible_skills_as_node_does() {
        assert_eq!(manifest_of(&[]), "");
        let two = manifest_of(&[skill("pdf", "Read or create PDF files."), skill("Tidy", "Clean up code.")]);
        assert!(
            two.starts_with(
                "# available-skills\nSelection triggers and linked tools.\n<available_skills>\n- pdf: Read or create PDF files.\n- Tidy: Clean up code.\n"
            ),
            "{two}"
        );
        let many: Vec<Skill> = (0..90).map(|n| skill(&format!("skill-{n:03}"), "use it when asked")).collect();
        let listed = manifest_of(&many);
        assert!(listed.contains("- skill-089: use it when asked") && !listed.contains("omitted"));
    }

    struct NoSkills;
    #[async_trait]
    impl PromptSkills for NoSkills {
        async fn manifest(&self, _: &str) -> Result<String, String> {
            Ok(String::new())
        }
    }

    struct Fixed;
    impl mixdog_agent::env::Clock for Fixed {
        fn now_ms(&self) -> i64 {
            1_700_000_000_000
        }
    }

    /// A prompt composer over the data folder `data`, whose core-memory snapshot holds a common entry and one of project `alpha`.
    fn composer(data: &Path) -> ComposedPrompt {
        composer_with(data, serde_json::json!({}))
    }

    /// [`composer`] reading `config` as the runtime's prompt config.
    #[allow(clippy::disallowed_methods, reason = "the test writes its snapshot on the test thread")]
    pub(crate) fn composer_with(data: &Path, config: Value) -> ComposedPrompt {
        std::fs::write(
            data.join("core-memory.json"),
            serde_json::json!({ "version": 1, "revision": 1, "updatedAt": 0, "curated": [
                { "id": 1, "indexRevision": null, "summary": "prefers tabs", "projectId": null, "agentId": null, "updatedAt": 0 },
                { "id": 2, "indexRevision": null, "summary": "alpha builds with make", "projectId": "alpha", "agentId": null, "updatedAt": 0 }
            ] })
            .to_string(),
        )
        .unwrap();
        let tokens = mixdog_rt::testing::tokens();
        let io = ToolIo { interactive: tokens.interactive_io, durability: tokens.durability_io, maintenance: tokens.maintenance_io };
        let processes: Arc<dyn mixdog_core_api::domain::process::ProcessManager> =
            Arc::new(mixdog_spawn::LocalProcessManager::new(tokens.spawn_io, mixdog_spawn::ProcessConfig::default()));
        let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../src");
        ComposedPrompt {
            io,
            probes: Arc::new(StartupProbes::new(io, tokens.cpu_interactive, processes)),
            observed: Arc::new(StartupObservations::new(Arc::new(Fixed))),
            facts: Arc::new(PromptFacts::from_process(plugin, data.to_path_buf(), None)),
            config: Arc::new(move || config.clone()),
            core_memory: CoreMemoryContext::new(tokens.durability_io, data.to_path_buf(), Arc::new(|| false)),
            skills: Arc::new(NoSkills),
            user_cwd: UserCwd::new(data, tokens.interactive_io),
        }
    }

    /// A delegated worker's header in `cwd`, with `extra` keys over it.
    fn worker_header(cwd: &Path, extra: Value) -> Header {
        let mut header = serde_json::json!({
            "id": "agent-1",
            "owner": "agent",
            "cwd": cwd.to_string_lossy(),
            "promptIdentity": { "systemPrompt": "", "skipAgentRules": false, "profileSkip": {}, "agent": "worker" },
        })
        .as_object()
        .unwrap()
        .clone();
        header.extend(extra.as_object().cloned().unwrap_or_default());
        header
    }

    fn request(header: Header, allow: Option<Vec<String>>) -> RebuildRequest {
        RebuildRequest {
            header,
            target: WorkflowTarget {
                summary: Value::Null,
                orchestration_mode: String::new(),
                pack_context: String::new(),
                orchestration_context: String::new(),
                agent_catalog_context: String::new(),
                contact_catalog_context: String::new(),
            },
            denied: Vec::new(),
            allow,
            provider: "anthropic".to_owned(),
            model: "claude-sonnet-4-5".to_owned(),
            git_context: false,
            project: None,
            preview: false,
        }
    }

    #[allow(clippy::disallowed_methods, reason = "the test writes its marker on the test thread")]
    fn mark_project(dir: &Path, id: &str) {
        std::fs::create_dir_all(dir.join(".mixdog")).unwrap();
        std::fs::write(dir.join(".mixdog").join("project.id"), id).unwrap();
    }

    /// A prompt composed for a named project carries that project's Core Memory with its instructions, whatever the
    /// project of its folder; composed as a preview it leaves the shared startup observations alone.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_named_project_brings_its_own_core_memory() {
        let data = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        mark_project(folder.path(), "beta");
        let composer = composer(data.path());
        let lead = serde_json::json!({
            "id": "lead-1",
            "cwd": folder.path().to_string_lossy(),
            "promptIdentity": { "systemPrompt": "", "skipAgentRules": false, "profileSkip": {}, "agent": null },
        })
        .as_object()
        .unwrap()
        .clone();
        let mut named = request(lead.clone(), None);
        named.project = Some("alpha".to_owned());
        named.preview = true;
        let core = composer.rebuild(named).await.unwrap().blocks.core.unwrap_or_default();
        assert!(core.contains("- prefers tabs\n- alpha builds with make"), "{core}");
        assert!(composer.observed.take_requests().is_empty(), "a preview queues no probe on the shared observations");
        let own = composer.rebuild(request(lead, None)).await.unwrap().blocks.core.unwrap_or_default();
        assert!(own.contains("- prefers tabs") && !own.contains("alpha builds with make"), "{own}");
    }

    /// A delegated worker's prompt carries the project's Core Memory as the Lead's does; a tool-free role still carries none.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_agent_session_carries_the_core_memory() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let composer = composer(data.path());
        let worker = composer.rebuild(request(worker_header(project.path(), Value::Null), None)).await.unwrap();
        let core = worker.blocks.core.unwrap_or_default();
        assert!(core.contains("# Core Memory\n- prefers tabs"), "{core}");
        let tool_free = composer.rebuild(request(worker_header(project.path(), Value::Null), Some(Vec::new()))).await.unwrap();
        assert!(!tool_free.blocks.core.unwrap_or_default().contains("# Core Memory"));
    }

    /// A worker whose profile skips memory carries none, composed or moved to another folder: the move hands its
    /// prompt no memory slice to put in.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_worker_that_skips_memory_carries_none_after_a_workspace_move() {
        let data = tempfile::tempdir().unwrap();
        let (before, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        mark_project(after.path(), "alpha");
        let composer = composer(data.path());
        let skipping = serde_json::json!({
            "promptIdentity": { "systemPrompt": "", "skipAgentRules": false, "profileSkip": { "memory": true }, "agent": "worker" }
        });
        let header = worker_header(before.path(), skipping.clone());
        let composed = composer.rebuild(request(header.clone(), None)).await.unwrap();
        assert!(!composed.blocks.core.unwrap_or_default().contains("# Core Memory"));
        let moved = session_core_memory(&composer.core_memory, &header, &after.path().to_string_lossy(), "", false).await;
        assert_eq!(moved, None);
        let rerooted = composer.rebuild(request(worker_header(after.path(), skipping), None)).await.unwrap();
        assert!(!rerooted.blocks.core.unwrap_or_default().contains("# Core Memory"));
    }

    /// A worker in an isolated copy, which holds no project marker, carries the memory of the project the copy was
    /// made from, composed and moved alike.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_isolated_worker_carries_the_memory_of_the_project_it_was_copied_from() {
        let data = tempfile::tempdir().unwrap();
        let (project, copy) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        mark_project(project.path(), "alpha");
        let composer = composer(data.path());
        let header = worker_header(copy.path(), serde_json::json!({ "isolatedSourceCwd": project.path().to_string_lossy() }));
        let composed = composer.rebuild(request(header.clone(), None)).await.unwrap();
        let core = composed.blocks.core.unwrap_or_default();
        assert!(core.contains("# Core Memory\n- prefers tabs\n- alpha builds with make"), "{core}");
        let moved = session_core_memory(&composer.core_memory, &header, &copy.path().to_string_lossy(), "", false).await.unwrap_or_default();
        assert!(moved.contains("- alpha builds with make"), "{moved}");
    }

    /// A coding Lead's header in `cwd`, with `extra` keys over it.
    fn lead_header(cwd: &Path, extra: Value) -> Header {
        let mut header = serde_json::json!({
            "id": "t-lead",
            "sessionMode": "coding",
            "cwd": cwd.to_string_lossy(),
            "promptIdentity": { "systemPrompt": "", "skipAgentRules": false, "profileSkip": {}, "agent": "lead" },
        })
        .as_object()
        .unwrap()
        .clone();
        header.extend(extra.as_object().cloned().unwrap_or_default());
        header
    }

    #[allow(clippy::disallowed_methods, reason = "the test writes its harness files on the test thread")]
    fn write_harness(data: &Path, files: &[(&str, &str)]) {
        for (path, text) in files {
            let target = data.join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, text).unwrap();
        }
    }

    /// D1: the `mixdog` preset composes exactly today's prompt. A Lead with no pin, the same Lead pinned to `mixdog`, and
    /// the unpinned Lead while `active.json` names freedog and a broken user preset sits in the data folder all compose
    /// the same full prompt, with no harness revision; a freedog pin is what changes it.
    #[tokio::test(flavor = "multi_thread")]
    async fn mixdog_preset_byte_identical_to_the_unpinned_prompt() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let composer = composer(data.path());
        let lead = |extra: Value| request(lead_header(project.path(), extra), None);
        let plain = composer.rebuild(lead(Value::Null)).await.unwrap();
        let pinned = composer.rebuild(lead(serde_json::json!({ "harnessPresetId": "mixdog" }))).await.unwrap();
        assert_eq!(plain, pinned);
        write_harness(
            data.path(),
            &[("harness/active.json", r#"{"presetId":"freedog"}"#), ("harness/presets/broken/preset.json", "{ not json"), ("harness/lkg/active.json", "{")],
        );
        let unpinned = composer.rebuild(lead(Value::Null)).await.unwrap();
        assert_eq!(plain, unpinned);
        assert_eq!(plain.harness_revision, "");
        let freedog = composer.rebuild(lead(serde_json::json!({ "harnessPresetId": "freedog" }))).await.unwrap();
        assert_ne!(freedog.blocks.base, plain.blocks.base);
        assert_eq!(freedog.harness_revision.len(), 24);
        let broken = composer.rebuild(lead(serde_json::json!({ "harnessPresetId": "broken" }))).await.unwrap();
        assert_eq!(broken.blocks, plain.blocks, "an unusable pin composes the shipped rules");
    }

    /// Knobs count only beside a non-`mixdog` pin: a stray `harnessKnobs` on an unpinned or `mixdog` Lead header composes
    /// the unpinned prompt.
    #[tokio::test(flavor = "multi_thread")]
    async fn stray_knobs_beside_no_pin_or_a_mixdog_pin_compose_the_unpinned_prompt() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let composer = composer(data.path());
        let lead = |extra: Value| request(lead_header(project.path(), extra), None);
        let plain = composer.rebuild(lead(Value::Null)).await.unwrap();
        let knobs = serde_json::json!({ "deliveryShellChars": 24000, "eagerNative": ["read"], "meterEnabled": true });
        for stray in [serde_json::json!({ "harnessKnobs": knobs }), serde_json::json!({ "harnessPresetId": "mixdog", "harnessKnobs": knobs })] {
            assert_eq!(composer.rebuild(lead(stray.clone())).await.unwrap(), plain, "{stray}");
        }
    }

    /// The pin a new conversation takes follows `active.json` and the preset's `appliesTo` models.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_pin_follows_the_active_preset_and_its_models() {
        let data = tempfile::tempdir().unwrap();
        let composer = composer(data.path());
        assert_eq!(composer.harness_pin("anthropic-oauth", "claude-opus-5-5", harness::LEAD_ROLE).await, None);
        write_harness(data.path(), &[("harness/active.json", r#"{"presetId":"freedog"}"#)]);
        let (preset, knobs, revision) = composer.harness_pin("anthropic-oauth", "claude-opus-5-5", harness::LEAD_ROLE).await.expect("pinned");
        assert_eq!((preset.as_str(), knobs.delivery_shell_chars, knobs.summary_mode.as_deref()), ("freedog", Some(24_000), None));
        assert_eq!(revision.len(), 24);
        assert_eq!(composer.harness_pin("anthropic", "claude-sonnet-4-5", harness::LEAD_ROLE).await, None);
        assert_eq!(composer.harness_pin("anthropic-oauth", "claude-opus-5-5", "worker").await, None, "a default preset stays Lead-only");
        let applies = |preset: &str, provider: &'static str, model: &'static str| {
            let (composer, pin) = (&composer, PresetPin::new(preset));
            async move { composer.harness_applies(&pin, provider, model).await }
        };
        assert!(applies("freedog", "anthropic-oauth", "claude-opus-5-5").await);
        assert!(!applies("freedog", "anthropic", "claude-sonnet-4-5").await);
        assert!(!applies("gone", "anthropic-oauth", "claude-opus-5-5").await, "a preset that cannot be used applies to no route");
    }

    /// A delegated worker's header in `cwd` pinned to `preset`, as `seed_agent` leaves it.
    fn pinned_worker(cwd: &Path, preset: &str) -> Header {
        worker_header(cwd, serde_json::json!({ "harnessPresetId": preset }))
    }

    /// The Freedog shared rule marked for the Lead alone.
    const LEAD_MARKED_RULE: &str = "Deliver results in the conversation";

    /// D1 for a delegated agent: an unpinned worker, the same worker pinned to `mixdog` and the unpinned worker while
    /// `active.json` gives the worker role freedog compose the same prompt with no harness revision. A freedog pin changes
    /// only the rules (BP1): the rest of the prompt, the shipped agent role rules among it, stays the worker's, and the
    /// preset's Lead-marked rule never reaches it.
    #[tokio::test(flavor = "multi_thread")]
    async fn mixdog_preset_byte_identical_for_a_delegated_agent() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let composer = composer(data.path());
        let plain = composer.rebuild(request(worker_header(project.path(), Value::Null), None)).await.unwrap();
        let pinned = composer.rebuild(request(pinned_worker(project.path(), "mixdog"), None)).await.unwrap();
        assert_eq!(plain, pinned);
        write_harness(data.path(), &[("harness/active.json", r#"{"presetId":"freedog","roleOverrides":{"worker":"freedog"}}"#)]);
        let unpinned = composer.rebuild(request(worker_header(project.path(), Value::Null), None)).await.unwrap();
        assert_eq!(plain, unpinned);
        assert_eq!(plain.harness_revision, "");
        let freedog = composer.rebuild(request(pinned_worker(project.path(), "freedog"), None)).await.unwrap();
        assert_eq!(freedog.harness_revision.len(), 24);
        assert_ne!(freedog.blocks.base, plain.blocks.base, "the shared rules are the preset's");
        assert_eq!((&freedog.blocks.stable, &freedog.blocks.core), (&plain.blocks.stable, &plain.blocks.core), "the rest of the worker's prompt is its own");
        let base = freedog.blocks.base.clone().unwrap_or_default();
        assert!(base.contains("# Runtime") && !base.contains(LEAD_MARKED_RULE), "{base}");
        let lead = composer.rebuild(request(lead_header(project.path(), serde_json::json!({ "harnessPresetId": "freedog" })), None)).await.unwrap();
        assert!(lead.blocks.base.clone().unwrap_or_default().contains(LEAD_MARKED_RULE), "the Lead keeps it");
    }

    /// A preset's own `routes` rule marked for the Lead reaches a pinned Lead and never a pinned worker.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_presets_lead_marked_route_rule_never_reaches_a_worker() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let composer = composer(data.path());
        write_harness(
            data.path(),
            &[
                (
                    "harness/presets/lite/preset.json",
                    r#"{"schemaVersion":1,"id":"lite","label":"Lite","base":"freedog","appliesTo":{"roles":["lead","@assigned"],"models":["*"]}}"#,
                ),
                ("harness/presets/lite/rules/routes/50-lead-route.md", "<!-- tools: lead -->\n- Lead route marker line.\n\n- Shared route marker line."),
            ],
        );
        let worker = composer.rebuild(request(pinned_worker(project.path(), "lite"), None)).await.unwrap();
        assert_eq!(worker.harness_revision.len(), 24, "the preset is usable");
        let worker_base = worker.blocks.base.clone().unwrap_or_default();
        assert!(worker_base.contains("Shared route marker line.") && !worker_base.contains("Lead route marker line."), "{worker_base}");
        let lead = composer.rebuild(request(lead_header(project.path(), serde_json::json!({ "harnessPresetId": "lite" })), None)).await.unwrap();
        assert!(lead.blocks.base.clone().unwrap_or_default().contains("Lead route marker line."));
    }
}
