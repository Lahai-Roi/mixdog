import { cloneElement, Fragment, type ReactElement, type ReactNode } from 'react';
import { jsx, jsxs } from 'react/jsx-runtime';
import { type Components, toJsxRuntime } from 'hast-util-to-jsx-runtime';

import type { MarkdownAstRoot } from './markdown-ast';
import { PLACE_PROP } from './markdown-block-parking';
import { HAN_OR_KANA, MarkdownTd, MarkdownTh } from './markdown-components';
import { STREAM_FADE_TAG } from './markdown-stream-fade';
import { streamClock } from './stream-clock';

type AstNode = MarkdownAstRoot['children'][number];

/** The elements placed on their fade: once its fade runs, a later start would restart it on text already showing. */
const placedFadeNodes = new WeakSet<HTMLElement>();
const fadeRefCache = new Map<string, (node: HTMLElement | null) => void>();

function fadePlacementRef(at: number, ms: number): (node: HTMLElement | null) => void {
  const key = `${at}:${ms}`;
  let ref = fadeRefCache.get(key);
  if (!ref) {
    if (fadeRefCache.size >= 64) {
      const oldest = fadeRefCache.keys().next().value;
      if (oldest !== undefined) fadeRefCache.delete(oldest);
    }
    ref = (node: HTMLElement | null) => {
      if (!node || !Number.isFinite(at) || placedFadeNodes.has(node)) return;
      placedFadeNodes.add(node);
      const stepped = streamClock.fade(performance.now() - at, ms);
      node.style.setProperty('--mx-fade-delay', `${stepped?.delayMs ?? Math.round(at - performance.now())}ms`);
      if (stepped) node.style.setProperty('--mx-fade-ease', stepped.easing);
      node.style.setProperty('--mx-fade-ms', `${Math.round(ms)}ms`);
    };
    fadeRefCache.set(key, ref);
  }
  return ref;
}

function hastHasHanOrKana(node: AstNode): boolean {
  if (node.type === 'text') return typeof node.value === 'string' && HAN_OR_KANA.test(node.value);
  if (node.type === 'element' && node.children) {
    for (const child of node.children) if (hastHasHanOrKana(child)) return true;
  }
  return false;
}

/** How many siblings of each tag stand before a node, or up to its end. */
type TagCounts = ReadonlyMap<string, number>;

/** The element made of a tree node, with the code blocks inside it: how many, and how many stand before it in its body
 *  (each code block is told its place by that count). */
interface HeldElement {
  readonly element: ReactElement;
  readonly codes: number;
  readonly before: number;
  /** Of a `root` inside the tree: the siblings counted before it and up to its end. */
  readonly counts: { readonly from: TagCounts; readonly to: TagCounts } | null;
}

function sameCounts(a: TagCounts, b: TagCounts): boolean {
  if (a.size !== b.size) return false;
  for (const [tag, count] of a) if (b.get(tag) !== count) return false;
  return true;
}

/** The elements a body's renders made of its tree's nodes. A node never changes, so while its body makes elements the same
 *  way (the same components, the same place in its reply) the one made of it stands for it again. */
export type HeldElements = WeakMap<object, HeldElement>;

/** A node of the tree being made into elements: `held` when the element made of it before stands for it. */
interface Placed extends Omit<HeldElement, 'element'> {
  readonly node: AstNode;
  readonly held: ReactElement | null;
  readonly key: string;
}

/** `root` as React elements of `components`. `place`: where the tree is in a reply whose blocks park (null: they do not).
 *  With `held`, a node whose element it holds is not read again, and the elements made now are added to it: the work goes
 *  with the nodes that are new. */
export function markdownElements(
  root: MarkdownAstRoot,
  components: object,
  place: string | null,
  held: HeldElements | null
): ReactNode {
  // The tree's elements in the order toJsxRuntime makes them: each after those inside it.
  // Siblings are counted per tag, <mx-fade> stretches apart: neither one splitting or unwrapping nor an element of
  // another tag coming before them (an item's text turning into a paragraph) remounts what a sibling holds.
  const order: Placed[] = [];
  let counted = 0;
  const walk = (
    children: readonly AstNode[],
    known: HeldElements | null,
    seen: Map<string, number> = new Map()
  ): AstNode[] => {
    const out: AstNode[] = known ? new Array(children.length) : [];
    for (let index = 0; index < children.length; index += 1) {
      const node = children[index];
      if (node.type === 'text') {
        if (known) out[index] = node;
        continue;
      }
      // A stretch of a long code block's lines is a root of its own (markdown-incremental-tail). Its elements count on
      // from those of the stretch before: they are drawn as siblings (markdown-code-lines), as in the block parsed whole.
      const stretch = node.type === 'root';
      const tag = stretch ? 'root' : (node.tagName ?? '');
      const from = stretch ? new Map(seen) : null;
      const nth = seen.get(tag) ?? 0;
      seen.set(tag, nth + 1);
      const stableKey = tag.startsWith(STREAM_FADE_TAG) ? (nth === 0 ? tag : `${tag}#${nth}`) : `${tag}:${nth}`;
      const before = counted;
      const made = known?.get(node);
      if (
        made &&
        (made.codes === 0 || made.before === before) &&
        (!from || (made.counts && sameCounts(made.counts.from, from)))
      ) {
        counted += made.codes;
        if (made.counts) for (const [inner, count] of made.counts.to) seen.set(inner, count);
        order.push({ node, held: made.element, codes: made.codes, before, counts: made.counts, key: stableKey });
        if (known) out[index] = { ...(stretch ? {} : { tagName: tag }), type: node.type, children: [] };
        continue;
      }
      const innerChildren = node.children ? walk(node.children, known, stretch ? seen : undefined) : undefined;
      if (tag === 'pre') counted += 1;
      const counts = from && { from, to: new Map(seen) };
      order.push({ node, held: null, codes: counted - before, before, counts, key: stableKey });
      if (known) out[index] = innerChildren ? { ...node, children: innerChildren } : node;
    }
    return out;
  };
  const nextChildren = walk(root.children, held);
  const tree = held ? { ...root, children: nextChildren } : root;

  const { pre } = components as { pre?: unknown };
  let made = 0;
  let codes = 0;
  const created =
    (create: typeof jsx): typeof jsx =>
    (type, props, key) => {
      const placed = order[made++];
      const stableKey = placed ? placed.key : key;
      if (placed?.held) {
        codes += placed.codes;
        return placed.held.key === stableKey ? placed.held : cloneElement(placed.held, { key: stableKey });
      }
      const given = props as Record<string, unknown>;
      let elementType: unknown = type;
      if (typeof elementType === 'string' && elementType.startsWith(STREAM_FADE_TAG)) {
        elementType = 'mx-fade';
        given['data-stream-fade'] = '';
      }
      if (given['data-fade-at'] !== undefined) {
        const at = Number(given['data-fade-at']);
        const ms = Number(given['data-fade-ms']);
        delete given['data-fade-at'];
        delete given['data-fade-ms'];
        if (Number.isFinite(at)) given.ref = fadePlacementRef(at, ms);
      }
      if (elementType === MarkdownTd || elementType === MarkdownTh) {
        elementType = elementType === MarkdownTd ? 'td' : 'th';
        const astNode = placed?.node ?? (given.node as AstNode | undefined);
        if (astNode && hastHasHanOrKana(astNode)) given['data-cjk'] = '';
      }
      // A code block is handed its tree node: a copy control tells a new text by it. No other component takes the node.
      if (elementType === pre) {
        if (placed) given.node = placed.node;
        if (place !== null) given[PLACE_PROP] = `${place}/${codes}`;
        codes += 1;
      } else if (given.node !== undefined) delete given.node;
      const element = create(elementType as never, given, stableKey);
      if (placed) {
        held?.set(placed.node, { element, codes: placed.codes, before: placed.before, counts: placed.counts });
      }
      return element;
    };
  return toJsxRuntime(tree as never, {
    Fragment,
    jsx: created(jsx),
    jsxs: created(jsxs),
    components: components as Partial<Components>,
    ignoreInvalidStyle: true,
    passKeys: true,
    passNode: true,
  }) as ReactNode;
}
