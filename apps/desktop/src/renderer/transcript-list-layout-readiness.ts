import type { FlowWindow } from './transcript-flow-virtualizer';
import { firstRowEndingFrom } from './transcript-list-geometry';
import type { TranscriptRowModel } from './transcript-rows';

export const BODY_PENDING = '[data-transcript-pending]:not([data-transcript-pending="read"])';

/** Whether the mounted rows the reader sees are laid out as they will paint: `flow` for the rows in view (of an entering
 *  view also those up to `entryLead` px above it), `entry` (the rows an entering view shows, with no disclosure still
 *  moving) for the reveal. */
export function mountedRowsReadiness({
  element,
  rows,
  win,
  range,
  bottomInset,
  entryLead,
  rowElements,
  isMeasured,
}: {
  element: HTMLElement;
  rows: readonly TranscriptRowModel[];
  win: FlowWindow;
  range: { start: number; end: number };
  bottomInset: number;
  entryLead: number;
  rowElements: ReadonlyMap<unknown, HTMLElement>;
  isMeasured: (key: unknown) => boolean;
}): { flow: boolean; entry: boolean } {
  const visStart = Math.max(win.start, range.start >= 0 ? range.start : win.visibleStart);
  const lastVisible = range.end >= 0 ? range.end : win.visibleEnd;
  const visEnd = Math.min(win.end, lastVisible >= 0 ? lastVisible : win.end, rows.length - 1);
  const entering = element.style.visibility === 'hidden';
  const viewRect = element.getBoundingClientRect();
  const visibleBottom = viewRect.bottom - bottomInset;
  let flowStart = entering ? win.start : visStart;
  let flowEnd = visEnd;
  let domStart = Number.POSITIVE_INFINITY;
  let domEnd = -1;
  const last = Math.min(win.end, rows.length - 1);
  // Each row is looked up and its box read once a pass, whichever of the ranges ask for it.
  const elements: (HTMLElement | null)[] = [];
  const boxes: DOMRect[] = [];
  const elementAt = (index: number): HTMLElement | null => {
    const slot = index - win.start;
    if (elements[slot] === undefined) {
      const row = rows[index];
      const el = row ? rowElements.get(row.key) : undefined;
      elements[slot] = el?.isConnected ? el : null;
    }
    return elements[slot];
  };
  const boxOf = (index: number): DOMRect | undefined => {
    const el = elementAt(index);
    if (!el) return undefined;
    const slot = index - win.start;
    boxes[slot] ??= el.getBoundingClientRect();
    return boxes[slot];
  };
  if (viewRect.height > 0) {
    if (entering) flowStart = firstRowEndingFrom(viewRect.top - entryLead, win.start, last, boxOf);
    const first = firstRowEndingFrom(viewRect.top - 1, win.start, last, boxOf);
    for (let i = first; i <= last; i += 1) {
      const rect = boxOf(i);
      if (!rect) continue;
      if (rect.top > visibleBottom + 1) break;
      const intersects =
        rect.height === 0
          ? rect.top >= viewRect.top - 1 && rect.top <= visibleBottom + 1
          : rect.bottom > viewRect.top && rect.top < visibleBottom;
      if (!intersects) continue;
      if (i < domStart) domStart = i;
      if (i > domEnd) domEnd = i;
      if (!entering && i < flowStart) flowStart = i;
      if (i > flowEnd) flowEnd = i;
    }
  }
  const entryStart = viewRect.height > 0 ? domStart : visStart;
  const entryEnd = viewRect.height > 0 ? domEnd : visEnd;
  let flow = flowStart <= flowEnd;
  let entry = entryStart <= entryEnd;
  const from = Math.min(flow ? flowStart : entryStart, entry ? entryStart : flowStart);
  const through = Math.max(flow ? flowEnd : entryEnd, entry ? entryEnd : flowEnd);
  for (let i = from; i <= through && (flow || entry); i += 1) {
    const inFlow = flow && i >= flowStart && i <= flowEnd;
    const inEntry = entry && i >= entryStart && i <= entryEnd;
    if (!inFlow && !inEntry) continue;
    const el = elementAt(i);
    let ready = el !== null;
    let still = true;
    if (el?.querySelector('.message.streaming')) {
      ready = !(entering && el.querySelector('[data-transcript-pending="live-entry"]'));
    } else if (el) {
      ready = !el.querySelector(BODY_PENDING);
      if (ready && !isMeasured(rows[i].key)) {
        const box = boxOf(i);
        ready = !box || (box.width <= 0 && box.height <= 0);
      }
      still =
        !ready ||
        !inEntry ||
        (el.getAttribute('data-disclosure-animating') !== 'true' &&
          !el.querySelector('[data-disclosure-animating="true"]'));
    }
    if (inFlow && !ready) flow = false;
    if (inEntry && !(ready && still)) entry = false;
  }
  return { flow, entry };
}
