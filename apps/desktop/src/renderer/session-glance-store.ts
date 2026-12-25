import { useCallback, useSyncExternalStore } from 'react';
import type { DesktopSessionSummary } from '../shared/contract';
import { sessionDisplayTitle } from './session-display-title';

interface SessionGlance {
  title: string;
  preview: string;
  working: boolean;
}

export interface ObservedCompactMeasurement {
  reading?: number | null;
  source?: string;
  updatedAt?: number | null;
}

const glances = new Map<string, SessionGlance>();
const glanceListenersBySession = new Map<string, Set<() => void>>();
let glanceSubscriberCount = 0;
const compactEpochs = new Map<string, number>();
const observedCompactEpochs = new Map<string, number>();
const compactEpochListenersBySession = new Map<string, Set<() => void>>();
let compactEpochSubscriberCount = 0;
const compactEpochAdvanceListeners = new Set<
  (sessionId: string, epoch: number, source: 'catalog' | 'observed', observed?: ObservedCompactMeasurement) => void
>();
const compactEpochPinChecks = new Set<(sessionId: string) => boolean>();

type SessionGlanceInput = Pick<DesktopSessionSummary, 'id' | 'title' | 'preview' | 'working'> & {
  compactCount?: number;
};

function explicitCompactEpoch(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function notifySessionListeners(bySession: Map<string, Set<() => void>>, sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) {
    const bucket = bySession.get(sessionId);
    if (!bucket) continue;
    for (const listener of [...bucket]) listener();
  }
}

function applySessionGlances(sessions: readonly SessionGlanceInput[], liveCatalog: boolean): void {
  const seenGlances = new Set<string>();
  const seenEpochs = new Set<string>();
  const changedGlanceIds: string[] = [];
  const changedEpochIds: string[] = [];
  const advanced: Array<[string, number]> = [];
  for (const session of sessions) {
    const id = session.id;
    seenGlances.add(id);
    const title = session.title || '';
    const preview = session.preview || '';
    const working = session.working === true;
    const previous = glances.get(id);
    if (!previous || previous.title !== title || previous.preview !== preview || previous.working !== working) {
      glances.set(id, { title, preview, working });
      changedGlanceIds.push(id);
    }
    const explicit = explicitCompactEpoch(session.compactCount);
    // Durable localStorage seed omits compactCount, so only live catalogs or explicit counts record an epoch.
    const epoch = explicit ?? (liveCatalog ? 0 : null);
    if (epoch !== null) {
      seenEpochs.add(id);
      const previousEpoch = compactEpochs.get(id);
      if (previousEpoch !== epoch) {
        compactEpochs.set(id, epoch);
        changedEpochIds.push(id);
        if ((previousEpoch !== undefined && epoch > previousEpoch) || (previousEpoch === undefined && epoch > 0)) {
          advanced.push([id, epoch]);
        }
      }
    }
  }
  if (glances.size > seenGlances.size) {
    for (const id of [...glances.keys()]) {
      if (!seenGlances.has(id)) {
        glances.delete(id);
        changedGlanceIds.push(id);
      }
    }
  }
  if (compactEpochs.size > seenEpochs.size) {
    for (const id of [...compactEpochs.keys()]) {
      if (!seenEpochs.has(id)) {
        compactEpochs.delete(id);
        changedEpochIds.push(id);
      }
    }
  }
  if (changedGlanceIds.length > 0) {
    notifySessionListeners(glanceListenersBySession, changedGlanceIds);
  }
  if (changedEpochIds.length > 0) {
    for (const [sessionId, epoch] of advanced) {
      for (const notify of [...compactEpochAdvanceListeners]) notify(sessionId, epoch, 'catalog');
    }
    notifySessionListeners(compactEpochListenersBySession, changedEpochIds);
  }
}

/** Take the titles and run states of a fresh catalog; listeners hear only real changes. */
export function publishSessionGlances(sessions: readonly SessionGlanceInput[]): void {
  applySessionGlances(sessions, true);
}

/** The durable cache's glances for the first paint, taken only while nothing
 *  reads the store (seedAgentRooms in agent-room-store.ts says why). */
export function seedSessionGlances(sessions: readonly SessionGlanceInput[]): void {
  if (glanceSubscriberCount === 0 && compactEpochSubscriberCount === 0) applySessionGlances(sessions, false);
}

function subscribeGlance(sessionId: string, listener: () => void): () => void {
  if (!sessionId) return () => {};
  let bucket = glanceListenersBySession.get(sessionId);
  if (!bucket) {
    bucket = new Set();
    glanceListenersBySession.set(sessionId, bucket);
  }
  bucket.add(listener);
  glanceSubscriberCount += 1;
  return () => {
    if (bucket.delete(listener)) {
      glanceSubscriberCount = Math.max(0, glanceSubscriberCount - 1);
      if (bucket.size === 0) glanceListenersBySession.delete(sessionId);
    }
  };
}

function subscribeCompactEpoch(sessionId: string, listener: () => void): () => void {
  if (!sessionId) return () => {};
  let bucket = compactEpochListenersBySession.get(sessionId);
  if (!bucket) {
    bucket = new Set();
    compactEpochListenersBySession.set(sessionId, bucket);
  }
  bucket.add(listener);
  compactEpochSubscriberCount += 1;
  return () => {
    if (bucket.delete(listener)) {
      compactEpochSubscriberCount = Math.max(0, compactEpochSubscriberCount - 1);
      if (bucket.size === 0) compactEpochListenersBySession.delete(sessionId);
    }
  };
}

function isObservedEpochPinned(sessionId: string): boolean {
  for (const check of compactEpochPinChecks) {
    if (check(sessionId)) return true;
  }
  return false;
}

/** Registers a predicate that pins a session's observed compaction epoch against capacity eviction. */
export function registerCompactEpochPinCheck(check: (sessionId: string) => boolean): () => void {
  compactEpochPinChecks.add(check);
  return () => compactEpochPinChecks.delete(check);
}

/** Records a compaction count observed directly from a backend status reply. Returns true when it advanced. */
export function recordObservedSessionCompactEpoch(sessionId: string, epoch: number | null): boolean {
  if (!sessionId || epoch === null) return false;
  const previous = observedCompactEpochs.get(sessionId);
  if (previous !== undefined && previous >= epoch) return false;
  observedCompactEpochs.delete(sessionId);
  observedCompactEpochs.set(sessionId, epoch);
  if (observedCompactEpochs.size > 128) {
    for (const candidate of observedCompactEpochs.keys()) {
      if (observedCompactEpochs.size <= 128) break;
      if (candidate === sessionId || isObservedEpochPinned(candidate)) continue;
      observedCompactEpochs.delete(candidate);
    }
  }
  return true;
}

/** Notifies listeners that an observed compaction count advanced for `sessionId`. */
export function notifyObservedSessionCompactEpoch(
  sessionId: string,
  epoch: number,
  observed?: ObservedCompactMeasurement
): void {
  if (!sessionId) return;
  for (const notify of [...compactEpochAdvanceListeners]) notify(sessionId, epoch, 'observed', observed);
  notifySessionListeners(compactEpochListenersBySession, [sessionId]);
}

/** Latest catalog compaction count for `sessionId`, or null when absent from the catalog. */
export function sessionCompactEpoch(sessionId: string): number | null {
  if (!sessionId) return null;
  return compactEpochs.get(sessionId) ?? null;
}

/** Effective compaction epoch for `sessionId`: max of catalog and observed counts. */
export function effectiveSessionCompactEpoch(sessionId: string, catalogOverride?: number | null): number | null {
  if (!sessionId) return null;
  const catalog = catalogOverride !== undefined ? catalogOverride : (compactEpochs.get(sessionId) ?? null);
  const observed = observedCompactEpochs.get(sessionId) ?? null;
  if (catalog === null) return observed;
  if (observed === null) return catalog;
  return Math.max(catalog, observed);
}

/** Notified synchronously when a session's catalog or observed compaction count advances. */
export function onSessionCompactEpochAdvance(
  listener: (
    sessionId: string,
    epoch: number,
    source: 'catalog' | 'observed',
    observed?: ObservedCompactMeasurement
  ) => void
): () => void {
  compactEpochAdvanceListeners.add(listener);
  return () => compactEpochAdvanceListeners.delete(listener);
}

/** Reactive effective compaction epoch (max of catalog and observed) for `sessionId`. */
export function useEffectiveSessionCompactEpoch(sessionId: string): number | null {
  const subscribe = useCallback((listener: () => void) => subscribeCompactEpoch(sessionId, listener), [sessionId]);
  const read = () => (sessionId ? effectiveSessionCompactEpoch(sessionId) : null);
  return useSyncExternalStore(subscribe, read, read);
}

/** `sessionId`'s title and run state; null when the catalog does not hold it. */
export function useSessionGlance(sessionId: string): SessionGlance | null {
  const subscribe = useCallback((listener: () => void) => subscribeGlance(sessionId, listener), [sessionId]);
  const read = () => (sessionId ? (glances.get(sessionId) ?? null) : null);
  return useSyncExternalStore(subscribe, read, read);
}

/** The title to show for `sessionId` (its current one, else `fallback`). */
export function useSessionTitle(sessionId: string, fallback: string): string {
  const subscribe = useCallback((listener: () => void) => subscribeGlance(sessionId, listener), [sessionId]);
  const read = () => sessionDisplayTitle(sessionId ? (glances.get(sessionId) ?? null) : null, fallback);
  return useSyncExternalStore(subscribe, read, read);
}
