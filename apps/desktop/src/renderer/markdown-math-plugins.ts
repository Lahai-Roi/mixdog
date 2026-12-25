import rehypeKatexBase from 'rehype-katex';
import remarkMath from 'remark-math';
import { registerIdleReclaim } from './idle-reclaim';
import { ensureKatexTextMetrics } from './katex-text-metrics';
import { MARKDOWN_AST_CACHE_MAX_CHARACTERS } from './markdown-ast-weight';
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
/** The typeset formulas a live reply parses again and again, by display mode, error colour and TeX. */
const katexCache = new RendererLruCache<string, readonly MathSyntaxNode[]>({
  name: 'markdown-katex',
  maxEntries: 256,
  maxChars: MARKDOWN_AST_CACHE_MAX_CHARACTERS,
  measure: (nodes, key) => key.length + estimateRetainedChars(nodes, MARKDOWN_AST_CACHE_MAX_CHARACTERS),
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

/** Wraps `rehype-katex` to cache rendered KaTeX subtrees by `(displayMode, tex)`
 *  and preserve the original math node's source `position` so streaming and
 *  settled parses share stable unit keys and node identity. */
export function rehypeKatex(options?: Parameters<typeof rehypeKatexBase>[0]) {
  const transform = rehypeKatexBase(options);
  const errorColor = String(options?.errorColor ?? '');
  return (tree: MathSyntaxNode, file: unknown) => {
    const visit = (parent: MathSyntaxNode) => {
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
          visit(child);
          continue;
        }
        const savedPosition = child.position;
        const key = `${displayMode ? 'D' : 'I'}\0${errorColor}\0${mathSource(child)}`;
        const known = katexCache.get(key);
        let rendered = known?.map(copyOf);
        if (!rendered) {
          const box: MathSyntaxNode = { type: 'root', children: [child] };
          (transform as (root: unknown, vfile: unknown) => void)(box, file);
          rendered = box.children ?? [];
          if (rendered.length > 0 && !hasKatexError(rendered)) katexCache.set(key, rendered.map(copyOf));
        }
        const placed = attachPosition(rendered, savedPosition);
        children.splice(i, 1, ...placed);
        i += placed.length - 1;
      }
    };
    visit(tree);
  };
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
