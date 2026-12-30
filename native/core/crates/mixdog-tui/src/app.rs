//! The application state (`src/tui/App.jsx`): every piece of state, ref and effect of the Node component is a field of
//! [`AppState`] and an explicit transition. [`AppCtx`] is what the slash dispatch, the pickers and the handlers call back
//! into: the store calls, the surface claims and the picker open requests.
//!
//! The Node component was a React tree: state in hooks, effects after each commit, factories that closed over a `deps` bag. Here
//! one object owns all of it and implements the host trait of each part ([`slash_host`], [`model_host`], [`settings_host`],
//! [`provider_host`], [`ext_host`], [`panels_host`]); the traits' methods are thin: the shared transitions are the inherent
//! methods below, so there is one implementation of each. Time is an input ([`Clock`]); nothing here sleeps or starts a timer:
//! [`AppState::next_deadline`] says when the run loop must call [`AppState::on_timers`], and [`AppState::run_background`] runs the
//! work that Node ran off the event that asked for it (a catalog refresh, the wizard's prefetch, the usage read).
//!
//! * [`boot`]: the first mount (the project picker present in the first frame, the onboarding verdict, the disabled skills).
//! * [`actions`]: `SlashHost::open` by opener name, and what a picker's continuation asks for ([`AppAction`]).
//! * [`keys`]: the keys of the picker on screen, routed to the family that painted it.
//! * [`timers`]: the deadlines of the panel-side timers.
//! * [`theme`]: the three theme methods that stay in this process, and the theme epoch.

pub mod actions;
pub mod boot;
pub mod clock;
pub mod ext_host;
pub mod input;
pub mod keys;
pub mod live;
pub mod model_host;
pub mod panels_host;
pub mod paste_jobs;
pub mod picker;
pub mod provider_host;
pub mod render;
pub mod settings_host;
pub mod slash_host;
pub mod statusline;
pub mod store;
pub mod theme;
pub mod timers;

use std::collections::VecDeque;
use std::sync::Arc;

use mixdog_term::frame::Grid;
use mixdog_term::selection::SelectionState;
use mixdog_tui_widgets::panels::btw_panel::BtwPanelState;
use mixdog_tui_widgets::panels::context_panel::ContextPanelState;
use mixdog_tui_widgets::panels::usage_panel::UsagePanelState;
use mixdog_tui_widgets::picker::state::PickerState;
use mixdog_tui_widgets::question::QuestionState;
use serde_json::Value;

use self::clock::Clock;
use self::picker::AppPicker;
use self::store::AppStore;
use crate::editor::{Draft, PromptEditor};
use crate::handlers::PromptState;
use crate::handlers::state::PublishedOverride;
use crate::mouse::{Mouse, MouseConfig};
use crate::panels::ContextPanel;
use crate::panels::btw::BtwController;
use crate::panels::context_refresh::ContextPanelRefresh;
use crate::panels::usage::UsageRequest;
use crate::pickers::PickerKind;
use crate::pickers::common::PickerFn;
use crate::pickers::extensions::Extensions;
use crate::pickers::extensions::disabled_skills::SkillSet;
use crate::pickers::model::catalog::{CatalogRefresh, ModelCatalogCaches};
use crate::pickers::provider::{OnboardingState, Prefetch, ProviderSetup};
use crate::pickers::settings::{PickerController, SettingsState};
use crate::slash::host::{Opener, TextPrompt, Tone};
use crate::slash::ui_open::UiOpenGate;
use crate::slash::workflow_cycle::CycleGuard;
use crate::surface::latch::EnterLatch;
use crate::surface::layout::ShellRefs;
use crate::surface::owner::PanelSurface;
use crate::surface::{SurfaceClaim, SurfaceKind};
use crate::transcript::scroll::coalesce::ScrollCoalescer;
use crate::transcript::scroll::engine::TranscriptScroll;
use crate::transcript::window::heights::ItemHeights;
use crate::transcript::window::row_index::IncrementalRowIndex;
use crate::view::chrome::TerminalChrome;

/// What a picker's continuation asks the application to do (`returnTo`, `onAdvance`, `onBack`, `onCancel`: the functions Node
/// passed around). They name the target instead of closing over it, because a continuation runs against the picker host.
#[derive(Clone, Debug, PartialEq)]
pub enum AppAction {
    /// Opens the picker or panel by opener name.
    Open(Opener, Value),
    /// Next on the wizard's theme step.
    ThemeAdvance,
    /// Back on the wizard's theme step.
    ThemeBack,
    /// Next (finish) on the wizard's output style step.
    OutputStyleAdvance,
    /// Back on the wizard's output style step.
    OutputStyleBack,
    /// Esc anywhere in the wizard: the confirmed skip.
    OnboardingCancel,
}

/// The calls the application's parts make on their host.
pub trait AppCtx {
    /// A store service call (`store.<action>(args)`), answered with the result value or the error text.
    fn store_call(&mut self, action: &str, args: Value) -> Result<Value, String>;
    /// Claims the bottom surface for a panel of `kind`.
    fn claim_surface(&mut self, kind: SurfaceKind) -> SurfaceClaim;
    /// Opens a picker; its result arrives later and is dropped when the claim it was opened under was superseded.
    fn open_picker(&mut self, kind: PickerKind) -> SurfaceClaim;
    /// Runs what a continuation asked for. A host that serves none of them does nothing.
    fn run_action(&mut self, _action: AppAction) {}
}

/// How the application is started.
#[derive(Clone, Debug, Default)]
pub struct AppOptions {
    /// `state.cwd || process.cwd()`.
    pub cwd: String,
    /// The version the banner shows.
    pub version: String,
    /// `--onboarding`.
    pub force_onboarding: bool,
    /// The verdict the launcher resolved before the mount (`onboardingCompleted`); none: read it from the store.
    pub onboarding_completed: Option<bool>,
}

/// The state of the running terminal UI.
pub struct AppState {
    pub(crate) store: Box<dyn AppStore>,
    pub(crate) clock: Clock,
    pub(crate) options: AppOptions,
    /// The panel surface: the picker, the context panel and the usage dashboard, the epoch and the claims.
    pub surface: PanelSurface<AppPicker, ContextPanel, Value>,
    pub prompt: PromptState,
    /// `pickerOpenedFromEnterRef` as the prompt handlers see it; the surface keeps its own copy for the picker it opens
    /// ([`AppState::set_picker`] carries the mark across).
    pub(crate) enter_latch: EnterLatch,
    /// `promptLayoutValueRef`: the draft the prompt box reserves rows for.
    pub(crate) prompt_layout_value: String,
    /// The selection of the picker on screen (`usePickerSelection`), and the identity it belongs to.
    pub(crate) picker_state: PickerState,
    pub(crate) picker_identity: String,
    /// The row last reported to the panel's highlight callback.
    pub(crate) picker_highlight: Option<usize>,
    /// The frame's width and the rows the layout budgeted for the picker, as the last frame had them (the page keys read them).
    pub(crate) view_columns: usize,
    pub(crate) picker_visible_rows: usize,
    /// What the context, usage and `/btw` panels keep while open, and the rows the last frame reserved for the panel on screen
    /// (their page moves read them).
    pub(crate) context_state: ContextPanelState,
    pub(crate) usage_state: UsagePanelState,
    pub(crate) btw_state: BtwPanelState,
    pub(crate) floating_panel_rows: usize,
    pub(crate) provider_prompt: Option<TextPrompt>,
    pub(crate) settings_prompt: Option<TextPrompt>,
    /// The `writeTokens` of the text-entry prompts (module-global in Node): provider, then settings.
    pub(crate) write_tokens: [u64; 2],
    pub(crate) oauth_submitting: bool,
    pub(crate) caches: ModelCatalogCaches,
    pub(crate) catalog_jobs: VecDeque<CatalogRefresh>,
    /// The continuations that provider setups opened for a picker will run ([`AppState::hold_continuation`]).
    pub(crate) continuations: Vec<Option<PickerFn>>,
    pub(crate) onboarding: OnboardingState,
    pub(crate) onboarding_active: bool,
    pub(crate) provider_flow: Option<ProviderSetup>,
    pub(crate) prefetches: VecDeque<Prefetch>,
    pub(crate) settings_state: SettingsState,
    pub(crate) settings_picker: Option<Box<dyn PickerController>>,
    /// Taken out for the length of one call into it; an open that arrives meanwhile is queued ([`AppState::pending_opens`]).
    pub(crate) extensions: Option<Extensions>,
    pub(crate) disabled_skills: SkillSet,
    pub(crate) btw: BtwController,
    pub(crate) ui_open: UiOpenGate,
    pub(crate) pending_opens: VecDeque<(Opener, Value)>,
    pub(crate) usage_requests: VecDeque<UsageRequest>,
    /// The sign-in flows being waited for ([`timers`]).
    pub(crate) oauth_watches: Vec<timers::OAuthWatch>,
    /// The first-screen project list still waits for its opener (`_projectInitialPending`), and the disabled-skill set for its read.
    pub(crate) project_boot_pending: bool,
    pub(crate) disabled_skills_pending: bool,
    /// `state.setupChanged` as the last published state had it.
    pub(crate) setup_changed_seen: Value,
    pub(crate) context_refresh: ContextPanelRefresh,
    /// The wizard's first step is launched on the next turn (`setTimeout(0)` of `useOnboardingStart`).
    pub(crate) onboarding_launch_pending: bool,
    /// When the boot-time catalog warm-up is due (`PREFETCH_DELAY_MS` after the mount); `None` once it ran.
    pub(crate) catalog_prefetch_due_ms: Option<u64>,
    /// What the frame is made from: the shell layout refs, the item heights and row index, the scroll state, the draft.
    pub(crate) shell_refs: ShellRefs,
    pub(crate) heights: ItemHeights,
    pub(crate) row_index: IncrementalRowIndex,
    pub(crate) scroll: TranscriptScroll,
    pub(crate) draft: Draft,
    /// The main prompt's editor, taken out for the length of one key.
    pub(crate) editor: Option<PromptEditor>,
    pub(crate) tool_output_expanded: bool,
    /// The debounced size, the one-tick input gate and the extended-keys write.
    pub chrome: TerminalChrome,
    /// `armTranscriptFollow()` was asked; the scroll engine takes it ([`AppState::take_follow_request`]).
    pub(crate) follow_requested: bool,
    /// `store.forceRenderRepaint()` was asked; the frame writer takes it ([`AppState::take_repaint_request`]).
    pub(crate) repaint_requested: bool,
    /// Set by [`AppState::mount`].
    pub(crate) mounted: bool,
    /// The footer under the prompt ([`AppState::set_statusline`]); none paints no line.
    pub(crate) statusline: Option<statusline::AppStatusline>,
    /// The mouse and selection state, taken out for the length of a call into it ([`input`]).
    pub(crate) mouse: Option<Mouse>,
    /// The render selection of the terminal layer and the last frame as the layout drew it (before the highlight).
    pub(crate) render_selection: SelectionState,
    pub(crate) rendered_grid: Option<Grid>,
    /// Where that frame drew the transcript items.
    pub(crate) shown: render::ShownTranscript,
    pub(crate) scroll_coalescer: ScrollCoalescer,
    /// The selected row of the slash palette (`slashIndex`) and the skills of the `$name` palette.
    pub(crate) slash_index: usize,
    pub(crate) mention_skills: Vec<Value>,
    pub(crate) mention_was_active: bool,
    pub(crate) tab_guard: CycleGuard,
    /// The draft publication the editor applied last, and the editor's draft while a handler asks for it mid-key.
    pub(crate) override_applied: Option<PublishedOverride>,
    pub(crate) live_draft: Option<Draft>,
    /// The tool approval panel: the highlighted row and the approval it belongs to, the question panel's state.
    pub(crate) approval_selected: usize,
    pub(crate) approval_for: Option<String>,
    pub(crate) question_for: Option<String>,
    pub(crate) question_state: Option<QuestionState>,
    /// A handler or a timer changed what the frame shows.
    pub(crate) frame_requested: bool,
    /// The total rows of the last committed transcript (`transcriptTotalRowsRef`).
    pub(crate) prev_total_rows: usize,
    /// The session the transcript window was laid out for.
    pub(crate) window_session: String,
    /// The spinner row's progress while the row is mounted, when the next animation tick is due, and whether motion is reduced
    /// (`MIXDOG_REDUCED_MOTION`, read once).
    pub(crate) spinner_progress: Option<mixdog_tui_widgets::spinner::SpinnerProgress>,
    pub(crate) spinner_tick_due: Option<u64>,
    pub(crate) reduced_motion: bool,
    /// The welcome prompt hint, the inputs its probes last ran for and the ones waiting to run.
    pub(crate) welcome: crate::view::hint::WelcomePromptHint,
    pub(crate) welcome_seen: Option<crate::view::hint::HintInputs>,
    pub(crate) welcome_pending: Option<crate::view::hint::HintInputs>,
    /// The inline editor of the text-entry prompt on screen.
    pub(crate) text_entry: Option<live::TextEntry>,
    /// The terminal mode writes and the restore of mouse tracking after a ctrl+wheel zoom.
    pub(crate) terminal: Option<mixdog_term::guard::TerminalRestorer>,
    pub(crate) zoom: Option<mixdog_term::modes::MouseTrackingRestore>,
    /// The pastes waiting for a read that blocks.
    pub(crate) paste: paste_jobs::PasteJobs,
    /// Submissions sent by this client (submission id -> (prompt, wire options)) for matching `PromptRestore` and attachments.
    pub(crate) own_submits: std::collections::HashMap<String, (Value, Value)>,
    pub(crate) own_submits_session: String,
    /// `PromptRestore` ids already applied on this client.
    pub(crate) seen_prompt_restores: std::collections::HashSet<String>,
    pub(crate) next_submit_seq: u64,
    /// Prompt restores deferred until pending pastes finish.
    pub(crate) pending_restores: VecDeque<PendingRestore>,
}

/// A prompt hand-back waiting to be applied once no paste is in flight.
#[derive(Clone, Debug)]
pub(crate) struct PendingRestore {
    pub(crate) text: String,
    pub(crate) attachments: Vec<(Value, Value)>,
}

fn submitted_display_text(prompt: &Value, options: &Value) -> String {
    options
        .get("displayText")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .or_else(|| prompt.as_str().map(str::to_owned))
        .or_else(|| {
            let parts = prompt.as_array()?;
            let joined = parts
                .iter()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<String>();
            (!joined.is_empty()).then_some(joined)
        })
        .unwrap_or_default()
}

impl AppState {
    /// An application over `store`, not yet mounted ([`AppState::mount`]).
    pub fn new(store: Box<dyn AppStore>, clock: Clock, options: AppOptions) -> Self {
        Self {
            store,
            clock,
            options,
            surface: PanelSurface::new(),
            prompt: PromptState::new(),
            enter_latch: EnterLatch::new(),
            prompt_layout_value: String::new(),
            picker_state: PickerState::default(),
            picker_identity: String::new(),
            picker_highlight: None,
            view_columns: 80,
            picker_visible_rows: 0,
            context_state: ContextPanelState::default(),
            usage_state: UsagePanelState::default(),
            btw_state: BtwPanelState::default(),
            floating_panel_rows: 0,
            provider_prompt: None,
            settings_prompt: None,
            write_tokens: [0; 2],
            oauth_submitting: false,
            caches: ModelCatalogCaches::new(),
            catalog_jobs: VecDeque::new(),
            continuations: Vec::new(),
            onboarding: OnboardingState::default(),
            onboarding_active: false,
            provider_flow: None,
            prefetches: VecDeque::new(),
            settings_state: SettingsState::default(),
            settings_picker: None,
            extensions: Some(Extensions::new()),
            disabled_skills: SkillSet::new(),
            btw: BtwController::new(),
            ui_open: UiOpenGate::default(),
            pending_opens: VecDeque::new(),
            usage_requests: VecDeque::new(),
            oauth_watches: Vec::new(),
            project_boot_pending: false,
            disabled_skills_pending: false,
            setup_changed_seen: Value::Null,
            context_refresh: ContextPanelRefresh::new(),
            onboarding_launch_pending: false,
            catalog_prefetch_due_ms: None,
            shell_refs: ShellRefs::default(),
            heights: ItemHeights::default(),
            row_index: IncrementalRowIndex::default(),
            scroll: TranscriptScroll::default(),
            draft: Draft::empty(),
            editor: Some(Self::new_editor()),
            tool_output_expanded: false,
            chrome: TerminalChrome::new(80, 24),
            follow_requested: false,
            repaint_requested: false,
            mounted: false,
            statusline: None,
            mouse: Some(Mouse::new(MouseConfig::from_env(usize::from(mixdog_tui_widgets::statusline::STATUSLINE_BAND_ROWS)))),
            render_selection: SelectionState::default(),
            rendered_grid: None,
            shown: render::ShownTranscript::default(),
            scroll_coalescer: ScrollCoalescer::default(),
            slash_index: 0,
            mention_skills: Vec::new(),
            mention_was_active: false,
            tab_guard: CycleGuard::default(),
            override_applied: None,
            live_draft: None,
            approval_selected: 0,
            approval_for: None,
            question_for: None,
            question_state: None,
            frame_requested: false,
            prev_total_rows: 0,
            window_session: String::new(),
            spinner_progress: None,
            spinner_tick_due: None,
            reduced_motion: mixdog_tui_style::spinner_meta::is_reduced_motion(std::env::var("MIXDOG_REDUCED_MOTION").ok().as_deref()),
            welcome: crate::view::hint::WelcomePromptHint::default(),
            welcome_seen: None,
            welcome_pending: None,
            text_entry: None,
            terminal: None,
            zoom: None,
            paste: paste_jobs::PasteJobs::default(),
            own_submits: std::collections::HashMap::new(),
            own_submits_session: String::new(),
            seen_prompt_restores: std::collections::HashSet::new(),
            next_submit_seq: 0,
            pending_restores: VecDeque::new(),
        }
    }

    /// The last published store state.
    pub fn store_state(&self) -> Arc<Value> {
        self.store.state()
    }

    /// `state.items.length`.
    pub fn item_count(&self) -> usize {
        self.store.state().get("items").and_then(Value::as_array).map_or(0, Vec::len)
    }

    /// The text-entry prompt of the provider surface.
    pub fn provider_prompt_value(&self) -> Option<&TextPrompt> {
        self.provider_prompt.as_ref()
    }

    /// The text-entry prompt of the settings surface.
    pub fn settings_prompt_value(&self) -> Option<&TextPrompt> {
        self.settings_prompt.as_ref()
    }

    /// The first-run wizard owns the screen: the welcome banner stays reserved while its steps mount.
    pub fn onboarding_active(&self) -> bool {
        self.onboarding_active
    }

    /// `armTranscriptFollow()` was asked since the last call.
    pub fn take_follow_request(&mut self) -> bool {
        std::mem::take(&mut self.follow_requested)
    }

    /// `store.forceRenderRepaint()` was asked since the last call.
    pub fn take_repaint_request(&mut self) -> bool {
        std::mem::take(&mut self.repaint_requested)
    }

    /// `store.pushNotice(text, tone)`.
    pub(crate) fn notice(&mut self, text: &str, tone: Tone) {
        self.store.push_notice(text, tone.as_str());
    }

    /// Displays a store notice in the prompt hint band.
    pub(crate) fn show_notice(&mut self, text: &str, level: &str) {
        if text.is_empty() {
            return;
        }
        let now = self.clock.now();
        let tone = crate::editor::helpers::HintTone::parse(level);
        self.prompt.hint.show(text, tone, None, now);
        self.frame_requested = true;
    }

    /// Whether a paste job or editor ticket is still waiting for its async reply.
    fn paste_is_pending(&self) -> bool {
        self.paste_pending() || self.editor.as_ref().is_some_and(PromptEditor::has_pending_pastes)
    }

    /// Queues a restore and flushes immediately unless a paste is pending.
    fn enqueue_restore(&mut self, restore: PendingRestore) {
        if restore.text.is_empty() && restore.attachments.is_empty() {
            return;
        }
        self.pending_restores.push_back(restore);
        self.flush_pending_restores();
    }

    /// Applies deferred restores in reverse queue order so prepending preserves chronological order (`A` then `B` -> `A\nB`).
    pub(crate) fn flush_pending_restores(&mut self) {
        if self.paste_is_pending() {
            return;
        }
        while let Some(restore) = self.pending_restores.pop_back() {
            for (prompt, options) in &restore.attachments {
                self.install_submit_attachments(prompt, options);
            }
            self.apply_restore_text(&restore.text);
        }
    }

    /// Restores prompt text handed back by the core or a failed async submit without clobbering newer typing.
    pub(crate) fn restore_prompt_text(&mut self, text: &str) {
        self.enqueue_restore(PendingRestore { text: text.to_owned(), attachments: Vec::new() });
    }

    fn apply_restore_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let current = self.live_draft.as_ref().map_or(self.draft.value.as_str(), |draft| draft.value.as_str());
        let next = if current.is_empty() { text.to_owned() } else { format!("{text}\n{current}") };
        let id = self.clock.now();
        self.prompt.publish_override(id, crate::editor::prompt::DraftOverride { value: next, cursor: None, selection_anchor: None });
        self.apply_published_override();
        self.frame_requested = true;
    }

    /// Applies a `PromptRestore` only once per restore id and only when at least one submission id belongs to this client.
    pub(crate) fn on_prompt_restore(&mut self, value: &Value) {
        let restore_id = value.get("id").and_then(Value::as_str).filter(|id| !id.is_empty());
        if let Some(rid) = restore_id
            && self.seen_prompt_restores.contains(rid)
        {
            return;
        }
        let Some(ids) = value.get("ids").and_then(Value::as_array) else { return };
        let mut attachments = Vec::new();
        for id in ids.iter().filter_map(Value::as_str) {
            if let Some(entry) = self.own_submits.remove(id) {
                attachments.push(entry);
            }
        }
        if attachments.is_empty() {
            return;
        }
        if let Some(rid) = restore_id {
            self.seen_prompt_restores.insert(rid.to_owned());
        }
        let text = value.get("text").and_then(Value::as_str).filter(|text| !text.is_empty()).map(str::to_owned).unwrap_or_else(|| {
            attachments.iter().map(|(prompt, options)| submitted_display_text(prompt, options)).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n")
        });
        self.enqueue_restore(PendingRestore { text, attachments });
    }

    /// Releases `own_submits` entries that can no longer be reclaimed (on session switch, once a `turndone` row names
    /// the submission, or once the session is idle and the prompt has already entered `items` outside `queued`).
    pub(crate) fn prune_own_submits(&mut self, state: &Value) {
        let session_id = state.get("sessionId").and_then(Value::as_str).unwrap_or("");
        if !session_id.is_empty() && session_id != self.own_submits_session {
            if !self.own_submits_session.is_empty() {
                self.own_submits.clear();
                self.seen_prompt_restores.clear();
            }
            self.own_submits_session = session_id.to_owned();
        }
        if self.own_submits.is_empty() {
            return;
        }
        let busy = state.get("busy") == Some(&Value::Bool(true));
        let queued: std::collections::HashSet<&str> =
            state.get("queued").and_then(Value::as_array).into_iter().flatten().filter_map(|entry| entry.get("id").and_then(Value::as_str)).collect();
        let mut settled = std::collections::HashSet::new();
        let mut in_items = std::collections::HashSet::new();
        for row in state.get("items").and_then(Value::as_array).into_iter().flatten() {
            if row.get("kind").and_then(Value::as_str) == Some("turndone")
                && let Some(id) = row.get("checkpointId").and_then(Value::as_str)
            {
                settled.insert(id);
            }
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                in_items.insert(id);
            }
        }
        self.own_submits.retain(|id, _| {
            let id = id.as_str();
            !settled.contains(id) && (busy || queued.contains(id) || !in_items.contains(id))
        });
    }

    /// Drains async submits rejected or failed by the store and restores their text and attachments in chronological order.
    pub(crate) fn restore_failed_submits(&mut self) {
        let failed = self.store.take_failed_submits();
        if failed.is_empty() {
            return;
        }
        for (prompt, options) in failed {
            if let Some(id) = options.get("id").and_then(Value::as_str) {
                self.own_submits.remove(id);
            }
            let text = submitted_display_text(&prompt, &options);
            self.pending_restores.push_back(PendingRestore { text, attachments: vec![(prompt, options)] });
        }
        self.flush_pending_restores();
    }

    fn install_submit_attachments(&mut self, prompt: &Value, options: &Value) {
        if let Some(map) = options.get("pastedTexts").and_then(Value::as_object) {
            let texts: std::collections::BTreeMap<u64, String> =
                map.iter().filter_map(|(id, text)| Some((id.parse().ok()?, text.as_str()?.to_owned()))).collect();
            self.prompt.buffers.texts.install(&texts, true);
        }
        if let Some(parts) = prompt.as_array() {
            let meta_map = options.get("pastedImages").and_then(Value::as_object);
            let images: std::collections::BTreeMap<u64, mixdog_term::paste::PastedImage> = parts
                .iter()
                .filter_map(|part| {
                    if part.get("type").and_then(Value::as_str) != Some("image") {
                        return None;
                    }
                    let id = part.get("pasteId").and_then(Value::as_u64)?;
                    let content = part.get("data").and_then(Value::as_str)?.to_owned();
                    let media_type = part.get("mimeType").and_then(Value::as_str).map(str::to_owned);
                    let metadata_text = meta_map
                        .and_then(|map| map.get(&id.to_string()))
                        .and_then(|entry| entry.get("metadataText"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    Some((id, mixdog_term::paste::PastedImage { id, content, media_type, metadata_text }))
                })
                .collect();
            self.prompt.buffers.images.install(&images, true);
        }
    }

    /// `store.<action>(...args)` with the three theme methods answered locally (see [`theme`]); `args` is the JSON array of the
    /// positional arguments (`null` for none).
    pub(crate) fn call_store(&mut self, action: &str, args: Value) -> Result<Value, String> {
        let args = match args {
            Value::Array(args) => args,
            Value::Null => Vec::new(),
            other => vec![other],
        };
        if let Some(answer) = self.local_theme_call(action, &args) {
            return answer;
        }
        self.store.call(action, &args)
    }

    /// `setPicker(panel)` through the surface, carrying the Enter mark across: the prompt handlers arm [`AppState::enter_latch`],
    /// the surface resolves the index mode of the picker that opens against its own latch.
    pub(crate) fn set_picker(&mut self, panel: Option<AppPicker>) {
        let now = self.clock.now();
        if self.enter_latch.is_armed() {
            self.surface.with_enter_latch(now, |surface| surface.set_picker(panel));
            if !self.surface.latch().is_armed() {
                self.enter_latch.consume();
            }
        } else {
            self.surface.set_picker(panel);
        }
        if !matches!(self.surface.live_picker(), Some(AppPicker::Settings(_))) {
            self.settings_picker = None;
        }
    }

    /// `own.paint(panel)` for a claim: the guarded write. The claim re-armed on what the write took, `None` when `claim` no
    /// longer holds (nothing is painted).
    pub(crate) fn paint_guarded(&mut self, claim: SurfaceClaim, panel: Option<AppPicker>) -> Option<SurfaceClaim> {
        if !self.surface.epoch().is_current(claim.epoch) {
            return None;
        }
        self.set_picker(panel);
        Some(self.surface.surface_claim(claim.kind))
    }

    /// `own.close()`: the picker clears and ownership is handed back for good: a late result of that picker must not repaint it.
    pub(crate) fn close_guarded(&mut self, claim: SurfaceClaim) -> bool {
        if !self.surface.epoch().is_current(claim.epoch) {
            return false;
        }
        self.set_picker(None);
        if self.surface.epoch().is_current(claim.epoch) {
            self.surface.supersede();
        }
        true
    }

    /// `own.context(null)`: the context panel closes, which supersedes the epoch; the claim re-armed, `None` when it no longer
    /// holds.
    pub(crate) fn clear_context_guarded(&mut self, claim: SurfaceClaim) -> Option<SurfaceClaim> {
        if !self.surface.epoch().is_current(claim.epoch) {
            return None;
        }
        let mut own = self.surface.claim();
        own.context(&mut self.surface, None);
        Some(self.surface.surface_claim(claim.kind))
    }

    /// `setProviderPrompt(next)` / `setSettingsPrompt(next)`.
    pub(crate) fn set_text_prompt(&mut self, provider: bool, next: Option<TextPrompt>) {
        if provider {
            self.provider_prompt = next;
        } else {
            self.settings_prompt = next;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use serde_json::json;

    use super::*;
    use crate::editor::prompt::{PasteReply, PasteSource};

    struct QueueStore {
        state: Arc<Value>,
        failed: Rc<RefCell<Vec<(Value, Value)>>>,
    }

    impl AppStore for QueueStore {
        fn call(&mut self, _action: &str, _args: &[Value]) -> Result<Value, String> {
            Ok(Value::Null)
        }
        fn has_method(&self, _name: &str) -> bool {
            true
        }
        fn state(&self) -> Arc<Value> {
            Arc::clone(&self.state)
        }
        fn tick(&mut self) -> bool {
            false
        }
        fn push_notice(&mut self, _text: &str, _level: &str) {}
        fn submit(&mut self, _prompt: &Value, _options: &Value) -> Result<bool, String> {
            Ok(true)
        }
        fn take_failed_submits(&mut self) -> Vec<(Value, Value)> {
            std::mem::take(&mut *self.failed.borrow_mut())
        }
        fn abort(&mut self, _options: &Value) -> Result<Value, String> {
            Ok(Value::Null)
        }
        fn restore_queued(&mut self, _current_text: &str) -> Result<Value, String> {
            Ok(Value::Null)
        }
        fn resolve_tool_approval(&mut self, _id: &str, _decision: &Value) -> Result<bool, String> {
            Ok(true)
        }
        fn onboarding_completed(&mut self) -> bool {
            true
        }
        fn dispose(&mut self, _reason: &str) -> bool {
            true
        }
    }

    #[test]
    fn failed_submits_preserve_order_and_wait_for_pending_paste() {
        let failed = Rc::new(RefCell::new(vec![(json!("A"), json!({})), (json!("B"), json!({}))]));
        let state = Arc::new(json!({ "items": [{ "id": "u0", "kind": "user", "text": "hi" }], "cwd": "C:/work" }));
        let options = AppOptions { cwd: "C:/work".to_owned(), version: "1.2.3".to_owned(), force_onboarding: false, onboarding_completed: Some(true) };
        let mut app = AppState::new(Box::new(QueueStore { state, failed: Rc::clone(&failed) }), Clock::new(1_000), options);
        app.mount();

        // Start a pending paste directly on the editor and verify restores wait instead of bumping paste_generation.
        struct PendingCb;
        impl crate::editor::prompt::PromptCallbacks for PendingCb {
            fn on_paste_text(&mut self, _text: &str, _source: PasteSource) -> PasteReply {
                PasteReply::Pending
            }
        }
        let mut editor = app.editor.take().expect("editor");
        editor.handle_external_paste("/tmp/shot.png", PasteSource::Paste, &mut PendingCb);
        let ticket = editor.take_pending_pastes().into_iter().next().expect("pending ticket");
        app.editor = Some(editor);

        app.restore_failed_submits();
        assert_eq!(app.draft.value, "", "restore must wait while paste is pending");

        let mut editor = app.editor.take().expect("editor");
        editor.finish_paste(ticket, PasteReply::Insert("[Image #1]".to_owned()), &mut input::Bridge(&mut app));
        app.after_editor(&mut editor);
        app.editor = Some(editor);
        app.flush_pending_restores();

        assert_eq!(app.draft.value, "A\nB\n[Image #1]");
    }

    #[test]
    fn prune_own_submits_releases_settled_idle_and_switched_sessions_but_keeps_active() {
        let failed = Rc::new(RefCell::new(Vec::new()));
        let state = Arc::new(json!({ "sessionId": "s1", "items": [], "cwd": "C:/work" }));
        let options = AppOptions { cwd: "C:/work".to_owned(), version: "1.2.3".to_owned(), force_onboarding: false, onboarding_completed: Some(true) };
        let mut app = AppState::new(Box::new(QueueStore { state, failed }), Clock::new(1_000), options);
        for id in ["settled", "idle-seen", "running", "queued", "fresh"] {
            app.own_submits.insert(id.to_owned(), (json!(id), json!({ "id": id })));
        }

        // While busy, running/queued/fresh/idle-seen stay; settled (turndone) is released.
        app.prune_own_submits(&json!({
            "sessionId": "s1",
            "busy": true,
            "queued": [{ "id": "queued" }],
            "items": [
                { "id": "settled", "kind": "user" },
                { "id": "td-1", "kind": "turndone", "checkpointId": "settled" },
                { "id": "idle-seen", "kind": "user" },
                { "id": "running", "kind": "user" }
            ]
        }));
        assert!(!app.own_submits.contains_key("settled"));
        for id in ["idle-seen", "running", "queued", "fresh"] {
            assert!(app.own_submits.contains_key(id), "{id} must stay while busy");
        }

        // Once idle, an accepted row in items (outputless completed prompt) is released; queued and fresh stay.
        app.prune_own_submits(&json!({
            "sessionId": "s1",
            "busy": false,
            "queued": [{ "id": "queued" }],
            "items": [{ "id": "idle-seen", "kind": "user" }]
        }));
        assert!(!app.own_submits.contains_key("idle-seen"));
        for id in ["running", "queued", "fresh"] {
            assert!(app.own_submits.contains_key(id), "{id} must stay");
        }

        // Switching sessions clears remaining entries and seen restore ids.
        app.seen_prompt_restores.insert("r1".to_owned());
        app.prune_own_submits(&json!({ "sessionId": "s2", "busy": false, "items": [] }));
        assert!(app.own_submits.is_empty());
        assert!(app.seen_prompt_restores.is_empty());
    }

    #[test]
    fn direct_queue_restore_releases_restored_submission_ids_from_own_submits() {
        struct RestoreStore(Arc<Value>);
        impl AppStore for RestoreStore {
            fn call(&mut self, _action: &str, _args: &[Value]) -> Result<Value, String> {
                Ok(Value::Null)
            }
            fn has_method(&self, _name: &str) -> bool {
                true
            }
            fn state(&self) -> Arc<Value> {
                Arc::clone(&self.0)
            }
            fn tick(&mut self) -> bool {
                false
            }
            fn push_notice(&mut self, _text: &str, _level: &str) {}
            fn submit(&mut self, _prompt: &Value, _options: &Value) -> Result<bool, String> {
                Ok(true)
            }
            fn abort(&mut self, _options: &Value) -> Result<Value, String> {
                Ok(Value::Null)
            }
            fn restore_queued(&mut self, _current_text: &str) -> Result<Value, String> {
                Ok(json!({ "count": 1, "ids": ["queue-1"], "submissionIds": ["queued-img"], "text": "look [Image #1]" }))
            }
            fn resolve_tool_approval(&mut self, _id: &str, _decision: &Value) -> Result<bool, String> {
                Ok(true)
            }
            fn onboarding_completed(&mut self) -> bool {
                true
            }
            fn dispose(&mut self, _reason: &str) -> bool {
                true
            }
        }

        let state = Arc::new(json!({ "sessionId": "s1", "items": [], "cwd": "C:/work" }));
        let options = AppOptions { cwd: "C:/work".to_owned(), version: "1.2.3".to_owned(), force_onboarding: false, onboarding_completed: Some(true) };
        let mut app = AppState::new(Box::new(RestoreStore(state)), Clock::new(1_000), options);
        app.own_submits.insert("queued-img".to_owned(), (json!("look"), json!({ "id": "queued-img" })));
        app.own_submits.insert("other".to_owned(), (json!("stay"), json!({ "id": "other" })));

        let reply = crate::handlers::host::PromptHost::restore_queued(&mut app);
        assert!(matches!(reply, crate::handlers::host::Reply::Ready(Ok(Some(_)))));
        assert!(!app.own_submits.contains_key("queued-img"));
        assert!(app.own_submits.contains_key("other"));
    }
}
