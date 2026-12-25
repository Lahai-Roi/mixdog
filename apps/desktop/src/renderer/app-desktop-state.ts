// Host-level desktop state (Project, pinned remote session, chrome) is separate from
// established session panes, which read only their keyed session lanes.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { SessionSnapshot } from '../shared/contract';
import { type Snapshot, EMPTY_SNAPSHOT } from './desktop-types';
import { isRemoteCallTimeoutError } from './remote-call-deadline';
import {
  isRemoteConnectionInterruptedError,
  isRemoteConnectionReady,
  REMOTE_CONNECTION_READY_EVENT,
  subscribeRemoteConnectionState,
  subscribeRemoteReturn,
} from './remote-connection-state';
import { isRemoteHostRenderer } from './remote-ui-projection';
import { holdStatsDataCache } from './command-surface-cache';
import {
  createDesktopSnapshotStore,
  desktopSnapshotUpdateIsUrgent,
  type DesktopSnapshotStore,
} from './desktop-snapshot-store';
import { cancelLayoutFrame, scheduleLayoutFrame } from './interaction-frame-scheduler';
import { errorMessage } from './editor-pane-session-errors';
export function useDesktopState() {
  const snapshotStoreRef = useRef<DesktopSnapshotStore | null>(null);
  snapshotStoreRef.current ||= createDesktopSnapshotStore();
  const snapshotStore = snapshotStoreRef.current;
  const latestSnapshot = useRef<Snapshot>(EMPTY_SNAPSHOT);
  const [connected, setConnected] = useState(Boolean(window.mixdogDesktop));
  const [hydrated, setHydrated] = useState(!window.mixdogDesktop);
  const [error, setError] = useState('');
  const applyReceivedSnapshot = useCallback(
    (next: SessionSnapshot | null, immediate = false) => {
      const snapshot = next && typeof next === 'object' ? (next as Snapshot) : EMPTY_SNAPSHOT;
      latestSnapshot.current = snapshot;
      if (immediate || desktopSnapshotUpdateIsUrgent(snapshotStore.getSnapshot(), snapshot)) {
        cancelLayoutFrame(snapshotStore);
        snapshotStore.publish(snapshot);
        return;
      }
      scheduleLayoutFrame(snapshotStore, () => snapshotStore.publish(latestSnapshot.current));
    },
    [snapshotStore]
  );
  const applySnapshot = useCallback(
    (next: SessionSnapshot | null) => {
      applyReceivedSnapshot(next, true);
    },
    [applyReceivedSnapshot]
  );
  useEffect(() => {
    const host = window.mixdogDesktop;
    if (!host) {
      setConnected(false);
      setHydrated(true);
      return;
    }
    let live = true;
    const remote = isRemoteHostRenderer();
    const remoteLinkUp = isRemoteConnectionReady;
    // A remote client reads statistics only for its open dialog: background
    // warmup re-read them over the tunnel on every turn of every session.
    const releaseStats = holdStatsDataCache(host, { background: !remote });
    let isHydrated = false;
    let initialReadFailed = false;
    let initialReadError = '';
    let readPending = false;
    let retryAfterPending = false;
    const update = (next: SessionSnapshot | null) => {
      if (live) {
        isHydrated = true;
        retryAfterPending = false;
        applyReceivedSnapshot(next);
        setHydrated(true);
        const previousReadError = initialReadError;
        initialReadFailed = false;
        initialReadError = '';
        setError((current) => (current === previousReadError ? '' : current));
      }
    };
    const readInitialSnapshot = () => {
      if (!live || isHydrated || readPending) return;
      readPending = true;
      retryAfterPending = false;
      const startedLinkUp = remote && remoteLinkUp();
      let retryOnSettle = false;
      Promise.resolve()
        .then(() => host.getSnapshot())
        .then(update)
        .catch((reason) => {
          if (!live || isHydrated) return;
          initialReadFailed = true;
          initialReadError = errorMessage(reason);
          setError(initialReadError);
          // Native boot retains its bounded recovery. A remote boot needs a
          // real host snapshot, not merely a completed (failed) attempt.
          if (!remote) {
            setHydrated(true);
            return;
          }
          if (
            remoteLinkUp() &&
            (!startedLinkUp ||
              retryAfterPending ||
              isRemoteConnectionInterruptedError(reason) ||
              isRemoteCallTimeoutError(reason))
          ) {
            retryOnSettle = true;
          }
        })
        .finally(() => {
          readPending = false;
          if (!live || isHydrated) return;
          if ((retryOnSettle || retryAfterPending) && remote && remoteLinkUp()) {
            retryAfterPending = false;
            readInitialSnapshot();
          }
        });
    };
    const retryIfConnected = () => {
      if (!live || isHydrated || !remote || !remoteLinkUp()) return;
      if (readPending) {
        retryAfterPending = true;
        return;
      }
      if (initialReadFailed) readInitialSnapshot();
    };
    readInitialSnapshot();
    const unsubscribeConnection = subscribeRemoteConnectionState(retryIfConnected);
    const unsubscribeReturn = subscribeRemoteReturn(retryIfConnected);
    window.addEventListener(REMOTE_CONNECTION_READY_EVENT, retryIfConnected);
    window.addEventListener('mixdog:remote-state-gap', retryIfConnected);
    const unsubscribe = host.subscribeState(update);
    return () => {
      live = false;
      releaseStats();
      cancelLayoutFrame(snapshotStore);
      unsubscribeConnection();
      unsubscribeReturn();
      window.removeEventListener(REMOTE_CONNECTION_READY_EVENT, retryIfConnected);
      window.removeEventListener('mixdog:remote-state-gap', retryIfConnected);
      unsubscribe?.();
    };
  }, [applyReceivedSnapshot, snapshotStore]);

  return {
    snapshotStore,
    connected,
    hydrated,
    error,
    setError,
    applySnapshot,
  };
}
