import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DesktopRemoteBrowserTab } from '../shared/contract';
import { egoRemoteAdvertised } from '../shared/ego-remote';
import { REMOTE_CONNECTION_READY_EVENT } from './remote-connection-state';

interface TabWatcher {
  onTabs(tabs: DesktopRemoteBrowserTab[]): void;
  onUnanswered?(): void;
}

interface SharedTabWatch {
  listeners: Set<TabWatcher>;
  latest: DesktopRemoteBrowserTab[] | null;
  unanswered: boolean;
  stop(): void;
}

const sharedTabWatches = new WeakMap<object, SharedTabWatch>();

/** Watches the host's whole tab list; returns the stop. A refresh that fails leaves the list as it was, and says so. */
export function watchRemoteBrowserTabs(
  api: NonNullable<typeof window.mixdogDesktop>,
  onTabs: TabWatcher['onTabs'],
  onUnanswered?: () => void
): () => void {
  if (!api.remoteBrowserTabs || !api.onRemoteBrowserTabs) return () => {};
  let shared = sharedTabWatches.get(api);
  if (!shared) {
    const created: SharedTabWatch = { listeners: new Set(), latest: null, unanswered: false, stop: () => {} };
    const deliver = (list: DesktopRemoteBrowserTab[]) => {
      created.latest = list;
      created.unanswered = false;
      for (const listener of [...created.listeners]) listener.onTabs(list);
    };
    const unanswered = () => {
      created.unanswered = true;
      for (const listener of [...created.listeners]) listener.onUnanswered?.();
    };
    let asked = 0;
    const watch = () => {
      asked += 1;
      const ask = asked;
      api.remoteBrowserTabs?.(true).then(deliver, () => {
        if (ask === asked) unanswered();
      });
    };
    const unsubscribe = api.onRemoteBrowserTabs(deliver);
    window.addEventListener(REMOTE_CONNECTION_READY_EVENT, watch);
    created.stop = () => {
      unsubscribe();
      window.removeEventListener(REMOTE_CONNECTION_READY_EVENT, watch);
      sharedTabWatches.delete(api);
      api.remoteBrowserTabs?.(false).catch(() => {});
    };
    sharedTabWatches.set(api, created);
    shared = created;
    watch();
  }
  const watching = shared;
  const watcher: TabWatcher = { onTabs, onUnanswered };
  watching.listeners.add(watcher);
  if (watching.latest) onTabs(watching.latest);
  if (watching.unanswered) onUnanswered?.();
  return () => {
    watching.listeners.delete(watcher);
    if (watching.listeners.size === 0) watching.stop();
  };
}

const tabWatchSupported = (): boolean => {
  const api = window.mixdogDesktop;
  return Boolean(api?.remoteBrowserTabs && api.onRemoteBrowserTabs);
};

const subscribeConnectionReady = (listener: () => void) => {
  window.addEventListener(REMOTE_CONNECTION_READY_EVENT, listener);
  return () => window.removeEventListener(REMOTE_CONNECTION_READY_EVENT, listener);
};

/** The Ego Lite lobby is in the host's tab list: this PC lets the phone use Ego Lite. */
export function useEgoRemoteAdvertised(enabled: boolean, watching: boolean): boolean {
  const [advertised, setAdvertised] = useState(false);
  const supported = useSyncExternalStore(subscribeConnectionReady, tabWatchSupported, () => false);
  useEffect(() => {
    const api = window.mixdogDesktop;
    if (!enabled || !api || !supported) {
      setAdvertised(false);
      return undefined;
    }
    if (!watching) return undefined;
    return watchRemoteBrowserTabs(
      api,
      (list) => setAdvertised(egoRemoteAdvertised(list)),
      () => setAdvertised(false)
    );
  }, [enabled, watching, supported]);
  return advertised;
}
