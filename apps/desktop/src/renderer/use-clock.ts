import { type RefObject, useEffect, useState, useSyncExternalStore } from 'react';
import { useConversationCovered } from './conversation-cover';
import { useSurfaceActive } from './surface-activity';

type Ticker = {
  tick(now: number): void;
  /** Where its time is written; without one it counts as in sight. */
  place?: RefObject<Element | null>;
};

const tickers = new Set<Ticker>();
/** The tickers their last tick passed over, their place being out of sight. */
const owed = new Set<Ticker>();
const pendingSight = new Set<Ticker>();
let pendingAllSight = false;
let sightFrame: ReturnType<typeof requestAnimationFrame> | null = null;
let watchingSight = false;
let timer = 0;
/** What the browser last said of each place: told as the layout it makes anyway changes, so a second measures none. */
const reported = new WeakMap<Element, boolean>();
let observer: IntersectionObserver | undefined;

function watchPlace(place: Element): () => void {
  if (typeof IntersectionObserver !== 'function') return () => undefined;
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) reported.set(target, isIntersecting);
    if (entries.some((entry) => entry.isIntersecting)) catchUpClocks();
  });
  observer.observe(place);
  return () => {
    observer?.unobserve(place);
    reported.delete(place);
  };
}

/** An ancestor's box where it scrolls its content, null where it does not; `fixed` ends the walk up. */
type Ancestor = { box: DOMRect | null; fixed: boolean };

function readAncestor(element: Element): Ancestor {
  const style = getComputedStyle(element);
  return {
    box: /auto|scroll/.test(style.overflowY) ? element.getBoundingClientRect() : null,
    fixed: style.position === 'fixed',
  };
}

/** Whether `place` is drawn and inside every list that scrolls it. */
function inSight(place: Element, ancestors: Map<Element, Ancestor>): boolean {
  if (place.checkVisibility?.() === false) return false;
  const { top, bottom } = place.getBoundingClientRect();
  for (let node = place.parentElement; node; node = node.parentElement) {
    let ancestor = ancestors.get(node);
    if (!ancestor) {
      ancestor = readAncestor(node);
      ancestors.set(node, ancestor);
    }
    const { box, fixed } = ancestor;
    if (box && (bottom < box.top || top > box.bottom)) return false;
    if (fixed) return true;
  }
  return true;
}

function tickInSight(due: Iterable<Ticker>): void {
  const now = Date.now();
  const ancestors = new Map<Element, Ancestor>();
  for (const ticker of [...due]) {
    const place = ticker.place?.current;
    if (place && !((due === tickers ? reported.get(place) : undefined) ?? inSight(place, ancestors))) {
      owed.add(ticker);
    } else {
      owed.delete(ticker);
      ticker.tick(now);
    }
  }
  watchSight();
}

function cancelSightFlush(): void {
  if (sightFrame !== null) {
    cancelAnimationFrame(sightFrame);
    sightFrame = null;
  }
  pendingSight.clear();
  pendingAllSight = false;
}

function flushSight(): void {
  sightFrame = null;
  if (!pendingAllSight && pendingSight.size === 0) return;
  const due = pendingAllSight ? [...owed] : [...pendingSight].filter((ticker) => owed.has(ticker));
  pendingSight.clear();
  pendingAllSight = false;
  if (due.length > 0) tickInSight(due);
}

function scheduleSightCooldown(): void {
  if (sightFrame !== null || owed.size === 0) return;
  sightFrame = requestAnimationFrame(flushSight);
}

function onScrollSight(event: Event): void {
  if (owed.size === 0) return;
  const target = event.target as (EventTarget & { contains?: (node: Node | null) => boolean }) | null;
  if (target && typeof target.contains === 'function') {
    const matched: Ticker[] = [];
    for (const ticker of owed) {
      const place = ticker.place?.current;
      if (!place || target.contains(place)) matched.push(ticker);
    }
    if (matched.length === 0) return;
    if (sightFrame === null) {
      tickInSight(matched);
      scheduleSightCooldown();
      return;
    }
    for (const ticker of matched) pendingSight.add(ticker);
    return;
  }
  if (sightFrame === null) {
    tickInSight(owed);
    scheduleSightCooldown();
    return;
  }
  pendingAllSight = true;
}

function onResizeSight(): void {
  if (owed.size === 0) return;
  if (sightFrame === null) {
    tickInSight(owed);
    scheduleSightCooldown();
    return;
  }
  pendingAllSight = true;
}

/** Gives the times that came into sight since their last tick the present one, without waiting for the next. */
export function catchUpClocks(): void {
  cancelSightFlush();
  if (owed.size > 0) tickInSight(owed);
}

function watchSight(): void {
  const shouldWatch = owed.size > 0;
  if (!shouldWatch) cancelSightFlush();
  if (shouldWatch === watchingSight) return;
  watchingSight = shouldWatch;
  const change = shouldWatch ? 'addEventListener' : 'removeEventListener';
  document[change]('scroll', onScrollSight, { capture: true, passive: true });
  window[change]('resize', onResizeSight);
}

function subscribeSecond(ticker: Ticker): () => void {
  tickers.add(ticker);
  if (!timer) timer = window.setInterval(() => tickInSight(tickers), 1_000);
  const place = ticker.place?.current;
  const unwatch = place ? watchPlace(place) : undefined;
  return () => {
    unwatch?.();
    tickers.delete(ticker);
    pendingSight.delete(ticker);
    if (owed.delete(ticker)) watchSight();
    if (tickers.size > 0 || !timer) return;
    window.clearInterval(timer);
    timer = 0;
  };
}

// A phone's page that comes back can leave its visibilitychange out; pageshow or focus then says so.
function subscribeDocumentShown(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener);
  window.addEventListener('pageshow', listener);
  window.addEventListener('focus', listener);
  return () => {
    document.removeEventListener('visibilitychange', listener);
    window.removeEventListener('pageshow', listener);
    window.removeEventListener('focus', listener);
  };
}

const unwatched = () => () => undefined;

/** `active` and on screen: not in a hidden document, inside a retained or parked surface, nor in a conversation a phone
 *  sheet covers. */
function useShownWhile(active: boolean): boolean {
  const surfaceActive = useSurfaceActive();
  const wanted = active && surfaceActive;
  const covered = useConversationCovered(wanted);
  const documentShown = useSyncExternalStore(
    wanted ? subscribeDocumentShown : unwatched,
    () => !wanted || document.visibilityState !== 'hidden',
    () => true
  );
  return wanted && !covered && documentShown;
}

/** The time last set, and the present one in the very render `running` begins in. */
function useCaughtUpClock(running: boolean): [number, (now: number) => void] {
  const [clock, setClock] = useState(() => Date.now());
  const [ran, setRan] = useState(running);
  if (ran !== running) {
    setRan(running);
    if (running) setClock(Date.now());
  }
  return [clock, setClock];
}

/** Wall-clock milliseconds that tick once a second only while `active` and on screen (useShownWhile), so an idle or
 *  hidden surface costs no timers; shown again, it catches up in that same render. With `place`, the element the time
 *  is written in, a tick also passes over it while a list has it scrolled out of sight. Only the component calling it
 *  re-renders. */
export function useClock(active: boolean, place?: RefObject<Element | null>): number {
  const ticking = useShownWhile(active);
  const [clock, setClock] = useCaughtUpClock(ticking);
  useEffect(() => (ticking ? subscribeSecond({ tick: setClock, place }) : undefined), [ticking, place, setClock]);
  return clock;
}

/** A timer stands still while the computer sleeps: a longer wait is cut, so that a wake is noticed within this. */
const LONGEST_WAIT_MS = 60_000;

type Waiter = { at: number; renew(now: number): void };

const waiters = new Set<Waiter>();
/** One timer for them all, set for the earliest. */
let wake: { timer: number; at: number } | null = null;

function stopWaiting(): void {
  if (wake) window.clearTimeout(wake.timer);
  wake = null;
}

function wakeBy(at: number): void {
  if (wake && wake.at <= at) return;
  stopWaiting();
  const wait = Math.max(0, Math.min(at - Date.now(), LONGEST_WAIT_MS));
  wake = { timer: window.setTimeout(renewDue, wait), at };
}

function renewDue(): void {
  wake = null;
  const now = Date.now();
  let earliest = Number.POSITIVE_INFINITY;
  for (const waiter of [...waiters]) {
    if (now < waiter.at) {
      earliest = Math.min(earliest, waiter.at);
    } else {
      waiters.delete(waiter);
      waiter.renew(now);
    }
  }
  if (Number.isFinite(earliest)) wakeBy(earliest);
}

function subscribeNext(waiter: Waiter): () => void {
  waiters.add(waiter);
  wakeBy(waiter.at);
  return () => {
    waiters.delete(waiter);
    if (waiters.size === 0) stopWaiting();
  };
}

/** Wall-clock milliseconds for a text that seldom changes: renewed when `next(clock)`, the time of its next change,
 *  has come (null: it changes no more), only while `active` and on screen, as useClock. */
export function useClockForNext(active: boolean, next: (clock: number) => number | null): number {
  const waiting = useShownWhile(active);
  const [clock, setClock] = useCaughtUpClock(waiting);
  const at = waiting ? next(clock) : null;
  useEffect(() => (at === null ? undefined : subscribeNext({ at, renew: setClock })), [at, setClock]);
  return clock;
}
