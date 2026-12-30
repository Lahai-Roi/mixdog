import { type MutableRefObject, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { cancelReadFrame, scheduleReadFrame } from './interaction-frame-scheduler';
import {
  distanceFromBottom,
  END_TOLERANCE_PX,
  JUMP_PIN_MS,
  JUMP_PIN_SETTLE_FRAMES,
  scrollMetrics,
  standsAtEnd,
  transcriptReadingFloorHeld,
  transcriptScrollGeometryRegistered,
} from './transcript-follow-rules';
import { transcriptDockInset } from './transcript-list-dock-inset';

export function useJumpPin({
  viewport,
  followingRef,
  scrollToEndRef,
}: {
  viewport: RefObject<HTMLDivElement | null>;
  followingRef: RefObject<boolean>;
  scrollToEndRef?: MutableRefObject<() => void>;
}) {
  const jumpPinFrame = useRef(0);
  const jumpPinUntil = useRef(0);
  const jumpPinSettled = useRef(0);

  const cancelJumpPin = useCallback(() => {
    if (jumpPinFrame.current) window.cancelAnimationFrame(jumpPinFrame.current);
    jumpPinFrame.current = 0;
    jumpPinUntil.current = 0;
    jumpPinSettled.current = 0;
  }, []);

  const startJumpPin = useCallback(() => {
    if (!viewport.current) return;
    jumpPinUntil.current = Date.now() + JUMP_PIN_MS;
    jumpPinSettled.current = 0;
    const step = () => {
      jumpPinFrame.current = 0;
      const root = viewport.current;
      if (!root || !followingRef.current || Date.now() >= jumpPinUntil.current) {
        cancelJumpPin();
        return;
      }
      if (distanceFromBottom(scrollMetrics(root)) < END_TOLERANCE_PX) {
        jumpPinSettled.current += 1;
        if (jumpPinSettled.current >= JUMP_PIN_SETTLE_FRAMES) {
          cancelJumpPin();
          return;
        }
      } else {
        jumpPinSettled.current = 0;
        scrollToEndRef?.current?.();
      }
      jumpPinFrame.current = window.requestAnimationFrame(step);
    };
    if (jumpPinFrame.current) window.cancelAnimationFrame(jumpPinFrame.current);
    jumpPinFrame.current = window.requestAnimationFrame(step);
  }, [cancelJumpPin, followingRef, scrollToEndRef, viewport]);

  useEffect(
    () => () => {
      if (jumpPinFrame.current) window.cancelAnimationFrame(jumpPinFrame.current);
    },
    []
  );

  return { cancelJumpPin, startJumpPin };
}

/** Whether the jump-to-latest button shows, refreshed at most once a frame, wherever the distance to the end changes
 *  (a scroll, the content or the viewport resizing, follow turning on or off). Standing at the end is following: a view
 *  with follow off that comes to stand there takes it back (`atEnd`), unless the end only came down to it: the dock, a
 *  keyboard or the window gave height up, or rows grew into the room a reading floor holds. */
export function useJumpButtonState({
  followingRef,
  holds,
  arrived,
  session,
  opening,
  atEnd,
  hasNewer,
  shown,
}: {
  followingRef: RefObject<boolean>;
  /** A selection holds follow: the end is not kept while it lasts. */
  holds(): boolean;
  /** The last move of the view was the reader's own way down near the end. */
  arrived(): boolean;
  /** The session the view shows now. */
  session(): string;
  /** The view is on its way to a place the reader opened: where it stands meanwhile is not where they left the end. */
  opening(): boolean;
  /** Follow is off and the view stands at the end (or the reader's move brought it there, nothing moving it up since):
   *  takes follow back, or answers true while the reader's input still in flight has to end first. */
  atEnd: RefObject<() => boolean>;
  /** Newer history rows exist below the rendered stretch, so its physical bottom is not the live end. */
  hasNewer?: () => boolean;
  /** Off screen the view is not measured: it is looked at as it is put up. */
  shown: RefObject<boolean>;
}) {
  const [showJump, setShowJump] = useState(false);
  const showJumpRef = useRef(false);
  showJumpRef.current = showJump;
  const scrollStateKey = useRef({});
  const scrollStateScheduled = useRef(false);
  const scrollStateTarget = useRef<HTMLDivElement | null>(null);
  // Where the reader's own move last brought a view with follow off to the end, while nothing has moved it up since: a
  // turn streaming on below it takes the end away again before the reader's input ends, and the view is still the
  // reader's arrival there. A view let go of where it stood arrived nowhere. An arrival is
  // the session's it was made in: the view entering another session arrived nowhere in it.
  const reachedEnd = useRef<{ session: string; top: number } | null>(null);
  // The height shown above the dock when the view was last seen off the end: an end that only a larger one brings is not
  // the reader's. Over a reading floor's room the end lies above the view, and no height brings it.
  const offEnd = useRef<{ session: string; shownHeight: number } | null>(null);

  /** Answers true when the view has to be looked at again next frame. */
  const updateScrollState = useCallback(
    (element: HTMLDivElement): boolean => {
      // No timeline mounted yet: nothing to jump to, and the DOM fallback would
      // force a layout of the opening pane from this animation frame.
      if (!transcriptScrollGeometryRegistered(element)) {
        setShowJump(false);
        return false;
      }
      // Following without a hold always hides the jump control and clears off-end state, so skip DOM reads.
      if (followingRef.current && !holds()) {
        offEnd.current = null;
        reachedEnd.current = null;
        if (showJumpRef.current) setShowJump(false);
        return false;
      }
      const metrics = scrollMetrics(element);
      const moreBelow = hasNewer?.() === true;
      const overRoom = transcriptReadingFloorHeld(element);
      const onEnd = !moreBelow && !overRoom && standsAtEnd(metrics);
      const shown = session();
      const shownHeight = metrics.viewportHeight - transcriptDockInset(element);
      const kept = !followingRef.current && !opening();
      if (!kept || offEnd.current?.session !== shown) offEnd.current = null;
      const standing =
        onEnd &&
        (offEnd.current === null ||
          distanceFromBottom(metrics) + shownHeight <= offEnd.current.shownHeight + END_TOLERANCE_PX);
      if (!onEnd && kept) {
        offEnd.current = { session: shown, shownHeight: overRoom ? Number.NEGATIVE_INFINITY : shownHeight };
      }
      if (reachedEnd.current?.session !== shown) reachedEnd.current = null;
      if (followingRef.current || moreBelow || !arrived()) {
        reachedEnd.current = null;
      } else if (onEnd || reachedEnd.current === null || metrics.top > reachedEnd.current.top) {
        reachedEnd.current = { session: shown, top: metrics.top };
      } else if (metrics.top < reachedEnd.current.top - END_TOLERANCE_PX) {
        reachedEnd.current = null;
      }
      const wait = !followingRef.current && (standing || reachedEnd.current !== null) && atEnd.current();
      if (!wait) reachedEnd.current = null;
      const endKept = followingRef.current && !holds();
      const jump = !endKept && !standing;
      setShowJump((current) => (current === jump ? current : jump));
      return wait;
    },
    [arrived, atEnd, followingRef, hasNewer, holds, opening, session]
  );

  /** What brings the view to the end now is the reader's own doing: a change of the rows, or a place they open. */
  const forgetOffEnd = useCallback(() => {
    offEnd.current = null;
  }, []);

  const scheduleScrollState = useCallback(
    (element: HTMLDivElement) => {
      if (
        followingRef.current &&
        !holds() &&
        !showJumpRef.current &&
        offEnd.current === null &&
        reachedEnd.current === null
      ) {
        return;
      }
      scrollStateTarget.current = element;
      if (scrollStateScheduled.current) return;
      const frame = (): void => {
        scrollStateScheduled.current = false;
        const target = scrollStateTarget.current;
        scrollStateTarget.current = null;
        if (!target || !shown.current || !updateScrollState(target)) return;
        scrollStateTarget.current ??= target;
        if (!scrollStateScheduled.current) {
          scrollStateScheduled.current = true;
          scheduleReadFrame(scrollStateKey.current, frame);
        }
      };
      scrollStateScheduled.current = true;
      scheduleReadFrame(scrollStateKey.current, frame);
    },
    [followingRef, holds, shown, updateScrollState]
  );

  useEffect(
    () => () => {
      if (scrollStateScheduled.current) {
        scrollStateScheduled.current = false;
        cancelReadFrame(scrollStateKey.current);
      }
    },
    []
  );

  return { showJump, scheduleScrollState, forgetOffEnd };
}
