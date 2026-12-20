import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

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
import { ActionButton, Group, ListEmpty } from './capability-controls';
import { sectionError, sectionLoaded, type PanelContext } from './capability-data';
import {
  type Assignment,
  type AssignmentEdits,
  editDefault,
  editedAssignment,
  editRole,
  type HarnessActive,
  type HarnessPin,
  type HarnessPreset,
  harnessPin,
  INHERITED,
  LEAD_ROLE,
  MIXDOG_PRESET,
  parseHarnessActive,
  parseHarnessListing,
  parseRequestSnapshot,
  presetAppliesToRole,
  prunedRoleOverrides,
  rebaseEdits,
  type RequestSnapshotView,
  revisionDrift,
  savedAssignment,
  settledEdits,
} from './harness-contract';
import { guardedInstructionWrite, writtenOrLatest } from './instruction-editor';
import './harness-panel.css';

// Settings › Harness configuration › Freedog presets: which preset each role runs on, and the request a conversation
// sends next. The instructions themselves are edited on the Harness configuration pages beside it.

type LiveState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; view?: RequestSnapshotView; pin: HarnessPin }
  | { state: 'error'; error: string };

const SESSION_LIMIT = 40;
const AGENT_REFERENCE_KEYS = ['agents'] as const;
const INHERIT = '__inherit__';

const shortRevision = (revision?: string) => (revision ? revision.slice(0, 8) : '—');

function refusalText(message: string): string | null {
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

const LivePreview = memo(function LivePreview({
  available,
  sessionId,
  live,
  presets,
  onRefresh,
}: {
  available: boolean;
  sessionId: string;
  live: LiveState;
  presets: readonly HarnessPreset[];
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
        {drift === 'current' && <p>{t('Up to date with this preset.')}</p>}
        {drift === 'behind' && (
          <p>
            {t(
              'This conversation still uses an earlier version of the preset; edits reach it at the next compaction or in a new session.'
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
  const { api, data, pending, notice } = context;
  const shown = context.active !== false;
  const listing = useMemo(() => parseHarnessListing(data.instructionFiles), [data.instructionFiles]);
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
  const listingNow = useRef({ from: listedActive, source: data.instructionFiles as unknown });
  listingNow.current = { from: listedActive, source: data.instructionFiles };
  const seenCurrent = Boolean(
    activeSeen && activeSeen.from === listedActive && activeSeen.source === data.instructionFiles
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

  // Without role overrides the preset is switched whole: the one chosen here, else the one in use.
  const [chosenPreset, setChosenPreset] = useState('');
  const selected = supportsRoles
    ? listing.presets.find((entry) => entry.id === assignment.presetId)
    : (listing.presets.find((entry) => entry.id === chosenPreset) ??
      listing.presets.find(isActive) ??
      listing.presets[0]);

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
    if (shown) void loadLive();
  }, [shown, loadLive]);
  const refreshLive = useCallback(() => void loadLive(), [loadLive]);
  const chooseSession = useCallback((id: string) => {
    setLive({ state: 'idle' });
    setSessionId(id);
  }, []);

  const write = <T,>(args: unknown[], onConflict?: () => void) =>
    guardedInstructionWrite<T>(context, { group: 'harness', id: 'active' }, 'saveInstructionFile', args, {
      onRefused: (message) => {
        const text = refusalText(message);
        if (text) notice(text, 'warn');
        return Boolean(text);
      },
      onConflict,
    });

  const activate = async () => {
    if (!selected) return;
    const result = await write<unknown>([
      { group: 'harness', id: 'active', presetId: selected.id, expectedRevision: active?.revision ?? '' },
    ]);
    const next = parseHarnessActive(writtenOrLatest(result));
    const { from, source } = listingNow.current;
    if (next) setActiveSeen({ from, source, value: next, saved: result.status === 'saved' });
  };
  const saveAssignment = useStableEvent(async () => {
    if (!edits) return;
    const result = await write<unknown>(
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

  if (!loaded && !loadError) return <p className="settings-loading">{t('Loading…')}</p>;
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

  const selectedActive = selected ? isActive(selected) : false;
  return (
    <div className="harness-panel">
      <p className="harness-note">
        {t(
          'Freedog presets choose which preset each role runs on and show the request a conversation sends next. Edit the instructions themselves on the other Harness configuration pages.'
        )}
      </p>
      {supportsRoles ? (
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
      ) : (
        <div className="harness-topbar">
          <div className="harness-topbar-row">
            <OpenSelect
              className="settings-select harness-preset-select"
              ariaLabel={t('Preset')}
              value={selected?.id ?? ''}
              disabled={busy}
              options={listing.presets.map((entry) => ({
                value: entry.id,
                label: isActive(entry) ? t('{{preset}} (in use)', { preset: entry.label }) : entry.label,
              }))}
              onChange={setChosenPreset}
            />
            <div className="harness-actions">
              <ActionButton
                primary
                disabled={busy || !selected || selectedActive || selected.problem === 'missing' || savePending}
                onClick={() => void activate()}
              >
                {selectedActive ? t('In use') : t('Activate')}
              </ActionButton>
            </div>
          </div>
          <p className="harness-badge">
            {t(
              'Switching presets applies from new conversations · edits to the same preset apply at the next compaction or new session'
            )}
          </p>
        </div>
      )}
      {selected?.problem && (
        <div className="harness-note harness-note--warn">
          <p>
            {selected.problem === 'missing'
              ? t('This preset is missing from the installed app; it cannot be activated.')
              : t('This preset could not be used as saved: {{problem}}', { problem: selected.problem })}
          </p>
          {selected.diagnostics.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      {active?.problem && (
        <p className="harness-note harness-note--warn">
          {t('The active preset setting could not be read: {{problem}}', { problem: active.problem })}
        </p>
      )}

      <ContextCard
        sessions={sessions}
        sessionId={sessionId}
        info={sessionInfo}
        roleLabel={roleLabel}
        onChoose={chooseSession}
      />

      <section className="harness-pane harness-preview" aria-label={t('Actual request')}>
        <h4 className="harness-subtitle">{t('Actual request')}</h4>
        <LivePreview
          available={liveAvailable}
          sessionId={sessionId}
          live={live}
          presets={listing.presets}
          onRefresh={refreshLive}
        />
      </section>
    </div>
  );
}
