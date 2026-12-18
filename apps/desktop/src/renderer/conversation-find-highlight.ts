// The find bar's marks on the rows the list has mounted: CSS custom highlights, which paint over the text without a
// node or a box of their own, so marking never changes a row's height or the reader's place.
import { foldCase } from './conversation-find-hint';

const HIT = 'conversation-find';
const CURRENT = 'conversation-find-current';
/** The text a row shows a match in: conversation message bodies only. */
const TEXT_SCOPES = '.message-body';

interface HighlightSet {
  add(range: Range): unknown;
  delete(range: Range): boolean;
  priority?: number;
}

function registry(): { hits: HighlightSet; current: HighlightSet } | null {
  const highlights = (globalThis as { CSS?: { highlights?: Map<string, HighlightSet> } }).CSS?.highlights;
  const Highlight = (globalThis as { Highlight?: new () => HighlightSet }).Highlight;
  // A browser without custom highlights (Safari before 17.2) counts and steps with no marks.
  if (!highlights || typeof Highlight !== 'function') return null;
  let hits = highlights.get(HIT);
  if (!hits) {
    hits = new Highlight();
    highlights.set(HIT, hits);
  }
  let current = highlights.get(CURRENT);
  if (!current) {
    current = new Highlight();
    current.priority = 1;
    highlights.set(CURRENT, current);
  }
  return { hits, current };
}

/** The ranges of `needle` (folded) in the text `scope` shows, its controls (a fold's own toggle or hint) left out. */
function rangesIn(scope: Element, needle: string): Range[] {
  const ranges: Range[] = [];
  if (!needle) return ranges;
  const document = scope.ownerDocument;
  const walker = document.createTreeWalker(scope, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes: { node: Text; start: number }[] = [];
  const parts: string[] = [];
  let length = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('button')) continue;
    const value = node.nodeValue ?? '';
    if (!value) continue;
    nodes.push({ node: node as Text, start: length });
    parts.push(value);
    length += value.length;
  }
  if (!nodes.length) return ranges;
  const folded = foldCase(parts.join(''));
  let cursor = 0;
  const at = (offset: number, end: boolean): { node: Text; offset: number } => {
    const target = offset - (end ? 1 : 0);
    while (cursor + 1 < nodes.length && (nodes[cursor + 1] as { start: number }).start <= target) {
      cursor += 1;
    }
    const entry = nodes[cursor] as { node: Text; start: number };
    return { node: entry.node, offset: offset - entry.start };
  };
  for (let from = folded.indexOf(needle); from >= 0; from = folded.indexOf(needle, from + needle.length)) {
    const start = at(from, false);
    const end = at(from + needle.length, true);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    ranges.push(range);
  }
  return ranges;
}

const ROW = '.transcript-virtual-row';

/** One find bar's marks over the rows of `root`: painted whole when the query or the current row changes, and row by
 *  row after that, only for the rows a change in the list touched (a row mounted, a reply streaming in). */
export function createFindPainter(root: Element) {
  const painted = new Map<Element, { hits: Range[]; current: Range[] }>();
  const sets = registry();
  let needle = '';
  let currentKey = '';
  const clearRow = (row: Element): void => {
    const marks = painted.get(row);
    if (marks) {
      for (const range of marks.hits) sets?.hits.delete(range);
      for (const range of marks.current) sets?.current.delete(range);
      painted.delete(row);
    }
    if (row.hasAttribute('data-find-current')) row.removeAttribute('data-find-current');
  };
  const paintRow = (row: HTMLElement): void => {
    clearRow(row);
    if (!needle || !row.isConnected) return;
    const hits: Range[] = [];
    for (const scope of row.querySelectorAll(TEXT_SCOPES)) {
      if (scope.parentElement?.closest(TEXT_SCOPES)) continue;
      hits.push(...rangesIn(scope, needle));
    }
    const current: Range[] = [];
    if (currentKey !== '' && row.dataset.timelineKey === currentKey) {
      // Whether the row shows its match, or its fold hint takes the mark.
      row.setAttribute('data-find-current', hits.length ? 'text' : 'fold');
      const first = hits.shift();
      if (first) current.push(first);
    }
    if (!hits.length && !current.length) return;
    painted.set(row, { hits, current });
    for (const range of hits) sets?.hits.add(range);
    for (const range of current) sets?.current.add(range);
  };
  const clear = (): void => {
    for (const row of [...painted.keys()]) clearRow(row);
    root.querySelector(`${ROW}[data-find-current]`)?.removeAttribute('data-find-current');
  };
  return {
    /** Marks every match in the mounted rows, the first one of the current row strongly. */
    paint(query: string, key: string): void {
      clear();
      needle = foldCase(query);
      currentKey = key;
      for (const row of root.querySelectorAll<HTMLElement>(ROW)) paintRow(row);
    },
    /** Moves the current-row highlight without clearing or repainting unrelated mounted rows. */
    setCurrentKey(key: string): void {
      if (key === currentKey) return;
      const prevKey = currentKey;
      currentKey = key;
      let prevRow: HTMLElement | null = null;
      let nextRow: HTMLElement | null = null;
      for (const row of root.querySelectorAll<HTMLElement>(ROW)) {
        const rowKey = row.dataset.timelineKey;
        if (prevKey !== '' && rowKey === prevKey) prevRow = row;
        if (key !== '' && rowKey === key) nextRow = row;
        if ((prevKey === '' || prevRow) && (key === '' || nextRow)) break;
      }
      if (prevRow) {
        prevRow.removeAttribute('data-find-current');
        const marks = painted.get(prevRow);
        if (marks && marks.current.length > 0) {
          for (const range of marks.current) {
            sets?.current.delete(range);
            sets?.hits.add(range);
          }
          marks.hits.unshift(...marks.current);
          marks.current.length = 0;
        }
      } else if (prevKey !== '') {
        for (const el of root.querySelectorAll<HTMLElement>(`${ROW}[data-find-current]`)) {
          if (el.dataset.timelineKey !== key) el.removeAttribute('data-find-current');
        }
      }
      if (!needle || !nextRow) return;
      const nextMarks = painted.get(nextRow);
      if (nextMarks) {
        if (nextMarks.current.length === 0 && nextMarks.hits.length > 0) {
          const first = nextMarks.hits.shift() as Range;
          nextMarks.current.push(first);
          sets?.hits.delete(first);
          sets?.current.add(first);
        }
        nextRow.setAttribute('data-find-current', nextMarks.current.length || nextMarks.hits.length ? 'text' : 'fold');
      } else {
        paintRow(nextRow);
      }
    },
    /** Marks again only the rows the list's changes touched. */
    update(records: readonly MutationRecord[]): void {
      const touched = new Set<HTMLElement>();
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        const row = target?.closest<HTMLElement>(ROW);
        if (row) touched.add(row);
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(ROW)) touched.add(node as HTMLElement);
          for (const inner of node.querySelectorAll<HTMLElement>(ROW)) touched.add(inner);
        }
      }
      for (const row of [...painted.keys()]) if (!row.isConnected) clearRow(row);
      for (const row of touched) paintRow(row);
    },
    /** Active match identity inside the current mounted row, used to detect intra-row match shifts. */
    currentAnchor(): { key: string; kind: 'text' | 'fold'; startContainer?: Node; startOffset?: number } | null {
      if (!currentKey) return null;
      for (const row of root.querySelectorAll<HTMLElement>(ROW)) {
        if (row.dataset.timelineKey !== currentKey) continue;
        const first = painted.get(row)?.current[0];
        if (first) {
          return {
            key: currentKey,
            kind: 'text',
            startContainer: first.startContainer,
            startOffset: first.startOffset,
          };
        }
        if (row.getAttribute('data-find-current') === 'fold') return { key: currentKey, kind: 'fold' };
        return null;
      }
      return null;
    },
    /** Bounding rect of the active match highlight (or folded-match hint) inside the current row. */
    currentTargetRect(): DOMRect | null {
      if (!currentKey) return null;
      for (const row of root.querySelectorAll<HTMLElement>(ROW)) {
        if (row.dataset.timelineKey !== currentKey) continue;
        const first = painted.get(row)?.current[0];
        if (first && typeof first.getBoundingClientRect === 'function') {
          const rect = first.getBoundingClientRect();
          if (rect.height > 0 || rect.width > 0) return rect;
        }
        const hint = row.querySelector<HTMLElement>('.conversation-find-fold-hint');
        if (hint && typeof hint.getBoundingClientRect === 'function') {
          const rect = hint.getBoundingClientRect();
          if (rect.height > 0 || rect.width > 0) return rect;
        }
        return null;
      }
      return null;
    },
    clear,
  };
}
