/** The text each block parked out of the DOM showed, by the box standing for it (markdown-block.tsx). */
const parkedTexts = new WeakMap<Element, string>();

export function rememberParkedText(box: Element, text: string): void {
  parkedTexts.set(box, text);
}

/** The pieces of text `scope` shows in reading order: its text nodes, its controls (a fold's own toggle or hint) left
 *  out, and a parked block's box as the text the block showed. */
export function piecesOf(scope: Element): { node: Node; text: string; parked: boolean }[] {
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
