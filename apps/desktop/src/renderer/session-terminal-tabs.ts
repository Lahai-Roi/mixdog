import { compareTerminals, type TerminalId, terminalOf } from '../shared/terminal-protocol';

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
  /** Its terminal was ended on another device: the tab is not shown unless that terminal starts again. */
  ended?: true;
  /** Names the tab to the core from its opening here until the first answer, so that it gets a terminal of its own and never one another
   *  device opened under the same number. */
  opener?: string;
  /** The run of the core that last listed the tab's terminal. */
  core?: string;
}

interface SessionTerminalTabsState {
  tabs: readonly SessionTerminalTab[];
  activeId: string;
}

const STORAGE_KEY = 'mixdog.desktop-terminal-tabs.v1';

/** The terminal a conversation session owns in its side dock (its first tab). */
export const sessionTerminalId = (sessionId: string): string => `session-terminal:${sessionId}`;

const sessionTerminalTabId = (sessionId: string, n: number): string =>
  n === 1 ? sessionTerminalId(sessionId) : `${sessionTerminalId(sessionId)}:${n}`;

const states = new Map<string, SessionTerminalTabsState>();
const listeners = new Set<() => void>();
const pendingInput = new Map<string, string[]>();

/** A tab whose terminal is ended before the core answered it, or whose answer came after its close. */
interface UnansweredTerminal {
  opener: string;
  answered?: string;
}
/** The tabs closed before their first answer, by tab id, until `takeUnansweredTerminal`. */
const closedUnanswered = new Map<string, UnansweredTerminal>();
/** The ids whose terminal a pane shows, parked ones included. */
const panes = new Map<string, number>();
/** Which terminal of its id each pane was answered, whatever is started under the id since. */
const given = new Map<string, TerminalId>();
/** Sessions whose terminal is on screen. */
const shownSessions = new Map<string, number>();
/** Tabs whose terminal ended on another device while they were the one shown here: they go once the person leaves them. */
const endedShown = new Set<string>();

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
  return { tabs: [{ id, n: 1, shell: '' }], activeId: id };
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
      ...(item.ended ? { ended: true } : {}),
      ...(typeof item.opener === 'string' && item.opener ? { opener: item.opener } : {}),
      ...(typeof item.core === 'string' && item.core ? { core: item.core } : {}),
    });
  }
  const activeId = tabs.some((tab) => tab.id === value.activeId) ? (value.activeId as string) : (tabs[0]?.id ?? '');
  return { tabs, activeId };
}

/** The tabs a window of its own holds, as only that window writes them. */
interface WindowTabs extends SessionTerminalTabsState {
  sessionId: string;
  /** The tabs closed there. */
  closed: readonly string[];
  /** The page that wrote it: another one after a reload. */
  page: string;
}

// Each window writes one key only: the main window the list of all its tabs, a separate window (`WINDOW_KEY` + its part) what it
// holds of them. The main window keeps a tab that is out in its list, at its place, and does not show it.
const WINDOW_KEY = 'mixdog.desktop-terminal-window.v1:';

/** What this window holds when it is a separate one. */
let own: {
  key: string;
  sessionId: string;
  closed: string[];
  page: string;
  given: boolean;
  onReleased?: () => void;
  /** Lets go of the lock that says the window's page lives. */
  letGo(): void;
} | null = null;
/** What the separate windows hold, as the main window last read it. */
let windows: Map<string, WindowTabs> | null = null;
let shown = new Map<string, { state: SessionTerminalTabsState; shown: SessionTerminalTabsState }>();

interface CoreTerminal {
  id: string;
  sessionId: string;
  tab: number;
  shell?: string | null;
  cwd?: string | null;
  running?: boolean;
  terminal?: { core?: string; incarnation: number };
}

/** The session terminals the core last listed, whichever device opened them, and which run of it did; null while it lists none. */
let listed: { run?: string; terminals: ReadonlyMap<string, CoreTerminal> } | null = null;
/** The terminals this window ends itself: their tab is closed already, or starts anew. */
const endingHere = new Set<string>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function parseWindow(raw: string | null): WindowTabs | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<WindowTabs> | null;
    if (typeof value?.sessionId !== 'string') return null;
    const state = parseState(value.sessionId, value);
    const closed = Array.isArray(value.closed) ? value.closed.filter((id) => typeof id === 'string') : [];
    const page = typeof value.page === 'string' ? value.page : '';
    return state && { ...state, sessionId: value.sessionId, closed, page };
  } catch {
    return null;
  }
}

/** A separate window's page holds the lock of its key while it lives. Gone in whatever way, its tabs come back to the main
 *  window, unless the window still stands: then its page loads again and goes on with them. */
function returnWhenGone(key: string): void {
  const separate = window.mixdogDesktop?.separate;
  if (separate?.self) return;
  void navigator.locks
    ?.request(WINDOW_KEY + key, async () => {
      const open = (await separate?.list()) ?? [];
      if (!open.some((other) => other.key === key)) returnTerminalTabs(key);
    })
    .catch(() => undefined);
}

function readWindow(key: string): void {
  const held = parseWindow(window.localStorage.getItem(WINDOW_KEY + key));
  const known = windows?.get(key);
  // Another window took them back: this one's list has them as well.
  if (!held && known && !own) states.set(known.sessionId, withReturned(known));
  if (held) windows?.set(key, held);
  else windows?.delete(key);
  if (held && known?.page !== held.page) returnWhenGone(key);
}

function openWindows(): Map<string, WindowTabs> {
  if (windows) return windows;
  windows = new Map();
  try {
    const storage = window.localStorage;
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '');
    for (const key of keys) if (key.startsWith(WINDOW_KEY)) readWindow(key.slice(WINDOW_KEY.length));
    window.addEventListener('storage', (event) => {
      if (!event.key?.startsWith(WINDOW_KEY)) return;
      const key = event.key.slice(WINDOW_KEY.length);
      if (own?.key !== key) {
        readWindow(key);
        shown = new Map();
        notify();
      } else if (event.newValue === null && !own.given) {
        // The session is gone, and its terminals with it.
        const { onReleased } = own;
        own = null;
        onReleased?.();
      }
    });
  } catch {
    // Without storage no window can hold a tab.
  }
  return windows;
}

function heldBy(sessionId: string): [string, WindowTabs][] {
  if (own?.sessionId === sessionId) return [];
  return [...openWindows()].filter(([, held]) => held.sessionId === sessionId);
}

function awayIds(sessionId: string): Set<string> {
  return new Set(heldBy(sessionId).flatMap(([, held]) => [...held.tabs.map((tab) => tab.id), ...held.closed]));
}

function forgetWindow(key: string): void {
  windows?.delete(key);
  shown = new Map();
  try {
    window.localStorage.removeItem(WINDOW_KEY + key);
  } catch {
    // Nothing was stored.
  }
}

/** The active tab among those `here`: the one named, else the next after it, else the last. */
function activeAmong(state: SessionTerminalTabsState, here: (tab: SessionTerminalTab) => boolean): string {
  const at = state.tabs.findIndex((tab) => tab.id === state.activeId);
  return (state.tabs.slice(Math.max(at, 0)).find(here) ?? state.tabs.findLast(here))?.id ?? '';
}

/** This window's list, the tabs that are out included. */
function heldState(sessionId: string): SessionTerminalTabsState {
  let state = states.get(sessionId);
  if (!state) {
    state = parseState(sessionId, readStored()[sessionId]) ?? listedState(sessionId) ?? initialState(sessionId);
    const live = (tab: SessionTerminalTab) => !tab.ended;
    if (!state.tabs.every(live))
      state = { ...state, tabs: state.tabs.filter(live), activeId: activeAmong(state, live) };
    states.set(sessionId, state);
  }
  return state;
}

const coreTerminalsOf = (sessionId: string): CoreTerminal[] =>
  [...(listed?.terminals.values() ?? [])].filter((entry) => entry.sessionId === sessionId);

/** The tabs of a session this device has none of its own for, where the core has some. */
function listedState(sessionId: string): SessionTerminalTabsState | null {
  const tabs = coreTerminalsOf(sessionId);
  return tabs.length ? parseState(sessionId, { tabs: tabs.map((entry) => ({ ...entry, n: entry.tab })) }) : null;
}

/** The tabs this window shows. */
export function getSessionTerminalTabs(sessionId: string): SessionTerminalTabsState {
  const state = heldState(sessionId);
  const known = shown.get(sessionId);
  if (known?.state === state) return known.shown;
  const away = awayIds(sessionId);
  let next = state;
  const here = (tab: SessionTerminalTab) => !away.has(tab.id) && !tab.ended;
  if (!state.tabs.every(here)) {
    next = { ...state, tabs: state.tabs.filter(here), activeId: activeAmong(state, here) };
  }
  shown.set(sessionId, { state, shown: next });
  return next;
}

/** This window is a separate one that holds tabs of the session. */
export const holdsTerminalTabs = (sessionId: string): boolean => own?.sessionId === sessionId;

/** Some of the session's tabs stand in windows of their own. */
export const sessionTerminalTabsAway = (sessionId: string): boolean => heldBy(sessionId).length > 0;

/** The core takes any 32-bit number of a tab (`terminalNumbers`). An older one takes three digits, and for any other id starts a
 *  terminal under one of its own, which no tab shows. */
let anyNumber = false;

/** A new tab's number, drawn at random so that devices that have not heard of each other's tabs do not pick the same. */
function newNumber(sessionId: string, state: SessionTerminalTabsState): number {
  const [lowest, end] = anyNumber ? [1000, 2 ** 32] : [2, 1000];
  const windowTabs = [...openWindows().values()].filter((held) => held.sessionId === sessionId);
  const stored = parseState(sessionId, readStored()[sessionId]);
  const known = new Set(
    [state, ...windowTabs, ...(stored ? [stored] : [])].flatMap(({ tabs }) => tabs.map((tab) => tab.n))
  );
  for (const entry of coreTerminalsOf(sessionId)) known.add(entry.tab);
  let n = 0;
  do n = lowest + Math.floor(Math.random() * (end - lowest));
  while (known.has(n));
  return n;
}

function commit(sessionId: string, state: SessionTerminalTabsState): void {
  states.set(sessionId, state);
  if (own?.sessionId === sessionId) persistOwn(own, state);
  else persist(sessionId, state);
  notify();
}

function persistOwn(holder: NonNullable<typeof own>, state: SessionTerminalTabsState): void {
  const { key, sessionId, closed, page } = holder;
  holder.given = false;
  try {
    window.localStorage.setItem(
      WINDOW_KEY + key,
      JSON.stringify({ ...state, sessionId, closed, page } satisfies WindowTabs)
    );
  } catch {
    // The tabs still stand in this window.
  }
}

/** Makes this the separate window `key`, which shows the session's tabs `ids` (all the main window has, without them) and no
 *  other. Resolves once the main window has let them go; `onReleased` runs when the session's terminals end elsewhere. */
export async function takeTerminalTabs(
  key: string,
  sessionId: string,
  { ids, activeId, onReleased }: { ids?: readonly string[]; activeId?: string; onReleased?: () => void }
): Promise<void> {
  let letGo = (): void => undefined;
  await new Promise<void>((resolve) => {
    // Held until the window closes, or goes on without them.
    if (!navigator.locks) return resolve();
    void navigator.locks.request(WINDOW_KEY + key, () => {
      resolve();
      return new Promise<void>((done) => {
        letGo = done;
      });
    });
  });
  // What this window read before it held the lock can have changed since.
  states.delete(sessionId);
  // Loaded again, the window goes on with what it held.
  const before = openWindows().get(key);
  windows?.delete(key);
  const state = before ?? heldState(sessionId);
  const away = awayIds(sessionId);
  const tabs = before ? before.tabs : state.tabs.filter((tab) => !away.has(tab.id) && (!ids || ids.includes(tab.id)));
  own = {
    key,
    sessionId,
    closed: [...(before?.closed ?? [])],
    page: crypto.randomUUID(),
    given: false,
    onReleased,
    letGo,
  };
  shown = new Map();
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs.find((tab) => tab.id === state.activeId) ?? tabs[0];
  commit(sessionId, { tabs, activeId: active?.id ?? '' });
}

/** In a separate window, before its part leaves it: what it holds, for the main window to take back. */
export function giveTerminalTabs(): WindowTabs | null {
  if (!own) return null;
  own.given = true;
  const { sessionId, closed, page } = own;
  return { ...heldState(sessionId), sessionId, closed, page };
}

/** The window goes on with another conversation: the terminals it held are the main window's, which was given them. */
export function leaveTerminalTabs(): void {
  if (!own) return;
  const { sessionId, letGo } = own;
  own = null;
  states.delete(sessionId);
  shown = new Map();
  letGo();
}

/** This window's list with the tabs of a separate one at their places again, those made there after them. */
function withReturned(held: WindowTabs, shows = false): SessionTerminalTabsState {
  const state = heldState(held.sessionId);
  const shownHere = shows ? '' : getSessionTerminalTabs(held.sessionId).activeId;
  const back = new Map(held.tabs.map((tab) => [tab.id, tab]));
  const kept = state.tabs.filter((tab) => !held.closed.includes(tab.id)).map((tab) => back.get(tab.id) ?? tab);
  const made = held.tabs.filter((tab) => !kept.includes(tab));
  const tabs = [...kept, ...made];
  return {
    tabs,
    activeId:
      [shownHere, held.activeId, state.activeId, tabs[0]?.id].find((id) => tabs.some((tab) => tab.id === id)) ?? '',
  };
}

/** The tabs of the separate window `key` come back to their places, those made there after them: to the main window, or with
 *  `given` to the window that holds the session's others. `given` is what that window handed over, by which its last change
 *  is not missed. The tab shown here stays the one shown, unless the returned ones are to be (`shows`). */
export function returnTerminalTabs(key: string, given?: unknown, shows = false): void {
  const handed = given ? parseWindow(JSON.stringify(given)) : null;
  if (own && own.sessionId !== handed?.sessionId) return;
  const held = handed ?? openWindows().get(key);
  if (!held) return;
  const state = withReturned(held, shows);
  forgetWindow(key);
  commit(held.sessionId, state);
}

export function subscribeSessionTerminalTabs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The tab that currently receives terminal command requests. */
export const activeSessionTerminalId = (sessionId: string): string => getSessionTerminalTabs(sessionId).activeId;

const listedTerminal = (id: string): TerminalId | undefined => terminalOf(listed?.terminals.get(id)?.terminal);

const sameTerminal = (a: TerminalId | undefined, b: TerminalId | undefined): boolean =>
  a && b ? compareTerminals(a, b) === 0 : a === b;

/** `id`'s open tab. */
function openTab(id: string): { sessionId: string; tab: SessionTerminalTab } | undefined {
  for (const [sessionId, state] of states) {
    const tab = state.tabs.find((candidate) => candidate.id === id);
    if (tab) return { sessionId, tab };
  }
  return undefined;
}

/** The name `id`'s tab still opens its terminal with, until the core has answered it. */
export const terminalOpener = (id: string): string | undefined => openTab(id)?.tab.opener;

function givePane(id: string, terminal: TerminalId | undefined): void {
  if (terminal) given.set(id, terminal);
  else given.delete(id);
}

/** Held by the pane that shows the terminal of `id`. */
export function holdTerminalPane(id: string): () => void {
  if (!panes.has(id) && !terminalOpener(id)) givePane(id, listedTerminal(id));
  panes.set(id, (panes.get(id) ?? 0) + 1);
  return () => {
    const left = (panes.get(id) ?? 1) - 1;
    if (left > 0) panes.set(id, left);
    else {
      panes.delete(id);
      given.delete(id);
    }
  };
}

/** Another terminal than the pane of `id`'s tab shows runs under the id, started since on another device: the pane has to go on with that
 *  one. A list older than the one given says nothing. */
export function terminalReplaced(id: string): boolean {
  const shows = given.get(id);
  const now = listedTerminal(id);
  if (!shows || !now || listed?.terminals.get(id)?.running === false || terminalOpener(id)) return false;
  return (compareTerminals(now, shows) ?? 1) > 0;
}

/** The core answered the pane of `id`'s tab, which shows that terminal from now on. An answer that does not name it (the phone's) is for the
 *  one listed, unless it started a shell the list does not have yet. */
export function giveTerminal(id: string, answer: { terminal?: unknown; spawned?: unknown }): void {
  if (!panes.has(id)) return;
  const before = given.get(id);
  const unlisted = answer.spawned === true && sameTerminal(listedTerminal(id), before);
  const terminal = terminalOf(answer.terminal) ?? (unlisted ? undefined : listedTerminal(id));
  if (sameTerminal(terminal, before)) return;
  givePane(id, terminal);
  notify();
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
    let { activeId } = state;
    const others = state.tabs.flatMap((other) => {
      if (other === opened || other.n !== to) return [other];
      // A tab the list brought in for this same terminal.
      if (!other.opener) return [];
      // It only asked for the number, which this terminal has now.
      const moved = renumbered(sessionId, other, newNumber(sessionId, state));
      if (activeId === other.id) activeId = moved.id;
      return [moved];
    });
    const { opener: _opener, ended: _ended, ...bound } = renumbered(sessionId, opened, to);
    if (activeId === opened.id) activeId = bound.id;
    commit(sessionId, { ...state, tabs: others.map((tab) => (tab === opened ? bound : tab)), activeId });
    // The terminal listed under the number it asked for had no tab as long as this one stood there.
    const ids = [opened.id, bound.id];
    takeInListed(
      sessionId,
      coreTerminalsOf(sessionId).filter((row) => ids.includes(row.id))
    );
    return state.activeId === opened.id && shownSessions.has(sessionId);
  }
  return false;
}

/** Held while the session's terminal is on screen: a terminal ended on another device keeps its selected tab here until then. */
export function holdShownSessionTerminal(sessionId: string): () => void {
  shownSessions.set(sessionId, (shownSessions.get(sessionId) ?? 0) + 1);
  return () => {
    const left = (shownSessions.get(sessionId) ?? 1) - 1;
    if (left > 0) shownSessions.set(sessionId, left);
    else {
      shownSessions.delete(sessionId);
      leaveEnded(sessionId);
    }
  };
}

/** Open a new tab with `shell` ('' = OS default) and make it active. */
export function openSessionTerminalTab(sessionId: string, shell = '', cwd = ''): SessionTerminalTab {
  const state = heldState(sessionId);
  const n = newNumber(sessionId, state);
  const tab: SessionTerminalTab = {
    id: sessionTerminalTabId(sessionId, n),
    n,
    shell,
    ...(cwd ? { cwd } : {}),
    opener: newOpener(),
  };
  commit(sessionId, { tabs: [...state.tabs, tab], activeId: tab.id });
  leaveEnded(sessionId);
  return tab;
}

/** Adds a tab for each listed terminal this device lacks and shows one marked
 *  `ended` again; the active tab is unchanged. An existing tab keeps its shell: a changed shell respawns the
 *  tab's process (TerminalPane), and the core only reports the one it runs. */
export function adoptSessionTerminalTabs(
  sessionId: string,
  listed: readonly { id: string; tab: number; shell?: string | null; cwd?: string | null }[]
): void {
  const state = heldState(sessionId);
  const away = awayIds(sessionId);
  const added: SessionTerminalTab[] = [];
  for (const entry of listed) {
    const n = entry.tab;
    if (!Number.isInteger(n) || n < 1 || entry.id !== sessionTerminalTabId(sessionId, n) || away.has(entry.id))
      continue;
    if (state.tabs.some((tab) => tab.n === n) || added.some((tab) => tab.n === n)) continue;
    const shell = typeof entry.shell === 'string' ? entry.shell : '';
    added.push({ id: entry.id, n, shell, ...(entry.cwd ? { cwd: entry.cwd } : {}) });
  }
  const back = (tab: SessionTerminalTab) => tab.ended && listed.some((entry) => entry.id === tab.id);
  if (!added.length && !state.tabs.some(back)) return;
  const held = state.tabs.map((tab) => (back(tab) ? { ...tab, ended: undefined } : tab));
  const tabs = [...held, ...added];
  commit(sessionId, {
    tabs,
    activeId: tabs.some((tab) => tab.id === state.activeId) ? state.activeId : tabs[0].id,
  });
}

/** The run of the core a listed terminal is of. */
const runOf = (row: CoreTerminal | undefined): string | undefined => terminalOf(row?.terminal)?.core;

/** Gives another number to each tab remembered from an earlier run of the core whose number is another terminal's now, one with a folder of
 *  its own: it keeps its folder and its waiting input, and asks for a terminal anew. */
function moveOutdated(sessionId: string, rows: readonly CoreTerminal[]): void {
  for (const { id, n, ended, opener, cwd, core } of heldState(sessionId).tabs) {
    const row = rows.find((candidate) => candidate.id === id);
    // A tab opened just now has no terminal in any run yet.
    const run = core ?? (opener ? runOf(row) : undefined);
    if (!row?.cwd || !cwd || ended || run === runOf(row) || sameRoot(cwd, row.cwd)) continue;
    const state = heldState(sessionId);
    const tabs = state.tabs.map((tab) =>
      tab.n === n ? { ...renumbered(sessionId, tab, newNumber(sessionId, state)), opener: opener ?? newOpener() } : tab
    );
    const at = state.tabs.findIndex((tab) => tab.id === state.activeId);
    commit(sessionId, { ...state, tabs, activeId: tabs[at]?.id ?? '' });
  }
}

/** The session's tabs with what the core says of the terminals `rows`. */
function takeInListed(sessionId: string, rows: readonly CoreTerminal[]): void {
  moveOutdated(sessionId, rows);
  adoptSessionTerminalTabs(sessionId, rows);
  const state = heldState(sessionId);
  const tabs = state.tabs.map((tab) => {
    const row = tab.opener ? undefined : rows.find((candidate) => candidate.id === tab.id);
    const cwd = row?.cwd || tab.cwd;
    const core = runOf(row) ?? tab.core;
    if (cwd === tab.cwd && core === tab.core) return tab;
    return { ...tab, ...(cwd ? { cwd } : {}), ...(core ? { core } : {}) };
  });
  if (tabs.some((tab, index) => tab !== state.tabs[index])) commit(sessionId, { ...state, tabs });
}

/** `id`'s terminal is ended by this window, which keeps the tab if it still has it. */
export function endingTerminal(id: string): void {
  if (listed?.terminals.has(id)) endingHere.add(id);
}

/** The core's `terminalTabs` section, `run` naming the run of the core it is of: a terminal listed has its tab, one the same run
 *  listed before and does not any more has it marked `ended`. `takesAnyNumber`: that core's `terminalNumbers`. */
export function followCoreTerminals(section: unknown, run?: string, takesAnyNumber = false): void {
  anyNumber = takesAnyNumber;
  const before = listed?.run === run ? listed?.terminals : undefined;
  if (!before) {
    endingHere.clear();
    endedShown.clear();
  }
  if (!Array.isArray(section)) {
    listed = null;
    return;
  }
  const rows: CoreTerminal[] = [];
  for (const row of section as (Omit<CoreTerminal, 'sessionId' | 'tab'> & { tab?: false })[]) {
    const { id, shell, cwd, running, terminal } = row;
    const [, sessionId, tab = '1'] = /^session-terminal:(.+?)(?::([1-9]\d*))?$/.exec(String(id)) ?? [];
    // A row with `tab: false` is a size claim on an id with no terminal.
    if (sessionId && row.tab !== false) rows.push({ id, sessionId, tab: Number(tab), shell, cwd, running, terminal });
  }
  // In the order they were started, which a drawn number does not tell.
  rows.sort((a, b) => (a.terminal?.incarnation ?? a.tab) - (b.terminal?.incarnation ?? b.tab));
  const terminals = new Map(rows.map((row) => [row.id, row]));
  listed = { run, terminals };
  const opened = [...terminals.values()].filter((entry) => !before?.has(entry.id));
  const gone = [...(before?.values() ?? [])].filter(
    (entry) => !terminals.has(entry.id) && !endingHere.delete(entry.id)
  );
  const separate = own !== null || Boolean(globalThis.window?.mixdogDesktop?.separate?.self);
  for (const sessionId of new Set([...opened, ...gone].map((entry) => entry.sessionId))) {
    if (separate && own?.sessionId !== sessionId) continue;
    // A separate window follows the tabs it holds; what is made elsewhere is the main window's.
    const holds = ({ id }: CoreTerminal) => !separate || heldState(sessionId).tabs.some((tab) => tab.id === id);
    const here = opened.filter((entry) => entry.sessionId === sessionId && holds(entry));
    for (const { id } of here) endedShown.delete(id);
    takeInListed(sessionId, here);
    markEnded(sessionId, new Set(gone.map((entry) => entry.id)));
  }
  for (const id of panes.keys()) if (!given.has(id) && !terminalOpener(id)) givePane(id, listedTerminal(id));
  // The tabs can be as they were, but a pane has to hear of its terminal's successor.
  if ([...panes.keys()].some(terminalReplaced)) notify();
}

/** The person left the tab they saw: it goes now if its terminal has ended meanwhile. */
function leaveEnded(sessionId: string): void {
  const ids = heldState(sessionId).tabs.flatMap((tab) => (endedShown.delete(tab.id) ? [tab.id] : []));
  if (ids.length) markEnded(sessionId, new Set(ids));
}

/** Marks the tabs `ids`, but never the one on screen, nor the last one this window shows of the session. */
function markEnded(sessionId: string, ids: ReadonlySet<string>): void {
  const state = heldState(sessionId);
  const shownHere = getSessionTerminalTabs(sessionId);
  const keeps = shownSessions.has(sessionId) || shownHere.tabs.every((tab) => ids.has(tab.id));
  const kept = keeps ? shownHere.activeId : '';
  if (ids.has(kept)) endedShown.add(kept);
  const ends = (tab: SessionTerminalTab) => ids.has(tab.id) && tab.id !== kept;
  if (!state.tabs.some(ends)) return;
  const away = awayIds(sessionId);
  commit(sessionId, {
    ...state,
    tabs: state.tabs.map((tab) => (ends(tab) ? { ...tab, ended: true } : tab)),
    activeId:
      ids.has(state.activeId) && state.activeId !== kept
        ? activeAmong(state, (tab) => !away.has(tab.id) && !tab.ended && !ends(tab))
        : state.activeId,
  });
}

export function selectSessionTerminalTab(sessionId: string, id: string): void {
  const state = getSessionTerminalTabs(sessionId);
  if (state.activeId === id || !state.tabs.some((tab) => tab.id === id)) return;
  commit(sessionId, { ...heldState(sessionId), activeId: id });
  leaveEnded(sessionId);
}

/** Name a tab; a blank name gives the tab its shell name back. */
export function renameSessionTerminalTab(sessionId: string, id: string, name: string): void {
  const trimmed = name.trim();
  const tab = getSessionTerminalTabs(sessionId).tabs.find((candidate) => candidate.id === id);
  if (!tab || (tab.name ?? '') === trimmed) return;
  const state = heldState(sessionId);
  const { name: _previous, ...rest } = tab;
  const renamed: SessionTerminalTab = trimmed ? { ...rest, name: trimmed } : rest;
  commit(sessionId, { ...state, tabs: state.tabs.map((candidate) => (candidate.id === id ? renamed : candidate)) });
}

/** Remove a tab; closing the last one leaves no tabs (the caller closes the
 *  side panel; the next open creates a fresh tab). Returns the
 *  closed terminal id (to dispose), or null when `id` is not a tab or its
 *  terminal is gone and another one runs under the id: the tab is that one's. */
export function closeSessionTerminalTab(sessionId: string, id: string): string | null {
  const current = getSessionTerminalTabs(sessionId);
  const index = current.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return null;
  pendingInput.delete(id);
  const state = heldState(sessionId);
  if (terminalReplaced(id)) {
    const shell = listed?.terminals.get(id)?.shell ?? '';
    const others = ({ name: _name, ...tab }: SessionTerminalTab) => ({ ...tab, shell });
    commit(sessionId, { ...state, tabs: state.tabs.map((tab) => (tab.id === id ? others(tab) : tab)) });
    return null;
  }
  const { opener } = current.tabs[index];
  if (opener) closedUnanswered.set(id, { opener });
  endedShown.delete(id);
  const left = current.tabs.filter((tab) => tab.id !== id);
  const activeId = current.activeId === id ? (left[Math.min(index, left.length - 1)]?.id ?? '') : current.activeId;
  if (own?.sessionId === sessionId) own.closed.push(id);
  commit(sessionId, { ...state, tabs: state.tabs.filter((tab) => tab.id !== id), activeId });
  return id;
}

/** A session-bound terminal runs in the session workspace's execution root,
 *  falling back to the pane's project path. */
export const resolveTerminalCwd = (workspaceCwd: string | null | undefined, projectPath: string | null | undefined) =>
  workspaceCwd || projectPath || null;

const sameRoot = (a: string, b: string) => {
  const root = (path: string) =>
    path
      .replace(/[\\/]+/g, '/')
      .replace(/\/$/, '')
      .toLowerCase();
  return root(a) === root(b);
};

/** Follow the session's execution root. Unbound tabs adopt `cwd`; when the root
 *  moved, the tab already open in that root is selected, else a NEW tab opens
 *  there. Existing tabs and their PTYs are never re-rooted or sent `cd`. */
export function followSessionTerminalRoot(sessionId: string, cwd: string | null, reselect = true): void {
  const { tabs } = getSessionTerminalTabs(sessionId);
  // A closed terminal stays closed until it is explicitly reopened.
  if (!cwd || !tabs.length) return;
  if (tabs.some((tab) => !tab.cwd)) {
    const state = heldState(sessionId);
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

/** Forget a released session's tabs, those in windows of their own too; returns every terminal id to dispose. */
export function releaseSessionTerminalTabs(sessionId: string): string[] {
  const tabs = [...heldState(sessionId).tabs];
  for (const [key, held] of heldBy(sessionId)) {
    tabs.push(...held.tabs);
    forgetWindow(key);
  }
  for (const { id, opener } of tabs) {
    pendingInput.delete(id);
    endedShown.delete(id);
    if (opener) closedUnanswered.set(id, { opener });
  }
  states.delete(sessionId);
  persist(sessionId, null);
  return [...new Set(tabs.map((tab) => tab.id))];
}
