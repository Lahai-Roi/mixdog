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

/** The text each block parked out of the DOM showed, by the box standing for it (markdown-block.tsx). */
const parkedTexts = new WeakMap<Element, string>();

export function rememberParkedText(box: Element, text: string): void {
  parkedTexts.set(box, text);
}

/** The pieces of text `scope` shows in reading order: its text nodes, its controls (a fold's own toggle or hint) left
 *  out, and a parked block's box as the text the block showed. */
function piecesOf(scope: Element): { node: Node; text: string; parked: boolean }[] {
  const walker = scope.ownerDocument.createTreeWalker(scope, 1 | 4 /* NodeFilter.SHOW_ELEMENT | SHOW_TEXT */);
  const pieces: { node: Node; text: string; parked: boolean }[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType !== 3) {
      const parked = parkedTexts.get(node as Element);
      if (parked !== undefined) pieces.push({ node, text: parked, parked: true });
      continue;
    }
    if (node.parentElement?.closest('button')) continue;
    const value = node.nodeValue ?? '';
    if (!value) continue;
    pieces.push({ node, text: value, parked: false });
  }
  return pieces;
}

/** The text `element` shows, as find reads it. */
export function shownTextOf(element: Element): string {
  return piecesOf(element)
    .map((piece) => piece.text)
    .join('');
}

/** A match in a parked block: the block's box, and how far into the box's text it begins. */
interface ParkedHit {
  readonly box: Element;
  readonly ratio: number;
}
type Hit = Range | ParkedHit;
const inDom = (hit: Hit): hit is Range => !('box' in hit);

/** The matches of `needle` (folded) in the text `scope` shows, in reading order. */
function hitsIn(scope: Element, needle: string): Hit[] {
  const hits: Hit[] = [];
  if (!needle) return hits;
  const document = scope.ownerDocument;
  const pieces: { node: Node; text: string; parked: boolean; start: number }[] = [];
  const parts: string[] = [];
  let length = 0;
  for (const piece of piecesOf(scope)) {
    pieces.push({ ...piece, start: length });
    parts.push(piece.text);
    length += piece.text.length;
  }
  if (!pieces.length) return hits;
  const folded = foldCase(parts.join(''));
  // Matches are read in order, so the piece each offset falls in only moves forward.
  let cursor = 0;
  const at = (offset: number, end: boolean) => {
    const target = offset - (end ? 1 : 0);
    while (cursor + 1 < pieces.length && (pieces[cursor + 1] as { start: number }).start <= target) cursor += 1;
    const piece = pieces[cursor] as (typeof pieces)[number];
    return { piece, offset: offset - piece.start };
  };
  for (let from = folded.indexOf(needle); from >= 0; from = folded.indexOf(needle, from + needle.length)) {
    const start = at(from, false);
    const end = at(from + needle.length, true);
    if (start.piece.parked) {
      hits.push({ box: start.piece.node as Element, ratio: start.offset / Math.max(1, start.piece.text.length) });
    } else if (end.piece.parked) {
      hits.push({ box: end.piece.node as Element, ratio: 0 });
    } else {
      const range = document.createRange();
      range.setStart(start.piece.node, start.offset);
      range.setEnd(end.piece.node, end.offset);
      hits.push(range);
    }
  }
  return hits;
}

const ROW = '.transcript-virtual-row';

/** Every match of `needle` (folded) in the text `row` shows, in reading order. */
function rowHits(row: Element, needle: string): Hit[] {
  const hits: Hit[] = [];
  for (const scope of row.querySelectorAll(TEXT_SCOPES)) {
    if (scope.parentElement?.closest(TEXT_SCOPES)) continue;
    hits.push(...hitsIn(scope, needle));
  }
  return hits;
}

/** Where on screen the match of `query` the find bar marks current in `row` (its first) stands, or null when the row
 *  shows none. `parked`: it is in a parked block, where only the box's height tells its place. */
export function currentMatchRect(row: Element, query: string): { top: number; height: number; parked: boolean } | null {
  const needle = foldCase(query);
  const first = needle ? rowHits(row, needle)[0] : undefined;
  if (!first) return null;
  if (inDom(first)) {
    const rect = first.getBoundingClientRect();
    return { top: rect.top, height: rect.height, parked: false };
  }
  const rect = first.box.getBoundingClientRect();
  return { top: rect.top + rect.height * first.ratio, height: 0, parked: true };
}

/** One find bar's marks over the rows of `root`: painted whole when the query or the current row changes, and row by
 *  row after that, only for the rows a change in the list touched (a row mounted, a reply streaming in). */
export function createFindPainter(root: Element) {
  // `firstParked`: the row's first match is in a parked block, so no range of it takes the current mark.
  const painted = new Map<Element, { hits: Range[]; current: Range[]; firstParked: boolean }>();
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
    const found = rowHits(row, needle);
    const hits = found.filter(inDom);
    const current: Range[] = [];
    const first = found[0];
    const firstParked = first !== undefined && !inDom(first);
    if (currentKey !== '' && row.dataset.timelineKey === currentKey) {
      // Whether the row shows its match, or its fold hint takes the mark.
      row.setAttribute('data-find-current', found.length ? 'text' : 'fold');
      // One in a parked block is marked once the block is back.
      if (first && !firstParked) current.push(hits.shift() as Range);
    }
    if (!hits.length && !current.length) return;
    painted.set(row, { hits, current, firstParked });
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
        if (nextMarks.current.length === 0 && nextMarks.hits.length > 0 && !nextMarks.firstParked) {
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
