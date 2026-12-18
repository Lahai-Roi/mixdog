import { boundaryGestureReached, wheelIsVerticalScroll } from './transcript-follow-rules';

const TOUCH_TYPES = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;

type PlacedTouch = { identifier: number; clientX: number; clientY: number };

/**
 * A same-origin frame's wheel and touch input stays in its own document, while the scroll it cannot take chains on to
 * the transcript around it: the transcript's follow would see a move up nothing of the reader's explains and put it
 * back. Each wheel notch and finger move the frame's document cannot take (at its edge, or nothing to scroll), and
 * every finger's start and end, is told again on the frame element, where the transcript hears it. Returns the cleanup.
 */
export function forwardFrameGestures(frame: HTMLIFrameElement): () => void {
  const doc = frame.contentDocument;
  const view = frame.ownerDocument.defaultView;
  if (!doc || !view) return () => {};
  const takes = (delta: number): boolean => {
    const root = doc.scrollingElement ?? doc.documentElement;
    return !boundaryGestureReached(root, Math.sign(delta));
  };
  const onWheel = (event: WheelEvent): void => {
    if (!wheelIsVerticalScroll(event) || takes(event.deltaY)) return;
    frame.dispatchEvent(
      new view.WheelEvent('wheel', {
        bubbles: true,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
      })
    );
  };
  let lastY: number | null = null;
  const onTouch = (event: TouchEvent): void => {
    const y = event.touches[0]?.clientY;
    if (event.type === 'touchmove') {
      const delta = lastY === null || y === undefined ? 0 : lastY - y;
      if (y !== undefined) lastY = y;
      if (!delta || takes(delta)) return;
    } else {
      lastY = y ?? null;
    }
    const rect = frame.getBoundingClientRect();
    const place = (list: TouchList | undefined): PlacedTouch[] =>
      Array.from(list ?? [], (touch) => ({
        identifier: touch.identifier,
        clientX: touch.clientX + rect.left,
        clientY: touch.clientY + rect.top,
      }));
    const relayed = new view.Event(event.type, { bubbles: true });
    Object.defineProperties(relayed, {
      touches: { value: place(event.touches) },
      targetTouches: { value: place(event.targetTouches) },
      changedTouches: { value: place(event.changedTouches) },
    });
    frame.dispatchEvent(relayed);
  };
  doc.addEventListener('wheel', onWheel, { passive: true });
  for (const type of TOUCH_TYPES) doc.addEventListener(type, onTouch, { passive: true });
  return () => {
    doc.removeEventListener('wheel', onWheel);
    for (const type of TOUCH_TYPES) doc.removeEventListener(type, onTouch);
  };
}
