import { Lock } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { DesktopSessionSummary, SessionSnapshot } from '../../shared/contract';
import { isSshConnectionWindow } from '../desktop-connection';
import { errorMessage } from '../editor-pane-session-errors';
import { t } from '../i18n';
import { OpenSelect } from '../OpenSelect';
import { record } from '../record-utils';
import { isRemoteHostRenderer } from '../remote-ui-projection';
import { ActionButton, CompactSwitch, Group, ListEmpty } from './capability-controls';
import { count, sectionError, sectionLoaded, type PanelContext } from './capability-data';
import {
  checkRuleBody,
  type DiffLine,
  draftSections,
  type HarnessActive,
  type HarnessBlock,
  type HarnessPin,
  type HarnessPreset,
  type HarnessRule,
  harnessPin,
  LEAD_IDENTITY,
  lineDiff,
  parseHarnessActive,
  parseHarnessListing,
  parseHarnessPreset,
  parseHarnessRule,
  parseRequestSnapshot,
  presetIdFor,
  type RequestSnapshotView,
  type RuleProblem,
  revisionDrift,
  ruleIdFor,
} from './harness-contract';
import { guardedInstructionWrite, writtenOrLatest } from './instruction-editor';
import './harness-panel.css';

type EditorTab = 'default' | 'saved' | 'draft' | 'compare';
type PreviewTab = 'live' | 'draft';
type LiveState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; view?: RequestSnapshotView; pin: HarnessPin }
  | { state: 'error'; error: string };
type ReadError = { id: string; error: string };

const LEAD_ROLE = 'lead';
const MIXDOG_PRESET = 'mixdog';
const SESSION_LIMIT = 40;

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

function refusalText(message: string): string | null {
  if (/HARNESS_PRESET_READONLY/.test(message)) return t('Shipped presets are read-only. Clone one to edit it.');
  if (/HARNESS_PRESET_ACTIVE/.test(message))
    return t('The preset in use cannot be removed. Activate another one first.');
  if (/HARNESS_INVARIANT/.test(message)) {
    return t('The core refused this change: {{reason}}', {
      reason: message.replace(/^[\s\S]*?HARNESS_INVARIANT:?\s*/, '') || message,
    });
  }
  return null;
}

/** Lead conversations, newest first: the ones a preset can apply to. */
function conversations(sessions: readonly DesktopSessionSummary[]): DesktopSessionSummary[] {
  return sessions
    .filter(
      (session) =>
        !session.archived && !session.agentSession && !session.agentHome && !session.agentRoom && !session.sessionMode
    )
    .sort((left, right) => (right.activityAt ?? right.updatedAt) - (left.activityAt ?? left.updatedAt))
    .slice(0, SESSION_LIMIT);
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

function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: ReadonlyArray<{ id: T; text: string; disabled?: boolean }>;
  value: T;
  onChange(value: T): void;
}) {
  return (
    <div className="harness-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === value}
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

interface SessionInfo {
  style?: unknown;
  state?: SessionSnapshot;
}

function ContextCard({
  sessions,
  sessionId,
  info,
  onChoose,
}: {
  sessions: readonly DesktopSessionSummary[];
  sessionId: string;
  info?: SessionInfo;
  onChoose(id: string): void;
}) {
  const session = sessions.find((entry) => entry.id === sessionId);
  const state = record(info?.state);
  const style = record(info?.style);
  const workflow = record(state.workflow);
  const pin = harnessPin(state);
  const fields: ReadonlyArray<readonly [string, string]> = [
    [t('Workflow'), String(workflow.name || workflow.id || '—')],
    [t('Role'), LEAD_ROLE],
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
            options={sessions.map((entry) => ({ value: entry.id, label: entry.title || entry.id }))}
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
}

function ReadFailure({ text, onRetry, label }: { text: string; onRetry(): void; label?: string }) {
  return (
    <div className="harness-live-error">
      <p className="harness-note harness-note--warn">{text}</p>
      <ActionButton onClick={onRetry}>{label ?? t('Retry')}</ActionButton>
    </div>
  );
}

function LivePreview({
  available,
  sessionId,
  live,
  presets,
  selected,
  onRefresh,
}: {
  available: boolean;
  sessionId: string;
  live: LiveState;
  presets: readonly HarnessPreset[];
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
}

export function HarnessPanel(context: PanelContext) {
  const { api, data, pending, run, confirm, notice } = context;
  const listing = useMemo(() => parseHarnessListing(data.instructionFiles), [data.instructionFiles]);
  const loaded = sectionLoaded(data, 'instructionFiles');
  const loadError = sectionError(data, 'instructionFiles');
  const busy = Boolean(pending);

  // The active item a write just answered with, until the listing current when it answered is replaced by a re-read: a
  // revision is content-derived, so a later listing can return to `from` and still be newer. `saved` holds a further
  // activation until then; a conflict answer only supplies the latest revision for the retry.
  const [activeSeen, setActiveSeen] = useState<{ from: string; source: unknown; value: HarnessActive; saved: boolean }>();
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

  const [chosenPreset, setChosenPreset] = useState('');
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
  const preset = selected
    ? { ...(detail?.id === selectedId ? detail : selected), active: isActive(selected) }
    : undefined;
  const blocksKnown = Boolean(preset?.blocks);
  const blocks = preset?.blocks ?? [];
  const presetError = detailError?.id === selectedId ? detailError.error : '';

  const [blockId, setBlockId] = useState('');
  const block = blocks.find((entry) => entry.id === blockId) ?? blocks[0];
  const ruleId = preset && block ? ruleIdFor(preset.id, block.id) : '';
  const [rule, setRule] = useState<HarnessRule>();
  const [draft, setDraft] = useState('');
  const [base, setBase] = useState('');
  const [editorTab, setEditorTab] = useState<EditorTab>('draft');
  const [compareBase, setCompareBase] = useState<'default' | 'saved'>('default');
  // After a block switch the rule's revision changes; Save and Reset wait until the new revision is read. `latest`
  // holds a body changed elsewhere under an unsaved draft: Save stays off until the user reloads it.
  const [ruleRefresh, setRuleRefresh] = useState<{ id: string; error?: string; latest?: HarnessRule }>();
  const adoptRule = useCallback((next: HarnessRule | undefined) => {
    if (!next) return;
    setRule(next);
    setDraft(next.body);
    setBase(next.revision);
    setRuleRefresh((current) => (current?.id === next.id ? undefined : current));
  }, []);
  const [ruleAttempt, setRuleAttempt] = useState(0);
  const [ruleError, setRuleError] = useState<ReadError>();
  const ruleRequest = ruleId ? `${ruleId}\n${ruleAttempt}` : '';
  useEffect(() => {
    if (!ruleRequest) return undefined;
    const [id] = ruleRequest.split('\n');
    let live = true;
    setRuleError(undefined);
    void run('getInstructionFile', ['rule', id], 'harness-read', false, true, 'throw').then(
      (value) => {
        if (!live || value === undefined) return;
        const next = parseHarnessRule(value);
        if (next) adoptRule(next);
        else setRuleError({ id, error: t('The core did not answer with this block.') });
      },
      (reason) => {
        if (live) setRuleError({ id, error: errorMessage(reason) });
      }
    );
    return () => {
      live = false;
    };
  }, [run, ruleRequest, adoptRule]);
  const currentRule = rule?.id === ruleId ? rule : undefined;
  const blockError = ruleError?.id === ruleId ? ruleError.error : '';
  const dirty = Boolean(currentRule && draft !== currentRule.body);
  const ruleRef = useRef(rule);
  ruleRef.current = rule;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // A block switch rewrites its rule's revision without touching the body: take the new revision, keep an
  // unsaved draft. A body changed elsewhere under a draft keeps Save off until the user reloads the saved text.
  const refreshRuleKeepingDraft = async (id: string) => {
    setRuleRefresh({ id });
    let value: unknown;
    try {
      value = await run('getInstructionFile', ['rule', id], 'harness-read', false, true, 'throw');
    } catch (reason) {
      setRuleRefresh((current) => (current?.id === id ? { id, error: errorMessage(reason) } : current));
      return;
    }
    const next = parseHarnessRule(value);
    if (!next) {
      setRuleRefresh((current) =>
        current?.id === id ? { id, error: t('The core did not answer with this block.') } : current
      );
      return;
    }
    const previous = ruleRef.current;
    const edited = previous?.id === id && draftRef.current !== previous.body;
    if (edited && next.body !== previous.body) {
      setRuleRefresh((current) => (current?.id === id ? { id, latest: next } : current));
      return;
    }
    setRuleRefresh((current) => (current?.id === id ? undefined : current));
    if (previous?.id !== id) return;
    setRule(next);
    setBase(next.revision);
    if (!edited) setDraft(next.body);
  };

  const [sessions, setSessions] = useState<DesktopSessionSummary[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [sessionInfo, setSessionInfo] = useState<SessionInfo>();
  useEffect(() => {
    let live = true;
    void api
      .listSessions?.()
      .then((list) => {
        if (!live) return;
        const open = conversations(list ?? []);
        setSessions(open);
        setSessionId((current) => (open.some((entry) => entry.id === current) ? current : (open[0]?.id ?? '')));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [api]);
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

  const liveAvailable = Boolean(api.invokeCapability) && !isRemoteHostRenderer() && !isSshConnectionWindow();
  const [previewTab, setPreviewTab] = useState<PreviewTab>(liveAvailable ? 'live' : 'draft');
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
    if (previewTab === 'live') void loadLive();
  }, [previewTab, loadLive]);

  // A body that could not be read is `null`: left out of the preview and named, never shown as empty text.
  const [bodies, setBodies] = useState<{ key: string; values: Record<string, string | null> }>({
    key: '',
    values: {},
  });
  const bodiesKey = preset ? `${preset.id}\0${preset.contentRevision}` : '';
  const loadedBodies = bodies.key === bodiesKey ? bodies.values : {};
  const missingBodies = previewTab === 'draft' ? blocks.filter((entry) => !(entry.id in loadedBodies)) : [];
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
  const unreadBodies = blocks.filter((entry) => loadedBodies[entry.id] === null);
  const readBodies: Record<string, string> = {};
  for (const [id, body] of Object.entries(loadedBodies)) if (typeof body === 'string') readBodies[id] = body;
  if (currentRule && block) readBodies[block.id] = draft;
  const retryBodies = () =>
    setBodies((previous) => ({
      key: previous.key,
      values: Object.fromEntries(Object.entries(previous.values).filter(([, body]) => body !== null)),
    }));

  const write = <T,>(item: { group: 'harness' | 'rule'; id: string }, args: unknown[], onConflict?: () => void) =>
    guardedInstructionWrite<T>(context, item, 'saveInstructionFile', args, {
      onRefused: (message) => {
        const text = refusalText(message);
        if (text) notice(text, 'warn');
        return Boolean(text);
      },
      onConflict,
    });
  const adoptPreset = (value: unknown) => {
    const next = parseHarnessPreset(value);
    if (next?.blocks) setDetail(next);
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
      onConfirm: action,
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
          listing.presets.map((entry) => entry.id)
        );
        const result = await write<unknown>(
          { group: 'harness', id },
          [{ group: 'harness', id, cloneFrom: source.id, label: name }],
          () => notice(t('A preset with the id {{id}} already exists. Choose another name.', { id }), 'warn')
        );
        if (result.status !== 'saved' || result.value === undefined) return;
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
        adoptPreset(
          writtenOrLatest(
            await write<unknown>(target, [
              { group: 'harness', id: target.id, preset: { label: name }, expectedRevision: target.revision },
            ])
          )
        );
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
  const toggleBlock = async (enabled: boolean) => {
    if (!preset || !block) return;
    const toggled = ruleId;
    const disabled = enabled
      ? preset.disabled.filter((id) => id !== block.id)
      : [...new Set([...preset.disabled, block.id])];
    const result = await write<unknown>(preset, [
      { group: 'harness', id: preset.id, preset: { rules: { disabled } }, expectedRevision: preset.revision },
    ]);
    adoptPreset(writtenOrLatest(result));
    if (result.status !== 'refused') await refreshRuleKeepingDraft(toggled);
  };
  const saveRule = async () => {
    if (!currentRule) return;
    adoptRule(
      parseHarnessRule(
        writtenOrLatest(
          await write<unknown>(currentRule, [
            { group: 'rule', id: currentRule.id, body: draft, expectedRevision: base },
          ])
        )
      )
    );
  };
  const resetRule = () => {
    if (!currentRule) return;
    confirm({
      title: t('Reset to default?'),
      description: t('{{item}} instructions return to the built-in text. Your edits are removed.', {
        item: currentRule.blockId,
      }),
      confirmLabel: t('Reset'),
      danger: true,
      onConfirm: async () =>
        adoptRule(
          parseHarnessRule(
            writtenOrLatest(
              await guardedInstructionWrite<unknown>(context, currentRule, 'resetInstructionFile', [
                'rule',
                currentRule.id,
                base,
              ])
            )
          )
        ),
    });
  };

  if (!loaded && !loadError) return <p className="settings-loading">{t('Loading…')}</p>;
  if (!listing.presets.length) {
    return (
      <Group
        title={t('Core instructions & harness presets')}
        description={t('Which instruction blocks the Lead gets, saved as presets.')}
      >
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
  const check = currentRule ? checkRuleBody(currentRule.blockId, draft, currentRule.defaultBody) : undefined;
  const blocked = Boolean(check?.errors.length);
  const refreshing = ruleRefresh?.id === ruleId ? ruleRefresh : undefined;
  const stale = Boolean(refreshing);
  const sections = draftSections(blocks, readBodies);
  const loadingBodies = previewTab === 'draft' && missingBodies.length > 0;

  return (
    <div className="harness-panel">
      <div className="harness-topbar">
        <div className="harness-topbar-row">
          <OpenSelect
            className="settings-select harness-preset-select"
            ariaLabel={t('Preset')}
            value={preset?.id ?? ''}
            disabled={busy}
            options={listing.presets.map((entry) => ({
              value: entry.id,
              label: isActive(entry) ? t('{{preset}} (in use)', { preset: entry.label }) : entry.label,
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
            <ActionButton
              primary
              disabled={busy || !preset || preset.active || preset.problem === 'missing' || Boolean(activeSeen?.saved)}
              onClick={() => void activate()}
            >
              {preset?.active ? t('In use') : t('Activate')}
            </ActionButton>
          </div>
        </div>
        <p className="harness-badge">
          {t(
            'Switching presets applies from new conversations · edits to the same preset apply at the next compaction or new session'
          )}
        </p>
        {preset?.readOnly && (
          <p className="harness-note">{t('Shipped presets are read-only. Clone one to edit it.')}</p>
        )}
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
        onChoose={(id) => {
          setLive({ state: 'idle' });
          setSessionId(id);
        }}
      />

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
          {!block || !currentRule ? (
            block && blockError ? (
              <ReadFailure
                text={t('Could not read this block: {{error}}', { error: blockError })}
                onRetry={() => setRuleAttempt((attempt) => attempt + 1)}
              />
            ) : (
              <p className="harness-note">{block || !blocksKnown ? t('Loading…') : t('Choose a block.')}</p>
            )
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
                      disabled={busy || readOnly}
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
                  <DiffView
                    lines={lineDiff(compareBase === 'saved' ? currentRule.body : currentRule.defaultBody, draft)}
                  />
                </>
              )}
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
                    onRetry={() => adoptRule(refreshing.latest)}
                  />
                ) : refreshing.error ? (
                  <ReadFailure
                    text={t('Could not refresh this block after the switch; your draft is kept: {{error}}', {
                      error: refreshing.error,
                    })}
                    onRetry={() => void refreshRuleKeepingDraft(refreshing.id)}
                  />
                ) : (
                  <p className="harness-note">{t('Refreshing this block after the switch…')}</p>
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
          label={t('Request preview')}
          value={previewTab}
          onChange={setPreviewTab}
          tabs={[
            { id: 'live', text: t('Actual request'), disabled: !liveAvailable },
            { id: 'draft', text: t('Draft preview') },
          ]}
        />
        {previewTab === 'live' ? (
          <LivePreview
            available={liveAvailable}
            sessionId={sessionId}
            live={live}
            presets={listing.presets}
            selected={preset}
            onRefresh={() => void loadLive()}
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
      </section>
    </div>
  );
}
