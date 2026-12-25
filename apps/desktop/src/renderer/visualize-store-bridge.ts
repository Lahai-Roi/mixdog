import { useCallback, useSyncExternalStore } from 'react';
import type { DesktopApi } from '../shared/contract';
import type { DesktopVisualizeEvent, VisualizeSessionState, VisualizeTabView } from '../shared/visualize';
import { deferredModule } from './deferred-module';
import { useSurfaceActive } from './surface-activity';

/** Below this body width, 2-3 panes stack instead of sharing the width. */
export const VISUALIZE_SIDE_BY_SIDE_MIN_WIDTH = 2 * 360;

const EMPTY_STATE: VisualizeSessionState = Object.freeze({ sessionId: '', tabs: [], active: null });
const NO_UPDATES: ReadonlySet<string> = new Set();

export type VisualizeRevealListener = (sessionId: string) => void;

type VisualizeStoreImpl = {
  applyVisualizeEvent(event: DesktopVisualizeEvent): void;
  hydrateVisualizeStates(snapshot: readonly VisualizeSessionState[]): void;
  resyncVisualizeStates(snapshot: readonly VisualizeSessionState[]): void;
  onVisualizeEmptied(listener: VisualizeRevealListener): () => void;
  onVisualizeRevealRequested(listener: VisualizeRevealListener): () => void;
  allowVisualizeReveal(sessionId: string): void;
  suppressVisualizeReveal(sessionId: string): void;
  releaseVisualizeSession(sessionId: string): void;
  subscribe(listener: () => void): () => void;
  subscribeSession(sessionId: string, surfaceActive: boolean, listener: () => void): () => void;
  hasAvailableVisuals(): boolean;
  visualizeStateFor(sessionId: string): VisualizeSessionState;
  visualizeUpdatedTabs(sessionId: string): ReadonlySet<string>;
  visualizePanelOnScreen(sessionId: string): boolean;
  revealVisualizeTab(sessionId: string, tabId: string): void;
  closeVisualizeTab(sessionId: string, tabId: string): void;
};

let storeImpl: VisualizeStoreImpl | null = null;
const storeModule = deferredModule(() => import('./visualize-store'));
/** Subscriptions made before the store, each made on it once it registers. */
const waiting = new Set<() => void>();
/** What the host said before the store was there to take it, in the order it said it. */
type HostNews =
  | { kind: 'event'; event: DesktopVisualizeEvent }
  | { kind: 'hydrate' | 'resync'; states: readonly VisualizeSessionState[] };
let news: HostNews[] = [];

let connectedApi: DesktopApi | undefined;
let disconnectBridge: (() => void) | undefined;

const loadStore = () => storeModule.load();

/** Keeps `item` for the store and asks for the store; after a failed load the next news asks again. */
function keepNews(item: HostNews): void {
  news.push(item);
  void loadStore().catch(() => undefined);
}

/** The host's changes and its reads while the store is not loaded, as the store's own `connect` follows them. */
function connectBridge(): void {
  if (storeImpl) return;
  const api = typeof window === 'undefined' ? undefined : window.mixdogDesktop;
  if (!api?.onVisualizeChanged || api === connectedApi) return;
  disconnectBridge?.();
  news = [];
  connectedApi = api;
  const target = window;
  const stopChanged = api.onVisualizeChanged((event) => {
    if (!storeImpl) keepNews({ kind: 'event', event });
  });
  const read = async (kind: 'hydrate' | 'resync'): Promise<void> => {
    try {
      const states = await api.visualizeState?.();
      if (connectedApi !== api || storeImpl || !states) return;
      // Nothing to show and nothing kept that it would replace: the store stays unloaded.
      if (states.length > 0 || news.length > 0) keepNews({ kind, states });
    } catch {
      // Not answered: the next reconnect or gap reads again.
    }
  };
  const resync = () => void read('resync');
  const events = ['mixdog:remote-reconnected', 'mixdog:remote-state-gap', 'mixdog:visualize-resync'];
  for (const name of events) target.addEventListener?.(name, resync);
  disconnectBridge = () => {
    disconnectBridge = undefined;
    connectedApi = undefined;
    if (typeof stopChanged === 'function') stopChanged();
    for (const name of events) target.removeEventListener?.(name, resync);
  };
  void read('hydrate');
}

export function registerVisualizeStore(impl: VisualizeStoreImpl): void {
  storeImpl = impl;
  for (const attach of [...waiting]) attach();
  waiting.clear();
  // After the subscriptions, whose first connects the store itself: the host's changes have a listener throughout.
  disconnectBridge?.();
  for (const item of news.splice(0)) {
    if (item.kind === 'event') impl.applyVisualizeEvent(item.event);
    else if (item.kind === 'hydrate') impl.hydrateVisualizeStates(item.states);
    else impl.resyncVisualizeStates(item.states);
  }
}

/** Subscribes on the store now, or on it once it registers. */
function onStore(attach: (store: VisualizeStoreImpl) => () => void): () => void {
  if (storeImpl) return attach(storeImpl);
  connectBridge();
  let off: (() => void) | undefined;
  const wire = () => {
    if (storeImpl) off = attach(storeImpl);
  };
  waiting.add(wire);
  return () => {
    waiting.delete(wire);
    off?.();
  };
}

/** A React subscription: one made before the store reads again once it is there. */
function onStoreChange(attach: (store: VisualizeStoreImpl) => () => void, listener: () => void): () => void {
  if (storeImpl) return attach(storeImpl);
  return onStore((store) => {
    const off = attach(store);
    listener();
    return off;
  });
}

export function onVisualizeEmptied(listener: VisualizeRevealListener): () => void {
  return onStore((store) => store.onVisualizeEmptied(listener));
}

export function onVisualizeRevealRequested(listener: VisualizeRevealListener): () => void {
  return onStore((store) => store.onVisualizeRevealRequested(listener));
}

const subscribeStore = (listener: () => void) => onStoreChange((store) => store.subscribe(listener), listener);

function readAvailable(): boolean {
  return storeImpl ? storeImpl.hasAvailableVisuals() : false;
}

export function useVisualizeAvailable(): boolean {
  return useSyncExternalStore(subscribeStore, readAvailable, () => false);
}

/** Which sessions' panels were open or closed by the user, kept across reloads. */
export const VISUALIZE_PANEL_MEMORY_KEY = 'mixdog.visualize.panels.v1';

/** Changes the stored panel memory while no store holds it. */
function editPanelMemory(edit: (memory: { open: Set<string>; closed: Set<string> }) => void): void {
  try {
    const stored = globalThis.localStorage?.getItem(VISUALIZE_PANEL_MEMORY_KEY) ?? '{}';
    const parsed = JSON.parse(stored) as { open?: unknown; closed?: unknown } | null;
    const ids = (value: unknown) => new Set(Array.isArray(value) ? value.map(String) : []);
    const memory = { open: ids(parsed?.open), closed: ids(parsed?.closed) };
    const before = JSON.stringify({ open: [...memory.open], closed: [...memory.closed] });
    edit(memory);
    const after = JSON.stringify({ open: [...memory.open], closed: [...memory.closed] });
    if (after !== before) globalThis.localStorage?.setItem(VISUALIZE_PANEL_MEMORY_KEY, after);
  } catch {
    // Unreadable or full storage: nothing is remembered.
  }
}

export function allowVisualizeReveal(sessionId: string): void {
  if (!sessionId) return;
  if (storeImpl) storeImpl.allowVisualizeReveal(sessionId);
  else editPanelMemory((memory) => memory.closed.delete(sessionId));
}

export function suppressVisualizeReveal(sessionId: string): void {
  if (!sessionId) return;
  if (storeImpl) {
    storeImpl.suppressVisualizeReveal(sessionId);
    return;
  }
  editPanelMemory((memory) => {
    memory.closed.add(sessionId);
    memory.open.delete(sessionId);
  });
}

export function releaseVisualizeSession(sessionId: string): void {
  if (!sessionId) return;
  if (storeImpl) {
    storeImpl.releaseVisualizeSession(sessionId);
    return;
  }
  news = news
    .filter((item) => item.kind !== 'event' || item.event.sessionId !== sessionId)
    .map((item) =>
      item.kind === 'event' ? item : { ...item, states: item.states.filter((state) => state.sessionId !== sessionId) }
    );
  editPanelMemory((memory) => {
    memory.open.delete(sessionId);
    memory.closed.delete(sessionId);
  });
}

/** A tab's tooltip: its full label, then every target it shows. */
export function visualizeTabTooltip(tab: Pick<VisualizeSessionState['tabs'][number], 'label' | 'panes'>): string {
  return [tab.label, ...tab.panes.map((pane) => pane.target)].join('\n');
}

/** The version stepper's position: shown version and newest; null while fewer than two versions and live is kept. */
export function visualizeVersionPosition(tab: Pick<VisualizeTabView, 'versions' | 'version' | 'liveUnkept'>): {
  shown: number | null;
  newest: number;
} | null {
  const list = tab.versions ?? [];
  const newest = list.at(-1)?.n;
  if (newest === undefined || (list.length < 2 && tab.version == null && !tab.liveUnkept)) return null;
  return { shown: tab.version ?? (tab.liveUnkept ? null : newest), newest };
}

export function useVisualizeState(sessionId: string): VisualizeSessionState {
  const surfaceActive = useSurfaceActive();
  const subscribeSession = useCallback(
    (listener: () => void) =>
      onStoreChange((store) => store.subscribeSession(sessionId, surfaceActive, listener), listener),
    [sessionId, surfaceActive]
  );
  return useSyncExternalStore(
    subscribeSession,
    () => (storeImpl ? storeImpl.visualizeStateFor(sessionId) : EMPTY_STATE),
    () => EMPTY_STATE
  );
}

export function useVisualizeUpdatedTabs(sessionId: string): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeStore,
    () => (storeImpl ? storeImpl.visualizeUpdatedTabs(sessionId) : NO_UPDATES),
    () => NO_UPDATES
  );
}

export function useVisualizePanelOnScreen(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribeStore,
    () => (storeImpl ? storeImpl.visualizePanelOnScreen(sessionId) : false),
    () => false
  );
}

export function revealVisualizeTab(sessionId: string, tabId: string): void {
  if (storeImpl) storeImpl.revealVisualizeTab(sessionId, tabId);
}

export function closeVisualizeTab(sessionId: string, tabId: string): void {
  if (storeImpl) storeImpl.closeVisualizeTab(sessionId, tabId);
}
