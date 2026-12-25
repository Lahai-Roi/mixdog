import {
  nextRemoteSlot,
  boundsKey,
  remoteOverlayBounds,
  type Rect,
  type RemotePillSlot,
} from '../computer/overlay/overlay-layout';

interface IndicatorDisplay {
  id: number;
  workArea: Rect;
}

export interface IndicatorWindow {
  setBounds(bounds: Rect): void;
  /** The phone names for the pill's tooltip, one per line. */
  setTooltip(tooltip: string): void;
  destroy(): void;
}

export interface IndicatorWindowHandlers {
  /** The pill's Stop was pressed; settles once every session has been told. */
  stop(): Promise<void>;
  /** The window is on screen. */
  shown(): void;
  /** The window died (renderer gone); the host may recreate it. */
  gone(): void;
}

interface IndicatorDeps {
  displays(): IndicatorDisplay[];
  primaryDisplayId(): number;
  createWindow(bounds: Rect, handlers: IndicatorWindowHandlers): IndicatorWindow;
  computerPillShown(): boolean;
  onComputerPillChange(listener: () => void): () => void;
  onDisplaysChange(listener: () => void): () => void;
  /** Delay before a dead window is recreated. */
  retryMs?: number;
}

export interface RemoteScreenIndicatorOptions {
  /** The phone's name; shown only as the tooltip. */
  deviceLabel: string;
  /** Ends this remote session. Never touches Computer Use. */
  onStop(): void | Promise<void>;
  /** The pill cannot be shown: nobody at this PC sees the session. Absent: it ends, as by Stop. */
  onUnseen?(): void;
  /** Electron display id being viewed; the primary display when absent or unknown. */
  displayId?: number;
}

export interface RemoteScreenIndicatorHandle {
  /** Settles once the pill window is on screen (or rejects if it closed before showing). */
  ready: Promise<void>;
  update(deviceLabel: string): void;
  close(): void;
}

interface Session {
  label: string;
  displayId?: number;
  onStop(): void | Promise<void>;
  onUnseen?(): void;
  closed: boolean;
  failed: Error | null;
  readyPromise: Promise<void> | null;
}

const SHOW_TIMEOUT_MESSAGE = 'Remote control indicator window did not show in time.';
const CLOSED_BEFORE_SHOW_MESSAGE = 'Remote control indicator window closed before showing.';

export function createRemoteScreenIndicatorHost(deps: IndicatorDeps) {
  const sessions = new Set<Session>();
  const readyWaiters = new Map<Session, { resolve(): void; reject(error: Error): void }>();
  let window: IndicatorWindow | null = null;
  let windowShown = false;
  let slot: RemotePillSlot = 'top';
  let appliedBounds = '';
  let showTimer: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let unsubscribers: Array<() => void> = [];

  const clearShowTimer = (): void => {
    if (showTimer) clearTimeout(showTimer);
    showTimer = null;
  };

  const clearRetryTimer = (): void => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const armShowTimer = (): void => {
    if (showTimer || windowShown || sessions.size === 0) return;
    showTimer = setTimeout(() => {
      showTimer = null;
      if (windowShown || sessions.size === 0) return;
      const stalled = window;
      window = null;
      windowShown = false;
      stalled?.destroy();
      settleAllReady(new Error(SHOW_TIMEOUT_MESSAGE));
      unseen();
      retryLater();
    }, deps.retryMs ?? 5_000);
    showTimer.unref?.();
  };

  const settleReady = (session: Session, error?: Error): void => {
    if (error && !session.closed) session.failed = error;
    else if (!error) session.failed = null;
    const waiter = readyWaiters.get(session);
    if (!waiter) return;
    readyWaiters.delete(session);
    if (error) waiter.reject(error);
    else waiter.resolve();
  };

  const settleAllReady = (error?: Error): void => {
    for (const session of sessions) {
      if (error && !session.closed) session.failed = error;
      else if (!error) session.failed = null;
    }
    for (const session of [...readyWaiters.keys()]) {
      const waiter = readyWaiters.get(session);
      if (!waiter) continue;
      readyWaiters.delete(session);
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  };

  const targetDisplay = (): IndicatorDisplay | undefined => {
    const displays = deps.displays();
    const wanted = [...sessions][0]?.displayId;
    return (
      displays.find((display) => display.id === wanted) ??
      displays.find((display) => display.id === deps.primaryDisplayId()) ??
      displays[0]
    );
  };

  const tooltip = (): string =>
    [...sessions]
      .map((session) => session.label.trim())
      .filter(Boolean)
      .join('\n');

  const tell = async (word: (session: Session) => void | Promise<void>): Promise<void> => {
    await Promise.all(
      [...sessions].map(async (session) => {
        try {
          await word(session);
        } catch (error) {
          console.warn('[remote-screen] indicator_stop_failed', String((error as Error)?.message || error));
        }
      })
    );
  };

  const stopAll = (): Promise<void> => tell((session) => session.onStop());

  /** The slot only ever moves top → below (see nextRemoteSlot). */
  const place = (): Rect | null => {
    const display = targetDisplay();
    if (!display) return null;
    slot = nextRemoteSlot(slot, deps.computerPillShown());
    return remoteOverlayBounds(display, slot);
  };

  const layout = (): void => {
    if (!window) return;
    const bounds = place();
    if (!bounds || boundsKey(bounds) === appliedBounds) return;
    appliedBounds = boundsKey(bounds);
    window.setBounds(bounds);
  };

  const open = (): void => {
    if (window || sessions.size === 0) return;
    const bounds = place();
    if (!bounds) {
      armShowTimer();
      return;
    }
    appliedBounds = boundsKey(bounds);
    let shown = false;
    windowShown = false;
    const created = deps.createWindow(bounds, {
      stop: stopAll,
      shown: () => {
        if (window !== created) return;
        shown = true;
        windowShown = true;
        clearShowTimer();
        settleAllReady();
      },
      gone: () => {
        if (window !== created) return;
        window = null;
        windowShown = false;
        clearShowTimer();
        if (sessions.size === 0) return;
        // One that was on screen comes back; one that never came up left the sessions unseen.
        if (!shown) {
          settleAllReady(new Error(CLOSED_BEFORE_SHOW_MESSAGE));
          unseen();
        }
        retryLater();
      },
    });
    window = created;
    clearRetryTimer();
    armShowTimer();
    created.setTooltip(tooltip());
  };

  const unseen = (): void => void tell((session) => (session.onUnseen ? session.onUnseen() : session.onStop()));

  const retryLater = (): void => {
    if (sessions.size === 0 || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      reopen();
    }, deps.retryMs ?? 5_000);
    retryTimer.unref?.();
  };

  const reopen = (): void => {
    try {
      open();
    } catch (error) {
      console.warn('[remote-screen] indicator_reopen_failed', String((error as Error)?.message || error));
      unseen();
      retryLater();
    }
  };

  const subscribe = (): void => {
    if (unsubscribers.length) return;
    unsubscribers = [
      deps.onComputerPillChange(layout),
      deps.onDisplaysChange(() => {
        // A display coming back recovers a pill that had nowhere to open; a
        // pending retry already owns the reopen, so never double-create.
        if (!window && !retryTimer) reopen();
        layout();
      }),
    ];
  };

  const teardown = (): void => {
    for (const off of unsubscribers) off();
    unsubscribers = [];
    clearRetryTimer();
    clearShowTimer();
    window?.destroy();
    window = null;
    windowShown = false;
    settleAllReady();
    appliedBounds = '';
    // The next pill starts fresh and takes the top slot again if it is free.
    slot = 'top';
  };

  return {
    show(options: RemoteScreenIndicatorOptions): RemoteScreenIndicatorHandle {
      const session: Session = {
        label: options.deviceLabel,
        displayId: options.displayId,
        onStop: options.onStop,
        onUnseen: options.onUnseen,
        closed: false,
        failed: null,
        readyPromise: null,
      };
      sessions.add(session);
      subscribe();
      try {
        open();
      } catch (error) {
        sessions.delete(session);
        if (sessions.size === 0) teardown();
        throw error;
      }
      layout();
      window?.setTooltip(tooltip());
      return {
        get ready() {
          if (!session.readyPromise) {
            if (session.closed || (window && windowShown)) session.readyPromise = Promise.resolve();
            else if (session.failed) session.readyPromise = Promise.reject(session.failed);
            else {
              session.readyPromise = new Promise<void>((resolve, reject) => {
                readyWaiters.set(session, { resolve, reject });
              });
            }
          }
          return session.readyPromise;
        },
        update(deviceLabel) {
          if (!sessions.has(session)) return;
          session.label = deviceLabel;
          window?.setTooltip(tooltip());
        },
        close() {
          if (!sessions.delete(session)) return;
          session.closed = true;
          settleReady(session);
          if (sessions.size === 0) teardown();
          else {
            layout();
            window?.setTooltip(tooltip());
          }
        },
      };
    },
  };
}

/** The page's only requests: a press report and Stop. Anything else is refused. */
export async function handleRemoteIndicatorControl(request: unknown, stop: () => Promise<void>) {
  const body = request as { action?: unknown; control?: unknown } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid overlay request');
  if (body.action === 'press' && body.control === 'stop') return { accepted: true };
  if (body.action === 'stop') {
    await stop();
    return { accepted: true };
  }
  throw new Error('Invalid overlay request');
}
