/**
 * Ego Lite's tabs for a paired phone, through the host's own live-view path: the worker-owned TaskSpace's pages and the
 * pages agents work in become opaque `main-browser-ego-*` tabs, each streamed as JPEG frames and driven by the phone's
 * human input. An agent's page is view-only until the phone takes control of it, keeps its own size, and is never closed
 * from here. Electron-free: the worker, the preference, the URL policy and the frame/tab publishing are injected.
 */
import { randomBytes } from 'node:crypto';

import type {
  DesktopBrowserPageDialog,
  DesktopBrowserTabControlResult,
  DesktopRemoteBrowserControl,
  DesktopRemoteBrowserStreamFrame,
  DesktopRemoteBrowserStreamOptions,
  DesktopRemoteBrowserTab,
} from '../../shared/contract';
import {
  EGO_BLOCKED_MESSAGE,
  EGO_DISABLED_MESSAGE,
  EGO_LOBBY_MESSAGE,
  EGO_NOT_RUNNING_MESSAGE,
  EGO_REMOTE_HOME_TAB_ID,
  EGO_REMOTE_TAB_PREFIX,
  EGO_TAB_GONE_MESSAGE,
  EGO_UNAVAILABLE_MESSAGE,
  EGO_VIEW_ONLY_MESSAGE,
  egoStartPage,
  egoUrlAllowed,
  isEgoRemoteTabId,
} from '../../shared/ego-remote';
import { BROWSER_DIALOG_BLOCKING, BROWSER_INPUT_FOCUS_MOVED } from '../../shared/browser-input-policy';
import type { DesktopRemoteBrowserFocusedField } from '../../shared/contract-browser';
import { createFocusMemory, type FocusReaderPage, readFocus } from '../browser/remote-field';
import { createSecretInput } from '../browser/remote-secret-input';
import { jpegSize } from './jpeg-size';
import type { EgoWorkerBridge, EgoWorkerEvent } from './worker-bridge';

export { EGO_BLOCKED_MESSAGE, EGO_DISABLED_MESSAGE, EGO_NOT_RUNNING_MESSAGE, EGO_UNAVAILABLE_MESSAGE };
export const EGO_STALE_DOCUMENT_MESSAGE = 'Browser page changed; input was not sent.';
export const EGO_AGENT_TAB_CLOSE_MESSAGE = 'A tab an agent works in cannot be closed from here.';
export const EGO_IDLE_MS = 60_000;
/** Control not kept for this long is over: as long as a stream not renewed lives. */
export const EGO_LEASE_MS = 4_000;
const POLL_MS = 2_000;
const NOT_RUNNING_RETRY_MS = 5_000;
const LOBBY_TITLE = 'Ego Lite';

export interface EgoRemoteDeps {
  /** The PC user's opt-in; off by default. */
  enabled(): boolean;
  /** Whether Ego Lite itself is running: the phone never launches it. */
  isEgoRunning(): Promise<boolean>;
  startBridge(): Promise<EgoWorkerBridge>;
  /** The existing http(s)-only URL policy; throws a refusal. */
  normalizeUrl(raw: string): string | Promise<string>;
  publishFrame(frame: DesktopRemoteBrowserStreamFrame): Promise<void>;
  /** The Ego tabs changed (`tabs()` is the new list). */
  tabsChanged(): void;
  /** The on-PC indicator while a phone views Ego Lite; `onStop` turns the opt-in off, `onUnseen` ends viewing without changing it. */
  showIndicator?(onStop: () => void, onUnseen: () => void): { close(): void };
  /** The PC-side Stop: turns the opt-in off. */
  disable(): void;
  idleMs?: number;
  pollMs?: number;
  leaseMs?: number;
}

type FitState = 'none' | 'settled' | 'failed';

interface View {
  options: DesktopRemoteBrowserStreamOptions;
  fit: FitState;
  screencast: boolean;
}

interface EgoTab {
  id: string;
  /** The launch it was listed by: nothing for it goes through another. */
  worker: EgoWorkerBridge;
  targetId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  documentSeq: number;
  navSeq: number;
  /** The top-level frame's id, once known: only its navigations are the page's address. */
  mainFrameId: string | null;
  blocked: boolean;
  frameSeq: number;
  viewSeq: number;
  dialogSeq: number;
  dialog: DesktopBrowserPageDialog | null;
  frameSize: { width: number; height: number };
  viewport: { width: number; height: number };
  view: View | null;
  fitChangesInFlight?: number;
  /** The agent's space this tab is in; null for the phone's own tabs. */
  agent: { spaceId: number; name: string } | null;
  /** The tab in front in its space. */
  front: boolean;
  /** An agent's tab: names the one phone that took control of it; null: view-only for all. */
  grant: string | null;
  lease: NodeJS.Timeout | null;
  /** The mouse press that reached an agent's page and was not released yet. */
  held: Record<string, unknown> | null;
  /** The presses, releases and keys sent to an agent's page have arrived. */
  settled: Promise<unknown>;
  arrivals: Set<() => void>;
  /** The last view's end still reaching an agent's page: the next view starts after it. */
  ending: Promise<unknown> | null;
  /** The focused field of the document shown; null until it is first asked for, and once control or the view ends. */
  focus: TabFocus | null;
}

interface TabFocus {
  /** As the phone is told; null: pending. */
  field: DesktopRemoteBrowserFocusedField | null;
  /** As it is now; null when it cannot be told. */
  read(): Promise<DesktopRemoteBrowserFocusedField | null>;
  ask(): void;
  /** Resolves once `field` is what the page said after all input sent, or it is over. */
  known(): Promise<void>;
  /** Input that can move the focus is about to be sent; the answer is called once it has arrived. */
  moving(plainTyping: boolean): () => void;
  end(): void;
}

/** The page cannot tell: whatever is typed may be a secret. */
const UNKNOWN_FIELD: DesktopRemoteBrowserFocusedField = { id: '', secret: true };
/** It has not yet. */
const PENDING_FIELD: DesktopRemoteBrowserFocusedField = { ...UNKNOWN_FIELD, pending: true };

interface EgoWorkerTab {
  targetId: string;
  title: string;
  url: string;
  active?: boolean;
  agent?: { spaceId: number; name: string };
}
class EgoUnavailableError extends Error {}

function sameStream(a: DesktopRemoteBrowserStreamOptions, b: DesktopRemoteBrowserStreamOptions): boolean {
  return a.maxWidth === b.maxWidth && a.maxHeight === b.maxHeight;
}

function sameFit(a: DesktopRemoteBrowserStreamOptions['fit'], b: DesktopRemoteBrowserStreamOptions['fit']): boolean {
  if (!a || !b) return !a && !b;
  return a.width === b.width && a.height === b.height && a.deviceScaleFactor === b.deviceScaleFactor;
}

const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};
const MODIFIER_BITS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, cmd: 4, shift: 8 };

/** A key that types on in a text field, or takes back what was typed. */
const typingKey = (key: string): boolean => [...key].length === 1 || /^(?:space|backspace|delete)$/iu.test(key);

/** CDP key events for one phone key press ("Enter", "Control+a", "a"). */
export function egoKeyEvents(raw: string): Array<Record<string, unknown>> {
  const parts = raw.split('+');
  const name = parts.pop() || '+';
  let modifiers = 0;
  for (const part of parts) modifiers |= MODIFIER_BITS[part.trim().toLowerCase()] ?? 0;
  const named = KEYS[name.toLowerCase()];
  if (!named && [...name].length !== 1) throw new Error(`unsupported key "${raw}"`);
  const character = [...name].length === 1 ? name : '';
  const spec = named ?? {
    key: character,
    code: /^[a-z]$/iu.test(character)
      ? `Key${character.toUpperCase()}`
      : /^[0-9]$/u.test(character)
        ? `Digit${character}`
        : '',
    keyCode: /^[a-z0-9]$/iu.test(character) ? character.toUpperCase().charCodeAt(0) : 0,
    text: character,
  };
  const base = {
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers,
  };
  const types = spec.text && (modifiers & ~MODIFIER_BITS.shift) === 0;
  return [
    { ...base, type: 'rawKeyDown' },
    ...(types ? [{ ...base, type: 'char', text: spec.text }] : []),
    { ...base, type: 'keyUp' },
  ];
}

export function createEgoRemote(deps: EgoRemoteDeps) {
  const idleMs = deps.idleMs ?? EGO_IDLE_MS;
  const pollMs = deps.pollMs ?? POLL_MS;
  const leaseMs = deps.leaseMs ?? EGO_LEASE_MS;
  const tabs = new Map<string, EgoTab>();
  const tabsByAddress = new Map<string, EgoTab>();
  const addressKey = (targetId: string, space?: number): string => `${space ?? ''}\u0000${targetId}`;
  const addTab = (tab: EgoTab): void => {
    tabs.set(tab.id, tab);
    tabsByAddress.set(addressKey(tab.targetId, tab.agent?.spaceId), tab);
  };
  const removeTab = (tab: EgoTab): void => {
    tabs.delete(tab.id);
    const key = addressKey(tab.targetId, tab.agent?.spaceId);
    if (tabsByAddress.get(key) === tab) tabsByAddress.delete(key);
  };
  /** The targets a phone's own tabs were opened in: Ego Lite may open one in its start page, which it leaves at once. */
  const opened = new Set<string>();
  let bridge: EgoWorkerBridge | null = null;
  let starting: Promise<EgoWorkerBridge> | null = null;
  let unsubscribe: Array<() => void> = [];
  let lobby: { options: DesktopRemoteBrowserStreamOptions } | null = null;
  let unavailable: { message: string; at: number } | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let indicator: { close(): void } | null = null;
  let syncing: Promise<void> | null = null;
  /** Bumped by every shutdown: a launch that began before one never installs its worker. */
  let epoch = 0;
  let lobbySeq = 0;
  /** A view keeps the list up to date. Without one a listed tab may be gone and an agent's missing: the lobby is then
   *  listed as loading, and a pane waits for the list before it picks a tab. */
  let listKept = false;
  const setListKept = (next: boolean): void => {
    if (listKept === next) return;
    listKept = next;
    deps.tabsChanged();
  };
  /** A start page nobody opened is no tab to a phone; its space needs it, so it is left out and not closed. */
  const shown = (tab: EgoTab): boolean => !egoStartPage(tab.url) || (!tab.agent && opened.has(tab.targetId));
  const listed = (): DesktopRemoteBrowserTab[] =>
    deps.enabled()
      ? [
          { id: EGO_REMOTE_HOME_TAB_ID, title: LOBBY_TITLE, url: '', loading: !listKept },
          ...[...tabs.values()].filter(shown).map(({ id, title, url, loading, blocked, agent, front }) => ({
            id,
            // A refused page is facts only: its address (a data: payload, a local path) and title are not sent.
            ...(blocked ? { title: EGO_BLOCKED_MESSAGE, url: '' } : { title, url }),
            loading,
            ...(agent ? { owner: agent.name } : {}),
            ...(agent && front ? { front: true as const } : {}),
          })),
        ]
      : [];

  const viewerCount = (): number => (lobby ? 1 : 0) + [...tabs.values()].filter((tab) => tab.view).length;
  const driven = (tab: EgoTab): boolean => !tab.agent || tab.grant !== null;
  const drivable = (tab: EgoTab): boolean => !tab.blocked && driven(tab);

  function frameOf(tab: EgoTab, extra: Partial<DesktopRemoteBrowserStreamFrame> = {}): DesktopRemoteBrowserStreamFrame {
    tab.frameSeq += 1;
    return {
      frameId: `${tab.id}:${tab.frameSeq}`,
      sessionId: tab.id,
      seq: tab.frameSeq,
      documentId: `p1:${tab.documentSeq}`,
      url: tab.blocked ? '' : tab.url,
      title: tab.blocked ? EGO_BLOCKED_MESSAGE : tab.title,
      loading: tab.loading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      width: tab.frameSize.width,
      height: tab.frameSize.height,
      viewportWidth: tab.viewport.width,
      viewportHeight: tab.viewport.height,
      ...(tab.blocked ? { notice: true as const } : {}),
      ...(tab.agent ? { agent: { name: tab.agent.name } } : {}),
      // Only whoever drives an agent's page can answer its dialog.
      ...(tab.dialog && drivable(tab) ? { dialog: tab.dialog } : {}),
      // View-only it is never read: `pending` for good, so that a phone taking control starts masked.
      ...(tab.blocked ? {} : { focusedField: tab.focus?.field ?? PENDING_FIELD }),
      ...(tab.view?.fit === 'settled' ? { fitSettled: true as const } : {}),
      ...(tab.view?.fit === 'failed' ? { fitFailed: true as const } : {}),
      ...extra,
    };
  }

  const statusFrame = (sessionId: string, title: string): DesktopRemoteBrowserStreamFrame => ({
    frameId: `${sessionId}:status`,
    sessionId,
    seq: 0,
    documentId: 'p1:1',
    url: '',
    title,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    width: 0,
    height: 0,
    viewportWidth: 0,
    viewportHeight: 0,
    // Nothing here is fitted: a phone waiting for its fit stops waiting and shows the message.
    fitFailed: true,
    notice: true,
  });

  const publish = (frame: DesktopRemoteBrowserStreamFrame): void =>
    void deps.publishFrame(frame).catch(() => undefined);

  /** How the worker is told a tab: an agent's page is only ever reached in the space it was listed in. */
  const addressOf = (tab: EgoTab): Record<string, unknown> => ({
    targetId: tab.targetId,
    ...(tab.agent ? { space: tab.agent.spaceId } : {}),
  });

  /** Resolves once `sent` has reached the page. A dialog holds the page's answer back: its opening says as much. */
  function arrival(tab: EgoTab, sent: Promise<unknown>): Promise<void> {
    sent.catch(() => undefined);
    if (tab.dialog) return Promise.resolve();
    return new Promise((resolve) => {
      const arrived = () => {
        tab.arrivals.delete(arrived);
        resolve();
      };
      tab.arrivals.add(arrived);
      sent.then(arrived, arrived);
    });
  }

  /** Input is done once it has reached the page; a refusal of it is still told. */
  async function delivered(tab: EgoTab, sent: Promise<unknown>): Promise<void> {
    await Promise.race([sent, arrival(tab, sent)]);
  }

  /** Which field of the tab's document has the focus, as the in-app browser's remote view reads it. It lasts as long as
   *  that document, the view and the control it is read under: nothing more is asked of the page after either. */
  function focusOn(tab: EgoTab): TabFocus {
    if (tab.focus) return tab.focus;
    const memory = createFocusMemory();
    memory.mainFrame = tab.mainFrameId ?? '';
    const live = (): boolean =>
      tabs.get(tab.id) === tab && tab.focus === focus && tab.view !== null && drivable(tab);
    const reader: FocusReaderPage = {
      port: {
        sendCommand: (method, params) =>
          live() ? cdp(tab, method, params) : Promise.reject(new Error(EGO_STALE_DOCUMENT_MESSAGE)),
      },
      sessions: () => undefined,
      focusedFrame: () => null,
    };
    let inputs = 0;
    /** Nothing that can move the focus was sent since the page last told. */
    let fresh = false;
    /** An input was sent or arrived since the read under way began: its answer may be from before. */
    let moved = false;
    let reading = false;
    let again = false;
    let waiting: Array<() => void> = [];
    const wake = (): void => {
      const due = waiting;
      waiting = [];
      for (const go of due) go();
    };
    const look = async (): Promise<void> => {
      reading = true;
      while (again && live()) {
        again = false;
        moved = false;
        const field = (await readFocus(reader, memory)) ?? UNKNOWN_FIELD;
        if (!live()) break;
        if (moved || inputs) continue;
        fresh = true;
        if (focus.field?.id !== field.id || focus.field.secret !== field.secret) {
          focus.field = field;
          publish(frameOf(tab));
        }
        wake();
      }
      reading = false;
      if (!live()) wake();
    };
    const focus: TabFocus = {
      field: null,
      async read() {
        if (tab.dialog) throw new Error(BROWSER_DIALOG_BLOCKING);
        const found = readFocus(reader, memory);
        await arrival(tab, found);
        if (tab.dialog) throw new Error(BROWSER_DIALOG_BLOCKING);
        const field = await found;
        if (!live()) throw new Error(tab.agent && !tab.grant ? EGO_VIEW_ONLY_MESSAGE : EGO_STALE_DOCUMENT_MESSAGE);
        return field;
      },
      ask() {
        again = true;
        if (!reading) void look();
      },
      async known() {
        while (!fresh && live()) {
          if (!reading && !inputs) focus.ask();
          await new Promise<void>((resolve) => waiting.push(resolve));
        }
      },
      moving(plainTyping) {
        inputs += 1;
        moved = true;
        fresh = false;
        // A secret field stays told: its line is masked, and text named for it is checked against the page.
        if (!plainTyping && focus.field?.secret === false) {
          focus.field = null;
          if (live()) publish(frameOf(tab));
        }
        return () => {
          inputs -= 1;
          moved = true;
        };
      },
      end: wake,
    };
    tab.focus = focus;
    return focus;
  }

  function forgetFocus(tab: EgoTab): void {
    const { focus } = tab;
    tab.focus = null;
    focus?.end();
  }

  /** The focus may have moved. A dialog holds the page's answer back: it is asked once that has closed. */
  function readField(tab: EgoTab): void {
    if (tabs.get(tab.id) === tab && tab.view && !tab.dialog && drivable(tab)) focusOn(tab).ask();
  }

  /** Sends input that can move the focus: the phone is told so before the page has it, and the field is read after. */
  async function movingFocus(tab: EgoTab, plainTyping: boolean, send: () => Promise<unknown>): Promise<void> {
    const arrived = focusOn(tab).moving(plainTyping);
    const sent = send();
    try {
      await delivered(tab, sent);
    } finally {
      arrived();
      // Held by a dialog, it goes on once that has closed.
      if (tab.dialog) void sent.catch(() => undefined).then(() => readField(tab));
      readField(tab);
    }
  }

  const dispatchSecret = createSecretInput((focus: TabFocus) => focus.read());

  /** A press, release or key sent to an agent's page: control passes on, and our session ends, only after it. */
  function settle(tab: EgoTab, sent: Promise<unknown>): void {
    if (!tab.agent) return;
    const arrived = arrival(tab, sent);
    tab.settled = tab.settled.then(() => arrived);
  }

  /** Control of an agent's page ends at once; resolves when a press still held on it is released. */
  function dropControl(tab: EgoTab): Promise<unknown> {
    const { held, worker } = tab;
    tab.grant = null;
    forgetFocus(tab);
    tab.held = null;
    if (tab.lease) clearTimeout(tab.lease);
    tab.lease = null;
    if (held) {
      const params = { ...held, type: 'mouseReleased', buttons: 0 };
      tab.settled = tab.settled.then(() =>
        arrival(tab, worker.request('cdp', { ...addressOf(tab), method: 'Input.dispatchMouseEvent', params }))
      );
    }
    return tab.settled;
  }

  /** The phone in control must keep saying so: one that vanished while another still watches gives control back. */
  function renewLease(tab: EgoTab): void {
    if (tab.lease) clearTimeout(tab.lease);
    tab.lease = setTimeout(() => {
      void dropControl(tab);
      if (tab.view) publish(frameOf(tab));
    }, leaseMs);
    tab.lease.unref?.();
  }

  /** One phone takes, keeps or returns control of an agent's page, named by the grant it made up for it. */
  async function changeControl(tabId: string, change: 'take' | 'keep' | 'return', grant?: string): Promise<void> {
    const tab = tabs.get(tabId);
    if (change === 'return') {
      if (!tab?.grant || tab.grant !== grant) return;
      void dropControl(tab);
      // A still page sends no frame of its own: this one takes back what only the phone in control is shown.
      if (tab.view) publish(frameOf(tab));
      return;
    }
    if (!tab) throw new Error(EGO_TAB_GONE_MESSAGE);
    if (!tab.agent) return;
    if (change === 'keep') {
      if (!tab.grant || tab.grant !== grant) throw new Error(EGO_VIEW_ONLY_MESSAGE);
      renewLease(tab);
      return;
    }
    if (!grant || !tab.view) throw new Error('Open the tab before taking control.');
    if (tab.blocked) throw new Error(EGO_BLOCKED_MESSAGE);
    void dropControl(tab);
    tab.grant = grant;
    await tab.settled;
    if (tab.grant !== grant) throw new Error(EGO_VIEW_ONLY_MESSAGE);
    renewLease(tab);
    publish(frameOf(tab));
    readField(tab);
    void refreshHistory(tab);
  }

  function updateIndicator(): void {
    if (viewerCount() > 0 && !indicator && deps.showIndicator) {
      indicator = deps.showIndicator(
        () => deps.disable(),
        () => void lost(EGO_UNAVAILABLE_MESSAGE)
      );
    } else if (viewerCount() === 0 && indicator) {
      indicator.close();
      indicator = null;
    }
  }

  function clearTimers(): void {
    if (idleTimer) clearTimeout(idleTimer);
    if (pollTimer) clearInterval(pollTimer);
    idleTimer = null;
    pollTimer = null;
  }

  /** Ends the worker and forgets its tabs (their ids belong to this launch). */
  async function shutdown(): Promise<void> {
    epoch += 1;
    lobbySeq += 1;
    clearTimers();
    const releases = [...tabs.values()].filter((tab) => tab.agent).map(dropControl);
    for (const tab of tabs.values()) forgetFocus(tab);
    for (const off of unsubscribe) off();
    unsubscribe = [];
    const current = bridge;
    bridge = null;
    starting = null;
    syncing = null;
    tabs.clear();
    tabsByAddress.clear();
    opened.clear();
    listKept = false;
    lobby = null;
    updateIndicator();
    if (releases.length) await Promise.all(releases);
    await current?.dispose().catch(() => undefined);
  }
  function viewersChanged(): void {
    updateIndicator();
    if (viewerCount() === 0) setListKept(false);
    if (viewerCount() > 0) {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
    } else if (bridge && !idleTimer) {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        void shutdown().then(() => deps.tabsChanged());
      }, idleMs);
      idleTimer.unref?.();
    }
  }

  /** The worker ended or Ego Lite went away: every viewer is told, in facts. */
  async function lost(message: string): Promise<void> {
    const viewed = [...tabs.values()].filter((tab) => tab.view).map((tab) => tab.id);
    const lobbyViewed = lobby !== null;
    await shutdown();
    for (const id of viewed) publish(statusFrame(id, message));
    if (lobbyViewed) publish(statusFrame(EGO_REMOTE_HOME_TAB_ID, message));
    deps.tabsChanged();
  }

  async function launch(): Promise<EgoWorkerBridge> {
    const mine = epoch;
    const cancelled = (): boolean => mine !== epoch || !deps.enabled();
    if (!(await deps.isEgoRunning())) throw new EgoUnavailableError(EGO_NOT_RUNNING_MESSAGE);
    if (cancelled()) throw new Error(EGO_DISABLED_MESSAGE);
    let started: EgoWorkerBridge;
    try {
      started = await deps.startBridge();
    } catch {
      throw new EgoUnavailableError(EGO_UNAVAILABLE_MESSAGE);
    }
    if (cancelled()) {
      await started.dispose().catch(() => undefined);
      throw new Error(EGO_DISABLED_MESSAGE);
    }
    try {
      await started.request('status');
    } catch (error) {
      await started.dispose().catch(() => undefined);
      throw new EgoUnavailableError(
        (error as Error).message === 'ego_unavailable' ? EGO_NOT_RUNNING_MESSAGE : EGO_UNAVAILABLE_MESSAGE
      );
    }
    if (cancelled()) {
      await started.dispose().catch(() => undefined);
      throw new Error(EGO_DISABLED_MESSAGE);
    }
    unsubscribe = [
      started.onEvent((event) => onEvent(event)),
      started.onExit(() => {
        if (bridge === started) void lost(EGO_UNAVAILABLE_MESSAGE);
      }),
    ];
    bridge = started;
    return started;
  }

  async function ensureBridge(): Promise<EgoWorkerBridge> {
    if (!deps.enabled()) throw new Error(EGO_DISABLED_MESSAGE);
    if (bridge) return bridge;
    // A phone renews its view every couple of seconds: a PC where Ego Lite is down is not asked again each time.
    if (unavailable && Date.now() - unavailable.at < NOT_RUNNING_RETRY_MS) {
      throw new EgoUnavailableError(unavailable.message);
    }
    if (starting) return starting;
    const attempt: Promise<EgoWorkerBridge> = launch()
      .then((started) => {
        unavailable = null;
        return started;
      })
      .catch((error: unknown) => {
        if (error instanceof EgoUnavailableError) unavailable = { message: error.message, at: Date.now() };
        throw error;
      })
      .finally(() => {
        // A shutdown already replaced this attempt: it must not clear a newer one.
        if (starting === attempt) starting = null;
      });
    starting = attempt;
    return attempt;
  }

  async function request(
    worker: EgoWorkerBridge,
    op: string,
    body: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    try {
      return await worker.request(op, body);
    } catch (error) {
      if ((error as Error).message === 'ego_unavailable') {
        // One that ended before this answer came says nothing of the worker that took its place.
        if (worker === bridge) await lost(EGO_NOT_RUNNING_MESSAGE);
        throw new EgoUnavailableError(EGO_NOT_RUNNING_MESSAGE);
      }
      // The tab left the worker's TaskSpace: forget it.
      if ((error as Error).message === 'target_not_in_space' && worker === bridge) void sync(worker).catch(() => undefined);
      throw error;
    }
  }

  /** Whoever began on a worker that has ended goes no further, on it or on the one after it. */
  function requireWorker(worker: EgoWorkerBridge): void {
    if (!deps.enabled()) throw new Error(EGO_DISABLED_MESSAGE);
    if (worker !== bridge) throw new Error(EGO_TAB_GONE_MESSAGE);
  }

  const cdp = async (tab: EgoTab, method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    requireWorker(tab.worker);
    return (await request(tab.worker, 'cdp', { ...addressOf(tab), method, params })).result;
  };

  const mint = (): string => `${EGO_REMOTE_TAB_PREFIX}${randomBytes(9).toString('base64url')}`;

  /** An agent's page is asked only under control: view-only, the back and forward buttons are off whatever it says. */
  async function refreshHistory(tab: EgoTab): Promise<void> {
    if (!driven(tab)) return;
    const { grant } = tab;
    try {
      const history = (await cdp(tab, 'Page.getNavigationHistory')) as { currentIndex?: number; entries?: unknown[] };
      const index = Number(history?.currentIndex);
      const count = Array.isArray(history?.entries) ? history.entries.length : 0;
      const back = index > 0;
      const forward = index >= 0 && index < count - 1;
      if (tab.grant !== grant || (tab.canGoBack === back && tab.canGoForward === forward)) return;
      tab.canGoBack = back;
      tab.canGoForward = forward;
      if (tab.agent && tab.view) publish(frameOf(tab));
    } catch {
      // The page is gone or busy: the next navigation asks again.
    }
  }

  async function mainFrameIdOf(tab: EgoTab): Promise<string | null> {
    try {
      const tree = (await cdp(tab, 'Page.getFrameTree')) as { frameTree?: { frame?: { id?: unknown } } };
      const id = tree?.frameTree?.frame?.id;
      return typeof id === 'string' ? id : null;
    } catch {
      return null;
    }
  }

  async function startScreencast(tab: EgoTab): Promise<void> {
    const view = tab.view;
    if (!view || view.screencast || tab.blocked) return;
    const mine = epoch;
    view.screencast = true;
    const { maxWidth, maxHeight } = view.options;
    try {
      await cdp(tab, 'Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth, maxHeight, everyNthFrame: 1 });
    } catch (error) {
      // Not running: the next renewal starts it again.
      view.screencast = false;
      throw error;
    }
    if (mine !== epoch || tabs.get(tab.id) !== tab) return;
    // It began after its view had ended, or after its page became one that is not shown: it is ended again.
    if (!tab.view) {
      if (tab.agent) letGo(tab);
      else void cdp(tab, 'Page.stopScreencast').catch(() => undefined);
    } else if (tab.view === view && tab.blocked) {
      await stopScreencast(tab);
    }
  }

  async function stopScreencast(tab: EgoTab): Promise<void> {
    if (!tab.view?.screencast) return;
    tab.view.screencast = false;
    await cdp(tab, 'Page.stopScreencast').catch(() => undefined);
  }

  /** A main-frame address arrived: a refused one stops the picture and leaves facts only. */
  async function applyUrl(tab: EgoTab, url: string): Promise<void> {
    tab.navSeq += 1;
    tab.url = url;
    const blocked = !egoUrlAllowed(url);
    if (blocked || blocked !== tab.blocked) tab.title = '';
    if (blocked === tab.blocked) return;
    tab.blocked = blocked;
    // Its bar, and so the way to return control, is gone with the page.
    if (blocked && tab.grant) void dropControl(tab);
    if (blocked) forgetFocus(tab);
    if (!tab.view) return;
    if (blocked) {
      await stopScreencast(tab);
      if (tabs.get(tab.id) === tab && tab.view && tab.blocked) publish(frameOf(tab));
    } else {
      await startScreencast(tab).catch(() => undefined);
    }
  }

  function onEvent({ targetId, space, method, params }: EgoWorkerEvent): void {
    const tab = tabsByAddress.get(addressKey(targetId, space));
    if (!tab) return;
    if (method === 'Ego.sessionInvalidated') {
      const view = tab.view;
      if (view) {
        view.screencast = false;
        if (!tab.blocked) {
          const seq = tab.viewSeq;
          const mine = epoch;
          void (async () => {
            if (view.options.fit) await applyFit(tab, view, view.options);
            if (mine !== epoch || tabs.get(tab.id) !== tab || tab.viewSeq !== seq || tab.view !== view) return;
            await startScreencast(tab);
            readField(tab);
          })().catch(() => undefined);
        }
      }
      return;
    }
    if (method === 'Page.screencastFrame') {
      const data = typeof params.data === 'string' ? params.data : '';
      const ack = () =>
        void cdp(tab, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
      // An agent's page nobody views: its session is being ended, and an ack would only open another.
      if (tab.agent && !tab.view) return;
      if (!tab.view?.screencast || tab.blocked || !data) {
        ack();
        return;
      }
      const metadata = (params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number };
      const fitted = tab.view.options.fit;
      const size = jpegSize(data);
      const viewportWidth = Number(metadata.deviceWidth) || fitted?.width || size?.width || 1;
      const viewportHeight = Number(metadata.deviceHeight) || fitted?.height || size?.height || 1;
      tab.frameSize = { width: size?.width ?? viewportWidth, height: size?.height ?? viewportHeight };
      tab.viewport = { width: viewportWidth, height: viewportHeight };
      publish(frameOf(tab, { image: { mimeType: 'image/jpeg', data } }));
      ack();
      return;
    }
    if (method === 'Page.frameNavigated') {
      const frame = (params.frame ?? {}) as { id?: string; parentId?: string; url?: string };
      if (frame.parentId) return;
      tab.mainFrameId = typeof frame.id === 'string' ? frame.id : tab.mainFrameId;
      tab.documentSeq += 1;
      tab.dialog = null;
      forgetFocus(tab);
      void applyUrl(tab, String(frame.url ?? '')).then(() => {
        deps.tabsChanged();
        if (tab.view && drivable(tab)) publish(frameOf(tab));
        readField(tab);
        return refreshHistory(tab);
      });
      return;
    }
    if (method === 'Page.navigatedWithinDocument') {
      const frameId = typeof params.frameId === 'string' ? params.frameId : '';
      const documentSeq = tab.documentSeq;
      const navSeq = tab.navSeq;
      void (async () => {
        // A child frame's same-document navigation is not the page's address.
        if (!tab.mainFrameId) {
          const resolved = await mainFrameIdOf(tab);
          if (tabs.get(tab.id) !== tab || tab.documentSeq !== documentSeq || tab.navSeq !== navSeq) return;
          tab.mainFrameId = resolved;
        }
        if (tabs.get(tab.id) !== tab || tab.documentSeq !== documentSeq || tab.navSeq !== navSeq) return;
        if (!frameId || frameId !== tab.mainFrameId) return;
        await applyUrl(tab, String(params.url ?? tab.url));
        if (tabs.get(tab.id) !== tab) return;
        deps.tabsChanged();
        await refreshHistory(tab);
      })().catch(() => undefined);
      return;
    }
    if (method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') {
      const frameId = typeof params.frameId === 'string' ? params.frameId : '';
      if (!frameId) return;
      const loading = method === 'Page.frameStartedLoading';
      const applyLoading = () => {
        if (tab.loading !== loading) {
          tab.loading = loading;
          deps.tabsChanged();
        }
        if (loading) return;
        readField(tab);
        void refreshHistory(tab);
      };
      if (tab.mainFrameId) {
        if (frameId === tab.mainFrameId) applyLoading();
        return;
      }
      const documentSeq = tab.documentSeq;
      void (async () => {
        const resolved = await mainFrameIdOf(tab);
        if (tabs.get(tab.id) !== tab || tab.documentSeq !== documentSeq) return;
        if (!tab.mainFrameId) tab.mainFrameId = resolved;
        if (frameId === tab.mainFrameId) applyLoading();
      })().catch(() => undefined);
      return;
    }
    if (method === 'Page.javascriptDialogOpening') {
      for (const arrived of tab.arrivals) arrived();
      tab.dialogSeq += 1;
      const type = typeof params.type === 'string' ? params.type : 'alert';
      const message = type === 'beforeunload' ? '' : String(params.message ?? '');
      const defaultPrompt = type === 'prompt' && typeof params.defaultPrompt === 'string' ? params.defaultPrompt : undefined;
      tab.dialog = {
        id: `dialog_${tab.dialogSeq}`,
        type,
        message,
        ...(defaultPrompt !== undefined ? { defaultPrompt } : {}),
      };
      if (tab.view && !tab.blocked) publish(frameOf(tab));
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      if (!tab.dialog) return;
      tab.dialog = null;
      if (tab.view && !tab.blocked) publish(frameOf(tab));
      readField(tab);
    }
  }

  function sync(worker: EgoWorkerBridge): Promise<void> {
    if (syncing) return syncing;
    const mine = epoch;
    const run = (async () => {
      let changed = false;
      let gone = false;
      const { tabs: entries, unanswered = [] } = (await request(worker, 'tabs')) as {
        tabs: EgoWorkerTab[];
        unanswered?: number[];
      };
      if (mine !== epoch) return;
      const seen = new Set<EgoTab>();
      for (const entry of entries) {
        // A target that moved to another space is another tab: nothing granted or viewed there carries over.
        const space = entry.agent?.spaceId;
        let tab = tabsByAddress.get(addressKey(entry.targetId, space));
        if (!tab) {
          tab = {
            id: mint(),
            worker,
            targetId: entry.targetId,
            url: '',
            title: '',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            documentSeq: 1,
            navSeq: 0,
            mainFrameId: null,
            blocked: false,
            frameSeq: 0,
            viewSeq: 0,
            dialogSeq: 0,
            dialog: null,
            frameSize: { width: 0, height: 0 },
            viewport: { width: 0, height: 0 },
            view: null,
            agent: entry.agent ?? null,
            front: false,
            grant: null,
            lease: null,
            held: null,
            settled: Promise.resolve(),
            arrivals: new Set(),
            ending: null,
            focus: null,
          };
          addTab(tab);
          changed = true;
        }
        seen.add(tab);
        if (tab.agent && entry.agent && tab.agent.name !== entry.agent.name) {
          tab.agent = entry.agent;
          changed = true;
          if (tab.view) publish(frameOf(tab));
        }
        if (tab.front !== Boolean(entry.active)) {
          tab.front = Boolean(entry.active);
          changed = true;
        }
        if (tab.url !== entry.url) {
          changed = true;
          await applyUrl(tab, entry.url);
          if (mine !== epoch) return;
        }
        const nextTitle = tab.blocked || !egoUrlAllowed(entry.url) ? '' : entry.title;
        if (tab.title !== nextTitle) {
          tab.title = nextTitle;
          changed = true;
        }
      }
      const removedViewed: string[] = [];
      for (const [id, tab] of [...tabs]) {
        if (seen.has(tab) || (tab.agent && unanswered.includes(tab.agent.spaceId))) continue;
        if (tab.view) removedViewed.push(id);
        tab.viewSeq += 1;
        void dropControl(tab);
        tab.view = null;
        removeTab(tab);
        changed = true;
        gone = true;
      }
      if (changed) deps.tabsChanged();
      // The last viewed tab may be the one that went: the indicator, polling and idle timer follow the viewers. After
      // the list, which its viewer picks the next tab from.
      if (gone) viewersChanged();
      for (const id of removedViewed) publish(statusFrame(id, EGO_TAB_GONE_MESSAGE));
    })().finally(() => {
      if (syncing === run) syncing = null;
    });
    syncing = run;
    return run;
  }

  function startPolling(): void {
    const worker = bridge;
    if (pollTimer || !worker) return;
    pollTimer = setInterval(() => void sync(worker).catch(() => undefined), pollMs);
    pollTimer.unref?.();
  }

  async function applyFit(tab: EgoTab, view: View, options: DesktopRemoteBrowserStreamOptions): Promise<void> {
    tab.fitChangesInFlight = (tab.fitChangesInFlight ?? 0) + 1;
    try {
      if (options.fit == null) {
        await cdp(tab, 'Emulation.clearDeviceMetricsOverride').catch(() => undefined);
        view.fit = 'none';
        return;
      }
      const { width, height, deviceScaleFactor } = options.fit;
      try {
        await cdp(tab, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
        view.fit = 'settled';
      } catch {
        view.fit = 'failed';
      }
    } finally {
      tab.fitChangesInFlight = Math.max(0, (tab.fitChangesInFlight ?? 1) - 1);
    }
  }

  /** An agent's page is let go: the next view of it starts once our session there has ended. */
  function letGo(tab: EgoTab): void {
    const ending: Promise<unknown> = Promise.all([tab.ending, dropControl(tab)])
      .then(() => tab.worker.request('detach', addressOf(tab)))
      .catch(() => undefined)
      .finally(() => {
        if (tab.ending === ending) tab.ending = null;
      });
    tab.ending = ending;
  }

  /** Starts a view's picture; a view whose picture cannot start is over. */
  async function startPicture(tab: EgoTab, view: View, stale: () => boolean): Promise<void> {
    try {
      await startScreencast(tab);
      if (!stale() && tab.view === view) readField(tab);
    } catch (error) {
      if (!stale() && tab.view === view) {
        tab.view = null;
        if (tab.agent) letGo(tab);
        else forgetFocus(tab);
        viewersChanged();
      }
      throw error;
    }
  }

  async function startTabView(
    tab: EgoTab,
    asked: DesktopRemoteBrowserStreamOptions,
    seq = ++tab.viewSeq,
    mine = epoch
  ): Promise<void> {
    const stale = (): boolean => mine !== epoch || tabs.get(tab.id) !== tab || tab.viewSeq !== seq;
    // An agent's page keeps its own size: a fit asked for it is answered as failed, and nothing is emulated.
    const options = tab.agent ? { maxWidth: asked.maxWidth, maxHeight: asked.maxHeight } : asked;
    const refusedFit: FitState = tab.agent && asked.fit ? 'failed' : 'none';
    while (tab.ending) {
      await tab.ending;
      if (stale()) return;
    }
    const previous = tab.view;
    if (tab.agent && previous && previous.fit !== refusedFit) {
      previous.fit = refusedFit;
      if (refusedFit === 'failed') publish(frameOf(tab));
    }
    const hadFit = !tab.agent && previous && (previous.fit !== 'none' || previous.options.fit != null);
    const fitPending = (tab.fitChangesInFlight ?? 0) > 0;
    if (
      previous &&
      !fitPending &&
      sameStream(previous.options, options) &&
      (options.fit ? sameFit(previous.options.fit, options.fit) : !hadFit)
    ) {
      // A picture that failed to start is started again by the renewal.
      await startPicture(tab, previous, stale);
      return;
    }
    if (previous) {
      await stopScreencast(tab);
      if (stale()) return;
    }
    const view: View = {
      options: { ...options, fit: options.fit ?? undefined },
      fit: refusedFit,
      screencast: false,
    };
    if (options.fit || hadFit || fitPending) await applyFit(tab, view, options);
    if (stale()) {
      if (
        options.fit &&
        tabs.get(tab.id) === tab &&
        mine === epoch &&
        (!tab.view || (tab.view.fit === 'none' && !tab.view.options.fit))
      ) {
        void cdp(tab, 'Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      }
      return;
    }
    tab.view = view;
    viewersChanged();
    startPolling();
    setListKept(true);
    if (tab.blocked) {
      publish(frameOf(tab));
      return;
    }
    await startPicture(tab, view, stale);
    if (stale() || tab.blocked) return;
    // An agent's tab says at once whose it is and that it is view-only; a refused fit is told at once too.
    if (tab.agent || view.fit === 'failed') publish(frameOf(tab));
  }

  async function startLobby(options: DesktopRemoteBrowserStreamOptions): Promise<void> {
    if (lobby !== null && bridge !== null) {
      lobby = { options };
      return;
    }
    const seq = ++lobbySeq;
    const mine = epoch;
    const worker = await ensureBridge();
    if (seq !== lobbySeq || mine !== epoch || !deps.enabled()) return;
    await sync(worker);
    if (seq !== lobbySeq || mine !== epoch || !deps.enabled()) return;
    lobby = { options };
    startPolling();
    viewersChanged();
    setListKept(true);
    publish(statusFrame(EGO_REMOTE_HOME_TAB_ID, EGO_LOBBY_MESSAGE));
  }

  function stopView(tabId: string): void {
    if (tabId === EGO_REMOTE_HOME_TAB_ID) {
      lobbySeq += 1;
      lobby = null;
    } else {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.viewSeq += 1;
      if (!tab.view) return;
      if (tab.agent) {
        tab.view = null;
        letGo(tab);
      } else {
        void stopScreencast(tab);
        void cdp(tab, 'Emulation.clearDeviceMetricsOverride').catch(() => undefined);
        tab.view = null;
        forgetFocus(tab);
      }
    }
    viewersChanged();
  }

  function requireTab(tabId: string): EgoTab {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(EGO_TAB_GONE_MESSAGE);
    return tab;
  }

  async function createTab(url: string): Promise<EgoTab> {
    const worker = await ensureBridge();
    requireWorker(worker);
    const { targetId } = (await request(worker, 'createTab', { url })) as { targetId: string };
    requireWorker(worker);
    opened.add(targetId);
    await sync(worker);
    const candidate = tabsByAddress.get(addressKey(targetId, undefined));
    const tab = candidate && candidate.worker === worker ? candidate : undefined;
    if (!tab) throw new Error(EGO_TAB_GONE_MESSAGE);
    // A start page it was opened in was known, but not listed until now.
    deps.tabsChanged();
    return tab;
  }

  async function navigate(tab: EgoTab, raw: string, allowed: () => void): Promise<void> {
    const url = await deps.normalizeUrl(raw);
    if (!/^https?:\/\//iu.test(url)) throw new Error('Only http and https addresses can be opened.');
    allowed();
    await delivered(tab, cdp(tab, 'Page.navigate', { url }));
  }

  async function moveInHistory(tab: EgoTab, step: -1 | 1, allowed: () => void): Promise<void> {
    const history = (await cdp(tab, 'Page.getNavigationHistory')) as {
      currentIndex: number;
      entries: Array<{ id: number }>;
    };
    const entry = history.entries[history.currentIndex + step];
    allowed();
    if (entry) await delivered(tab, cdp(tab, 'Page.navigateToHistoryEntry', { entryId: entry.id }));
  }

  async function page(tab: EgoTab, control: DesktopRemoteBrowserControl, allowed: () => void): Promise<void> {
    if (!('documentId' in control)) return;
    const current = (): void => {
      if (control.documentId !== `p1:${tab.documentSeq}`) throw new Error(EGO_STALE_DOCUMENT_MESSAGE);
      if (tab.blocked) throw new Error(EGO_BLOCKED_MESSAGE);
    };
    current();
    const send = (method: string, params: Record<string, unknown>): Promise<void> =>
      delivered(tab, cdp(tab, method, params));
    const typed = async (sent: () => Promise<unknown>): Promise<void> => {
      const focus = focusOn(tab);
      const key = control.type === 'key' ? control.key : null;
      if (key === null && control.secretField === undefined) {
        // The phone took it for plain text: it waits for what the last input did, and a secret field gets none of it.
        if (tab.dialog) throw new Error(BROWSER_DIALOG_BLOCKING);
        await arrival(tab, focus.known());
        allowed();
        current();
        if (tab.dialog) throw new Error(BROWSER_DIALOG_BLOCKING);
        if (focus.field?.secret !== false) throw new Error(BROWSER_INPUT_FOCUS_MOVED);
      }
      await dispatchSecret(focus, control, () => {
        allowed();
        current();
        const plain = focus.field?.secret === false && focus.field.id !== '';
        return movingFocus(tab, plain && (key === null || typingKey(key)), sent);
      });
    };
    switch (control.type) {
      case 'pointer': {
        const params = {
          type: control.phase,
          x: control.x,
          y: control.y,
          button: control.button,
          buttons: control.buttons,
          modifiers: control.modifiers,
          clickCount: control.clickCount,
        };
        if (control.phase === 'mouseMoved') {
          await send('Input.dispatchMouseEvent', params);
          return;
        }
        await movingFocus(tab, false, () => {
          const sent = cdp(tab, 'Input.dispatchMouseEvent', params);
          if (tab.agent && control.phase === 'mousePressed') tab.held = params;
          else if (control.phase === 'mouseReleased') tab.held = null;
          settle(tab, sent);
          return sent;
        });
        return;
      }
      case 'wheel':
        await send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: control.x,
          y: control.y,
          deltaX: control.deltaX,
          deltaY: control.deltaY,
        });
        return;
      case 'text':
        await typed(() => cdp(tab, 'Input.insertText', { text: control.text }));
        return;
      case 'key':
        await typed(() => {
          const { grant } = tab;
          const pressed = (async () => {
            for (const event of egoKeyEvents(control.key)) {
              // A dialog can hold the key down until control has passed on: the key then only comes up.
              if (event.type === 'char' && (tab.grant !== grant || tab.worker !== bridge)) continue;
              await request(tab.worker, 'cdp', { ...addressOf(tab), method: 'Input.dispatchKeyEvent', params: event });
            }
          })();
          settle(tab, pressed);
          return pressed;
        });
        return;
      case 'composition':
        await typed(() =>
          cdp(tab, 'Input.imeSetComposition', {
            text: control.text,
            selectionStart: control.selectionStart,
            selectionEnd: control.selectionEnd,
          })
        );
        return;
      case 'composition-end':
        await typed(() =>
          control.text
            ? cdp(tab, 'Input.insertText', { text: control.text })
            : cdp(tab, 'Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
        );
        return;
      case 'answer-dialog': {
        if (!tab.dialog || control.requestId !== tab.dialog.id) return;
        const promptText =
          tab.dialog.type === 'prompt' && control.accept
            ? control.keepDefault
              ? (tab.dialog.defaultPrompt ?? '')
              : (control.promptText ?? '')
            : undefined;
        const dialogId = tab.dialog.id;
        await cdp(tab, 'Page.handleJavaScriptDialog', {
          accept: control.accept,
          ...(promptText !== undefined ? { promptText } : {}),
        });
        if (tab.dialog?.id === dialogId) {
          tab.dialog = null;
          if (tab.view && !tab.blocked) publish(frameOf(tab));
        }
        readField(tab);
        return;
      }
      default:
        throw new Error('This input is not supported for Ego Lite.');
    }
  }

  return {
    /** Ego tabs for the phone's tab strip: nothing while the PC has not opted in. */
    tabs: listed,
    /** Start or renew (options) or stop (null) a tab's live view. */
    stream: (tabId: string, options: DesktopRemoteBrowserStreamOptions | null): Promise<void> => {
      if (!isEgoRemoteTabId(tabId)) return Promise.reject(new Error('Not an Ego Lite page.'));
      if (!options) {
        stopView(tabId);
        return Promise.resolve();
      }
      return (async () => {
        if (!deps.enabled()) {
          publish(statusFrame(tabId, EGO_DISABLED_MESSAGE));
          return;
        }
        try {
          if (tabId === EGO_REMOTE_HOME_TAB_ID) {
            await startLobby(options);
          } else {
            const target = tabs.get(tabId);
            if (!target) throw new Error(EGO_TAB_GONE_MESSAGE);
            const seq = ++target.viewSeq;
            const mine = epoch;
            await ensureBridge();
            if (tabs.get(tabId) !== target) throw new Error(EGO_TAB_GONE_MESSAGE);
            if (mine !== epoch || target.viewSeq !== seq) return;
            await startTabView(target, options, seq, mine);
          }
        } catch (error) {
          if (error instanceof EgoUnavailableError || (error as Error).message === EGO_TAB_GONE_MESSAGE) {
            publish(statusFrame(tabId, (error as Error).message));
          }
          if (!(error instanceof EgoUnavailableError)) throw error;
        } finally {
          if (bridge && viewerCount() === 0) viewersChanged();
        }
      })();
    },
    /** A phone's input on an Ego tab (`new-tab` also on the lobby). */
    control: (
      tabId: string,
      control: DesktopRemoteBrowserControl
    ): Promise<DesktopBrowserTabControlResult | undefined> =>
      (async () => {
        if (!deps.enabled()) throw new Error(EGO_DISABLED_MESSAGE);
        if (control.type === 'viewport') {
          if (control.egoControl) await changeControl(tabId, control.egoControl, control.egoGrant);
          return;
        }
        if (control.type === 'new-tab') {
          const created = await createTab('about:blank');
          return { remainingTabs: tabs.size, tabId: created.id };
        }
        if (tabId === EGO_REMOTE_HOME_TAB_ID) {
          if (control.type !== 'navigate') throw new Error('Open an Ego Lite tab first.');
          const mine = epoch;
          const url = await deps.normalizeUrl(control.url);
          if (!/^https?:\/\//iu.test(url)) throw new Error('Only http and https addresses can be opened.');
          if (mine !== epoch) throw new Error(EGO_UNAVAILABLE_MESSAGE);
          const created = await createTab(url);
          return { remainingTabs: tabs.size, tabId: created.id };
        }
        const tab = requireTab(tabId);
        // Asked again after every wait: what a return, another phone or the view's end overtook is not sent.
        const allowed = (): void => {
          if (tabs.get(tabId) !== tab) throw new Error(EGO_TAB_GONE_MESSAGE);
          if (tab.agent && !(tab.view && tab.grant && tab.grant === control.egoGrant)) {
            throw new Error(EGO_VIEW_ONLY_MESSAGE);
          }
        };
        allowed();
        await ensureBridge();
        allowed();
        switch (control.type) {
          case 'navigate':
            await navigate(tab, control.url, allowed);
            return;
          case 'back':
            await moveInHistory(tab, -1, allowed);
            return;
          case 'forward':
            await moveInHistory(tab, 1, allowed);
            return;
          case 'reload':
            await delivered(tab, cdp(tab, 'Page.reload'));
            return;
          case 'stop':
            await cdp(tab, 'Page.stopLoading');
            return;
          case 'select-tab':
          case 'close-tab':
            throw new Error('Ego Lite tabs are selected and closed by their page id.');
          default:
            await page(tab, control, allowed);
        }
      })(),
    release: (tabId: string): Promise<void> =>
      (async () => {
        if (!deps.enabled()) throw new Error(EGO_DISABLED_MESSAGE);
        if (tabId === EGO_REMOTE_HOME_TAB_ID) return;
        const tab = requireTab(tabId);
        if (tab.agent) throw new Error(EGO_AGENT_TAB_CLOSE_MESSAGE);
        stopView(tabId);
        requireWorker(tab.worker);
        await request(tab.worker, 'closeTab', { targetId: tab.targetId });
        removeTab(tab);
        deps.tabsChanged();
      })(),
    /** The opt-in changed: turning it off ends the worker at once and drops the tabs. */
    refresh: async (): Promise<void> => {
      if (!deps.enabled()) await shutdown();
      deps.tabsChanged();
    },
    /** The host connection closed or the app quits. */
    stop: (): Promise<void> => shutdown(),
  };
}

export type EgoRemote = ReturnType<typeof createEgoRemote>;
