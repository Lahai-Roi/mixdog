import { type ComponentType, createElement, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { holdBootSurface, reportBootSurfaceReady } from './boot-metrics';
import { REMOTE_CONNECTION_READY_EVENT } from './remote-connection-state';

export interface DeferredModule<T> {
  /** The module once loaded, else null. */
  peek(): T | null;
  /** One shared import; a failed one clears itself so the next call retries. */
  load(): Promise<T>;
  subscribe(listener: () => void): () => void;
}

export function deferredModule<T>(importer: () => Promise<T>): DeferredModule<T> {
  let loaded: T | null = null;
  let pending: Promise<T> | null = null;
  const listeners = new Set<() => void>();
  return {
    peek: () => loaded,
    load() {
      if (loaded) return Promise.resolve(loaded);
      pending ??= importer().then(
        (module) => {
          loaded = module;
          for (const listener of [...listeners]) listener();
          return module;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        }
      );
      return pending;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const RETRY_EVENTS = ['online', REMOTE_CONNECTION_READY_EVENT];

/** The deferred module for a mounted surface: null until it has loaded.
 *  `load: false` only follows a load started elsewhere (an open request, the
 *  warm-up lane). A boot surface name holds the cold-start cover while a
 *  surface mounted during boot is still loading, so the reveal never shows
 *  its placeholder; a failed import reaches the nearest error boundary, or,
 *  with `retry`, stays null and is asked for again once the network or the
 *  PC's connection is back. */
export function useDeferredModule<T>(
  module: DeferredModule<T>,
  options: DeferredModuleOptions & { retry?: boolean } = {}
): T | null {
  const { loaded, failure } = useDeferredLoad(module, options);
  if (failure && !options.retry) throw failure.error;
  return loaded;
}

interface DeferredModuleOptions {
  load?: boolean;
  bootSurface?: string;
}

export interface DeferredLoad<T> {
  loaded: T | null;
  /** The last import that failed, until one succeeds. */
  failure: { error: unknown } | null;
  /** Another import is on its way after `failure`. */
  retrying: boolean;
  retry(): void;
}

/** As `useDeferredModule` with `retry`, for a surface that says its module could not be loaded. */
export function useDeferredLoad<T>(module: DeferredModule<T>, options: DeferredModuleOptions = {}): DeferredLoad<T> {
  const { load = true, bootSurface } = options;
  const loaded = useSyncExternalStore(module.subscribe, module.peek, module.peek);
  const [failure, setFailure] = useState<{ error: unknown; attempt: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each attempt asks for the module again
  useEffect(() => {
    if (loaded || !load) return undefined;
    let active = true;
    const release = bootSurface ? holdBootSurface(bootSurface, 'module') : undefined;
    module.load().then(
      () => {
        if (bootSurface) reportBootSurfaceReady(bootSurface, 'module');
      },
      (error: unknown) => {
        release?.();
        if (!active) return;
        setFailure({ error, attempt });
        for (const name of RETRY_EVENTS) window.addEventListener(name, retry, { once: true });
      }
    );
    return () => {
      active = false;
      for (const name of RETRY_EVENTS) window.removeEventListener(name, retry);
      // An unmount before the module arrived stops holding the cover; once it
      // has, the ready report above releases it at the content's paint.
      if (!module.peek()) release?.();
    };
  }, [attempt, bootSurface, load, loaded, module, retry]);
  return { loaded, failure: loaded ? null : failure, retrying: failure !== null && failure.attempt !== attempt, retry };
}

/** A component whose module loads with its first render: nothing until then, and a failed load is asked for again (`retry`). */
export function lazyComponent<P extends object>(importer: () => Promise<ComponentType<P>>): ComponentType<P> {
  const module = deferredModule(async () => ({ Component: await importer() }));
  // biome-ignore lint/correctness/noComponentHookFactories: called once at module level, as React.lazy is
  return function LazyComponent(props: P) {
    const loaded = useDeferredModule(module, { retry: true });
    return loaded ? createElement(loaded.Component, props) : null;
  };
}
