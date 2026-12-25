type FrameWork = (timestamp: number) => void;

interface FrameCoordinator {
  schedule(key: object, work: FrameWork): void;
  scheduleRead(key: object, work: FrameWork): void;
  /** `work` puts back in place what a read would find moved: it runs before the next read-phase callbacks, and asks for
   *  no frame of its own. */
  settleBeforeReads(key: object, work: FrameWork): void;
  cancel(key: object): void;
  cancelRead(key: object): void;
  cancelSettle(key: object): void;
  cancelAll(): void;
  hasPending(): boolean;
}

type FrameRequest = (callback: FrameRequestCallback) => number;
type FrameCancel = (handle: number) => void;

function defaultRequestFrame(callback: FrameRequestCallback): number {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(callback);
  }
  const browserWindow = (
    globalThis as {
      window?: { requestAnimationFrame?: FrameRequest };
    }
  ).window;
  if (typeof browserWindow?.requestAnimationFrame === 'function') {
    return browserWindow.requestAnimationFrame(callback);
  }
  return globalThis.setTimeout(
    () => callback(typeof performance === 'undefined' ? Date.now() : performance.now()),
    16
  ) as unknown as number;
}

function defaultCancelFrame(handle: number): void {
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle);
  } else if (
    typeof (
      globalThis as {
        window?: { cancelAnimationFrame?: FrameCancel };
      }
    ).window?.cancelAnimationFrame === 'function'
  ) {
    (
      globalThis as {
        window: { cancelAnimationFrame: FrameCancel };
      }
    ).window.cancelAnimationFrame(handle);
  } else {
    globalThis.clearTimeout(handle);
  }
}

/** One shared animation-frame queue for layout reads/writes. A component key
 * owns at most one job per frame, while unrelated panes batch into the same
 * browser callback instead of each creating its own resize cascade. Reads run
 * before the writes of their frame. A waiting read brings no write forward: a
 * write runs in the frame it asked for itself, or, asked for by a read, with it. */
export function createFrameCoordinator({
  requestFrame = defaultRequestFrame,
  cancelFrame = defaultCancelFrame,
  onError = (error: unknown) => {
    if (typeof globalThis.reportError === 'function') globalThis.reportError(error);
    else console.error('[mixdog-renderer] scheduled frame failed', error);
  },
}: {
  requestFrame?: FrameRequest;
  cancelFrame?: FrameCancel;
  onError?: (error: unknown) => void;
} = {}): FrameCoordinator {
  const settleJobs = new Map<object, FrameWork>();
  const readJobs = new Map<object, FrameWork>();
  const jobs = new Map<object, FrameWork>();
  let handle: number | null = null;
  /** The frame of reads no write waits with. */
  let readHandle: number | null = null;
  /** Where the writes the reads ask for go while they run. */
  let written: Map<object, FrameWork> | null = null;
  const runList = (queue: Map<object, FrameWork>, timestamp: number): void => {
    const pending = [...queue.values()];
    queue.clear();
    for (const work of pending) {
      try {
        work(timestamp);
      } catch (error) {
        try {
          onError(error);
        } catch {
          /* Diagnostics must not strand sibling panes. */
        }
      }
    }
  };
  const runReads = (timestamp: number, writes: Map<object, FrameWork>): void => {
    if (readJobs.size === 0) return;
    written = writes;
    try {
      runList(settleJobs, timestamp);
      runList(readJobs, timestamp);
    } finally {
      written = null;
    }
  };
  const run = (timestamp: number): void => {
    handle = null;
    if (readHandle !== null) cancelFrame(readHandle);
    readHandle = null;
    // Read-phase callbacks run first while layout is clean; write/commit callbacks follow in the same frame.
    runReads(timestamp, jobs);
    if (jobs.size > 0) runList(jobs, timestamp);
  };
  const runReadFrame = (timestamp: number): void => {
    readHandle = null;
    const writes = new Map<object, FrameWork>();
    runReads(timestamp, writes);
    runList(writes, timestamp);
  };
  const cancelHandlesIfIdle = (): void => {
    if (readHandle !== null && readJobs.size === 0) {
      cancelFrame(readHandle);
      readHandle = null;
    }
    if (handle === null || jobs.size > 0 || (readJobs.size > 0 && readHandle === null)) return;
    cancelFrame(handle);
    handle = null;
  };
  return {
    schedule(key, work) {
      if (written) {
        jobs.delete(key);
        written.set(key, work);
        return;
      }
      jobs.set(key, work);
      if (handle === null) handle = requestFrame(run);
    },
    scheduleRead(key, work) {
      readJobs.set(key, work);
      if (handle === null && readHandle === null) readHandle = requestFrame(runReadFrame);
    },
    settleBeforeReads(key, work) {
      settleJobs.set(key, work);
    },
    cancel(key) {
      jobs.delete(key);
      written?.delete(key);
      cancelHandlesIfIdle();
    },
    cancelRead(key) {
      readJobs.delete(key);
      cancelHandlesIfIdle();
    },
    cancelSettle(key) {
      settleJobs.delete(key);
    },
    cancelAll() {
      settleJobs.clear();
      readJobs.clear();
      jobs.clear();
      if (handle !== null) cancelFrame(handle);
      if (readHandle !== null) cancelFrame(readHandle);
      handle = null;
      readHandle = null;
    },
    hasPending() {
      return handle !== null || readHandle !== null || jobs.size > 0 || readJobs.size > 0;
    },
  };
}

const layoutFrameCoordinator = createFrameCoordinator();
export const scheduleLayoutFrame = (key: object, work: FrameWork): void => layoutFrameCoordinator.schedule(key, work);
export const cancelLayoutFrame = (key: object): void => layoutFrameCoordinator.cancel(key);
export const scheduleReadFrame = (key: object, work: FrameWork): void => layoutFrameCoordinator.scheduleRead(key, work);
export const cancelReadFrame = (key: object): void => layoutFrameCoordinator.cancelRead(key);
export const settleBeforeReadFrame = (key: object, work: FrameWork): void =>
  layoutFrameCoordinator.settleBeforeReads(key, work);
export const cancelSettleBeforeReadFrame = (key: object): void => layoutFrameCoordinator.cancelSettle(key);
export const hasPendingLayoutFrame = (): boolean => layoutFrameCoordinator.hasPending();
