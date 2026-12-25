import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { DESKTOP_BOOT_COVER_MAX_MS } from './boot-metrics';
import { isRemoteConnectionReady, subscribeRemoteConnectionState } from './remote-connection-state';
import { isRemoteHostRenderer } from './remote-ui-projection';

/** Whether optional chrome of a remote window has kept `waiting` for DESKTOP_BOOT_COVER_MAX_MS of live connected time: it holds
 *  the start cover no longer. A window with a local core is bounded by the cover itself. */
export function useRemoteBootWaitExpired(waiting: boolean): boolean {
  const remoteHost = isRemoteHostRenderer();
  const remoteLinkReady = useSyncExternalStore(subscribeRemoteConnectionState, isRemoteConnectionReady, () => false);
  const [expired, setExpired] = useState(false);
  const remainingMs = useRef(DESKTOP_BOOT_COVER_MAX_MS);
  useEffect(() => {
    if (!waiting || !remoteHost || expired || !remoteLinkReady) return undefined;
    const remaining = remainingMs.current;
    if (remaining <= 0) {
      setExpired(true);
      return undefined;
    }
    const startedAt = Date.now();
    const timer = window.setTimeout(() => {
      remainingMs.current = 0;
      setExpired(true);
    }, remaining);
    return () => {
      window.clearTimeout(timer);
      remainingMs.current = Math.max(0, remaining - Math.max(0, Date.now() - startedAt));
    };
  }, [expired, remoteHost, remoteLinkReady, waiting]);
  return expired;
}
