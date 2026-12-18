import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export type AvatarMotionState = 'still' | 'idle' | 'typing' | 'message';

/** Default claim strength by state; a caller may rank its own claim lower
 *  (a list row's typing yields to the chat's typing bubble). */
const AVATAR_MOTION_PRIORITY = { idle: 1, typing: 3, message: 4 } as const;

const claims = new Map<number, { priority: number; at: number }>();
const listeners = new Set<() => void>();
let ids = 0;
let clock = 0;
let winner = 0;

function elect(): void {
  let best = 0;
  let rank = { priority: -1, at: -1 };
  for (const [id, claim] of claims) {
    if (claim.priority > rank.priority || (claim.priority === rank.priority && claim.at > rank.at)) {
      best = id;
      rank = claim;
    }
  }
  if (best === winner) return;
  winner = best;
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const NOOP_SUBSCRIBE = () => () => {};

let pauseInstalled = false;
const visibilityListeners = new Set<() => void>();
function installPause(): void {
  if (pauseInstalled) return;
  pauseInstalled = true;
  const sync = () => {
    document.documentElement.toggleAttribute('data-mx-av-paused', document.hidden);
    for (const listener of [...visibilityListeners]) listener();
  };
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pageshow', sync);
  window.addEventListener('focus', sync);
  sync();
}

const subscribeVisibility = (listener: () => void) => {
  installPause();
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
  };
};

const getDocumentHidden = () => typeof document !== 'undefined' && document.hidden === true;
const getServerFalse = () => false;

/** Whether the page/window is hidden (live), so animated WebP/GIF faces stop decoding in the background. */
export function useDocumentHidden(active = true): boolean {
  return useSyncExternalStore(active ? subscribeVisibility : NOOP_SUBSCRIBE, getDocumentHidden, getServerFalse);
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const reducedQuery = () => (typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_MOTION) : null);
const subscribeReducedMotion = (listener: () => void) => {
  const query = reducedQuery();
  query?.addEventListener('change', listener);
  return () => query?.removeEventListener('change', listener);
};
const getReducedMotion = () => reducedQuery()?.matches ?? false;

/** Whether the user asked for reduced motion (live). */
export function useReducedMotion(active = true): boolean {
  return useSyncExternalStore(active ? subscribeReducedMotion : NOOP_SUBSCRIBE, getReducedMotion, getServerFalse);
}

const PARKED_ANCESTOR_SELECTOR = '[data-conversation-parked="true"], [data-retained], [inert], [hidden]';
const PARKED_SLOT_SELECTOR =
  '.pane-conversation-slot, .conversation-persistent-surface, [data-conversation-parked], [data-retained], [inert], [hidden]';

function isNodeParked(element: Element): boolean {
  return Boolean(element.closest?.(PARKED_ANCESTOR_SELECTOR));
}

function watchParked(element: Element, onChange: (parked: boolean) => void): () => void {
  onChange(isNodeParked(element));
  const Observer = element.ownerDocument?.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof Observer !== 'function') return () => {};
  const slots: Element[] = [];
  for (
    let cur: Element | null = element.closest?.(PARKED_SLOT_SELECTOR) ?? null;
    cur;
    cur = cur.parentElement?.closest?.(PARKED_SLOT_SELECTOR) ?? null
  ) {
    slots.push(cur);
  }
  if (!slots.length) return () => {};
  const mo = new Observer(() => onChange(isNodeParked(element)));
  const opts = { attributes: true, attributeFilter: ['data-conversation-parked', 'data-retained', 'inert', 'hidden'] };
  for (const slot of slots) mo.observe(slot, opts);
  return () => mo.disconnect();
}

// One observer for every avatar that asks to move: off screen, it gives up
// its claim (and shows its still frame) until it scrolls back.
let observer: IntersectionObserver | null = null;
const watchers = new Map<Element, (visible: boolean) => void>();
function watch(element: Element, onChange: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting);
  });
  watchers.set(element, onChange);
  observer.observe(element);
  return () => {
    watchers.delete(element);
    observer?.unobserve(element);
  };
}

/** The state `element`'s avatar shows: `requested` while it holds the stage
 *  (or unconditionally while visible when `independent`), else 'still'.
 *  Accepts either a live Element (recommended when the rendered tag swaps
 *  between `<svg>` and `<img>`) or a RefObject. */
export function useAvatarMotion(
  requested: AvatarMotionState,
  element: Element | null | RefObject<Element | null>,
  priority?: number,
  independent = false
): AvatarMotionState {
  const [id] = useState(() => {
    ids += 1;
    return ids;
  });
  const moving = requested !== 'still';
  const reduced = useReducedMotion(moving);
  const hidden = useDocumentHidden(moving);
  const [visible, setVisible] = useState(true);
  const [parked, setParked] = useState(false);
  const target = element && 'current' in element ? element.current : element;
  useEffect(() => {
    installPause();
    setVisible(true);
    setParked(false);
    if (!moving || !target) return undefined;
    const stopIO = watch(target, setVisible);
    const stopParked = watchParked(target, setParked);
    return () => {
      stopIO();
      stopParked();
    };
  }, [target, moving]);
  const wants = moving && visible && !parked && !reduced && !hidden;
  const claim = wants && !independent;
  const rank = requested === 'still' ? 0 : (priority ?? AVATAR_MOTION_PRIORITY[requested]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new requested state is a new, newest claim
  useEffect(() => {
    if (!claim) return undefined;
    clock += 1;
    claims.set(id, { priority: rank, at: clock });
    elect();
    return () => {
      claims.delete(id);
      elect();
    };
  }, [id, claim, rank, requested]);
  const leading = useSyncExternalStore(
    claim ? subscribe : NOOP_SUBSCRIBE,
    () => winner === id,
    getServerFalse
  );
  if (!wants) return 'still';
  return independent || leading ? requested : 'still';
}

/** How long a new message's bounce (or a custom message image) shows. */
const NEW_MESSAGE_MOTION_MS = 1600;
const ARRIVAL_MOTION_MS = 2400;

/** True for a moment each time `count` (unread messages) grows; never on mount. */
export function useNewMessagePulse(count: number): boolean {
  const last = useRef(count);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const grew = count > last.current;
    last.current = count;
    if (!grew) {
      setOn(false);
      return undefined;
    }
    setOn(true);
    const timer = setTimeout(() => setOn(false), NEW_MESSAGE_MOTION_MS);
    return () => clearTimeout(timer);
  }, [count]);
  return on;
}

function clearPulseTimer(timerRef: { current: ReturnType<typeof setTimeout> | null }): void {
  if (timerRef.current !== null) {
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }
}

/** True for a moment each time `key` changes to a new non-empty value within
 *  the same `scope`; never fires on initial mount, scope change, or while `suppressed`.
 *  Pass `pulseOnFirst: true` when `key` is already gated to live arrivals (not history). */
export function useArrivalPulse(
  key: string,
  scope = '',
  suppressed = false,
  { durationMs = ARRIVAL_MOTION_MS, pulseOnFirst = false }: { durationMs?: number; pulseOnFirst?: boolean } = {}
): boolean {
  const last = useRef({ scope, key });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [on, setOn] = useState(false);

  useEffect(() => () => clearPulseTimer(timerRef), []);

  useEffect(() => {
    if (last.current.scope !== scope) {
      clearPulseTimer(timerRef);
      last.current = { scope, key };
      setOn(false);
      return;
    }
    if (suppressed || !key) {
      clearPulseTimer(timerRef);
      setOn(false);
      return;
    }
    if (key === last.current.key) return;
    const prev = last.current.key;
    last.current.key = key;
    if (!prev && !pulseOnFirst) return;
    clearPulseTimer(timerRef);
    setOn(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setOn(false);
    }, durationMs);
  }, [key, scope, suppressed, durationMs, pulseOnFirst]);

  return on && !suppressed && Boolean(key);
}
