// Navigation that arrives from OUTSIDE the running app: a tapped push
// notification, or a `mixdog://session/<id>` link. The service worker focuses
// an existing window and names the session over postMessage, launches one at <scope>?session=… when nothing was
// running, and parks the tap either way. All three land here, and each is
// consumed exactly once.
import { useEffect, useRef, useState } from 'react';

import { nativeAppInfo } from '../shared/native-app';
import { isDeletedSession } from './app-session-catalog';
import { showDesktopToast } from './desktop-toasts';
import { t } from './i18n';
import type { NotificationTap, PushHostEnvironment } from './push-notification-bridge';
import {
  isRemoteConnectionInterruptedError,
  isRemoteConnectionReady,
  isRemoteLinkDown,
  subscribeRemoteConnectionState,
} from './remote-connection-state';
import { isRemoteBrowserRenderer } from './remote-ui-projection';
import { OPEN_SESSION_LINK_EVENT } from './session-link-events';
import { logViewChange, shownView } from './view-change-log';

// The relay push helpers (pairing keys, saved PCs, sealing) load on the first tap or parked-tap check: a desktop window only
// reaches them through a worker message or a launch URL, neither of which it has at boot.
const pushBridge = () => import('./push-notification-bridge');

/** What opened a session from outside the page (logged, view-change-log.ts); null for a link clicked in the page. */
type OutsideOpen = 'notification-open' | 'link-open' | null;

/** One tap or link, until its session is opened or the user is told it is gone. */
interface OpenRequest {
  sessionId: string;
  link: boolean;
  cause: OutsideOpen;
  /** When it was tapped (`performance.now`): a view the user chose after that wins. */
  at: number;
}

const PUSH_OPEN_SESSION_MESSAGE = 'mixdog:open-session';
/** A tapped notification is about the newest reply: the pane showing that
 *  session returns to its latest row even when it was already open and the
 *  reader had scrolled up (a fresh entry anchors at the end on its own). */
export const NOTIFICATION_JUMP_LATEST_EVENT = 'mixdog:notification-jump-latest';

function requestJumpToLatest(sessionId: string): void {
  if (typeof window === 'undefined' || !sessionId) return;
  window.dispatchEvent(new window.CustomEvent(NOTIFICATION_JUMP_LATEST_EVENT, { detail: sessionId }));
}

const tellSessionGone = (): void => void showDesktopToast(t('Session not found on this PC.'), 'warn');

/** The tap's moment on this page's clock; a parked one (`createdAt`, epoch s or ms) reaches the page after it was made. */
function tapTime(createdAt?: number | string): number {
  const raw = Number(createdAt);
  const parkedAt = Number.isFinite(raw) && raw > 0 ? (raw < 1e11 ? raw * 1000 : raw) : Date.now();
  return performance.now() - Math.max(0, Date.now() - parkedAt);
}

export function usePushNotificationNavigation({
  ready,
  openSession,
  focusDesktopSession,
  switchHost = (url) => window.location.assign(url),
  hostEnvironment,
  hasSession,
  listFailed = false,
  refreshSessions,
  movedAt = () => 0,
}: {
  /** The start has chosen its view, and the session list has answered or failed. */
  ready: boolean;
  openSession(sessionId: string): void;
  /** Reveals the session's open tab; false when none is open. */
  focusDesktopSession(sessionId: string): boolean;
  /** Moves this app to another paired PC's route (the PC switcher's way). */
  switchHost?(url: string): void;
  /** Test seam for the paired-PC lookup (push-notification-bridge.ts). */
  hostEnvironment?: PushHostEnvironment;
  /** Whether the loaded catalog still has the session; absent = open anything. */
  hasSession?(sessionId: string): boolean;
  /** The catalog's last read failed: it cannot say that a session is gone. */
  listFailed?: boolean;
  /** Reads the catalog again: it may be older than the session a tap or link names. */
  refreshSessions?(): Promise<unknown>;
  /** When the user last moved to another view (`performance.now`); 0 for never. */
  movedAt?(): number;
}): void {
  const movedAtRef = useRef(movedAt);
  movedAtRef.current = movedAt;
  const movedOn = useRef((at: number): boolean => {
    const moved = movedAtRef.current();
    return moved > 0 && moved > at;
  });
  const routeRef = useRef({ switchHost, hostEnvironment });
  routeRef.current = { switchHost, hostEnvironment };
  const catalogRef = useRef({ hasSession, listFailed, refreshSessions });
  catalogRef.current = { hasSession, listFailed, refreshSessions };
  // The newest request whose session the catalog lacks, while the catalog is read again; `owed`: that read was lost with
  // the connection, and the next one reads it.
  const missing = useRef<(OpenRequest & { owed?: boolean; unread?: boolean }) | null>(null);
  const [answered, setAnswered] = useState<typeof missing.current>(null);
  const readFor = useRef((request: NonNullable<typeof missing.current>, refresh: () => Promise<unknown>): void => {
    void refresh().then(
      () => setAnswered(request),
      (error: unknown) => {
        const lost = isRemoteLinkDown() || isRemoteConnectionInterruptedError(error);
        if (isRemoteBrowserRenderer() && lost && !isRemoteConnectionReady()) request.owed = true;
        else {
          request.unread = true;
          setAnswered(request);
        }
      }
    );
  });
  const isListed = (sessionId: string): boolean => catalogRef.current.hasSession?.(sessionId) ?? true;
  const openRef = useRef((_request: OpenRequest): void => undefined);
  openRef.current = ({ sessionId, link, cause }) => {
    if (cause) logViewChange(cause, `session:${sessionId}`);
    openSession(sessionId);
    if (!link) requestJumpToLatest(sessionId);
  };
  // Without a list to say it is gone, the conversation is opened as it is: it shows, or its own notice does.
  const openUnlistedRef = useRef((request: OpenRequest): void => {
    if (isDeletedSession(request.sessionId)) tellSessionGone();
    else openRef.current(request);
  });
  const resolveRef = useRef((request: OpenRequest): void => {
    missing.current = null;
    if (movedOn.current(request.at)) return;
    const { listFailed: unread, refreshSessions: refresh } = catalogRef.current;
    if (isListed(request.sessionId)) openRef.current(request);
    else if (unread) openUnlistedRef.current(request);
    else if (refresh) {
      missing.current = request;
      readFor.current(request, refresh);
    } else tellSessionGone();
  });
  // In an effect: the commit that carries the answer carries the list it brought.
  useEffect(() => {
    if (!answered || missing.current !== answered) return;
    missing.current = null;
    if (movedOn.current(answered.at)) return;
    if (catalogRef.current.hasSession?.(answered.sessionId)) openRef.current(answered);
    else if (answered.unread) openUnlistedRef.current(answered);
    else tellSessionGone();
  }, [answered]);
  useEffect(() => {
    const readAgain = (): void => {
      const request = missing.current;
      const { refreshSessions: refresh } = catalogRef.current;
      if (!request?.owed || !refresh || !isRemoteConnectionReady()) return;
      request.owed = false;
      readFor.current(request, refresh);
    };
    return subscribeRemoteConnectionState(readAgain);
  }, []);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  // A session for this PC that lands before the catalog exists waits here
  // instead of being dropped on the floor.
  const deferred = useRef<OpenRequest | null>(null);
  const openHere = (sessionId: string, link: boolean, cause: OutsideOpen, at = performance.now()): void => {
    const request = { sessionId, link, cause, at };
    if (readyRef.current) resolveRef.current(request);
    else deferred.current = request;
  };
  const deliver = (tap: NotificationTap): void => {
    const at = tapTime(tap.createdAt);
    void pushBridge().then(({ routeNotificationTap }) => {
      if (movedOn.current(at)) return;
      const route = routeNotificationTap(tap, routeRef.current.hostEnvironment);
      if (route.action === 'open') openHere(route.sessionId, false, 'notification-open', at);
      else if (route.action === 'switch') routeRef.current.switchHost?.(route.url);
      else tellSessionGone();
    });
  };
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;
  // A conversation whose tab is not open (a bot chat or room never opened this
  // run, a closed task or sub-agent session) is opened like any other tap, once
  // the catalog can resolve it.
  const focusDesktop = (sessionId: string, link: boolean, cause: OutsideOpen): void => {
    // The newest accepted click wins: an older one still waiting for the
    // catalog must not open over it later.
    deferred.current = null;
    missing.current = null;
    const from = shownView();
    if (focusDesktopSession(sessionId)) {
      if (cause) logViewChange(cause, `session:${sessionId}`, from);
      if (!link) requestJumpToLatest(sessionId);
    } else openHere(sessionId, link, cause);
  };
  const focusDesktopRef = useRef(focusDesktop);
  focusDesktopRef.current = focusDesktop;

  // Listening does NOT wait for readiness: the worker posts the instant it
  // focuses this window, which on a phone is routinely before the app has
  // finished rebuilding itself.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; sessionId?: unknown; hostId?: unknown } | null;
      if (!data || data.type !== PUSH_OPEN_SESSION_MESSAGE) return;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
      if (!sessionId) return;
      const tap = { sessionId, hostId: typeof data.hostId === 'string' ? data.hostId : '' };
      // This document is handling the tap, so the worker's parked copy must
      // not reopen it on a later launch.
      void pushBridge().then((bridge) => bridge.clearNotificationClick());
      deliverRef.current(tap);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  // The phone app's native shell reports taps (and Allow / Deny, resolved by
  // the bridge) the same way the worker does: by naming the session. Only the
  // phone app has that shell; the bridge queues what arrives before this subscribes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: subscribed once; openHere reads only refs, so the mount's copy acts like the latest
  useEffect(() => {
    if (!nativeAppInfo()) return undefined;
    let unsubscribe: (() => void) | null = null;
    let mounted = true;
    void import('./native-push-bridge').then(({ subscribeNativeNotificationActions }) => {
      if (!mounted) return;
      unsubscribe = subscribeNativeNotificationActions(({ sessionId, createdAt }) => {
        // The native bridge already matched the action to this page's host.
        openHere(sessionId, false, 'notification-open', tapTime(createdAt));
      });
    });
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);

  // A desktop click reveals the session's tab when it is open and opens the
  // session otherwise; it never takes the phone's host-routing path.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    return window.mixdogDesktop?.onNotificationOpenSession?.((sessionId) => {
      if (sessionId) focusDesktopRef.current(sessionId, false, 'notification-open');
    });
  }, []);

  // A `mixdog://session/<id>` link, handed over by the OS or clicked in a
  // transcript, takes the same path. It only navigates: nothing is created,
  // sent or resumed.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const follow = (sessionId: string, cause: OutsideOpen) => {
      if (sessionId) focusDesktopRef.current(sessionId, true, cause);
    };
    const followClicked = (event: Event) =>
      follow(String((event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId || ''), null);
    window.addEventListener(OPEN_SESSION_LINK_EVENT, followClicked);
    const unsubscribe = window.mixdogDesktop?.onSessionLinkOpen?.((sessionId) => follow(sessionId, 'link-open'));
    return () => {
      window.removeEventListener(OPEN_SESSION_LINK_EVENT, followClicked);
      unsubscribe?.();
    };
  }, []);

  // A launch from a tap (the URL) or a tap only the worker remembers (parked)
  // is routed at once, before this PC's catalog exists.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const sessionId = url.searchParams.get('session') || '';
    if (sessionId) {
      const hostId = url.searchParams.get('host') || '';
      // Dropped from the address bar before navigating: a later reload must not
      // yank the user back to the session this notification was about.
      url.searchParams.delete('session');
      url.searchParams.delete('host');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      void pushBridge().then((bridge) => bridge.clearNotificationClick());
      deliverRef.current({ sessionId, hostId });
      return;
    }
    // Neither route delivered it: the phone rebuilt the app around the tap and
    // the worker's parked copy is the only surviving record. Only a browser page
    // has that worker (main.tsx registers it); a desktop window parks nothing.
    if (!isRemoteBrowserRenderer()) return;
    const storage = typeof caches !== 'undefined' ? caches : undefined;
    if (!storage) return;
    void storage
      .open('mixdog-app-state-v1')
      .then((cache) => cache.match('/__mixdog-app__/notification-click'))
      .then((stored) => {
        if (!stored) return null;
        return pushBridge().then((bridge) => bridge.claimNotificationClick());
      })
      .then((parked) => {
        if (parked) deliverRef.current(parked);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const held = deferred.current;
    deferred.current = null;
    if (held) resolveRef.current(held);
  }, [ready]);
}
