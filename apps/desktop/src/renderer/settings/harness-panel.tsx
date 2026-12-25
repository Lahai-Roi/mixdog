import { Lock } from 'lucide-react';
import { type KeyboardEvent, memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import type { DesktopAgentPoolRow, DesktopSessionSummary, SessionSnapshot } from '../../shared/contract';
import { isSshConnectionWindow } from '../desktop-connection';
import { errorMessage } from '../editor-pane-session-errors';
import { t } from '../i18n';
import { OpenSelect } from '../OpenSelect';
import { record } from '../record-utils';
import { isRemoteHostRenderer } from '../remote-ui-projection';
import { useSidebarReferences } from '../sidebar-reference-cache';
import { useStableEvent } from '../use-stable-event';
import { agentRosterOf, DEFAULT_AGENT_IDS } from '../workflows-agent-rows';
import { ActionButton, CompactSwitch, Group, ListEmpty } from './capability-controls';
import { count, sectionError, sectionLoaded, type PanelContext } from './capability-data';
import {
  type Assignment,
  type AssignmentEdits,
  checkRuleBody,
  type DiffLine,
  draftSections,
  editDefault,
  editedAssignment,
  editRole,
  type HarnessActive,
  type HarnessBlock,
  type HarnessPin,
  type HarnessPreset,
  type HarnessRule,
  harnessPin,
  INHERITED,
  LEAD_IDENTITY,
  LEAD_ROLE,
  lineDiff,
  MIXDOG_PRESET,
  parseHarnessActive,
  parseHarnessListing,
  parseHarnessPreset,
  parseHarnessRule,
  parseRequestSnapshot,
  presetAppliesToRole,
  presetCarriesLeadIdentity,
  presetIdFor,
  prunedRoleOverrides,
  rebaseEdits,
  type RequestSnapshotView,
  type RuleProblem,
  revisionDrift,
  ruleIdFor,
  savedAssignment,
  settledEdits,
} from './harness-contract';
import { guardedInstructionWrite, writtenOrLatest } from './instruction-editor';
import './harness-panel.css';

// Settings › Harness configuration › Freedog presets: which preset each role runs on, each preset's instruction blocks,
// and the request a conversation sends next.

type EditorTab = 'default' | 'saved' | 'draft' | 'compare';
type PreviewTab = 'live' | 'draft';
/** Why a rule is read again under the editor: a block switched on or off here, or its text changed elsewhere. */
type RefreshCause = 'switch' | 'change';
type LiveState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; view?: RequestSnapshotView; pin: HarnessPin }
  | { state: 'error'; error: string };
type ReadError = { id: string; error: string };

const SESSION_LIMIT = 40;
const AGENT_REFERENCE_KEYS = ['agents'] as const;
const INHERIT = '__inherit__';
const NO_BLOCKS: HarnessBlock[] = [];
const NO_BODIES: Record<string, string | null> = {};
const NO_DIFF: DiffLine[] = [];

/** The preset state a draft was written over: tells an imported preset under the same id apart. */
interface DraftOrigin {
  label: string;
  base: string;
  presetRevision: string;
  contentRevision: string;
}

const sameOrigin = (a: DraftOrigin, b: DraftOrigin) =>
  a.label === b.label &&
  a.base === b.base &&
  a.presetRevision === b.presetRevision &&
  a.contentRevision === b.contentRevision;

const originOf = (preset: HarnessPreset | undefined): DraftOrigin => ({
  label: preset?.label ?? '',
  base: preset?.base ?? '',
  presetRevision: preset?.revision ?? '',
  contentRevision: preset?.contentRevision ?? '',
});

/** An unsaved draft of one block, with the rule and preset it was written over. */
interface KeptDraft {
  rule: HarnessRule;
  text: string;
  origin: DraftOrigin;
}

// Unsaved drafts outlive the page: Settings unmounts it on a page change and when it opens again. By rule id, the
// latest last; only a save, a revert or a confirmed discard drops one.
const keptDrafts = new WeakMap<object, Map<string, KeptDraft>>();

function keptDraftsOf(api: object): Map<string, KeptDraft> {
  let drafts = keptDrafts.get(api);
  if (!drafts) {
    drafts = new Map();
    keptDrafts.set(api, drafts);
  }
  return drafts;
}

/** Whether the core stores both texts alike: it trims a saved text and its line ends. */
const storedAlike = (left: string, right: string) =>
  left.replace(/\r\n/g, '\n').trim() === right.replace(/\r\n/g, '\n').trim();

const shortRevision = (revision?: string) => (revision ? revision.slice(0, 8) : '—');

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${count(bytes)} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function problemText(problem: RuleProblem): string {
  if (problem.kind === 'empty') return t('The text is empty.');
  if (problem.kind === 'nul') return t('The text contains a NUL character.');
  if (problem.kind === 'identity') {
    return t('LEAD.md must keep the line "{{line}}" with more text after it.', { line: LEAD_IDENTITY });
  }
  return t('Line {{line}}: a tool marker must read exactly "<!-- tools: name, name -->".', {
    line: String(problem.line),
  });
}

function refusalText(message: string, supportsRoles: boolean): string | null {
  if (/HARNESS_PRESET_READONLY/.test(message)) return t('Shipped presets are read-only. Clone one to edit it.');
  if (/HARNESS_PRESET_ACTIVE/.test(message)) {
    return supportsRoles
      ? t('This preset is the default or assigned to a role. Choose another preset in Role assignment first.')
      : t('The preset in use cannot be removed. Activate another one first.');
  }
  if (/HARNESS_INVARIANT/.test(message)) {
    return t('The core refused this change: {{reason}}', {
      reason: message.replace(/^[\s\S]*?HARNESS_INVARIANT:?\s*/, '') || message,
    });
  }
  return null;
}

interface SessionChoice {
  id: string;
  title: string;
  /** The role whose prompt the session runs: `lead`, or the delegated agent's role id. */
  role: string;
  provider?: string;
  model?: string;
}

/** Lead conversations, newest first: the ones a preset can apply to. */
function conversations(sessions: readonly DesktopSessionSummary[]): SessionChoice[] {
  return sessions
    .filter(
      (session) =>
        !session.archived && !session.agentSession && !session.agentHome && !session.agentRoom && !session.sessionMode
    )
    .sort((left, right) => (right.activityAt ?? right.updatedAt) - (left.activityAt ?? left.updatedAt))
    .slice(0, SESSION_LIMIT)
    .map((session) => ({
      id: session.id,
      title: session.title || session.id,
      role: LEAD_ROLE,
      provider: session.provider,
      model: session.model,
    }));
}

/** Delegated agents the core has loaded, one per session: their next request can be read on this PC. */
function agentSessions(rows: readonly DesktopAgentPoolRow[]): SessionChoice[] {
  const seen = new Set<string>();
  const choices: SessionChoice[] = [];
  for (const row of rows) {
    const role = String(row.agent || '');
    if (!row.sessionId || !role || role === LEAD_ROLE || seen.has(row.sessionId)) continue;
    seen.add(row.sessionId);
    choices.push({
      id: row.sessionId,
      title: String(row.title || row.tag || row.sessionId),
      role,
      provider: row.provider ?? undefined,
      model: row.model ?? undefined,
    });
  }
  return choices.slice(0, SESSION_LIMIT);
}

const keyed = <T,>(items: readonly T[]) => items.map((item, position) => ({ item, key: String(position) }));

function DiffView({ lines }: { lines: DiffLine[] }) {
  if (!lines.some((line) => line.kind !== 'same')) return <p className="harness-note">{t('No differences.')}</p>;
  return (
    <pre className="harness-diff">
      {keyed(lines).map(({ item: line, key }) => (
        <span key={key} className={`harness-diff-line harness-diff-line--${line.kind}`}>
          {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}
          {line.text}
          {'\n'}
        </span>
      ))}
    </pre>
  );
}

function BlockTree({
  blocks,
  selected,
  onSelect,
}: {
  blocks: readonly HarnessBlock[];
  selected: string;
  onSelect(id: string): void;
}) {
  const dirs = [...new Set(blocks.map((block) => block.dir))];
  return (
    <nav className="harness-tree" aria-label={t('Instruction blocks')}>
      {dirs.map((dir) => (
        <div key={dir} className="harness-tree-dir">
          <div className="harness-tree-dir-name">{dir}/</div>
          {blocks
            .filter((block) => block.dir === dir)
            .map((block) => (
              <button
                key={block.id}
                type="button"
                className={[
                  'harness-tree-item',
                  block.id === selected ? 'is-selected' : '',
                  block.disabled ? 'is-disabled' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-current={block.id === selected ? 'true' : undefined}
                onClick={() => onSelect(block.id)}
              >
                <span className="harness-tree-name">
                  {block.modified && (
                    <span
                      className="harness-mark harness-mark--modified"
                      role="img"
                      title={t('Modified')}
                      aria-label={t('Modified')}
                    />
                  )}
                  {block.id.slice(dir.length + 1)}
                  {block.locked && <Lock className="harness-lock" size={12} aria-label={t('Always on')} />}
                </span>
                <span className="harness-tree-meta">
                  {block.disabled && <span className="harness-tag">{t('Off')}</span>}
                  {block.tools.length > 0 && (
                    <span title={block.tools.join(', ')}>{t('Tools: {{n}}', { n: String(block.tools.length) })}</span>
                  )}
                  <span>{formatBytes(block.bytes)}</span>
                </span>
              </button>
            ))}
        </div>
      ))}
    </nav>
  );
}

const TAB_STEPS: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/** Tabs with one focus stop: arrow keys, Home and End move between the enabled tabs and select them. */
function Tabs<T extends string>({
  idBase,
  label,
  tabs,
  value,
  onChange,
}: {
  idBase: string;
  label: string;
  tabs: ReadonlyArray<{ id: T; text: string; disabled?: boolean }>;
  value: T;
  onChange(value: T): void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = tabs.filter((tab) => !tab.disabled);
    const at = enabled.findIndex((tab) => tab.id === value);
    const step = TAB_STEPS[event.key];
    const next =
      event.key === 'Home'
        ? enabled[0]
        : event.key === 'End'
          ? enabled.at(-1)
          : step
            ? enabled[(at + step + enabled.length) % enabled.length]
            : undefined;
    if (!next) return;
    event.preventDefault();
    onChange(next.id);
    document.getElementById(`${idBase}-tab-${next.id}`)?.focus();
  };
  return (
    <div className="harness-tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          id={`${idBase}-tab-${tab.id}`}
          type="button"
          role="tab"
          aria-selected={tab.id === value}
          aria-controls={`${idBase}-panel`}
          tabIndex={tab.id === value ? 0 : -1}
          disabled={tab.disabled}
          className={tab.id === value ? 'is-selected' : undefined}
          onClick={() => onChange(tab.id)}
        >
          {tab.text}
        </button>
      ))}
    </div>
  );
}

const tabPanel = (idBase: string, value: string) => ({
  role: 'tabpanel' as const,
  id: `${idBase}-panel`,
  'aria-labelledby': `${idBase}-tab-${value}`,
});

interface SessionInfo {
  style?: unknown;
  state?: SessionSnapshot;
}

const ContextCard = memo(function ContextCard({
  sessions,
  sessionId,
  info,
  roleLabel,
  onChoose,
}: {
  sessions: readonly SessionChoice[];
  sessionId: string;
  info?: SessionInfo;
  roleLabel(role: string): string;
  onChoose(id: string): void;
}) {
  const session = sessions.find((entry) => entry.id === sessionId);
  const state = record(info?.state);
  const style = record(info?.style);
  const workflow = record(state.workflow);
  const pin = harnessPin(state);
  const fields: ReadonlyArray<readonly [string, string]> = [
    [t('Workflow'), String(workflow.name || workflow.id || '—')],
    [t('Role'), session?.role ?? LEAD_ROLE],
    [t('Provider'), String(state.sessionProvider || session?.provider || '—')],
    [t('Model'), String(state.sessionModel || session?.model || '—')],
    [t('Delegation mode'), String(state.orchestrationMode || '—')],
    [t('Output style'), String(record(style.current).label || record(style.current).id || style.configured || '—')],
    [t('Preset'), pin.presetId || '—'],
  ];
  return (
    <div className="harness-context">
      <div className="harness-context-head">
        <span className="harness-label">{t('Conversation')}</span>
        {sessions.length ? (
          <OpenSelect
            className="settings-select harness-session-select"
            ariaLabel={t('Conversation')}
            value={sessionId}
            options={sessions.map((entry) => ({
              value: entry.id,
              label: entry.role === LEAD_ROLE ? entry.title : `${entry.title} · ${roleLabel(entry.role)}`,
            }))}
            onChange={onChoose}
          />
        ) : (
          <span className="harness-note">{t('No open conversations.')}</span>
        )}
        <span className="harness-tag">{t('Read-only')}</span>
      </div>
      {session && (
        <dl className="harness-context-fields">
          {fields.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
});

function ReadFailure({ text, onRetry, label }: { text: string; onRetry(): void; label?: string }) {
  return (
    <div className="harness-live-error">
      <p className="harness-note harness-note--warn">{text}</p>
      <ActionButton onClick={onRetry}>{label ?? t('Retry')}</ActionButton>
    </div>
  );
}

const LivePreview = memo(function LivePreview({
  available,
  sessionId,
  live,
  presets,
  archivedIds,
  selected,
  onRefresh,
}: {
  available: boolean;
  sessionId: string;
  live: LiveState;
  presets: readonly HarnessPreset[];
  archivedIds: readonly string[];
  selected?: HarnessPreset;
  onRefresh(): void;
}) {
  if (!available) {
    return (
      <p className="harness-note">
        {t('The live request is read from the core on this PC only. Open Settings on the PC to see it.')}
      </p>
    );
  }
  if (!sessionId) return <p className="harness-note">{t('Choose a conversation above to read its next request.')}</p>;
  if (live.state === 'loading' || live.state === 'idle') {
    return <p className="harness-note">{t('Loading…')}</p>;
  }
  if (live.state === 'error') {
    return (
      <div className="harness-live-error">
        <p className="harness-note harness-note--warn">{live.error}</p>
        <ActionButton onClick={onRefresh}>{t('Retry')}</ActionButton>
      </div>
    );
  }
  // The core writes no pin for an unpinned or `mixdog` conversation (D1): a snapshot without one is `mixdog`, with no
  // revision to compare. Only a missing snapshot leaves the preset unknown.
  const unpinned = Boolean(live.view) && !live.pin.presetId;
  const pinnedId = live.pin.presetId ?? (unpinned ? MIXDOG_PRESET : undefined);
  const pinned = pinnedId ? presets.find((entry) => entry.id === pinnedId) : undefined;
  const applied = live.pin.appliedRevision ?? live.pin.revision;
  const drift = unpinned ? 'none' : pinned ? revisionDrift(live.pin, pinned.contentRevision) : 'unknown';
  return (
    <div className="harness-live">
      <div className="harness-strip harness-strip--live">
        <span>{t('Live · the next request of this conversation')}</span>
        <ActionButton onClick={onRefresh}>{t('Refresh')}</ActionButton>
      </div>
      <div className={`harness-drift harness-drift--${drift}`}>
        <p>
          {unpinned
            ? t('{{preset}} · not pinned', { preset: pinned?.label ?? MIXDOG_PRESET })
            : pinnedId
              ? t('This conversation uses the {{preset}} preset.', { preset: pinned?.label ?? pinnedId })
              : t('This core does not report which preset this conversation uses.')}
        </p>
        {pinnedId && !pinned && archivedIds.includes(pinnedId) && (
          <p>{t('This preset is archived; the conversation keeps its rules.')}</p>
        )}
        {pinnedId && selected && selected.id !== pinnedId && (
          <p>
            {t(
              'Edits to {{preset}} do not reach this conversation; switching presets applies only to new conversations.',
              { preset: selected.label }
            )}
          </p>
        )}
        {drift === 'current' && <p>{t('Up to date with this preset.')}</p>}
        {drift === 'behind' && (
          <p>
            {t(
              'This conversation still uses an earlier version of the preset; edits reach it after a pause, at the next compaction or in a new session.'
            )}
          </p>
        )}
        {!unpinned && (
          <p className="harness-revisions">
            {applied && pinned?.contentRevision
              ? t('Applied {{applied}} · current {{current}}', {
                  applied: shortRevision(applied),
                  current: shortRevision(pinned.contentRevision),
                })
              : t('Revision unavailable.')}
          </p>
        )}
      </div>
      {!live.view ? (
        <p className="harness-note">{t('The core answered without a request snapshot.')}</p>
      ) : (
        <>
          <h4 className="harness-subtitle">{t('System prompt')}</h4>
          {keyed(live.view.system).map(({ item: text, key }) => (
            <pre key={key} className="harness-pre">
              {text}
            </pre>
          ))}
          <details className="harness-tools">
            <summary>{t('Tools ({{n}})', { n: String(live.view.tools.length) })}</summary>
            <ul>
              {live.view.tools.map((tool) => (
                <li key={tool.name}>
                  <b>{tool.name}</b>
                  <span>{tool.description}</span>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
});

interface RoleRow {
  id: string;
  label: string;
  /** False for a saved role the workflow roster no longer lists: kept so its override is neither lost nor hidden. */
  listed: boolean;
}

/** Why a saved pick does not take effect. `subject` words the default row apart from a role row. */
function assignmentWarning(target: HarnessPreset | undefined, id: string, subject: 'default' | 'role'): string {
  const preset = target?.label ?? id;
  if (!target || target.problem === 'missing') {
    return subject === 'default'
      ? t('{{preset}} is not installed; new conversations run on Mixdog default.', { preset })
      : t('{{preset}} is not installed; this role runs on Mixdog default.', { preset });
  }
  if (target.problem) {
    return subject === 'default'
      ? t('{{preset}} cannot be used as saved; new conversations run on Mixdog default until it is fixed.', { preset })
      : t('{{preset}} cannot be used as saved; this role runs on Mixdog default until it is fixed.', { preset });
  }
  return subject === 'default'
    ? t('{{preset}} does not list the Lead; the Lead runs on Mixdog default.', { preset })
    : t('{{preset}} does not list this role; it runs on Mixdog default.', { preset });
}

// The core refuses a preset with any problem, so none is offered; a saved one stays shown with its warning.
const usable = (entry: HarnessPreset) => !entry.problem;

const RoleAssignment = memo(function RoleAssignment({
  presets,
  roles,
  assignment,
  dirty,
  busy,
  waiting,
  onDefault,
  onRole,
  onClearRoles,
  onRevert,
  onSave,
}: {
  presets: readonly HarnessPreset[];
  roles: readonly RoleRow[];
  assignment: Assignment;
  dirty: boolean;
  busy: boolean;
  /** A saved assignment the listing has not caught up with yet. */
  waiting: boolean;
  onDefault(presetId: string): void;
  /** `presetId` is `INHERITED` to drop the role's override. */
  onRole(role: string, presetId: string): void;
  onClearRoles(): void;
  onRevert(): void;
  onSave(): void;
}) {
  const byId = new Map(presets.map((entry) => [entry.id, entry]));
  const labelOf = (id: string) => byId.get(id)?.label ?? id;
  const mixdogLabel = labelOf(MIXDOG_PRESET);
  const defaultPreset = byId.get(assignment.presetId);
  const defaultOptions = presets
    .filter((entry) => usable(entry) && presetAppliesToRole(entry, LEAD_ROLE, false))
    .map((entry) => ({ value: entry.id, label: entry.label }));
  const defaultShown = defaultOptions.some((option) => option.value === assignment.presetId);
  if (!defaultShown) {
    defaultOptions.push({
      value: assignment.presetId,
      label: t('{{preset}} (does not apply)', { preset: labelOf(assignment.presetId) }),
    });
  }
  const defaultWarning = defaultShown ? '' : assignmentWarning(defaultPreset, assignment.presetId, 'default');
  return (
    <section className="harness-pane harness-assign" aria-label={t('Role assignment')}>
      <h4 className="harness-subtitle">{t('Role assignment')}</h4>
      <p className="harness-note">
        {t(
          'Each role follows the default preset unless you give it its own. Changes apply from new conversations and newly started agents.'
        )}
      </p>
      <div className="harness-assign-rows">
        <div className="harness-assign-row">
          <span className="harness-assign-role">{t('Default preset')}</span>
          <OpenSelect
            className="settings-select harness-assign-select"
            ariaLabel={t('Default preset')}
            value={assignment.presetId}
            disabled={busy}
            options={defaultOptions}
            onChange={onDefault}
          />
          {defaultWarning && <p className="harness-note harness-note--warn harness-assign-warn">{defaultWarning}</p>}
        </div>
        {roles.map((role) => {
          const chosen = assignment.overrides[role.id];
          const inherited =
            defaultPreset && usable(defaultPreset) && presetAppliesToRole(defaultPreset, role.id, false)
              ? defaultPreset.label
              : mixdogLabel;
          const options = [
            { value: INHERIT, label: t('Inherit default ({{preset}})', { preset: inherited }) },
            { value: MIXDOG_PRESET, label: mixdogLabel },
            ...presets
              .filter(
                (entry) => entry.id !== MIXDOG_PRESET && usable(entry) && presetAppliesToRole(entry, role.id, true)
              )
              .map((entry) => ({ value: entry.id, label: entry.label })),
          ];
          const shown = !chosen || options.some((option) => option.value === chosen);
          if (!shown) {
            options.push({ value: chosen, label: t('{{preset}} (does not apply)', { preset: labelOf(chosen) }) });
          }
          const warning = shown ? '' : assignmentWarning(byId.get(chosen), chosen, 'role');
          return (
            <div key={role.id} className="harness-assign-row">
              <span className="harness-assign-role">
                <span>{role.label}</span>
                {role.label.toLowerCase() !== role.id && <code>{role.id}</code>}
                {!role.listed && <span className="harness-tag">{t('Not in the current roster')}</span>}
              </span>
              <OpenSelect
                className="settings-select harness-assign-select"
                ariaLabel={t('Preset for {{role}}', { role: role.label })}
                value={chosen ?? INHERIT}
                disabled={busy}
                options={options}
                onChange={(value) => onRole(role.id, value === INHERIT ? INHERITED : value)}
              />
              {warning && <p className="harness-note harness-note--warn harness-assign-warn">{warning}</p>}
            </div>
          );
        })}
      </div>
      <p className="harness-note">
        {t('A preset steers only the roles and models it lists; elsewhere Mixdog default runs.')}
      </p>
      <div className="instruction-foot harness-assign-foot">
        <ActionButton disabled={busy || !Object.keys(assignment.overrides).length} onClick={onClearRoles}>
          {t('Clear role overrides')}
        </ActionButton>
        <div className="instruction-foot-actions">
          <ActionButton disabled={busy || !dirty} onClick={onRevert}>
            {t('Revert')}
          </ActionButton>
          <ActionButton primary disabled={busy || !dirty || waiting} onClick={onSave}>
            {t('Save assignment')}
          </ActionButton>
        </div>
      </div>
    </section>
  );
});

export function HarnessPanel(context: PanelContext) {
  const { api, data, pending, run, confirm, notice } = context;
  const shown = context.active !== false;
  // A failed refresh answers an error in place of the list: the last list read stays, and the editor with it.
  const lastFiles = useRef<unknown>(undefined);
  if (Array.isArray(data.instructionFiles)) lastFiles.current = data.instructionFiles;
  const files = lastFiles.current ?? data.instructionFiles;
  const listing = useMemo(() => parseHarnessListing(files), [files]);
  const loaded = sectionLoaded(data, 'instructionFiles');
  const loadError = sectionError(data, 'instructionFiles');
  const busy = Boolean(pending);

  // The active item a write just answered with, until the listing current when it answered is replaced by a re-read: a
  // revision is content-derived, so a later listing can return to `from` and still be newer. `saved` holds a further
  // activation until then; a conflict answer only supplies the latest revision for the retry.
  const [activeSeen, setActiveSeen] = useState<{
    from: string;
    source: unknown;
    value: HarnessActive;
    saved: boolean;
  }>();
  const listedActive = listing.active?.revision ?? '';
  const listingNow = useRef({ from: listedActive, source: files });
  listingNow.current = { from: listedActive, source: files };
  const seenCurrent = Boolean(
    activeSeen && activeSeen.from === listedActive && activeSeen.source === files
  );
  const active = seenCurrent ? activeSeen?.value : listing.active;
  useEffect(() => {
    if (activeSeen && !seenCurrent) setActiveSeen(undefined);
  }, [activeSeen, seenCurrent]);
  const isActive = (entry: HarnessPreset) => (active ? entry.id === active.presetId : entry.active);
  // A write answered but the listing has not caught up: a further write would name a revision it does not show yet.
  const savePending = Boolean(seenCurrent && activeSeen?.saved);

  // An older core answers without `roleOverrides`: one active preset, set by Activate.
  const savedOverrides = active?.roleOverrides;
  const supportsRoles = savedOverrides !== undefined;
  const saved = useMemo(() => savedAssignment(active), [active]);
  const [rawEdits, setEdits] = useState<AssignmentEdits>();
  const edits = useMemo(() => (rawEdits ? rebaseEdits(rawEdits, saved).edits : undefined), [rawEdits, saved]);
  useEffect(() => {
    if (rawEdits !== edits) setEdits(edits);
  }, [rawEdits, edits]);
  const assignment = useMemo(() => editedAssignment(saved, edits), [saved, edits]);
  const changeDefault = useCallback(
    (presetId: string) => setEdits((current) => settledEdits(editDefault(current, saved, presetId), saved)),
    [saved]
  );
  const changeRole = useCallback(
    (role: string, presetId: string) =>
      setEdits((current) => settledEdits(editRole(current, saved, role, presetId), saved)),
    [saved]
  );
  const clearRoles = useCallback(
    () =>
      setEdits((current) => {
        let next = current;
        for (const role of Object.keys(editedAssignment(saved, current).overrides)) {
          next = editRole(next, saved, role, INHERITED);
        }
        return settledEdits(next, saved);
      }),
    [saved]
  );
  const revertAssignment = useCallback(() => setEdits(undefined), []);

  const { values: references } = useSidebarReferences(api, AGENT_REFERENCE_KEYS, supportsRoles && shown, false);
  // The workflow's delegation roles, as the Workflows page lists them: no bots, no route-only shared services.
  const roster = useMemo(
    () =>
      agentRosterOf(references.agents).filter(
        (agent) => !agent.contact && !DEFAULT_AGENT_IDS.has(agent.id) && agent.id !== LEAD_ROLE
      ),
    [references.agents]
  );
  const roleLabel = useCallback(
    (role: string) => (role === LEAD_ROLE ? t('Lead') : (roster.find((agent) => agent.id === role)?.label ?? role)),
    [roster]
  );
  const roleRows = useMemo(() => {
    const rows: RoleRow[] = [
      { id: LEAD_ROLE, label: t('Lead'), listed: true },
      ...roster.map((agent) => ({ id: agent.id, label: agent.label, listed: true })),
    ];
    for (const id of new Set([...Object.keys(saved.overrides), ...Object.keys(assignment.overrides)])) {
      if (!rows.some((row) => row.id === id)) rows.push({ id, label: id, listed: false });
    }
    return rows;
  }, [roster, saved, assignment]);

  const drafts = keptDraftsOf(api);
  const [reopened] = useState(() => [...drafts.values()].at(-1)?.rule);
  const [chosenPreset, setChosenPreset] = useState(reopened?.presetId ?? '');
  const selected =
    listing.presets.find((entry) => entry.id === chosenPreset) ?? listing.presets.find(isActive) ?? listing.presets[0];
  const selectedId = selected?.id ?? '';
  const [detailAttempt, setDetailAttempt] = useState(0);
  const detailKey = selected
    ? [selected.id, selected.revision, selected.contentRevision, detailAttempt].join('\n')
    : '';

  const [detail, setDetail] = useState<HarnessPreset>();
  const [detailError, setDetailError] = useState<ReadError>();
  useEffect(() => {
    if (!detailKey) return undefined;
    const [id, , contentRevision] = detailKey.split('\n');
    let live = true;
    setDetailError(undefined);
    void run('getInstructionFile', ['harness', id], 'harness-read', false, true, 'throw').then(
      (value) => {
        if (!live || value === undefined) return;
        const next = parseHarnessPreset(value);
        if (next?.id === id && next.blocks) {
          setDetail({ ...next, contentRevision: next.contentRevision || contentRevision });
        } else {
          setDetailError({ id, error: t('The core did not list the blocks of this preset.') });
        }
      },
      (reason) => {
        if (live) setDetailError({ id, error: errorMessage(reason) });
      }
    );
    return () => {
      live = false;
    };
  }, [run, detailKey]);
  const activePresetId = active?.presetId;
  const preset = useMemo(
    () =>
      selected
        ? {
            ...(detail?.id === selected.id ? detail : selected),
            active: activePresetId === undefined ? selected.active : selected.id === activePresetId,
          }
        : undefined,
    [selected, detail, activePresetId]
  );
  const blocksKnown = Boolean(preset?.blocks);
  const blocks = preset?.blocks ?? NO_BLOCKS;
  const presetError = detailError?.id === selectedId ? detailError.error : '';

  const [blockId, setBlockId] = useState(reopened?.blockId ?? '');
  const block = blocks.find((entry) => entry.id === blockId) ?? blocks[0];
  const ruleId = preset && block ? ruleIdFor(preset.id, block.id) : '';
  const [rule, setRule] = useState<HarnessRule>();
  const [draft, setDraft] = useState('');
  const [base, setBase] = useState('');
  const [editorTab, setEditorTab] = useState<EditorTab>('draft');
  const editorTabsId = useId();
  const [compareBase, setCompareBase] = useState<'default' | 'saved'>('default');
  // After a block switch the rule's revision changes; Save and Reset wait until the new revision is read. `latest`
  // holds a body changed elsewhere under an unsaved draft, read under the preset content `readAt`: Save stays off
  // until the user reloads it.
  const [ruleRefresh, setRuleRefresh] = useState<{
    id: string;
    cause: RefreshCause;
    error?: string;
    latest?: HarnessRule;
    readAt?: string;
  }>();
  const presetOrigin = useMemo(() => originOf(selected), [selected]);
  const presetOriginRef = useRef(presetOrigin);
  presetOriginRef.current = presetOrigin;
  const contentRevision = preset?.contentRevision ?? '';
  const ruleStamp = `${contentRevision}\n${presetOrigin.presetRevision}`;
  const ruleStampRef = useRef(ruleStamp);
  ruleStampRef.current = ruleStamp;
  // The preset content and revision the loaded rule was last read under: a change made elsewhere reads it again. A read
  // is stamped when it is asked for, never when it answers, so a change landing meanwhile is read too.
  const ruleReadAt = useRef({ id: '', contentRevision: '' });
  const ruleOriginRef = useRef<{ id: string; origin: DraftOrigin } | undefined>(undefined);
  const adoptRule = useCallback(
    (
      next: HarnessRule | undefined,
      readAt: string = ruleStampRef.current,
      origin: DraftOrigin = presetOriginRef.current
    ) => {
      if (!next) return;
      refreshRequest.current += 1;
      ruleReadAt.current = { id: next.id, contentRevision: readAt };
      ruleOriginRef.current = { id: next.id, origin };
      setRule(next);
      setDraft(next.body);
      setBase(next.revision);
      setRuleRefresh((current) => (current?.id === next.id ? undefined : current));
    },
    []
  );
  // The draft kept for the rule comes back over it. A text saved elsewhere meanwhile waits behind the reload prompt, as
  // does the rule of another preset an import put under the same id.
  const reopenRule = useStableEvent((next: HarnessRule, readAt: string) => {
    const kept = drafts.get(next.id);
    if (!kept || storedAlike(kept.text, next.body)) {
      drafts.delete(next.id);
      adoptRule(next, readAt);
      return;
    }
    const moved = next.body !== kept.rule.body || !sameOrigin(presetOriginRef.current, kept.origin);
    adoptRule(moved ? kept.rule : next, readAt, moved ? kept.origin : presetOriginRef.current);
    setDraft(kept.text);
    if (moved) setRuleRefresh({ id: next.id, cause: 'change', latest: next, readAt });
  });
  const [ruleAttempt, setRuleAttempt] = useState(0);
  const [ruleError, setRuleError] = useState<ReadError>();
  const ruleRequest = ruleId ? `${ruleId}\n${ruleAttempt}` : '';
  useEffect(() => {
    refreshRequest.current += 1;
    setRuleRefresh(undefined);
    if (!ruleRequest) return undefined;
    const [id] = ruleRequest.split('\n');
    const readAt = ruleStampRef.current;
    let live = true;
    setRuleError(undefined);
    // Another block's rule is dropped, so choosing it again never shows its earlier text or discarded draft.
    setRule((current) => (current?.id === id ? current : undefined));
    void run('getInstructionFile', ['rule', id], 'harness-read', false, true, 'throw').then(
      (value) => {
        if (!live || value === undefined) return;
        const next = parseHarnessRule(value);
        if (next) reopenRule(next, readAt);
        else {
          setRuleError({ id, error: t('The core did not answer with this block.') });
          setBodies((previous) => {
            const [, blockPart] = id.split(/\/(.+)/);
            if (!blockPart || !(blockPart in previous.values)) return previous;
            const values = { ...previous.values };
            delete values[blockPart];
            return { key: previous.key, values };
          });
        }
      },
      (reason) => {
        if (!live) return;
        setRuleError({ id, error: errorMessage(reason) });
        setBodies((previous) => {
          const [, blockPart] = id.split(/\/(.+)/);
          if (!blockPart || !(blockPart in previous.values)) return previous;
          const values = { ...previous.values };
          delete values[blockPart];
          return { key: previous.key, values };
        });
      }
    );
    return () => {
      live = false;
    };
  }, [run, ruleRequest, reopenRule]);
  const blockError = ruleError?.id === ruleId ? ruleError.error : '';
  // A block whose read failed has no rule in the editor: neither the editor nor the draft preview shows older text.
  const currentRule = rule?.id === ruleId && !blockError ? rule : undefined;
  const dirty = Boolean(currentRule && draft !== currentRule.body);
  const reloadPending = Boolean(currentRule && ruleRefresh?.id === currentRule.id && ruleRefresh.latest);
  useEffect(() => {
    if (!currentRule) return;
    if (!dirty) {
      drafts.delete(currentRule.id);
      return;
    }
    const held = drafts.get(currentRule.id);
    // Keep the draft's original preset identity while a reload prompt waits on it, so reopening keeps the guard.
    if (reloadPending && held) {
      drafts.set(currentRule.id, { ...held, text: draft });
      return;
    }
    const origin = ruleOriginRef.current?.id === currentRule.id ? ruleOriginRef.current.origin : presetOriginRef.current;
    drafts.set(currentRule.id, { rule: currentRule, text: draft, origin });
  }, [drafts, currentRule, dirty, draft, reloadPending]);
  const [, showDrafts] = useState(0);
  const dropDraft = (id: string) => {
    drafts.delete(id);
    showDrafts((count) => count + 1);
  };
  // Kept drafts whose preset or block is gone (archived or removed elsewhere): their text has no editor to return to.
  const strandedDrafts = [...drafts.values()].filter(
    ({ rule: { presetId, blockId: id } }) =>
      !listing.presets.some((entry) => entry.id === presetId) ||
      (preset?.id === presetId && blocksKnown && !blocks.some((entry) => entry.id === id))
  );
  // An unsaved draft keeps its preset in the editor when the default changes here or elsewhere.
  useEffect(() => {
    if (dirty && !chosenPreset && selectedId) setChosenPreset(selectedId);
  }, [dirty, chosenPreset, selectedId]);
  const ruleRef = useRef(rule);
  ruleRef.current = rule;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const refreshRequest = useRef(0);
  // A block switch rewrites its rule's revision without touching the body: take the new revision, keep an
  // unsaved draft. A body changed elsewhere under a draft keeps Save off until the user reloads the saved text.
  // Only the last refresh asked for lands, so an older answer never replaces a newer one.
  const refreshRuleKeepingDraft = useStableEvent(
    async (
      id: string,
      cause: RefreshCause,
      readAt: string = ruleStampRef.current,
      switchOrigin?: DraftOrigin
    ) => {
      const request = ++refreshRequest.current;
      setRuleRefresh({ id, cause });
      let value: unknown;
      try {
        value = await run('getInstructionFile', ['rule', id], 'harness-read', false, true, 'throw');
      } catch (reason) {
        if (request !== refreshRequest.current) return;
        setRuleRefresh((current) => (current?.id === id ? { id, cause, error: errorMessage(reason) } : current));
        return;
      }
      if (request !== refreshRequest.current) return;
      const next = parseHarnessRule(value);
      if (!next) {
        setRuleRefresh((current) =>
          current?.id === id ? { id, cause, error: t('The core did not answer with this block.') } : current
        );
        return;
      }
      const previous = ruleRef.current;
      const previousOrigin = ruleOriginRef.current?.id === id ? ruleOriginRef.current.origin : undefined;
      const nowOrigin = presetOriginRef.current;
      if (previous?.id === id) ruleReadAt.current = { id, contentRevision: readAt };
      const bodyMoved = previous?.id === id && next.body !== previous.body;
      const originMoved =
        !switchOrigin &&
        previousOrigin !== undefined &&
        Boolean(nowOrigin.presetRevision) &&
        !sameOrigin(nowOrigin, previousOrigin);
      const moved = bodyMoved || originMoved;
      const edited =
        previous?.id === id &&
        draftRef.current !== previous.body &&
        !(bodyMoved && storedAlike(draftRef.current, next.body));
      if (edited && moved) {
        setRuleRefresh((current) => (current?.id === id ? { id, cause, latest: next, readAt } : current));
        return;
      }
      setRuleRefresh((current) => (current?.id === id ? undefined : current));
      if (previous?.id !== id) return;
      ruleOriginRef.current = { id, origin: switchOrigin ?? nowOrigin };
      setRule(next);
      setBase(next.revision);
      if (!edited) setDraft(next.body);
    }
  );
  // The preset's content or revision changed after its rule was read (another window, device or a save of another block):
  // read the rule again, so a clean editor shows the latest text and a draft gets the reload prompt. Only a read under
  // way waits; a shown reload prompt or failure is read again, so it always offers the newest text.
  const ruleLoaded = Boolean(currentRule);
  const refreshInFlight = Boolean(ruleRefresh?.id === ruleId && !ruleRefresh.latest && !ruleRefresh.error);
  useEffect(() => {
    if (!ruleLoaded || refreshInFlight) return;
    const seen = ruleReadAt.current;
    if (seen.id !== ruleId || seen.contentRevision === ruleStamp) return;
    ruleReadAt.current = { id: ruleId, contentRevision: ruleStamp };
    void refreshRuleKeepingDraft(ruleId, 'change', ruleStamp);
  }, [ruleId, ruleStamp, ruleLoaded, refreshInFlight, refreshRuleKeepingDraft]);

  const liveAvailable = Boolean(api.invokeCapability) && !isRemoteHostRenderer() && !isSshConnectionWindow();
  const [leadSessions, setLeadSessions] = useState<SessionChoice[]>([]);
  const [loadedAgents, setLoadedAgents] = useState<SessionChoice[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [sessionInfo, setSessionInfo] = useState<SessionInfo>();
  // Read again each time the page is shown: Settings stays mounted while closed, and sessions come and go meanwhile.
  useEffect(() => {
    if (!shown) return undefined;
    let live = true;
    void api
      .listSessions?.()
      .then((list) => {
        if (live) setLeadSessions(conversations(list ?? []));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [api, shown]);
  // Agent sessions are offered only where their live request can be read: the local core, never a remote surface.
  useEffect(() => {
    if (!shown || !liveAvailable || !api.listAgentPool) return undefined;
    let live = true;
    api.listAgentPool().then(
      (rows) => {
        if (live) setLoadedAgents(agentSessions(rows ?? []));
      },
      () => {}
    );
    return () => {
      live = false;
    };
  }, [api, liveAvailable, shown]);
  const sessions = useMemo(() => [...leadSessions, ...loadedAgents], [leadSessions, loadedAgents]);
  useEffect(() => {
    setSessionId((current) => (sessions.some((entry) => entry.id === current) ? current : (sessions[0]?.id ?? '')));
  }, [sessions]);
  useEffect(() => {
    setSessionInfo(undefined);
    if (!sessionId || !api.invokeCapability) return undefined;
    let live = true;
    api.invokeCapability({ capability: 'getOutputStyle', args: [], sessionId }).then(
      (result) => {
        if (live) setSessionInfo({ style: result?.value, state: result?.snapshot });
      },
      () => {
        if (live) setSessionInfo({});
      }
    );
    return () => {
      live = false;
    };
  }, [api, sessionId]);

  const [previewTab, setPreviewTab] = useState<PreviewTab>(liveAvailable ? 'live' : 'draft');
  const previewTabsId = useId();
  const [live, setLive] = useState<LiveState>({ state: 'idle' });
  const liveRequest = useRef(0);
  const loadLive = useCallback(async () => {
    if (!liveAvailable || !sessionId || !api.invokeCapability) return;
    const request = ++liveRequest.current;
    setLive({ state: 'loading' });
    try {
      const result = await api.invokeCapability({ capability: 'toolsStatus', args: ['', true], sessionId });
      if (request !== liveRequest.current) return;
      const value = record(result?.value);
      setLive({
        state: 'ready',
        view: parseRequestSnapshot(value),
        pin: harnessPin(result?.snapshot, value.requestSnapshot, value),
      });
    } catch (reason) {
      if (request === liveRequest.current) setLive({ state: 'error', error: errorMessage(reason) });
    }
  }, [api, liveAvailable, sessionId]);
  useEffect(() => {
    if (shown && previewTab === 'live') void loadLive();
  }, [shown, previewTab, loadLive]);
  const refreshLive = useCallback(() => void loadLive(), [loadLive]);
  const chooseSession = useCallback((id: string) => {
    setLive({ state: 'idle' });
    setSessionId(id);
  }, []);

  // A body that could not be read is `null`: left out of the preview and named, never shown as empty text.
  const [bodies, setBodies] = useState<{ key: string; values: Record<string, string | null> }>({
    key: '',
    values: {},
  });
  const bodiesKey = preset ? `${preset.id}\0${preset.contentRevision}` : '';
  const loadedBodies = bodies.key === bodiesKey ? bodies.values : NO_BODIES;
  // The edited block is owned by the editor (shows its draft or its read error), and disabled blocks are omitted.
  const failedBlockId = blockError && block ? block.id : undefined;
  const editorOwnsBlock = block?.id;
  const missingBodies =
    previewTab === 'draft'
      ? blocks.filter((entry) => !entry.disabled && entry.id !== editorOwnsBlock && !(entry.id in loadedBodies))
      : [];
  const missingKey = missingBodies.map((entry) => entry.id).join('\n');
  useEffect(() => {
    if (!missingKey || !bodiesKey) return undefined;
    let live = true;
    const [presetId] = bodiesKey.split('\0');
    void Promise.all(
      missingKey.split('\n').map(async (id): Promise<[string, string | null] | undefined> => {
        try {
          const value = await run(
            'getInstructionFile',
            ['rule', ruleIdFor(presetId, id)],
            'harness-read',
            false,
            true,
            'throw'
          );
          if (value === undefined) return undefined;
          return [id, parseHarnessRule(value)?.body ?? null];
        } catch {
          return [id, null];
        }
      })
    ).then((entries) => {
      if (!live) return;
      const landed = entries.filter((entry): entry is [string, string | null] => Boolean(entry));
      setBodies((previous) => ({
        key: bodiesKey,
        values: { ...(previous.key === bodiesKey ? previous.values : {}), ...Object.fromEntries(landed) },
      }));
    });
    return () => {
      live = false;
    };
  }, [run, missingKey, bodiesKey]);
  const draftBlockId = currentRule ? block?.id : undefined;
  const unreadBodies = blocks.filter(
    (entry) =>
      !entry.disabled && entry.id !== draftBlockId && (entry.id === failedBlockId || loadedBodies[entry.id] === null)
  );
  const sections = useMemo(() => {
    if (previewTab !== 'draft') return [];
    const readBodies: Record<string, string> = {};
    for (const [id, body] of Object.entries(loadedBodies)) {
      if (id !== failedBlockId && typeof body === 'string') readBodies[id] = body;
    }
    if (draftBlockId) readBodies[draftBlockId] = draft;
    return draftSections(blocks, readBodies);
  }, [previewTab, loadedBodies, failedBlockId, draftBlockId, draft, blocks]);
  const compareLines = useMemo(
    () =>
      editorTab === 'compare' && currentRule
        ? lineDiff(compareBase === 'saved' ? currentRule.body : currentRule.defaultBody, draft)
        : NO_DIFF,
    [editorTab, compareBase, currentRule, draft]
  );
  const retryBodies = () => {
    if (failedBlockId) setRuleAttempt((attempt) => attempt + 1);
    setBodies((previous) => ({
      key: previous.key,
      values: Object.fromEntries(Object.entries(previous.values).filter(([, body]) => body !== null)),
    }));
  };

  const refused = (message: string) => {
    const text = refusalText(message, supportsRoles);
    if (text) notice(text, 'warn');
    return Boolean(text);
  };
  const write = <T,>(item: { group: 'harness' | 'rule'; id: string }, args: unknown[], onConflict?: () => void) =>
    guardedInstructionWrite<T>(context, item, 'saveInstructionFile', args, { onRefused: refused, onConflict });
  const adoptPreset = (value: unknown) => {
    const next = parseHarnessPreset(value);
    if (!next?.blocks) return undefined;
    setDetail(next);
    return next;
  };

  const guardDraft = (action: () => void) => {
    if (!dirty) {
      action();
      return;
    }
    confirm({
      title: t('Discard the unsaved draft?'),
      description: t('Your changes to {{block}} are not saved.', { block: currentRule?.blockId ?? '' }),
      confirmLabel: t('Discard'),
      danger: true,
      onConfirm: () => {
        if (currentRule) {
          dropDraft(currentRule.id);
          setDraft(currentRule.body);
        }
        action();
      },
    });
  };
  const selectPreset = (id: string) =>
    guardDraft(() => {
      setChosenPreset(id);
      setBlockId('');
    });

  const clone = () => {
    if (!preset) return;
    const source = preset;
    const discarded = dirty ? currentRule?.blockId : undefined;
    confirm({
      title: t('Clone preset'),
      description: discarded
        ? t(
            'Your changes to {{block}} are not saved. The copy is made from the saved text and the draft is discarded.',
            {
              block: discarded,
            }
          )
        : t('A copy of {{preset}} you can edit. It applies only after you activate it.', { preset: source.label }),
      confirmLabel: t('Clone'),
      danger: Boolean(discarded),
      input: { value: t('{{preset}} copy', { preset: source.label }), label: t('Preset name'), maxLength: 60 },
      onConfirm: async (value) => {
        const name = (value ?? '').trim();
        if (!name) return;
        const id = presetIdFor(
          name,
          [...listing.presets.map((entry) => entry.id), ...listing.archivedIds]
        );
        const result = await write<unknown>(
          { group: 'harness', id },
          [{ group: 'harness', id, cloneFrom: source.id, label: name }],
          () => notice(t('A preset with the id {{id}} already exists. Choose another name.', { id }), 'warn')
        );
        if (result.status !== 'saved' || result.value === undefined) return;
        if (currentRule) dropDraft(currentRule.id);
        setChosenPreset(id);
        setBlockId('');
        adoptPreset(result.value);
      },
    });
  };
  const rename = () => {
    if (!preset) return;
    const target = preset;
    confirm({
      title: t('Rename preset'),
      description: t('Only the shown name changes; conversations keep using this preset.'),
      confirmLabel: t('Rename'),
      input: { value: target.label, label: t('Preset name'), maxLength: 60 },
      onConfirm: async (value) => {
        const name = (value ?? '').trim();
        if (!name || name === target.label) return;
        const result = await write<unknown>(target, [
          { group: 'harness', id: target.id, preset: { label: name }, expectedRevision: target.revision },
        ]);
        const adopted = adoptPreset(writtenOrLatest(result));
        if (result.status === 'saved' && adopted) {
          const nextOrigin = originOf(adopted);
          for (const [keptId, held] of drafts) {
            if (held.rule.presetId === target.id && !(ruleRefresh?.id === keptId && ruleRefresh.latest)) {
              drafts.set(keptId, { ...held, origin: nextOrigin });
            }
          }
          if (ruleOriginRef.current?.id.startsWith(`${target.id}/`)) {
            if (!(ruleRefresh?.id === ruleOriginRef.current.id && ruleRefresh.latest)) {
              ruleOriginRef.current = { id: ruleOriginRef.current.id, origin: nextOrigin };
            }
          }
        }
      },
    });
  };
  const archivePreset = () => {
    if (!preset) return;
    const target = preset;
    const discarded = dirty ? currentRule?.blockId : undefined;
    confirm({
      title: t('Archive {{name}}', { name: target.label }),
      description: discarded
        ? t(
            'Your changes to {{block}} are not saved and will be discarded. {{preset}} and its saved blocks move to the harness archive; they are not deleted. Conversations that use it keep its rules.',
            { block: discarded, preset: target.label }
          )
        : t(
            '{{preset}} and its edited blocks move to the harness archive; they are not deleted. Conversations that use it keep its rules.',
            {
              preset: target.label,
            }
          ),
      confirmLabel: t('Archive'),
      danger: true,
      onConfirm: async () => {
        const result = await guardedInstructionWrite<unknown>(
          context,
          target,
          'resetInstructionFile',
          ['harness', target.id, target.revision],
          { onRefused: refused }
        );
        if (result.status === 'conflict') adoptPreset(result.latest);
        if (result.status !== 'saved') return;
        if (currentRule) dropDraft(currentRule.id);
        setChosenPreset((current) => (current === target.id ? '' : current));
        setBlockId('');
      },
    });
  };
  const activate = async () => {
    if (!preset) return;
    const result = await write<unknown>({ group: 'harness', id: 'active' }, [
      { group: 'harness', id: 'active', presetId: preset.id, expectedRevision: active?.revision ?? '' },
    ]);
    const next = parseHarnessActive(writtenOrLatest(result));
    const { from, source } = listingNow.current;
    if (next) setActiveSeen({ from, source, value: next, saved: result.status === 'saved' });
  };
  const saveAssignment = useStableEvent(async () => {
    if (!edits) return;
    // A new default would carry the editor to it: an implicitly shown preset stays put.
    if (!chosenPreset && selectedId) setChosenPreset(selectedId);
    const result = await write<unknown>(
      { group: 'harness', id: 'active' },
      [
        {
          group: 'harness',
          id: 'active',
          presetId: assignment.presetId,
          roleOverrides: prunedRoleOverrides(assignment.overrides),
          expectedRevision: active?.revision ?? '',
        },
      ],
      () => {}
    );
    const next = parseHarnessActive(writtenOrLatest(result));
    const { from, source } = listingNow.current;
    if (next) setActiveSeen({ from, source, value: next, saved: result.status === 'saved' });
    if (result.status === 'saved') {
      setEdits(undefined);
      return;
    }
    if (result.status !== 'conflict') return;
    const { edits: rebased, clashes } = next
      ? rebaseEdits(edits, savedAssignment(next))
      : { edits, clashes: { presetId: false, roles: [] } };
    setEdits(rebased);
    const fields = [...(clashes.presetId ? [t('Default preset')] : []), ...clashes.roles.map(roleLabel)];
    notice(
      fields.length
        ? t(
            'The role assignment was changed elsewhere, also for {{fields}}; those now show the latest. Your other changes are kept: save again to apply them.',
            { fields: fields.join(', ') }
          )
        : t(
            'The role assignment was changed elsewhere. Your changes are kept on top of the latest: save again to apply them.'
          ),
      'warn'
    );
  });
  const toggleBlock = async (enabled: boolean) => {
    if (!preset || !block || ruleRefresh?.id === ruleId) return;
    const toggled = ruleId;
    const disabled = enabled
      ? preset.disabled.filter((id) => id !== block.id)
      : [...new Set([...preset.disabled, block.id])];
    const result = await write<unknown>(preset, [
      { group: 'harness', id: preset.id, preset: { rules: { disabled } }, expectedRevision: preset.revision },
    ]);
    const adopted = adoptPreset(writtenOrLatest(result));
    // The rule is read after the write answered, so it reflects at least the content that answer names.
    if (result.status !== 'refused' && ruleRef.current?.id === toggled) {
      const switchOrigin = result.status === 'saved' && adopted ? originOf(adopted) : undefined;
      await refreshRuleKeepingDraft(toggled, 'switch', undefined, switchOrigin);
    }
  };
  // A write refused as stale keeps the draft: the latest text waits behind the reload prompt, Save off until then.
  const holdDraftOnConflict = (id: string, latest: unknown) => {
    const next = parseHarnessRule(latest);
    if (next?.id === id) {
      refreshRequest.current += 1;
      setRuleRefresh({ id, cause: 'change', latest: next, readAt: ruleStampRef.current });
    } else void refreshRuleKeepingDraft(id, 'change');
  };
  const saveRule = async () => {
    if (!currentRule) return;
    const { id } = currentRule;
    const sent = draft;
    const result = await write<unknown>(
      currentRule,
      [{ group: 'rule', id, body: sent, expectedRevision: base }],
      () => {}
    );
    if (result.status === 'saved') {
      if (drafts.get(id)?.text === sent) drafts.delete(id);
      adoptRule(parseHarnessRule(result.value));
    } else if (result.status === 'conflict') holdDraftOnConflict(id, result.latest);
  };
  const resetRule = () => {
    if (!currentRule) return;
    const target = currentRule;
    // A block the preset adds itself has no built-in text to return to: resetting archives it.
    const userOnly = target.userOverride && !target.defaultBody;
    confirm({
      title: t('Reset to default?'),
      description: userOnly
        ? t('{{item}} has no built-in text; it moves to the harness archive and is removed from this preset.', {
            item: target.blockId,
          })
        : t('{{item}} instructions return to the built-in text. Your edits are removed.', { item: target.blockId }),
      confirmLabel: t('Reset'),
      danger: true,
      onConfirm: async () => {
        const result = await guardedInstructionWrite<unknown>(
          context,
          target,
          'resetInstructionFile',
          ['rule', target.id, base],
          { onRefused: refused, onConflict: () => {} }
        );
        if (result.status === 'conflict') {
          holdDraftOnConflict(target.id, result.latest);
          return;
        }
        if (result.status !== 'saved') return;
        if (record(result.value).archived === true) {
          dropDraft(target.id);
          setRule(undefined);
          setBlockId('');
          setDetailAttempt((attempt) => attempt + 1);
          return;
        }
        drafts.delete(target.id);
        adoptRule(parseHarnessRule(result.value));
      },
    });
  };

  if (!loaded && !loadError && !listing.presets.length) return <p className="settings-loading">{t('Loading…')}</p>;
  if (!listing.presets.length) {
    return (
      <Group title={t('Freedog presets')} description={t('Which instruction blocks the Lead gets, saved as presets.')}>
        <ListEmpty
          text={
            loadError
              ? loadError
              : t(
                  'This Mixdog core does not report harness presets yet. Update the core to edit core instructions and presets here.'
                )
          }
        />
      </Group>
    );
  }

  const readOnly = Boolean(preset?.readOnly || currentRule?.readOnly);
  const check = currentRule
    ? checkRuleBody(currentRule.blockId, draft, currentRule.defaultBody, {
        leadIdentityProvided: presetCarriesLeadIdentity(blocks),
      })
    : undefined;
  const blocked = Boolean(check?.errors.length);
  const refreshing = ruleRefresh?.id === ruleId ? ruleRefresh : undefined;
  const stale = Boolean(refreshing);
  const loadingBodies = previewTab === 'draft' && missingBodies.length > 0;

  const assignedRoles =
    supportsRoles && preset
      ? roleRows.filter((row) => savedOverrides?.[row.id] === preset.id).map((row) => row.label)
      : [];
  // The core refuses to archive a shipped preset, the default one, or one a role override names.
  const archivable = Boolean(
    preset && !preset.readOnly && !preset.active && !Object.values(savedOverrides ?? {}).includes(preset.id)
  );

  return (
    <div className="harness-panel">
      {supportsRoles && (
        <RoleAssignment
          presets={listing.presets}
          roles={roleRows}
          assignment={assignment}
          dirty={Boolean(edits)}
          busy={busy}
          waiting={savePending}
          onDefault={changeDefault}
          onRole={changeRole}
          onClearRoles={clearRoles}
          onRevert={revertAssignment}
          onSave={saveAssignment}
        />
      )}
      <div className="harness-topbar">
        <h4 className="harness-subtitle">{t('Preset editor')}</h4>
        <div className="harness-topbar-row">
          <OpenSelect
            className="settings-select harness-preset-select"
            ariaLabel={t('Preset')}
            value={preset?.id ?? ''}
            disabled={busy}
            options={listing.presets.map((entry) => ({
              value: entry.id,
              label: !isActive(entry)
                ? entry.label
                : supportsRoles
                  ? t('{{preset}} (default)', { preset: entry.label })
                  : t('{{preset}} (in use)', { preset: entry.label }),
            }))}
            onChange={selectPreset}
          />
          <div className="harness-actions">
            <ActionButton disabled={busy || !preset} onClick={clone}>
              {t('Clone')}
            </ActionButton>
            <ActionButton disabled={busy || !preset || preset.readOnly} onClick={rename}>
              {t('Rename')}
            </ActionButton>
            <ActionButton danger disabled={busy || !archivable} onClick={archivePreset}>
              {t('Archive')}
            </ActionButton>
            {!supportsRoles && (
              <ActionButton
                primary
                disabled={busy || !preset || preset.active || preset.problem === 'missing' || savePending}
                onClick={() => void activate()}
              >
                {preset?.active ? t('In use') : t('Activate')}
              </ActionButton>
            )}
          </div>
        </div>
        <p className="harness-badge">
          {supportsRoles
            ? t(
                'Role assignment applies from new conversations and newly started agents · edits to a preset also reach open conversations after a pause or at the next compaction'
              )
            : t(
                'Switching presets applies from new conversations · edits to the same preset also reach open conversations after a pause or at the next compaction'
              )}
        </p>
        {assignedRoles.length > 0 && (
          <p className="harness-note">{t('Assigned to {{roles}}', { roles: assignedRoles.join(', ') })}</p>
        )}
        {preset?.readOnly && (
          <p className="harness-note">{t('Shipped presets are read-only. Clone one to edit it.')}</p>
        )}
        {loadError && <p className="harness-note harness-note--warn">{loadError}</p>}
        {preset?.problem && (
          <div className="harness-note harness-note--warn">
            <p>
              {preset.problem === 'missing'
                ? t('This preset is missing from the installed app; it cannot be activated.')
                : t('This preset could not be used as saved: {{problem}}', { problem: preset.problem })}
            </p>
            {preset.diagnostics.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        )}
        {preset && preset.unknownDisabled.length > 0 && (
          <p className="harness-note">
            {t('Switched-off rules this app no longer has: {{names}}. The preset works without them.', {
              names: preset.unknownDisabled.join(', '),
            })}
          </p>
        )}
        {active?.problem && (
          <p className="harness-note harness-note--warn">
            {t('The active preset setting could not be read: {{problem}}', { problem: active.problem })}
          </p>
        )}
        {preset && preset.inertKeys.length > 0 && (
          <p className="harness-note">
            {t('Only instruction blocks take effect for now; {{keys}} are kept but not applied yet.', {
              keys: preset.inertKeys.join(', '),
            })}
          </p>
        )}
      </div>

      <ContextCard
        sessions={sessions}
        sessionId={sessionId}
        info={sessionInfo}
        roleLabel={roleLabel}
        onChoose={chooseSession}
      />

      {strandedDrafts.map(({ rule: { id, blockId: name }, text, origin: { label: from } }) => (
        <div key={id} className="harness-pane harness-stranded-draft">
          <p className="harness-note harness-note--warn">
            {t(
              'You have an unsaved draft of {{block}} in {{preset}}, which is no longer there. Copy the text if you need it.',
              { block: name, preset: from }
            )}
          </p>
          <pre className="harness-pre">{text}</pre>
          <ActionButton danger onClick={() => dropDraft(id)}>
            {t('Discard')}
          </ActionButton>
        </div>
      ))}

      <div className="harness-main">
        <section className="harness-pane harness-pane--tree" aria-label={t('Instruction blocks')}>
          <h4 className="harness-subtitle">
            {t('Instruction blocks')} <span>{blocks.length}</span>
          </h4>
          {presetError && (
            <ReadFailure
              text={t('Could not read this preset: {{error}}', { error: presetError })}
              onRetry={() => setDetailAttempt((attempt) => attempt + 1)}
            />
          )}
          {blocks.length ? (
            <BlockTree blocks={blocks} selected={block?.id ?? ''} onSelect={(id) => guardDraft(() => setBlockId(id))} />
          ) : blocksKnown ? (
            <p className="harness-note">{t('This preset has no blocks.')}</p>
          ) : (
            !presetError && <p className="harness-note">{t('Loading…')}</p>
          )}
        </section>

        <section className="harness-pane harness-pane--editor">
          {block && blockError ? (
            <ReadFailure
              text={t('Could not read this block: {{error}}', { error: blockError })}
              onRetry={() => setRuleAttempt((attempt) => attempt + 1)}
            />
          ) : !block || !currentRule ? (
            <p className="harness-note">{block || !blocksKnown ? t('Loading…') : t('Choose a block.')}</p>
          ) : (
            <>
              <div className="harness-editor-head">
                <code className="harness-block-path">{currentRule.path || currentRule.blockId}</code>
                {!block.locked && (
                  <span className="harness-toggle">
                    <span>{t('Block on')}</span>
                    <CompactSwitch
                      label={t('Block on')}
                      checked={!block.disabled}
                      disabled={busy || readOnly || stale}
                      optimistic={false}
                      onChange={(value) => void toggleBlock(value)}
                    />
                  </span>
                )}
                {block.locked && <span className="harness-tag">{t('Always on')}</span>}
              </div>
              <div className="harness-editor-meta">
                {currentRule.modified && (
                  <span className="settings-status settings-status--warning">{t('Modified')}</span>
                )}
                {currentRule.problem && (
                  <span className="settings-status settings-status--warning">{t('File ignored')}</span>
                )}
                {block.tools.length > 0 && <span>{t('Tools: {{names}}', { names: block.tools.join(', ') })}</span>}
                <span>{formatBytes(block.bytes)}</span>
              </div>
              <Tabs<EditorTab>
                idBase={editorTabsId}
                label={t('Block text')}
                value={editorTab}
                onChange={setEditorTab}
                tabs={[
                  { id: 'default', text: t('Default') },
                  { id: 'saved', text: t('Saved') },
                  { id: 'draft', text: dirty ? `${t('Draft')} ●` : t('Draft') },
                  { id: 'compare', text: t('Compare') },
                ]}
              />
              <div className="harness-tab-panel" {...tabPanel(editorTabsId, editorTab)}>
                {editorTab === 'default' && <pre className="harness-pre">{currentRule.defaultBody}</pre>}
                {editorTab === 'saved' && <pre className="harness-pre">{currentRule.body}</pre>}
                {editorTab === 'draft' && (
                  <div className="workflows-md-field instruction-editor harness-draft">
                    <textarea
                      name="harness-block-text"
                      aria-label={`${currentRule.blockId} · ${t('Draft')}`}
                      value={draft}
                      spellCheck={false}
                      readOnly={readOnly}
                      disabled={busy}
                      onChange={(event) => setDraft(event.currentTarget.value)}
                    />
                  </div>
                )}
                {editorTab === 'compare' && (
                  <>
                    <div className="harness-compare-head">
                      <OpenSelect
                        className="settings-select harness-compare-select"
                        ariaLabel={t('Compare the draft with')}
                        value={compareBase}
                        options={[
                          { value: 'default', label: t('Default → Draft') },
                          { value: 'saved', label: t('Saved → Draft') },
                        ]}
                        onChange={(value) => setCompareBase(value === 'saved' ? 'saved' : 'default')}
                      />
                    </div>
                    <DiffView lines={compareLines} />
                  </>
                )}
              </div>
              {check?.errors.map((problem) => (
                <p key={problemText(problem)} className="harness-note harness-note--error" role="alert">
                  {problemText(problem)}
                </p>
              ))}
              {check && check.missingTools.length > 0 && (
                <p className="harness-note harness-note--warn">
                  {t('The draft drops the default tool markers for {{names}}.', {
                    names: check.missingTools.join(', '),
                  })}
                </p>
              )}
              {refreshing &&
                (refreshing.latest ? (
                  <ReadFailure
                    text={t(
                      'This block was changed elsewhere while you had a draft. Save stays off: copy your draft if you need it, then reload the saved text.'
                    )}
                    label={t('Reload saved text')}
                    onRetry={() => adoptRule(refreshing.latest, refreshing.readAt)}
                  />
                ) : refreshing.error ? (
                  <ReadFailure
                    text={
                      refreshing.cause === 'switch'
                        ? t('Could not refresh this block after the switch; your draft is kept: {{error}}', {
                            error: refreshing.error,
                          })
                        : t('Could not read this block again; your draft is kept: {{error}}', {
                            error: refreshing.error,
                          })
                    }
                    onRetry={() => void refreshRuleKeepingDraft(refreshing.id, refreshing.cause)}
                  />
                ) : (
                  <p className="harness-note">
                    {refreshing.cause === 'switch' ? t('Refreshing this block after the switch…') : t('Refreshing…')}
                  </p>
                ))}
              <div className="instruction-foot harness-editor-foot">
                <ActionButton disabled={busy || readOnly || stale || !currentRule.userOverride} onClick={resetRule}>
                  {t('Reset to default')}
                </ActionButton>
                <div className="instruction-foot-actions">
                  <ActionButton disabled={busy || !dirty} onClick={() => setDraft(currentRule.body)}>
                    {t('Revert draft')}
                  </ActionButton>
                  {!readOnly && (
                    <ActionButton primary disabled={busy || !dirty || blocked || stale} onClick={() => void saveRule()}>
                      {t('Save')}
                    </ActionButton>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      <section className="harness-pane harness-preview" aria-label={t('Request preview')}>
        <Tabs<PreviewTab>
          idBase={previewTabsId}
          label={t('Request preview')}
          value={previewTab}
          onChange={setPreviewTab}
          tabs={[
            { id: 'live', text: t('Actual request'), disabled: !liveAvailable },
            { id: 'draft', text: t('Draft preview') },
          ]}
        />
        <div className="harness-tab-panel" {...tabPanel(previewTabsId, previewTab)}>
          {previewTab === 'live' ? (
            <LivePreview
              available={liveAvailable}
              sessionId={sessionId}
              live={live}
              presets={listing.presets}
              archivedIds={listing.archivedIds}
              selected={preset}
              onRefresh={refreshLive}
            />
          ) : (
            <div className="harness-draft-preview">
              <div className="harness-strip harness-strip--draft">
                <span>{t('Unsaved draft · enabled blocks joined, before tool-marker filtering')}</span>
              </div>
              {!liveAvailable && (
                <p className="harness-note">
                  {t('The live request is read from the core on this PC only. Open Settings on the PC to see it.')}
                </p>
              )}
              {unreadBodies.length > 0 && (
                <ReadFailure
                  text={t('Could not read {{blocks}}; they are left out of this preview.', {
                    blocks: unreadBodies.map((entry) => entry.id).join(', '),
                  })}
                  onRetry={retryBodies}
                />
              )}
              {loadingBodies ? (
                <p className="harness-note">{t('Loading…')}</p>
              ) : (
                sections.map((section) => (
                  <div key={section.dir} className="harness-draft-section">
                    <h4 className="harness-subtitle">
                      {section.dir}/ <span>{section.blockIds.length}</span>
                    </h4>
                    <pre className="harness-pre">{section.text}</pre>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
