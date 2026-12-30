import rehypeKatexBase from 'rehype-katex';
import remarkMath from 'remark-math';
import { registerIdleReclaim } from './idle-reclaim';
import { ensureKatexTextMetrics } from './katex-text-metrics';
import { RendererLruCache } from './renderer-lru-cache';
import { estimateRetainedChars } from './renderer-value-weight';

interface MathSyntaxNode {
  type?: string;
  tagName?: string;
  value?: unknown;
  properties?: unknown;
  position?: unknown;
  children?: MathSyntaxNode[];
}

const MATH_CLASS = /^(?:language-math|math-inline|math-display)$/;
const KATEX_CACHE_MAX_ENTRIES = 256;
// A typeset formula weighs about 15-30k characters: this holds every entry of a formula-heavy reply without thrashing.
const KATEX_CACHE_MAX_CHARS = 8 * 1024 * 1024;
/** The typeset formulas a live reply parses again and again, by display mode, options and TeX. */
const katexCache = new RendererLruCache<string, readonly MathSyntaxNode[]>({
  name: 'markdown-katex',
  maxEntries: KATEX_CACHE_MAX_ENTRIES,
  maxChars: KATEX_CACHE_MAX_CHARS,
  measure: (nodes, key) => key.length + estimateRetainedChars(nodes, KATEX_CACHE_MAX_CHARS),
});
registerIdleReclaim(() => katexCache.clear());

function nodeClasses(node: MathSyntaxNode): readonly string[] {
  const className = (node.properties as { className?: unknown } | undefined)?.className;
  return Array.isArray(className) ? className.map(String) : [];
}

function isMathNode(node: MathSyntaxNode): boolean {
  return nodeClasses(node).some((name) => MATH_CLASS.test(name));
}

function mathSource(node: MathSyntaxNode): string {
  if (node.type === 'text') return String(node.value ?? '');
  return Array.isArray(node.children) ? node.children.map(mathSource).join('') : '';
}

function hasKatexError(nodes: readonly MathSyntaxNode[]): boolean {
  for (const node of nodes) {
    if (nodeClasses(node).includes('katex-error')) return true;
    if (Array.isArray(node.children) && hasKatexError(node.children)) return true;
  }
  return false;
}

/** The plugins after this one write to the tree they are given: it never holds a node the cache does. */
function copyOf(node: MathSyntaxNode): MathSyntaxNode {
  const copy = { ...node };
  if (node.properties && typeof node.properties === 'object') {
    copy.properties = Object.fromEntries(
      Object.entries(node.properties).map(([name, value]) => [name, Array.isArray(value) ? value.slice() : value])
    );
  }
  if (node.children) copy.children = node.children.map(copyOf);
  return copy;
}

function attachPosition(nodes: readonly MathSyntaxNode[], position: unknown): MathSyntaxNode[] {
  if (!position || nodes.length === 0) return nodes.slice();
  return [{ ...nodes[0], position }, ...nodes.slice(1)];
}

function isCacheableOptionValue(value: unknown, seen: Set<unknown>): boolean {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every((item) => isCacheableOptionValue(item, seen));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).every((item) => isCacheableOptionValue(item, seen));
}

function serializeOptionsKey(options?: Parameters<typeof rehypeKatexBase>[0]): string | null {
  if (!options) return '';
  // KaTeX can mutate caller-provided `macros` via \gdef and macro entries may be functions.
  if (options.macros !== undefined) return null;
  if (!isCacheableOptionValue(options, new Set())) return null;
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, canonicalize(v)])
      );
    }
    return value;
  };
  return JSON.stringify(canonicalize(options));
}

/** What `rehype-katex` told the file of each formula it could not read. */
function messagesOf(file: unknown): Array<{ ancestors?: unknown[] }> {
  const messages = (file as { messages?: unknown } | null | undefined)?.messages;
  return Array.isArray(messages) ? messages : [];
}

/** Wraps `rehype-katex` to cache rendered KaTeX subtrees by `(displayMode, options, tex)`
 *  and preserve the original math node's source `position` so streaming and
 *  settled parses share stable unit keys and node identity. */
export function rehypeKatex(options?: Parameters<typeof rehypeKatexBase>[0]) {
  const transform = rehypeKatexBase(options);
  const optionsKey = serializeOptionsKey(options);
  if (optionsKey === null) return transform;
  return (tree: MathSyntaxNode, file: unknown) => {
    const visit = (parent: MathSyntaxNode, ancestors: readonly MathSyntaxNode[]) => {
      const children = parent.children;
      if (!Array.isArray(children)) return;
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child.type !== 'element') continue;
        const classes = nodeClasses(child);
        let displayMode: boolean | null = null;
        if (classes.includes('language-math') || classes.includes('math-display') || classes.includes('math-inline')) {
          displayMode = classes.includes('math-display');
        } else if (child.tagName === 'pre' && Array.isArray(child.children)) {
          const code = child.children.find(
            (grand) =>
              grand.type === 'element' && grand.tagName === 'code' && nodeClasses(grand).includes('language-math')
          );
          if (code) displayMode = true;
        }
        if (displayMode === null) {
          visit(child, [...ancestors, child]);
          continue;
        }
        const savedPosition = child.position;
        const key = `${displayMode ? 'D' : 'I'}\0${optionsKey}\0${mathSource(child)}`;
        const known = katexCache.get(key);
        let rendered = known?.map(copyOf);
        if (!rendered) {
          const before = messagesOf(file).length;
          const box: MathSyntaxNode = { type: 'root', children: [child] };
          (transform as (root: unknown, vfile: unknown) => void)(box, file);
          const told = messagesOf(file).slice(before);
          for (const message of told) {
            if (message.ancestors?.[0] === box) message.ancestors = [...ancestors, ...message.ancestors.slice(1)];
          }
          rendered = box.children ?? [];
          if (rendered.length > 0 && !told.length && !hasKatexError(rendered)) {
            katexCache.set(key, rendered.map(copyOf));
          }
        }
        const placed = attachPosition(rendered, savedPosition);
        children.splice(i, 1, ...placed);
        i += placed.length - 1;
      }
    };
    visit(tree, [tree]);
  };
}

/** Exposes cache size and clearing for unit tests. */
export function katexCacheStatsForTest(): { size: number; chars: number } {
  return { size: katexCache.size, chars: katexCache.chars() };
}

export function clearKatexCacheForTest(): void {
  katexCache.clear();
}

// KaTeX lends characters it has no metrics for (CJK, …) the metrics of 'M',
// which lets their ink cross a fraction bar. Hand it the measured metrics of
// the math sources' characters before rehype-katex lays them out.
export function measureKatexTextGlyphs() {
  return (tree: MathSyntaxNode) => {
    const visit = (parent: MathSyntaxNode) => {
      if (!Array.isArray(parent.children)) return;
      for (const child of parent.children) {
        if (isMathNode(child)) ensureKatexTextMetrics(mathSource(child));
        else visit(child);
      }
    };
    visit(tree);
  };
}

export { remarkMath };
