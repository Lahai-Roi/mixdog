import { createContext } from 'react';
import { roomIdOfSession } from '../shared/core-src/runtime/agent/orchestrator/session/agent-room.mjs';
import type { SessionDockOpen } from './boot-session-read';
import { isMobileDeviceSurface, isMobileRemoteSurface } from './mobile-surface';
import { useEffectiveSessionCompactEpoch } from './session-glance-store';
import { getSessionPanelShown } from './side-panel-preferences';

export const ContextPrefetchOwnerContext = createContext<object | undefined>(undefined);

export function contextRouteKey(provider: unknown, model: unknown): string {
  const p = typeof provider === 'string' ? provider.trim() : '';
  const m = typeof model === 'string' ? model.trim() : '';
  return p || m ? `${p}\0${m}` : '';
}

export function useEffectiveCompactEpoch(sessionId: string): number | null {
  return useEffectiveSessionCompactEpoch(sessionId);
}

export type ContextPrefetchOptions = {
  source?: string | null;
  updatedAt?: number | null;
  routeKey?: string;
  compactEpoch?: number | null;
  owner?: object;
  unleased?: boolean;
};

export interface SessionContextPrefetchImpl {
  warmSessionContextStatus(
    sessionId: string,
    options?: { leafId?: string; preMount?: boolean; dockOpen?: SessionDockOpen }
  ): () => void;
  prefetchContextStatus(sessionId: string, reading?: number | null, options?: ContextPrefetchOptions): () => void;
  hasDrawableContextStatus(sessionId: string, reading?: number | null, options?: ContextPrefetchOptions): boolean;
  recordContextPrefetchOwnerReading(
    owner: object | undefined,
    sessionId: string,
    reading: number | null | undefined,
    hadNumericStatus?: boolean
  ): void;
}

const NOOP = (): void => {};
let impl: SessionContextPrefetchImpl | null = null;
let loading: Promise<SessionContextPrefetchImpl> | null = null;

export function registerSessionContextPrefetch(next: SessionContextPrefetchImpl): void {
  impl = next;
}

function loadImpl(): Promise<SessionContextPrefetchImpl> {
  if (impl) return Promise.resolve(impl);
  loading ??= import('./session-rail-info').then(
    (module) => {
      impl = {
        warmSessionContextStatus: module.warmSessionContextStatus,
        prefetchContextStatus: module.prefetchContextStatus,
        hasDrawableContextStatus: module.hasDrawableContextStatus,
        recordContextPrefetchOwnerReading: module.recordContextPrefetchOwnerReading,
      };
      return impl;
    },
    (error) => {
      loading = null;
      throw error;
    }
  );
  return loading;
}

export function warmSessionContextStatus(
  sessionId: string,
  options?: { leafId?: string; preMount?: boolean; dockOpen?: SessionDockOpen }
): () => void {
  if (!sessionId || roomIdOfSession(sessionId)) return NOOP;
  if (isMobileDeviceSurface() || isMobileRemoteSurface() || !getSessionPanelShown()) return NOOP;
  if (impl) return impl.warmSessionContextStatus(sessionId, options);
  let cancelled = false;
  let cleanup: (() => void) | undefined;
  void loadImpl()
    .then((loaded) => {
      if (!cancelled) cleanup = loaded.warmSessionContextStatus(sessionId, options);
    })
    .catch(() => undefined);
  return () => {
    cancelled = true;
    cleanup?.();
  };
}

export function prefetchContextStatus(
  sessionId: string,
  reading?: number | null,
  options?: ContextPrefetchOptions
): () => void {
  if (impl) return impl.prefetchContextStatus(sessionId, reading, options);
  let cancelled = false;
  let cleanup: (() => void) | undefined;
  void loadImpl()
    .then((loaded) => {
      if (!cancelled) cleanup = loaded.prefetchContextStatus(sessionId, reading, options);
    })
    .catch(() => undefined);
  return () => {
    cancelled = true;
    cleanup?.();
  };
}

export function hasDrawableContextStatus(
  sessionId: string,
  reading?: number | null,
  options?: ContextPrefetchOptions
): boolean {
  return impl ? impl.hasDrawableContextStatus(sessionId, reading, options) : false;
}

export function recordContextPrefetchOwnerReading(
  owner: object | undefined,
  sessionId: string,
  reading: number | null | undefined,
  hadNumericStatus?: boolean
): void {
  impl?.recordContextPrefetchOwnerReading(owner, sessionId, reading, hadNumericStatus);
}
