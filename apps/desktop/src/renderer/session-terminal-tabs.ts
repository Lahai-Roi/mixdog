// The tabs of a session's terminal. The core's `terminalTabs` section is the list every device works on: a terminal it lists is a tab
// here, in the folder it was started in, and one it no longer lists is closed. What a device keeps for itself is the order of use: the
// selected tab, names, and tabs whose shell has not started since the core did.
import { compareTerminals, type TerminalId, terminalOf } from '../shared/terminal-protocol';
import { type SectionStore, windowSectionStore } from './section-store-model';

export interface SessionTerminalTab {
  id: string;
  n: number;
  /** Shell profile id the tab's PTY spawns with; '' is the OS default. */
  shell: string;
  /** Execution root the tab's PTY was opened in. A tab never changes root: a
   *  workspace move opens a new tab instead of reusing this PTY. Absent only
   *  until the tab is first bound. */
  cwd?: string;
  /** The user's name for the tab; it replaces the shell name. */
  name?: string;
  /** Names the tab to the core from its opening here until the first answer, so that it gets a terminal of its own and never one another
   *  device opened under the same number. */
  opener?: string;
  /** The run of the core that last listed the tab's terminal. */
  core?: string;
  /** Which terminal of its id the tab was given: the one the core lists, or while a pane shows the tab the one that pane was answered,
   *  whatever is started under the id since. Not restored. */
  terminal?: TerminalId;
}

interface SessionTerminalTabsState {
  tabs: readonly SessionTerminalTab[];
  activeId: string;
  nextN: number;
}

const STORAGE_KEY = 'mixdog.desktop-terminal-tabs.v1';

/** The terminal a conversation session owns in its side dock (its first tab). */
export const sessionTerminalId = (sessionId: string): string => `session-terminal:${sessionId}`;

const sessionTerminalTabId = (sessionId: string, n: number): string =>
  n === 1 ? sessionTerminalId(sessionId) : `${sessionTerminalId(sessionId)}:${n}`;

const states = new Map<string, SessionTerminalTabsState>();
const listeners = new Set<() => void>();
const pendingInput = new Map<string, string[]>();
/** The core refuses a tab number of more digits. */
const LAST_TAB_NUMBER = 999;

/** A tab whose terminal is ended before the core answered it, or whose answer came after its close. */
interface UnansweredTerminal {
  opener: string;
  answered?: string;
}
/** The tabs closed before their first answer, by tab id, until `takeUnansweredTerminal`. */
const closedUnanswered = new Map<string, UnansweredTerminal>();
/** Terminals closed here that the core may still list, by tab id. */
const closedTerminals = new Map<string, TerminalId | undefined>();
/** The ids whose terminal a pane shows, parked ones included. */
const panes = new Map<string, number>();
/** Sessions whose terminal is on screen. */
const shownSessions = new Map<string, number>();

export function queueTerminalInput(id: string, input: string): void {
  const pending = pendingInput.get(id);
  if (pending) pending.push(input);
  else pendingInput.set(id, [input]);
}

export function takePendingTerminalInput(id: string): string[] {
  const pending = pendingInput.get(id);
  pendingInput.delete(id);
  return pending ?? [];
}

const newOpener = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The number of one more tab: `nextN`, or once those have run out one that is free again. */
function freeNumber(nextN: number, taken: readonly { n: number }[]): number {
  let n = nextN;
  if (n > LAST_TAB_NUMBER) for (n = 2; taken.some((tab) => tab.n === n); ) n += 1;
  return n;
}

/** `tab` under the number `n`, with the input that waits for it. */
function renumbered(sessionId: string, tab: SessionTerminalTab, n: number): SessionTerminalTab {
  const id = sessionTerminalTabId(sessionId, n);
  if (id !== tab.id) for (const input of takePendingTerminalInput(tab.id)) queueTerminalInput(id, input);
  return { ...tab, id, n };
}

function readStored(): Record<string, unknown> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
    return stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function persist(sessionId: string, state: SessionTerminalTabsState | null): void {
  try {
    const stored = readStored();
    if (state) stored[sessionId] = state;
    else delete stored[sessionId];
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // The in-memory tabs still apply for this renderer session.
  }
}

function initialState(sessionId: string): SessionTerminalTabsState {
  const id = sessionTerminalTabId(sessionId, 1);
  return { tabs: [{ id, n: 1, shell: '' }], activeId: id, nextN: 2 };
}

function parseState(sessionId: string, raw: unknown): SessionTerminalTabsState | null {
  const value = raw as Partial<SessionTerminalTabsState> | null;
  if (!value || !Array.isArray(value.tabs)) return null;
  const tabs: SessionTerminalTab[] = [];
  for (const item of value.tabs as Partial<SessionTerminalTab>[]) {
    const n = item?.n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || tabs.some((tab) => tab.n === n)) return null;
    tabs.push({
      id: sessionTerminalTabId(sessionId, n),
      n,
      shell: typeof item.shell === 'string' ? item.shell : '',
      ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
      ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
      ...(typeof item.opener === 'string' && item.opener ? { opener: item.opener } : {}),
      ...(typeof item.core === 'string' && item.core ? { core: item.core } : {}),
    });
  }
  const activeId = tabs.some((tab) => tab.id === value.activeId) ? (value.activeId as string) : (tabs[0]?.id ?? '');
  const nextN = Math.max(
    2,
    Number.isInteger(value.nextN) ? (value.nextN as number) : 0,
    ...tabs.map((tab) => tab.n + 1)
  );
  return { tabs, activeId, nextN };
}

const sameRoot = (a: string, b: string) => {
  const root = (path: string) =>
    path
      .replace(/[\\/]+/g, '/')
      .replace(/\/$/, '')
      .toLowerCase();
  return root(a) === root(b);
};

interface ListedTerminal {
  id: string;
  n: number;
  shell: string;
  cwd: string;
  core: string;
  running: boolean;
  /** Which terminal of the id it is; a restarted one is another. None from a core that predates terminal names. */
  terminal?: TerminalId;
}

let followedStore: SectionStore | undefined;
/** The run of the core whose list was read last; a list with no terminals names none. */
let listedCore = '';

const listedRows = (): Record<string, unknown>[] | undefined => {
  const value = windowSectionStore()?.get('terminalTabs')?.value;
  // A core that has listed nothing since it started publishes no list: nothing is known to be closed.
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : undefined;
};

/** The session's terminals the core lists; undefined while it has published no list. */
function listedTerminals(sessionId: string): ListedTerminal[] | undefined {
  const base = sessionTerminalId(sessionId);
  return listedRows()?.flatMap((row) => {
    const id = String(row.id);
    const n = id === base ? 1 : Number(id.startsWith(`${base}:`) ? id.slice(base.length + 1) : 0);
    // `tab: false` is a size claim on an id without a terminal.
    if (row.tab === false || !Number.isInteger(n) || n < 1 || id !== sessionTerminalTabId(sessionId, n)) return [];
    const terminal = terminalOf(row.terminal);
    return [
      {
        id,
        n,
        shell: typeof row.shell === 'string' ? row.shell : '',
        cwd: typeof row.cwd === 'string' ? row.cwd : '',
        core: terminal?.core ?? '',
        running: row.running !== false,
        ...(terminal ? { terminal } : {}),
      },
    ];
  });
}

const sameTerminal = (a: TerminalId | undefined, b: TerminalId | undefined): boolean =>
  a && b ? compareTerminals(a, b) === 0 : a === b;

/** Another terminal than `tab`'s pane shows runs under its id, started since on another device. A list older than the one given says
 *  nothing. */
const replaced = (tab: SessionTerminalTab, row: ListedTerminal | undefined): boolean =>
  panes.has(tab.id) &&
  !tab.opener &&
  row?.running === true &&
  tab.terminal !== undefined &&
  row.terminal !== undefined &&
  (compareTerminals(row.terminal, tab.terminal) ?? 1) > 0;

/** `state` with the core's list taken in. */
function withListedTerminals(sessionId: string, state: SessionTerminalTabsState): SessionTerminalTabsState {
  const listed = listedTerminals(sessionId);
  if (!listed) return state;
  let { activeId } = state;
  let nextN = Math.max(state.nextN, ...listed.map((row) => row.n + 1));
  const tabs: SessionTerminalTab[] = [];
  for (const tab of state.tabs) {
    const row = listed.find((candidate) => candidate.id === tab.id);
    // The run its number is from; a tab opened just now has no terminal in any yet.
    const core = tab.core ?? (tab.opener ? row?.core : '');
    if (tab.cwd && row?.cwd && core !== row.core && !sameRoot(tab.cwd, row.cwd)) {
      // Remembered from an earlier run of the core, with a folder of its own: the number is another terminal's now.
      const n = freeNumber(nextN, [...state.tabs, ...listed, ...tabs]);
      const moved = { ...renumbered(sessionId, tab, n), opener: tab.opener ?? newOpener() };
      nextN = Math.max(nextN, n + 1);
      if (activeId === tab.id) activeId = moved.id;
      tabs.push(moved);
    } else if (tab.opener) {
      // Its number is only asked for: a terminal listed under it may be another device's.
      tabs.push(tab);
    } else if (!row) {
      const closedElsewhere = tab.core !== undefined && tab.core === listedCore;
      const onScreen = tab.id === state.activeId && shownSessions.has(sessionId);
      // The tab every session starts with stands for the listed ones, unless it was used.
      const unused = listed.length > 0 && !tab.cwd && !tab.core && !tab.name && !pendingInput.has(tab.id);
      if ((closedElsewhere && !onScreen) || unused) continue;
      tabs.push(tab);
    } else {
      const { core: _core, terminal: given, ...rest } = tab;
      const terminal = (panes.has(tab.id) && given) || row.terminal;
      const next = {
        ...rest,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.core ? { core: row.core } : {}),
        ...(terminal ? { terminal } : {}),
      };
      const same = next.cwd === tab.cwd && next.core === tab.core && sameTerminal(terminal, given);
      tabs.push(same ? tab : next);
    }
  }
  for (const row of listed) {
    const closed = closedTerminals.has(row.id) && sameTerminal(closedTerminals.get(row.id), row.terminal);
    if (closed || tabs.some((tab) => tab.n === row.n)) continue;
    tabs.push({
      id: row.id,
      n: row.n,
      shell: row.shell,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(row.core ? { core: row.core } : {}),
      ...(row.terminal ? { terminal: row.terminal } : {}),
    });
  }
  tabs.sort((a, b) => a.n - b.n);
  if (!tabs.some((tab) => tab.id === activeId)) {
    const at = state.tabs.findIndex((tab) => tab.id === state.activeId);
    activeId = tabs[Math.min(Math.max(at, 0), tabs.length - 1)]?.id ?? '';
  }
  const same =
    activeId === state.activeId &&
    nextN === state.nextN &&
    tabs.length === state.tabs.length &&
    tabs.every((tab, index) => tab === state.tabs[index]);
  return same ? state : { tabs, activeId, nextN };
}

function takeInListed(sessionId: string): void {
  const state = states.get(sessionId);
  if (!state) return;
  const next = withListedTerminals(sessionId, state);
  if (next !== state) commit(sessionId, next);
  // The tab is as it was, but its pane has to hear of it.
  else if (state.tabs.some((tab) => terminalReplaced(tab.id))) notify();
}

/** Reads the core's list now and on every change of it. */
function followListedTerminals(): void {
  const store = windowSectionStore();
  if (!store || store === followedStore) return;
  followedStore = store;
  const read = () => {
    const rows = listedRows();
    const named = rows?.map((row) => (row.terminal as { core?: unknown } | undefined)?.core);
    listedCore = (named?.find((core) => typeof core === 'string') as string | undefined) ?? (rows ? listedCore : '');
  };
  store.subscribe('terminalTabs', () => {
    if (store !== followedStore) return;
    read();
    for (const sessionId of [...states.keys()]) takeInListed(sessionId);
  });
  read();
}

export function getSessionTerminalTabs(sessionId: string): SessionTerminalTabsState {
  let state = states.get(sessionId);
  if (!state) {
    followListedTerminals();
    const stored = parseState(sessionId, readStored()[sessionId]);
    state = withListedTerminals(sessionId, stored ?? initialState(sessionId));
    states.set(sessionId, state);
  }
  return state;
}

/** Held while the session's terminal is on screen: a terminal closed on another device keeps its selected tab here until then. */
export function holdShownSessionTerminal(sessionId: string): () => void {
  shownSessions.set(sessionId, (shownSessions.get(sessionId) ?? 0) + 1);
  return () => {
    const left = (shownSessions.get(sessionId) ?? 1) - 1;
    if (left > 0) shownSessions.set(sessionId, left);
    else {
      shownSessions.delete(sessionId);
      takeInListed(sessionId);
    }
  };
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function commit(sessionId: string, state: SessionTerminalTabsState): void {
  states.set(sessionId, state);
  persist(sessionId, state);
  notify();
}

export function subscribeSessionTerminalTabs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The tab that currently receives terminal command requests. */
export const activeSessionTerminalId = (sessionId: string): string => getSessionTerminalTabs(sessionId).activeId;

/** `id`'s open tab with what the core lists under the id. */
function tabWithListed(
  id: string
): { sessionId: string; tab: SessionTerminalTab; row: ListedTerminal | undefined } | undefined {
  for (const [sessionId, state] of states) {
    const tab = state.tabs.find((candidate) => candidate.id === id);
    if (tab) return { sessionId, tab, row: listedTerminals(sessionId)?.find((listed) => listed.id === id) };
  }
  return undefined;
}

/** The name `id`'s tab still opens its terminal with, until the core has answered it. */
export const terminalOpener = (id: string): string | undefined => tabWithListed(id)?.tab.opener;

/** Held by the pane that shows the terminal of `id`. */
export function holdTerminalPane(id: string): () => void {
  panes.set(id, (panes.get(id) ?? 0) + 1);
  return () => {
    const left = (panes.get(id) ?? 1) - 1;
    if (left > 0) panes.set(id, left);
    else panes.delete(id);
  };
}

/** Another terminal than the pane of `id`'s tab shows runs under the id: the pane has to go on with that one. */
export function terminalReplaced(id: string): boolean {
  const found = tabWithListed(id);
  return found !== undefined && replaced(found.tab, found.row);
}

/** The core answered the pane of `id`'s tab, which shows that terminal from now on. An answer that does not name it (the phone's) is for the
 *  one listed, unless it started a shell the list does not have yet. */
export function giveTerminal(id: string, answer: { terminal?: unknown; spawned?: unknown }): void {
  const found = tabWithListed(id);
  if (!found) return;
  const { sessionId, tab, row } = found;
  const unlisted = answer.spawned === true && sameTerminal(row?.terminal, tab.terminal);
  const terminal = terminalOf(answer.terminal) ?? (unlisted ? undefined : row?.terminal);
  if (sameTerminal(terminal, tab.terminal)) return;
  const { terminal: _before, ...rest } = tab;
  const given = terminal ? { ...rest, terminal } : rest;
  const state = getSessionTerminalTabs(sessionId);
  commit(sessionId, { ...state, tabs: state.tabs.map((candidate) => (candidate === tab ? given : candidate)) });
}

/** For ending the terminal of `id`'s tab, open or just closed: undefined when the core answered the tab, so that `id` is its terminal. */
export function takeUnansweredTerminal(id: string): UnansweredTerminal | undefined {
  const closed = closedUnanswered.get(id);
  closedUnanswered.delete(id);
  const opener = terminalOpener(id);
  return closed ?? (opener ? { opener } : undefined);
}

/** The core's first answer for the tab opened here as `opener`: from now on it is the terminal `answered`, another number when the one it
 *  asked for was taken by the time it opened. True when it is the tab on screen. */
export function bindOpenedTerminal(opener: string, answered: string): boolean {
  for (const closed of closedUnanswered.values()) if (closed.opener === opener) closed.answered = answered;
  for (const [sessionId, state] of [...states]) {
    const opened = state.tabs.find((tab) => tab.opener === opener);
    if (!opened) continue;
    const base = sessionTerminalId(sessionId);
    const n = answered === base ? 1 : Number(answered.slice(base.length + 1));
    const to = answered === sessionTerminalTabId(sessionId, n) ? n : opened.n;
    let nextN = Math.max(state.nextN, to + 1);
    let { activeId } = state;
    const others: SessionTerminalTab[] = [];
    for (const other of state.tabs) {
      if (other === opened) continue;
      if (other.n !== to) others.push(other);
      else if (other.opener) {
        // It only asked for the number, which this terminal has now.
        const moved = renumbered(sessionId, other, freeNumber(nextN, [...state.tabs, { n: to }]));
        nextN = Math.max(nextN, moved.n + 1);
        if (activeId === other.id) activeId = moved.id;
        others.push(moved);
      }
    }
    const { opener: _opener, terminal: _before, ...bound } = renumbered(sessionId, opened, to);
    if (activeId === opened.id) activeId = bound.id;
    const tabs = [...others, bound].sort((a, b) => a.n - b.n);
    commit(sessionId, withListedTerminals(sessionId, { tabs, activeId, nextN }));
    return state.activeId === opened.id && shownSessions.has(sessionId);
  }
  return false;
}

/** Open a new tab with `shell` ('' = OS default) and make it active. */
export function openSessionTerminalTab(sessionId: string, shell = '', cwd = ''): SessionTerminalTab {
  const state = getSessionTerminalTabs(sessionId);
  const n = freeNumber(state.nextN, state.tabs);
  const tab: SessionTerminalTab = {
    id: sessionTerminalTabId(sessionId, n),
    n,
    shell,
    ...(cwd ? { cwd } : {}),
    opener: newOpener(),
  };
  const opened = { tabs: [...state.tabs, tab], activeId: tab.id, nextN: Math.max(state.nextN, n + 1) };
  commit(sessionId, withListedTerminals(sessionId, opened));
  return tab;
}

/** Adds a tab for each listed terminal this device lacks; the active tab is
 *  unchanged. An existing tab keeps its shell: the core only reports the one it runs. */
export function adoptSessionTerminalTabs(
  sessionId: string,
  listed: readonly { id: string; tab: number; shell?: string | null; cwd?: string | null }[]
): void {
  const state = getSessionTerminalTabs(sessionId);
  const added: SessionTerminalTab[] = [];
  for (const entry of listed) {
    const n = entry.tab;
    if (!Number.isInteger(n) || n < 1 || entry.id !== sessionTerminalTabId(sessionId, n)) continue;
    if (state.tabs.some((tab) => tab.n === n) || added.some((tab) => tab.n === n)) continue;
    const shell = typeof entry.shell === 'string' ? entry.shell : '';
    added.push({ id: entry.id, n, shell, ...(entry.cwd ? { cwd: entry.cwd } : {}) });
  }
  if (!added.length) return;
  const tabs = [...state.tabs, ...added].sort((a, b) => a.n - b.n);
  commit(sessionId, {
    tabs,
    activeId: tabs.some((tab) => tab.id === state.activeId) ? state.activeId : tabs[0].id,
    nextN: Math.max(state.nextN, ...tabs.map((tab) => tab.n + 1)),
  });
}

export function selectSessionTerminalTab(sessionId: string, id: string): void {
  const state = getSessionTerminalTabs(sessionId);
  if (state.activeId === id || !state.tabs.some((tab) => tab.id === id)) return;
  const selected = { ...state, activeId: id };
  // The tab left behind is off the screen: closed on another device it goes now. A run may name the selected one before the list does.
  const listed = withListedTerminals(sessionId, selected);
  commit(sessionId, listed.activeId === id ? listed : selected);
}

/** Name a tab; a blank name gives the tab its shell name back. */
export function renameSessionTerminalTab(sessionId: string, id: string, name: string): void {
  const state = getSessionTerminalTabs(sessionId);
  const trimmed = name.trim();
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (!tab || (tab.name ?? '') === trimmed) return;
  const { name: _previous, ...rest } = tab;
  const renamed: SessionTerminalTab = trimmed ? { ...rest, name: trimmed } : rest;
  commit(sessionId, { ...state, tabs: state.tabs.map((candidate) => (candidate.id === id ? renamed : candidate)) });
}

/** Remove a tab; closing the last one leaves no tabs (the caller closes the
 *  side panel; the next open creates a fresh tab). Returns the
 *  closed terminal id (to dispose), or null when `id` is not a tab or its
 *  terminal is gone and another one runs under the id: the tab is that one's. */
export function closeSessionTerminalTab(sessionId: string, id: string): string | null {
  const state = getSessionTerminalTabs(sessionId);
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return null;
  pendingInput.delete(id);
  const tab = state.tabs[index];
  const { opener } = tab;
  const row = opener ? undefined : listedTerminals(sessionId)?.find((listed) => listed.id === id);
  if (row && replaced(tab, row)) {
    const { name: _name, ...rest } = tab;
    const others = { ...rest, shell: row.shell };
    commit(sessionId, { ...state, tabs: state.tabs.map((candidate) => (candidate === tab ? others : candidate)) });
    return null;
  }
  if (opener) closedUnanswered.set(id, { opener });
  if (row) closedTerminals.set(id, row.terminal);
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  const activeId = state.activeId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? '') : state.activeId;
  commit(sessionId, { tabs, activeId, nextN: state.nextN });
  return id;
}

/** A session-bound terminal runs in the session workspace's execution root,
 *  falling back to the pane's project path. */
export const resolveTerminalCwd = (workspaceCwd: string | null | undefined, projectPath: string | null | undefined) =>
  workspaceCwd || projectPath || null;

/** Follow the session's execution root. Unbound tabs adopt `cwd`; when the root
 *  moved, the tab already open in that root is selected, else a NEW tab opens
 *  there. Existing tabs and their PTYs are never re-rooted or sent `cd`. */
export function followSessionTerminalRoot(sessionId: string, cwd: string | null, reselect = true): void {
  const state = getSessionTerminalTabs(sessionId);
  // A closed terminal stays closed until it is explicitly reopened.
  if (!cwd || !state.tabs.length) return;
  if (state.tabs.some((tab) => !tab.cwd)) {
    commit(sessionId, { ...state, tabs: state.tabs.map((tab) => (tab.cwd ? tab : { ...tab, cwd })) });
  }
  const current = getSessionTerminalTabs(sessionId);
  const match = current.tabs.find((tab) => tab.cwd && sameRoot(tab.cwd, cwd));
  if (match) {
    if (reselect) selectSessionTerminalTab(sessionId, match.id);
  } else openSessionTerminalTab(sessionId, '', cwd);
}

/** Last path segment, shown on a tab whose root differs from its siblings'. */
export const terminalRootLabel = (cwd: string): string =>
  cwd
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || cwd;

/** Forget a released session's tabs; returns every terminal id to dispose. */
export function releaseSessionTerminalTabs(sessionId: string): string[] {
  const { tabs } = getSessionTerminalTabs(sessionId);
  for (const { id, opener } of tabs) {
    pendingInput.delete(id);
    if (opener) closedUnanswered.set(id, { opener });
  }
  states.delete(sessionId);
  persist(sessionId, null);
  return tabs.map((tab) => tab.id);
}
