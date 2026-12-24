import {
  boundaryGestureReached,
  GESTURE_WINDOW_MS,
  gestureScroller,
  hadRoomBelow,
  handOnFromFrame,
  noteScrolled,
  wheelIsVerticalScroll,
} from './transcript-follow-rules';

const TOUCH_TYPES = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;
const SCROLLS = /^(auto|scroll|overlay)$/;
const CONTAINS_OVERSCROLL = /^(contain|none)$/;
const isElement = (node: unknown): node is Element =>
  Boolean(node && typeof node === 'object' && 'nodeType' in node && (node as Node).nodeType === 1);

type PlacedTouch = { identifier: number; clientX: number; clientY: number };

/**
 * A same-origin frame's wheel and touch input stays in its own document, while the scroll it cannot take chains on to
 * the transcript around it: the transcript's follow would see a move up nothing of the reader's explains and put it
 * back. Each wheel notch and finger move the frame's document cannot take (at its edge, or nothing to scroll), and
 * the touch gesture that crosses that boundary, is told again on the frame element, where the transcript hears it.
 * Returns the cleanup.
 */
export function forwardFrameGestures(frame: HTMLIFrameElement): () => void {
  const doc = frame.contentDocument;
  const view = frame.ownerDocument.defaultView;
  if (!doc || !view) return () => {};
  const takes = (delta: number, target: EventTarget | null): boolean => {
    const root = doc.scrollingElement ?? doc.documentElement;
    const step = Math.sign(delta);
    const start = isElement(target)
      ? target
      : target && typeof target === 'object' && 'parentElement' in target
        ? (target as Node).parentElement
        : null;
    for (let node = start; node && node !== root; node = node.parentElement) {
      const style = doc.defaultView?.getComputedStyle(node);
      if (!style || !SCROLLS.test(style.overflowY) || boundaryGestureReached(node, 0)) continue;
      if (CONTAINS_OVERSCROLL.test(style.overscrollBehaviorY) || !boundaryGestureReached(node, step)) return true;
    }
    return !boundaryGestureReached(root, step);
  };
  const frameRoot = (): Element => doc.scrollingElement ?? doc.documentElement;
  const onScroll = ({ target }: Event): void => noteScrolled(isElement(target) ? target : frameRoot());
  /** Whether a gesture beginning over `target` had something of the frame's own left to scroll down. */
  const beginsInside = (target: EventTarget | null): boolean =>
    gestureScroller(frameRoot(), target)?.spent === false || hadRoomBelow(frameRoot());
  const wheelRun = { at: 0, inside: false };
  const onWheel = (event: WheelEvent): void => {
    if (!wheelIsVerticalScroll(event)) return;
    const now = Date.now();
    if (now - wheelRun.at >= GESTURE_WINDOW_MS) wheelRun.inside = beginsInside(event.target);
    wheelRun.at = now;
    if (takes(event.deltaY, event.target)) return;
    handOnFromFrame(
      frame,
      new view.WheelEvent('wheel', {
        bubbles: true,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
      }),
      wheelRun.inside
    );
  };
  let lastY: number | null = null;
  let chaining = false;
  let touchInside = false;
  let priorTouches: PlacedTouch[] = [];
  let priorTargetTouches: PlacedTouch[] = [];
  const copyTouches = (list: TouchList | undefined): PlacedTouch[] =>
    Array.from(list ?? [], (touch) => ({
      identifier: touch.identifier,
      clientX: touch.clientX,
      clientY: touch.clientY,
    }));
  const dispatchTouch = (
    type: (typeof TOUCH_TYPES)[number],
    touches: PlacedTouch[],
    targetTouches: PlacedTouch[],
    changedTouches: PlacedTouch[]
  ): void => {
    const rect = frame.getBoundingClientRect();
    const place = (list: PlacedTouch[]): PlacedTouch[] =>
      list.map((touch) => ({
        identifier: touch.identifier,
        clientX: touch.clientX + rect.left,
        clientY: touch.clientY + rect.top,
      }));
    const relayed = new view.Event(type, { bubbles: true });
    Object.defineProperties(relayed, {
      touches: { value: place(touches) },
      targetTouches: { value: place(targetTouches) },
      changedTouches: { value: place(changedTouches) },
    });
    handOnFromFrame(frame, relayed, touchInside);
  };
  const onTouch = (event: TouchEvent): void => {
    const y = event.touches[0]?.clientY;
    if (event.type === 'touchstart') {
      lastY = y ?? null;
      if (event.touches.length === event.changedTouches.length) touchInside = beginsInside(event.target);
      if (chaining) {
        dispatchTouch(
          'touchstart',
          copyTouches(event.touches),
          copyTouches(event.targetTouches),
          copyTouches(event.changedTouches)
        );
      } else {
        priorTouches = copyTouches(event.touches);
        priorTargetTouches = copyTouches(event.targetTouches);
      }
      return;
    }
    if (event.type === 'touchmove') {
      const delta = lastY === null || y === undefined ? 0 : lastY - y;
      if (y !== undefined) lastY = y;
      if (!delta || takes(delta, event.target)) {
        if (!chaining) {
          priorTouches = copyTouches(event.touches);
          priorTargetTouches = copyTouches(event.targetTouches);
        }
        return;
      }
      if (!chaining) {
        chaining = true;
        const seed = priorTouches.length ? priorTouches : copyTouches(event.touches);
        const seedTarget = priorTargetTouches.length ? priorTargetTouches : seed;
        dispatchTouch('touchstart', seed, seedTarget, seed);
      }
      dispatchTouch(
        'touchmove',
        copyTouches(event.touches),
        copyTouches(event.targetTouches),
        copyTouches(event.changedTouches)
      );
      return;
    }
    lastY = y ?? null;
    if (chaining) {
      dispatchTouch(
        event.type as (typeof TOUCH_TYPES)[number],
        copyTouches(event.touches),
        copyTouches(event.targetTouches),
        copyTouches(event.changedTouches)
      );
      if (!event.touches.length) chaining = false;
    }
    priorTouches = copyTouches(event.touches);
    priorTargetTouches = copyTouches(event.targetTouches);
  };
  doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
  doc.addEventListener('wheel', onWheel, { passive: true });
  for (const type of TOUCH_TYPES) doc.addEventListener(type, onTouch, { passive: true });
  return () => {
    doc.removeEventListener('scroll', onScroll, { capture: true });
    doc.removeEventListener('wheel', onWheel);
    for (const type of TOUCH_TYPES) doc.removeEventListener(type, onTouch);
  };
}
