// Main dispatches this event only while the window is unfocused with no turn running, and the phone runs the same
// drop as its page goes to the background (phone-boot.ts), so a registered task may drop only recomputable state:
// never the reader's place, a mounted list's row sizes, a draft, or a preview that cannot be rebuilt from what is on
// screen. Dispatched with `detail.visible` (memory pressure on a phone in use), only what a cache registered as
// `unused` runs.
export const IDLE_RECLAIM_EVENT = 'mixdog:idle-reclaim';

/** Each task, with what of it may also run while the page is in front. */
const tasks = new Map<() => void, (() => void) | undefined>();
let listenedWindow: Window | null = null;

function runAll(runs: ReadonlyArray<(() => void) | undefined>): void {
  for (const run of runs) {
    // One failing reclaimer must not strand the ones behind it.
    try {
      run?.();
    } catch {
      /* the cache keeps its entries until next idle */
    }
  }
}

export function runIdleReclaim(): void {
  runAll([...tasks.keys()]);
}

function onReclaim(event: Event): void {
  if ((event as CustomEvent<{ visible?: boolean } | null>).detail?.visible) runAll([...tasks.values()]);
  else runIdleReclaim();
}

/** Register a recomputable cache drop for the next idle window. `unused` drops only what is neither shown nor being
 *  loaded. Returns the unregister handle; module-level registrations simply never call it. */
export function registerIdleReclaim(task: () => void, unused?: () => void): () => void {
  tasks.set(task, unused);
  if (typeof window !== 'undefined' && listenedWindow !== window) {
    listenedWindow = window;
    window.addEventListener(IDLE_RECLAIM_EVENT, onReclaim);
  }
  return () => {
    tasks.delete(task);
  };
}

export function _runIdleReclaimForTest(): void {
  runIdleReclaim();
}
