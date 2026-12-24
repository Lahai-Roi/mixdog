import { memo, useId } from 'react';
import type { DesktopAgentActivityState } from '../shared/agent-activity';
import type { DesktopAgentPoolRow } from '../shared/contract';
import { AgentRowElapsed, AgentRowFrame } from './agent-activity-groups';
import { agentRoleLabel, poolSessionId } from './agent-activity-model';
import { agentElapsedText, agentFinishedAtMs, agentStateWord } from './agent-row-meta';
import { rememberedRoute, useAgentRouteText } from './agent-row-parts';
import { AgentTodoRing, type StepGlyph, agentTodoFigure, agentTodoLabel } from './AgentTodoMark';
import { formatCompactTokens, tokensReadoutItem } from './composer-usage-readout';
import { t } from './i18n';
import { pinnedAccountProblemText, usePinnedAccount } from './route-account';
import { nextOutputAge, sessionOutputAge } from './session-rail-outputs';
import { formatCompactElapsed, formatElapsed } from './text-format';
import { timeMs } from './transcript-primitives';
import { plainFloorNote } from './usage-stats-model';
import { useClockForNext } from './use-clock';

/** An agent's own name under its kind's group: its tag, or its kind when the tag says no more (the Lead). */
function agentOwnName(agent: DesktopAgentPoolRow, lead: boolean): string {
  const role = agentRoleLabel(agent.agent || agent.tag);
  const tag = String(agent.tag || '').trim();
  return !lead && tag && tag.toLowerCase() !== role.toLowerCase() ? tag : role;
}

function stepGlyph(state: DesktopAgentActivityState, finished: boolean): StepGlyph {
  if (state === 'cancelled') return 'dropped';
  if (state === 'failed') return 'failed';
  return finished ? 'complete' : 'active';
}

const LAST_TURN_START_CAP = 256;
const lastTurnStarts = new Map<string, number>();

function turnStartKey(ownerSessionId: string, agent: DesktopAgentPoolRow): string {
  const id = String(agent.sessionId || agent.tag || '').trim();
  return id ? `${ownerSessionId}\u0000${id}` : '';
}

function rememberTurnStart(ownerSessionId: string, agent: DesktopAgentPoolRow): void {
  const start = timeMs(agent.turnStartedAt);
  const key = turnStartKey(ownerSessionId, agent);
  if (!start || !key) return;
  if (lastTurnStarts.has(key)) lastTurnStarts.delete(key);
  lastTurnStarts.set(key, start);
  if (lastTurnStarts.size > LAST_TURN_START_CAP) {
    const oldest = lastTurnStarts.keys().next().value;
    if (oldest !== undefined) lastTurnStarts.delete(oldest);
  }
}

/** How long a finished agent ran, from its turn's start: 0 when the pool says it does not know that start. A row of an
 *  older core, which says neither, goes by the start remembered while it was active, else by `startedAt`. */
function workedMs(ownerSessionId: string, agent: DesktopAgentPoolRow, end: number): number {
  const told = [timeMs(agent.turnStartedAt), timeMs(agent.lastTurnStartedAt)].find((start) => start && end >= start);
  if (told) return end - told;
  if (agent.lastTurnStartedAt !== undefined) return 0;
  const remembered = lastTurnStarts.get(turnStartKey(ownerSessionId, agent)) ?? 0;
  const start = remembered && end >= remembered ? remembered : timeMs(agent.startedAt);
  return start && end > start ? end - start : 0;
}

function AgentFinishedAge({ end, state }: { end: number; state: DesktopAgentActivityState }) {
  const now = useClockForNext(true, (clock) => nextOutputAge(end, clock));
  return (
    <time className="agent-activity-elapsed" dateTime={new Date(end).toISOString()} data-state={state} data-clock="">
      {sessionOutputAge(end, now)}
    </time>
  );
}

/** One agent in an agents list (the island's Agents tab, the session panel's
 *  Agents section), built as a to-do row: one line under its kind's group
 *  (level 2 of the tree, whatever its depth in the pool), its step ring where
 *  a to-do's state circle stands, its own name, then a single right-aligned
 *  trailing cluster of model, steps and elapsed while active or model, worked
 *  time and relative finish age once finished.
 *  An agent at work is marked data-working; its name stays a row name. Its
 *  tooltip and description say the rest: the route, the step in hand, a
 *  finished agent's worked time and the ledger total. A pool update gives every
 *  row a new node but keeps an unchanged agent's own object, so the row takes
 *  that and renders only when its agent changes. */
export const AgentIslandRow = memo(function AgentIslandRow({
  agent,
  depth,
  parentSessionId,
  state,
  finished,
  tokens,
  tokensFloor,
  posInSet,
  setSize,
  ownerSessionId,
  onOpenSession,
}: {
  agent: DesktopAgentPoolRow;
  /** Its generation in the pool, and the session it was spawned from. */
  depth: number;
  parentSessionId: string;
  /** The lifecycle state the island resolved (it merges worker and job entries). */
  state: DesktopAgentActivityState;
  /** Idle, done, failed or cancelled. */
  finished: boolean;
  /** The row's ledger total; undefined while the ledger has no figure for it. */
  tokens: number | undefined;
  /** `tokens` counts only the calls whose usage was reported. */
  tokensFloor: boolean;
  posInSet: number;
  setSize: number;
  ownerSessionId: string;
  onOpenSession?(sessionId: string, title: string, ownerSessionId: string): void;
}) {
  const statusId = useId();
  const detailId = useId();
  if (!finished) rememberTurnStart(ownerSessionId, agent);
  const end = finished ? agentFinishedAtMs(agent) : 0;
  const worked = end ? workedMs(ownerSessionId, agent, end) : 0;
  const routeAgent = finished ? rememberedRoute(ownerSessionId, agent) : agent;
  const { model, text: routeText } = useAgentRouteText(routeAgent);
  const outcome = finished && end ? agentStateWord(state) : '';
  const pin = usePinnedAccount(
    String(routeAgent.provider || ''),
    String(routeAgent.model || ''),
    String(routeAgent.account || '')
  );
  const problem = pin?.problem ? pinnedAccountProblemText(pin.problem) : '';
  const working = state === 'running' || state === 'waiting';
  const showModel = Boolean(model) && (finished || working);
  const routeDetail = pin && routeText ? `${routeText} · ${pin.label}` : routeText;
  const routeExtra =
    showModel && routeText.startsWith(model)
      ? [routeText.slice(model.length).trim(), pin ? pin.label : ''].filter(Boolean).join(' · ')
      : routeDetail;
  const commonDetail = [
    problem,
    agent.todo?.current ? agentTodoLabel(agent.todo) : '',
    worked ? t('Worked {{time}}', { time: formatElapsed(worked) }) : '',
    outcome,
    agentRowTokensText(tokens, tokensFloor),
  ].filter(Boolean);
  const detail = [routeDetail, ...commonDetail].filter(Boolean).join('\n');
  const describedDetail = [routeExtra, ...commonDetail].filter(Boolean).join('\n');
  const workedText = finished && worked > 0 ? formatCompactElapsed(worked) : '';
  const sep = (
    <span className="agent-row-meta-sep" aria-hidden="true">
      ·
    </span>
  );
  return (
    <AgentRowFrame
      agent={agent}
      depth={depth}
      level={2}
      parentSessionId={parentSessionId}
      posInSet={posInSet}
      setSize={setSize}
      ownerSessionId={ownerSessionId}
      describedBy={describedDetail ? `${statusId} ${detailId}` : statusId}
      title={detail}
      working={working}
      onOpenSession={onOpenSession}
    >
      {/* The ring in the column of a to-do's state circle, with or without a step list. */}
      <span className="agent-row-ring" aria-hidden="true">
        <AgentTodoRing todo={agent.todo} glyph={stepGlyph(state, finished)} size={12} />
      </span>
      <span className="schedules-row-copy agent-pool-heading">
        <b className="agent-pool-name">{agentOwnName(agent, poolSessionId(agent) === ownerSessionId)}</b>
        {problem && <i className="route-account-dot" role="img" aria-label={problem} />}
      </span>
      <span
        className="agent-activity-status"
        id={statusId}
        data-finished={finished || undefined}
        data-has-model={showModel ? 'true' : undefined}
      >
        {showModel && <span className="agent-row-model">{model}</span>}
        {!finished && agent.todo && (
          <>
            {showModel && sep}
            <span
              className="agent-row-steps"
              data-active="true"
              role="img"
              aria-label={agentTodoLabel(agent.todo)}
              title={agentTodoLabel(agent.todo)}
            >
              {agentTodoFigure(agent.todo)}
            </span>
          </>
        )}
        {workedText && (
          <>
            {showModel && sep}
            <span className="agent-row-worked">{workedText}</span>
          </>
        )}
        {(showModel || (!finished && agent.todo) || workedText) &&
          (end > 0 || agentElapsedText(state, agent, 0) !== '') &&
          sep}
        {end ? (
          <AgentFinishedAge end={end} state={state} />
        ) : (
          <AgentRowElapsed state={state} agent={agent} format={formatCompactElapsed} />
        )}
      </span>
      {describedDetail && (
        <span id={detailId} hidden>
          {describedDetail}
        </span>
      )}
    </AgentRowFrame>
  );
});

/** An agent row's ledger total in words ("1.6k tokens"), a floor's note on a line of its own; empty while the
 *  ledger has no figure for it. */
function agentRowTokensText(tokens: number | undefined, floor: boolean): string {
  if (tokens === undefined) return '';
  const { word } = tokensReadoutItem(formatCompactTokens(tokens));
  return floor ? `${word}\n${plainFloorNote()}` : word;
}
