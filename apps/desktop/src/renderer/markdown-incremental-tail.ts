import type { MarkdownAstRoot } from './markdown-ast';
import { CodeCuts } from './markdown-code-cuts';
import type { MarkdownAstChild, MarkdownUnit } from './markdown-document';

/** A stretch of a code block's committed lines closes at the first cut from this many lines on. */
const CODE_STRETCH_LINES = 40;
/** Maximum characters for a single incremental delta parse. */
const MAX_INCREMENTAL_DELTA_CHARS = 3800;
/** Size of immutable raw text pieces while awaiting an async highlight delta. */
const RAW_PIECE_CHARS = 2048;

export interface FenceDeltaRequest {
  readonly source: string;
  readonly startIndex: number;
  readonly lineCount: number;
  readonly commit: boolean;
  readonly trailingNewline: boolean;
}

function closesFenceLine(
  text: string,
  from: number,
  to: number,
  markerCode: number,
  fenceLength: number,
  partial: boolean
): boolean {
  let at = from;
  while (at < from + 3 && at < to && text.charCodeAt(at) === 32) at += 1;
  let end = at;
  while (end < to && text.charCodeAt(end) === markerCode) end += 1;
  const run = end - at;
  while (end < to && (text.charCodeAt(end) === 32 || text.charCodeAt(end) === 9)) end += 1;
  return end === to && (partial || run >= fenceLength);
}

function stripIndent(line: string, indent: number): string {
  let at = 0;
  while (at < indent && at < line.length && line.charCodeAt(at) === 32) at += 1;
  return at > 0 ? line.slice(at) : line;
}

function mergeCodeNodes(
  base: readonly MarkdownAstChild[],
  added: readonly MarkdownAstChild[],
  mergeBoundary: boolean
): MarkdownAstChild[] {
  if (added.length === 0) return base.slice();
  if (base.length === 0) return added.slice();
  const prev = base[base.length - 1];
  const first = added[0];
  if (mergeBoundary && prev.type === 'text' && first.type === 'text') {
    const merged: MarkdownAstChild = { type: 'text', value: `${prev.value ?? ''}${first.value ?? ''}` };
    return [...base.slice(0, -1), merged, ...added.slice(1)];
  }
  return [...base, ...added];
}

/** A place in a mini-fence is none in the reply. */
const withoutPlace = (node: MarkdownAstChild): MarkdownAstChild =>
  node.type === 'text' ? { type: 'text', value: node.value } : node;

/** `nodes`, highlighted after the line break the lines before them end on, without it; null when they do not start on
 *  it. */
function withoutLeadingBreak(nodes: readonly MarkdownAstChild[]): MarkdownAstChild[] | null {
  const [first, ...rest] = nodes;
  if (!first) return null;
  if (first.type === 'text') {
    const value = String(first.value ?? '');
    if (value[0] !== '\n') return null;
    return value.length > 1 ? [{ type: 'text', value: value.slice(1) }, ...rest] : rest;
  }
  const children = withoutLeadingBreak(first.children ?? []);
  return children && (children.length > 0 ? [{ ...first, children }, ...rest] : rest);
}

function extractFenceCode(root: MarkdownAstRoot | null): { pre: MarkdownAstChild; code: MarkdownAstChild } | null {
  if (!root) return null;
  const elements = root.children.filter((c) => c.type === 'element');
  if (elements.length !== 1 || elements[0].tagName !== 'pre') return null;
  const pre = elements[0];
  const code = (pre.children ?? []).find((c) => c.type === 'element' && c.tagName === 'code');
  if (!code) return null;
  return { pre, code };
}

/** Incremental parser/highlighter for a single growing fenced code block.
 *  Scanning is strictly O(delta). Completed lines up to a place the block can be
 *  cut at (markdown-code-cuts) are highlighted in bounded mini-fence deltas (sync
 *  below the main-thread threshold, via the worker above it) and frozen into
 *  `{ type: 'root' }` fragment chunks so finished stretches keep exact
 *  HAST/React/DOM identity. Once the block ends its own whole parse has the final
 *  word (markdown-document): what is shown stays where the two show the same. */
export class IncrementalFenceTail {
  readonly fenceOffset: number;
  private readonly fenceCode: number;
  private readonly fenceLength: number;
  private readonly indent: number;
  private readonly infoLine: string;
  private readonly closeFence: string;
  private readonly cuts: CodeCuts;
  private readonly preShell: MarkdownAstChild;
  private readonly codeShell: MarkdownAstChild;
  private scannedPos: number;
  private closed = false;
  private closedAfter = -1;
  private failed = false;

  /** Completed stretches stored as immutable `{ type: 'root' }` fragment nodes. */
  private readonly committedStretches: MarkdownAstChild[] = [];
  /** Committed lines in the current stretch. */
  private activeStretchLines = 0;
  private activeStretchNodes: MarkdownAstChild[] = [];
  /** Total lines committed into `committedStretches` + `activeStretchNodes`. */
  private totalCommittedLines = 0;
  /** Monotonic sequence counter for O(1) append-only identity checks in `keeps`. */
  private revision = 0;

  /** Completed lines after `totalCommittedLines` waiting to be committed/highlighted. */
  private pendingLines: string[] = [];
  private pendingSafeEnds: boolean[] = [];
  /** Cached highlight for the non-committed tail of `pendingLines` (when highlighted). */
  private tailHighlightKey = '';
  private tailHighlightCount = 0;
  private tailHighlightTrailingNl = false;
  private tailHighlightNodes: MarkdownAstChild[] = [];
  /** Incremental unhighlighted text pieces for `pendingLines[tailHighlightCount..]` (O(delta) append). */
  private rawKept: MarkdownAstChild[] = [];
  private rawAdded = '';
  private rawLineCount = 0;
  private unhighlightedChars = 0;
  private workerLagging = false;
  private partialVisible = '';
  /** The next delta once it takes all it can: lines arriving after it change nothing of it until it is applied. */
  private fullDelta: FenceDeltaRequest | null = null;

  /** Last built unit to avoid redundant allocations when nothing changed. */
  private lastTextLength = -1;
  private lastBuildRevision = -1;
  private lastUnit: MarkdownUnit | null = null;
  private lastCode: MarkdownAstChild | null = null;

  private constructor(
    fenceOffset: number,
    fenceChar: string,
    fenceLength: number,
    indent: number,
    infoLine: string,
    cuts: CodeCuts,
    bodyStart: number,
    preShell: MarkdownAstChild,
    codeShell: MarkdownAstChild
  ) {
    this.fenceOffset = fenceOffset;
    this.fenceCode = fenceChar.charCodeAt(0);
    this.fenceLength = fenceLength;
    this.indent = indent;
    this.infoLine = infoLine;
    this.closeFence = fenceChar.repeat(fenceLength);
    this.cuts = cuts;
    this.scannedPos = bodyStart;
    this.preShell = preShell;
    this.codeShell = codeShell;
  }

  /** Attempts to initialize an incremental fence parser for `tailText`.
   *  Returns null when `tailText` does not open a supported fenced code block yet. */
  static tryCreate(
    tailText: string,
    parseDelta: (source: string) => MarkdownAstRoot | null
  ): IncrementalFenceTail | null {
    let lineStart = 0;
    while (lineStart < tailText.length) {
      const nl = tailText.indexOf('\n', lineStart);
      if (nl < 0) return null;
      const raw = tailText.slice(lineStart, nl).replace(/\r$/, '');
      if (raw.trim() !== '') break;
      lineStart = nl + 1;
    }
    const nl = tailText.indexOf('\n', lineStart);
    if (nl < 0) return null;
    const rawLine = tailText.slice(lineStart, nl).replace(/\r$/, '');
    const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (!match) return null;
    const indent = match[1].length;
    const fence = match[2];
    const fenceChar = fence[0];
    const info = match[3];
    if (fenceChar === '`' && info.includes('`')) return null;
    const langToken = info.trim().split(/\s+/)[0] ?? '';
    const cuts = CodeCuts.of(langToken);
    if (!cuts) return null;
    const fenceOffset = lineStart + indent;
    const infoLine = `${fence}${info}`;
    const closeFence = fenceChar.repeat(fence.length);
    const headerRoot = parseDelta(`${infoLine}\n\n${closeFence}`);
    const extracted = extractFenceCode(headerRoot);
    if (!extracted) return null;
    const preShell: MarkdownAstChild = { ...extracted.pre, offset: fenceOffset, children: [] };
    const codeShell: MarkdownAstChild = { ...extracted.code, offset: fenceOffset, children: [] };
    return new IncrementalFenceTail(
      fenceOffset,
      fenceChar,
      fence.length,
      indent,
      infoLine,
      cuts,
      nl + 1,
      preShell,
      codeShell
    );
  }

  isFailed(): boolean {
    return this.failed;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Whether pending unhighlighted code exceeded the main-thread sync threshold
   *  and should continue draining off-thread until caught up. */
  isWorkerLagging(): boolean {
    return this.workerLagging;
  }

  pendingUnhighlightedChars(): number {
    return this.unhighlightedChars;
  }

  markWorkerLagging(): void {
    this.workerLagging = true;
  }

  emittedCode(): { code: MarkdownAstChild; revision: number } | null {
    return this.lastCode ? { code: this.lastCode, revision: this.revision } : null;
  }

  /** Scans newly appended characters of `tailText` in O(delta) without running
   *  any markdown parser. Returns false if the fence became unsupported/invalid. */
  scan(tailText: string): boolean {
    if (this.failed) return false;
    if (tailText.length < this.scannedPos) {
      this.failed = true;
      return false;
    }
    let addedNewLines = false;
    while (!this.closed && this.scannedPos < tailText.length) {
      const nl = tailText.indexOf('\n', this.scannedPos);
      if (nl < 0) break;
      const to = nl > this.scannedPos && tailText.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      if (closesFenceLine(tailText, this.scannedPos, to, this.fenceCode, this.fenceLength, false)) {
        this.closed = true;
        this.closedAfter = nl + 1;
        this.scannedPos = nl + 1;
        break;
      }
      const line = stripIndent(tailText.slice(this.scannedPos, to), this.indent);
      if (this.indent > 0 && closesFenceLine(line, 0, line.length, this.fenceCode, this.fenceLength, false)) {
        this.failed = true;
        return false;
      }
      const cut = this.cuts.read(line);
      if (this.cuts.isRefused() || line.length > MAX_INCREMENTAL_DELTA_CHARS) {
        this.failed = true;
        return false;
      }
      this.pendingLines.push(line);
      this.pendingSafeEnds.push(cut);
      this.appendRawLine(line, this.pendingLines.length - 1);
      addedNewLines = true;
      this.scannedPos = nl + 1;
    }

    let nextPartial = '';
    if (!this.closed && this.scannedPos < tailText.length) {
      const to =
        tailText.length > this.scannedPos && tailText.charCodeAt(tailText.length - 1) === 13
          ? tailText.length - 1
          : tailText.length;
      if (closesFenceLine(tailText, this.scannedPos, to, this.fenceCode, this.fenceLength, false)) {
        this.closed = true;
        this.closedAfter = tailText.length;
      } else if (!closesFenceLine(tailText, this.scannedPos, to, this.fenceCode, this.fenceLength, true)) {
        nextPartial = stripIndent(tailText.slice(this.scannedPos, to), this.indent);
      }
    }

    if (this.closed && this.closedAfter >= 0 && tailText.slice(this.closedAfter).trim() !== '') {
      this.failed = true;
      return false;
    }

    if (addedNewLines || nextPartial !== this.partialVisible) {
      this.partialVisible = nextPartial;
      this.lastTextLength = -1;
    }
    return true;
  }

  /** Next bounded mini-fence delta that still needs highlighting, or null when
   *  every completed line is already highlighted. */
  nextDelta(): FenceDeltaRequest | null {
    if (this.failed || this.pendingLines.length === 0) return null;
    if (this.fullDelta) return this.fullDelta;
    const hasPartial = this.partialVisible.length > 0;
    const maxCommitIndex = hasPartial ? this.pendingLines.length - 1 : this.pendingLines.length - 2;
    let commitUpTo = -1;
    for (let i = maxCommitIndex; i >= 0; i -= 1) {
      if (this.pendingSafeEnds[i]) {
        commitUpTo = i;
        break;
      }
    }
    if (commitUpTo >= 0) {
      // Take the lines up to a cut, at most MAX_INCREMENTAL_DELTA_CHARS of them.
      let chars = 0;
      let taken = 0;
      let lastSafeTake = 0;
      for (; taken <= commitUpTo; taken += 1) {
        chars += (taken > 0 ? 1 : 0) + this.pendingLines[taken].length;
        if (chars > MAX_INCREMENTAL_DELTA_CHARS) break;
        if (this.pendingSafeEnds[taken]) lastSafeTake = taken + 1;
      }
      if (lastSafeTake === 0) {
        // No cut that soon; fall back to full parse.
        this.failed = true;
        return null;
      }
      const batchText = this.pendingLines.slice(0, lastSafeTake).join('\n');
      const delta: FenceDeltaRequest = {
        source: `${this.opening()}${batchText}\n\n${this.closeFence}`,
        startIndex: this.totalCommittedLines,
        lineCount: lastSafeTake,
        commit: true,
        trailingNewline: true,
      };
      if (taken <= commitUpTo) this.fullDelta = delta;
      return delta;
    }

    // No more lines can be committed yet; check if the remaining pending tail needs highlighting.
    const wantTrailingNl = hasPartial;
    const body = this.pendingLines.join('\n');
    const key = `${this.totalCommittedLines}:${this.pendingLines.length}:${wantTrailingNl ? '1' : '0'}`;
    if (key === this.tailHighlightKey) return null;
    if (body.length > MAX_INCREMENTAL_DELTA_CHARS) {
      this.failed = true;
      return null;
    }
    const suffix = wantTrailingNl ? '\n\n' : '\n';
    return {
      source: `${this.opening()}${body}${suffix}${this.closeFence}`,
      startIndex: this.totalCommittedLines,
      lineCount: this.pendingLines.length,
      commit: false,
      trailingNewline: wantTrailingNl,
    };
  }

  /** The mini-fence's lines before the ones it is to highlight: some grammars read the line break before a line. */
  private opening(): string {
    return this.totalCommittedLines > 0 ? `${this.infoLine}\n\n` : `${this.infoLine}\n`;
  }

  /** Whether lines `delta` was asked for were committed since: another request took them in. */
  isStale(delta: FenceDeltaRequest): boolean {
    return delta.startIndex !== this.totalCommittedLines || delta.lineCount > this.pendingLines.length;
  }

  /** Applies a parsed mini-fence delta (sync or from worker). Returns true if applied. */
  applyDelta(delta: FenceDeltaRequest, root: MarkdownAstRoot | null): boolean {
    if (this.failed || this.isStale(delta)) return false;
    const children = extractFenceCode(root)?.code.children?.map(withoutPlace);
    const parsed = delta.startIndex > 0 && children ? withoutLeadingBreak(children) : children;
    if (!parsed) {
      this.failed = true;
      return false;
    }
    if (delta.commit) {
      this.activeStretchNodes = mergeCodeNodes(this.activeStretchNodes, parsed, this.activeStretchLines > 0);
      this.activeStretchLines += delta.lineCount;
      this.totalCommittedLines += delta.lineCount;
      if (this.activeStretchLines >= CODE_STRETCH_LINES) {
        this.committedStretches.push({ type: 'root', children: this.activeStretchNodes });
        this.activeStretchNodes = [];
        this.activeStretchLines = 0;
      }
      this.pendingLines = this.pendingLines.slice(delta.lineCount);
      this.pendingSafeEnds = this.pendingSafeEnds.slice(delta.lineCount);
      this.tailHighlightKey = '';
      this.tailHighlightCount = 0;
      this.tailHighlightTrailingNl = false;
      this.tailHighlightNodes = [];
      this.rebuildRawTail();
    } else {
      const key = `${delta.startIndex}:${delta.lineCount}:${delta.trailingNewline ? '1' : '0'}`;
      this.tailHighlightKey = key;
      this.tailHighlightCount = delta.lineCount;
      this.tailHighlightTrailingNl = delta.trailingNewline;
      this.tailHighlightNodes = parsed;
      this.rebuildRawTail();
    }
    if (this.unhighlightedChars === 0 && this.pendingLines.length <= 1) {
      this.workerLagging = false;
    }
    this.fullDelta = null;
    this.lastTextLength = -1;
    return true;
  }

  /** Synchronously drains all pending deltas via `parseDelta`. Returns false on failure. */
  drainSync(parseDelta: (source: string) => MarkdownAstRoot | null): boolean {
    for (;;) {
      const delta = this.nextDelta();
      if (!delta) return !this.failed;
      const root = parseDelta(delta.source);
      if (!root) return false;
      if (!this.applyDelta(delta, root)) return false;
    }
  }

  /** Builds the current `<pre><code>` unit from committed stretches + highlighted tail + unhighlighted raw tail. */
  buildUnit(tailStart: number, tailText: string): MarkdownUnit | null {
    if (this.failed) return null;
    if (tailText.length === this.lastTextLength && this.lastBuildRevision === this.revision && this.lastUnit) {
      return this.lastUnit;
    }

    const hasPartial = this.partialVisible.length > 0;
    let activeTail =
      this.tailHighlightNodes.length > 0
        ? mergeCodeNodes(this.activeStretchNodes, this.tailHighlightNodes, this.activeStretchLines > 0)
        : this.activeStretchNodes;

    // Append any unhighlighted completed lines (while worker highlight is in flight) + partial line.
    const unhighlightedCount = this.pendingLines.length - this.tailHighlightCount;
    if (unhighlightedCount > 0 || hasPartial) {
      const needsLeadingNl = this.tailHighlightCount > 0 && !this.tailHighlightTrailingNl;
      let suffixNodes: MarkdownAstChild[] = [];
      if (unhighlightedCount > 0) {
        const trailingRaw = hasPartial ? `${this.rawAdded}\n${this.partialVisible}` : this.rawAdded;
        if (this.rawKept.length > 0) {
          suffixNodes = trailingRaw ? [...this.rawKept, { type: 'text', value: trailingRaw }] : this.rawKept.slice();
        } else if (trailingRaw) {
          suffixNodes = [{ type: 'text', value: trailingRaw }];
        }
        if (needsLeadingNl && suffixNodes.length > 0) {
          const first = suffixNodes[0];
          suffixNodes[0] = { type: 'text', value: `\n${first.value ?? ''}` };
        }
      } else if (hasPartial) {
        const value = needsLeadingNl ? `\n${this.partialVisible}` : this.partialVisible;
        suffixNodes = [{ type: 'text', value }];
      }
      if (suffixNodes.length > 0) {
        const mergeBoundary = this.tailHighlightCount === 0 || this.tailHighlightTrailingNl || needsLeadingNl;
        activeTail = mergeCodeNodes(activeTail, suffixNodes, mergeBoundary);
      }
    }

    const children: MarkdownAstChild[] =
      this.committedStretches.length === 0
        ? activeTail
        : activeTail.length > 0
          ? [...this.committedStretches, { type: 'root', children: activeTail }]
          : this.committedStretches.slice();

    const code: MarkdownAstChild = { ...this.codeShell, children };
    const pre: MarkdownAstChild = { ...this.preShell, children: [code] };
    const pos = tailStart + this.fenceOffset;
    const unit: MarkdownUnit = {
      key: `pre@${pos}`,
      slotKey: `@${pos}`,
      node: pre,
      base: tailStart,
      from: tailStart,
      end: tailStart + tailText.length,
      held: false,
    };
    this.revision += 1;
    this.lastBuildRevision = this.revision;
    this.lastTextLength = tailText.length;
    this.lastUnit = unit;
    this.lastCode = code;
    return unit;
  }

  private appendRawLine(line: string, pendingIndex: number): void {
    if (pendingIndex < this.tailHighlightCount) return;
    const sep = this.rawLineCount > 0 ? '\n' : '';
    this.rawAdded += `${sep}${line}`;
    this.unhighlightedChars += sep.length + line.length;
    this.rawLineCount += 1;
    if (this.rawAdded.length >= RAW_PIECE_CHARS) {
      this.rawKept.push({ type: 'text', value: this.rawAdded });
      this.rawAdded = '';
    }
  }

  private rebuildRawTail(): void {
    this.rawKept = [];
    this.rawAdded = '';
    this.rawLineCount = 0;
    this.unhighlightedChars = 0;
    for (let i = this.tailHighlightCount; i < this.pendingLines.length; i += 1) {
      this.appendRawLine(this.pendingLines[i], i);
    }
  }
}

export interface IncrementalBlockHelpers {
  readonly parseDelta: (source: string) => MarkdownAstRoot | null;
  readonly holding: (shown: MarkdownAstChild | undefined, next: MarkdownAstChild) => MarkdownAstChild;
  readonly lastPathOf: (
    node: MarkdownAstChild,
    step: (tag: string, parent: string) => boolean
  ) => readonly { readonly node: MarkdownAstChild; readonly at: number }[];
  readonly lineStep: (tag: string, parent: string) => boolean;
  readonly replacedOnPath: (
    path: readonly { readonly node: MarkdownAstChild; readonly at: number }[],
    level: number,
    node: MarkdownAstChild
  ) => MarkdownAstChild;
  readonly shifted: (node: MarkdownAstChild, by: number) => MarkdownAstChild;
  readonly soleElement: (root: MarkdownAstRoot | null) => MarkdownAstChild | null;
  readonly fromFirstBlock: (children: readonly MarkdownAstChild[]) => MarkdownAstChild[];
  readonly lineStartIn: (text: string, index: number) => number;
}

const isBlankText = (node: MarkdownAstChild | undefined) => node?.type === 'text' && !String(node.value ?? '').trim();

const INLINE_SYNTAX_CHAR = /[*_`~[\]$<!\\&]|https?:|www\.|[A-Za-z]:\//;
/** What may still grow into the line number of the file named before it (markdown-plugins, TRAILING_LOCATIONS). */
const LOCATION_SO_FAR =
  /^\s*(?:\(\s*(?:(?:line|ln|l)\.?)?\s*(?:\d+\s*(?:[,:]\s*(?:col(?:umn)?\.?\s*)?\d*\s*|(?:번째?\s*)?(?:[줄행]\s*)?)?)?|\d+\s*(?:번째?\s*)?)?$/iu;

function prefixMatches(healed: string, raw: string, end: number): boolean {
  if (healed === raw) return end <= raw.length;
  return healed.length >= end && raw.length >= end && healed.slice(0, end) === raw.slice(0, end);
}

/** Maps character offsets from a dedented line slice back to original `tailText` offsets. */
function remapDedentedNode(
  node: MarkdownAstChild,
  dedentedStarts: readonly number[],
  origStarts: readonly number[],
  tailStart: number,
  unitBase: number
): MarkdownAstChild {
  const mapOffset = (pos: number): number => {
    let lo = 0;
    let hi = dedentedStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (dedentedStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return tailStart + origStarts[lo] + (pos - dedentedStarts[lo]) - unitBase;
  };
  return {
    ...node,
    ...(node.offset === undefined ? {} : { offset: mapOffset(node.offset) }),
    ...(node.jumps ? { jumps: node.jumps.map((value, index) => (index % 2 ? mapOffset(value) : value)) } : {}),
    ...(node.children
      ? {
          children: node.children.map((child) =>
            remapDedentedNode(child, dedentedStarts, origStarts, tailStart, unitBase)
          ),
        }
      : {}),
  };
}

/** Incrementally extends a single open GFM `<table>` unit by parsing only the
 *  2-line table header plus the active/new body row(s). Finished `<tr>` rows
 *  and unchanged `<td>` cells keep exact AST object identity. */
export function tryExtendTableTail(
  tailUnits: readonly MarkdownUnit[],
  tailStart: number,
  tailText: string,
  tailParseText: string,
  tailShownText: string | null,
  tailShownLength: number,
  h: IncrementalBlockHelpers
): MarkdownUnit[] | null {
  if (tailUnits.length !== 1 || !tailShownText || !tailParseText) return null;
  const unit = tailUnits[0];
  const table = unit.node;
  if (table?.type !== 'element' || table.tagName !== 'table' || table.offset === undefined) return null;
  if (tailText.includes(']:') || tailText.includes('[^')) return null;

  const headStart = h.lineStartIn(tailText, unit.base + table.offset - tailStart);
  const firstNl = tailText.indexOf('\n', headStart);
  if (firstNl < 0) return null;
  const secondNl = tailText.indexOf('\n', firstNl + 1);
  if (secondNl < 0) return null;
  const headEnd = secondNl + 1;
  const headText = tailText.slice(headStart, headEnd);

  const tableChildren = table.children ?? [];
  const bodyIdx = tableChildren.findIndex((c) => c.type === 'element' && c.tagName === 'tbody');
  const body = bodyIdx >= 0 ? tableChildren[bodyIdx] : null;
  const rows = body?.children ?? [];
  let lastRowIdx = rows.length - 1;
  while (lastRowIdx >= 0 && rows[lastRowIdx].type !== 'element') lastRowIdx -= 1;
  const lastRow = lastRowIdx >= 0 ? rows[lastRowIdx] : null;

  let parseFrom = headEnd;
  let replaceFromIdx = body ? rows.length : -1;
  let replacingExistingRow = false;

  if (body && lastRow) {
    if (lastRow.offset === undefined) return null;
    const lastRowStart = h.lineStartIn(tailText, unit.base + lastRow.offset - tailStart);
    if (lastRowStart < headEnd) return null;
    const lastRowNl = tailText.indexOf('\n', lastRowStart);
    // If the last row already ended with `\n` in the previously parsed text without healing edits,
    // keep `lastRow` completely untouched and parse only the newly arrived row(s) after it.
    if (
      lastRowNl >= 0 &&
      lastRowNl + 1 <= tailShownLength &&
      prefixMatches(tailShownText, tailText, lastRowNl + 1) &&
      prefixMatches(tailParseText, tailText, lastRowNl + 1)
    ) {
      parseFrom = lastRowNl + 1;
      replaceFromIdx = rows.length;
    } else {
      parseFrom = lastRowStart;
      replaceFromIdx = lastRowIdx;
      replacingExistingRow = true;
    }
  }

  if (!prefixMatches(tailParseText, tailText, parseFrom)) return null;
  const healedSuffix = tailParseText.slice(parseFrom);
  const end = tailStart + tailText.length;

  // Only trailing whitespace after the last completed row: nothing new to parse.
  if (!healedSuffix.trim()) {
    if (!replacingExistingRow && tailShownText.slice(parseFrom).trim() === '') {
      return [{ ...unit, end }];
    }
    return null;
  }

  const miniSource = headText + healedSuffix;
  if (miniSource.length > MAX_INCREMENTAL_DELTA_CHARS) return null;

  const parsedRoot = h.parseDelta(miniSource);
  const parsedTable = h.soleElement(parsedRoot);
  if (parsedTable?.tagName !== 'table') return null;

  // Column count / wide-narrow classification must match the existing table.
  const prevProps = table.properties ?? {};
  const nextProps = parsedTable.properties ?? {};
  if (Boolean(prevProps.dataWide) !== Boolean(nextProps.dataWide)) return null;
  if (Boolean(prevProps.dataNarrow) !== Boolean(nextProps.dataNarrow)) return null;

  const parsedBody = (parsedTable.children ?? []).find((c) => c.type === 'element' && c.tagName === 'tbody');
  if (!parsedBody) return null;

  const by = tailStart + parseFrom - headText.length - unit.base;
  if (!body) {
    const shiftedBody = h.shifted(parsedBody, by);
    const nextTableChildren = isBlankText(tableChildren[tableChildren.length - 1])
      ? [...tableChildren, shiftedBody, { type: 'text' as const, value: '\n' }]
      : [...tableChildren, { type: 'text' as const, value: '\n' }, shiftedBody, { type: 'text' as const, value: '\n' }];
    return [{ ...unit, node: { ...table, children: nextTableChildren }, end }];
  }

  const added = h.fromFirstBlock(parsedBody.children ?? []).map((item) => h.shifted(item, by));
  if (added.length === 0) return null;
  if (replacingExistingRow) {
    added[0] = h.holding(rows[replaceFromIdx], added[0]);
  }
  const prefixRows = rows.slice(0, replaceFromIdx);
  const needsSep = !replacingExistingRow && prefixRows.length > 0 && !isBlankText(prefixRows[prefixRows.length - 1]);
  const nextRows = needsSep
    ? [...prefixRows, { type: 'text' as const, value: '\n' }, ...added]
    : [...prefixRows, ...added];
  const nextBody: MarkdownAstChild = { ...body, children: nextRows };
  const nextTableChildren = tableChildren.slice();
  nextTableChildren[bodyIdx] = nextBody;
  return [{ ...unit, node: { ...table, children: nextTableChildren }, end }];
}

function isLooseListNode(list: MarkdownAstChild): boolean {
  for (const child of list.children ?? []) {
    if (child.type !== 'element' || child.tagName !== 'li') continue;
    for (const inner of child.children ?? []) {
      if (inner.type === 'element' && inner.tagName === 'p') return true;
    }
  }
  return false;
}

function listMarkerAt(text: string, offset: number, tag: string): string | null {
  const ch = text[offset];
  if (tag === 'ul') {
    return ch === '-' || ch === '*' || ch === '+' ? ch : null;
  }
  if (tag === 'ol') {
    const m = /^\d{1,9}([.)])/.exec(text.slice(offset, offset + 12));
    return m ? m[1] : null;
  }
  return null;
}

function hasBlankLine(text: string): boolean {
  return /\n[ \t]*\r?\n/.test(text);
}

function hasFenceOrMathMarker(text: string): boolean {
  return /(?:^|\n)[ \t]*(?:`{3,}|~{3,}|\${2,})/.test(text);
}

/** Incrementally extends an open list (`ul`/`ol`) or `blockquote` (including nested
 *  lists) by walking from the innermost matching wrapper outward and parsing only
 *  the active or newly started item(s). Finished sibling items keep exact identity. */
export function tryExtendListTail(
  tailUnits: readonly MarkdownUnit[],
  tailStart: number,
  tailText: string,
  tailParseText: string,
  tailShownText: string | null,
  tailShownLength: number,
  h: IncrementalBlockHelpers
): MarkdownUnit[] | null {
  if (tailUnits.length !== 1 || !tailShownText || !tailParseText) return null;
  const unit = tailUnits[0];
  const root = unit.node;
  if (root?.type !== 'element') return null;
  const rootTag = String(root.tagName);
  if (rootTag !== 'ul' && rootTag !== 'ol' && rootTag !== 'blockquote') return null;
  if (tailText.includes(']:') || tailText.includes('[^')) return null;

  const path = h.lastPathOf(root, h.lineStep);
  const end = tailStart + tailText.length;

  // Walk from innermost wrapper outward so deeply nested lists parse only the active leaf item.
  for (let level = path.length - 2; level >= 0; level -= 1) {
    const container = path[level].node;
    const tag = String(container.tagName);
    if (tag !== 'ul' && tag !== 'ol' && tag !== 'blockquote') continue;
    if (container.offset === undefined) continue;
    const children = container.children ?? [];
    const childLink = path[level + 1];
    const lastChild = childLink.node;
    if (lastChild.offset === undefined) continue;

    const containerPos = unit.base + container.offset - tailStart;
    const containerLineStart = h.lineStartIn(tailText, containerPos);
    const indentPrefix = tailText.slice(containerLineStart, containerPos);
    if (indentPrefix.includes('\t')) continue;
    const containerIndent = indentPrefix.length;

    const marker = tag === 'blockquote' ? '>' : listMarkerAt(tailText, containerPos, tag);
    if (!marker) continue;

    const isList = tag === 'ul' || tag === 'ol';
    const loose = isList && isLooseListNode(container);

    const lastChildPos = unit.base + lastChild.offset - tailStart;
    const lastChildLineStart = h.lineStartIn(tailText, lastChildPos);

    let parseFrom = lastChildLineStart;
    let replaceFromIdx = childLink.at;
    let replacingLastChild = true;

    // Check if `lastChild` is already complete and a brand-new sibling item began cleanly after it.
    if (isList && lastChildLineStart < tailShownLength) {
      // For a loose list, a sibling may begin after `\n\n` following the end of `lastChild`;
      // for a tight list, check a single-line finished item followed immediately by a sibling line.
      let siblingCandidate = -1;
      if (loose) {
        const blankSep = tailText.indexOf('\n\n', lastChildPos);
        if (
          blankSep >= 0 &&
          blankSep + 2 <= tailShownLength &&
          prefixMatches(tailShownText, tailText, blankSep + 2) &&
          prefixMatches(tailParseText, tailText, blankSep + 2) &&
          !hasFenceOrMathMarker(tailText.slice(lastChildLineStart, blankSep + 2))
        ) {
          // Ensure no additional `\n\n` occurred earlier inside `lastChild` before the actual end of `lastChild`.
          const lastBlank = tailText.lastIndexOf('\n\n', tailShownLength - 2);
          if (lastBlank >= lastChildPos && lastBlank + 2 <= tailShownLength) {
            const after = lastBlank + 2;
            if (
              prefixMatches(tailShownText, tailText, after) &&
              prefixMatches(tailParseText, tailText, after) &&
              !hasFenceOrMathMarker(tailText.slice(lastChildLineStart, after))
            ) {
              siblingCandidate = after;
            }
          }
        }
      } else {
        const lastLineNl = tailText.indexOf('\n', lastChildPos);
        if (
          lastLineNl >= 0 &&
          lastLineNl + 1 <= tailShownLength &&
          prefixMatches(tailShownText, tailText, lastLineNl + 1) &&
          prefixMatches(tailParseText, tailText, lastLineNl + 1) &&
          !hasFenceOrMathMarker(tailText.slice(lastChildLineStart, lastLineNl + 1))
        ) {
          siblingCandidate = lastLineNl + 1;
        }
      }
      if (siblingCandidate >= 0) {
        const nextNl = tailText.indexOf('\n', siblingCandidate);
        const nextLine = nextNl >= 0 ? tailText.slice(siblingCandidate, nextNl) : tailText.slice(siblingCandidate);
        if (
          nextLine.length > containerIndent &&
          nextLine.slice(0, containerIndent) === indentPrefix &&
          listMarkerAt(tailText, siblingCandidate + containerIndent, tag) === marker
        ) {
          const afterMarker =
            tag === 'ul'
              ? siblingCandidate + containerIndent + 1
              : siblingCandidate +
                containerIndent +
                (/^\d{1,9}[.)]/.exec(nextLine.slice(containerIndent))?.[0].length ?? 0);
          const chAfter = tailText[afterMarker];
          if (chAfter === ' ' || chAfter === '\t') {
            parseFrom = siblingCandidate;
            replaceFromIdx = children.length;
            replacingLastChild = false;
          }
        }
      }
    }

    if (!prefixMatches(tailParseText, tailText, parseFrom)) continue;
    const healedSuffix = tailParseText.slice(parseFrom);
    if (!healedSuffix.trim()) {
      if (!replacingLastChild && tailShownText.slice(parseFrom).trim() === '') return [{ ...unit, end }];
      continue;
    }
    if (healedSuffix.length > MAX_INCREMENTAL_DELTA_CHARS) continue;
    // Tight lists turning loose via a newly introduced blank line must reparse whole to wrap earlier items in <p>.
    if (isList && !loose && hasBlankLine(healedSuffix.trimEnd())) continue;
    if (hasFenceOrMathMarker(healedSuffix)) continue;

    // Dedent lines by `containerIndent` when inside a nested wrapper, verifying no line dedents out.
    let sourceToParse = healedSuffix;
    let dedentedStarts: number[] | null = null;
    let origStarts: number[] | null = null;
    if (containerIndent > 0) {
      const lines = healedSuffix.split('\n');
      const outLines: string[] = [];
      dedentedStarts = [];
      origStarts = [];
      let origCursor = parseFrom;
      let dedentCursor = 0;
      let dedentedOut = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const rawNoCr = line.endsWith('\r') ? line.slice(0, -1) : line;
        if (rawNoCr.trim() === '') {
          origStarts.push(origCursor);
          dedentedStarts.push(dedentCursor);
          outLines.push(line);
          dedentCursor += line.length + 1;
        } else {
          if (line.length < containerIndent || line.slice(0, containerIndent) !== indentPrefix) {
            dedentedOut = true;
            break;
          }
          const stripped = line.slice(containerIndent);
          origStarts.push(origCursor + containerIndent);
          dedentedStarts.push(dedentCursor);
          outLines.push(stripped);
          dedentCursor += stripped.length + 1;
        }
        origCursor += line.length + 1;
      }
      if (dedentedOut) continue;
      sourceToParse = outLines.join('\n');
    }

    // Confirm first non-blank line still opens with the exact same list marker.
    if (isList && listMarkerAt(sourceToParse, 0, tag) !== marker) continue;

    // For an already-loose list, prepend a tiny dummy item separated by `\n\n` so remark keeps the slice loose.
    const loosePrefix = loose ? `${tag === 'ol' ? `1${marker}` : marker} x\n\n` : '';
    const parsedRoot = h.parseDelta(loosePrefix ? loosePrefix + sourceToParse : sourceToParse);
    const wrapper = h.soleElement(parsedRoot);
    if (!wrapper || wrapper.tagName !== container.tagName) continue;
    if (isList && isLooseListNode(wrapper) !== loose) continue;

    let rawAdded = h.fromFirstBlock(wrapper.children ?? []);
    if (loosePrefix) {
      // Drop the synthetic dummy `<li>` and any blank text node immediately following it.
      if (rawAdded.length === 0 || rawAdded[0].tagName !== 'li') continue;
      rawAdded = h.fromFirstBlock(rawAdded.slice(1));
    }
    if (rawAdded.length === 0) continue;

    const shiftBy = loosePrefix.length;
    const added =
      containerIndent > 0 && dedentedStarts && origStarts
        ? rawAdded.map((item) =>
            remapDedentedNode(
              shiftBy > 0 ? h.shifted(item, -shiftBy) : item,
              dedentedStarts,
              origStarts,
              tailStart,
              unit.base
            )
          )
        : rawAdded.map((item) => h.shifted(item, tailStart + parseFrom - shiftBy - unit.base));

    if (replacingLastChild) {
      added[0] = h.holding(children[replaceFromIdx], added[0]);
    }

    const prefixItems = children.slice(0, replaceFromIdx);
    const needsSep = !replacingLastChild && prefixItems.length > 0 && !isBlankText(prefixItems[prefixItems.length - 1]);
    const nextChildren = needsSep
      ? [...prefixItems, { type: 'text' as const, value: '\n' }, ...added]
      : [...prefixItems, ...added];

    // Propagate `contains-task-list` class if newly added items turn a `<ul>` into a task list.
    let nextProps = container.properties;
    const wrapperClasses = wrapper.properties?.className;
    if (Array.isArray(wrapperClasses) && wrapperClasses.includes('contains-task-list')) {
      const existingClasses = Array.isArray(nextProps?.className) ? nextProps.className : [];
      if (!existingClasses.includes('contains-task-list')) {
        nextProps = { ...nextProps, className: [...existingClasses, 'contains-task-list'] };
      }
    }

    const nextContainer: MarkdownAstChild =
      nextProps === container.properties
        ? { ...container, children: nextChildren }
        : { ...container, properties: nextProps, children: nextChildren };

    const nextRoot = h.replacedOnPath(path, level, nextContainer);
    return [{ ...unit, node: nextRoot, end }];
  }

  return null;
}

/** Strips the leading `count` characters from a text node, adjusting `offset` and `jumps`. */
function stripLeadingChars(node: MarkdownAstChild, count: number): MarkdownAstChild | null {
  const value = String(node.value ?? '').slice(count);
  if (!value) return null;
  let offset = node.offset === undefined ? undefined : node.offset + count;
  const jumps: number[] = [];
  const from = node.jumps ?? [];
  for (let i = 0; i < from.length; i += 2) {
    if (from[i] <= count) {
      offset = from[i + 1] + (count - from[i]);
    } else {
      jumps.push(from[i] - count, from[i + 1]);
    }
  }
  return { type: 'text', value, ...(offset === undefined ? {} : { offset }), ...(jumps.length > 0 ? { jumps } : {}) };
}

/** Merges two consecutive text nodes inside a paragraph, preserving exact source `offset` and `jumps`. */
function mergeParagraphText(left: MarkdownAstChild, right: MarkdownAstChild): MarkdownAstChild {
  const leftVal = String(left.value ?? '');
  const rightVal = String(right.value ?? '');
  if (left.offset === undefined || right.offset === undefined) {
    return { type: 'text', value: leftVal + rightVal };
  }
  const jumps: number[] = left.jumps ? left.jumps.slice() : [];
  let expectedNext = left.offset + leftVal.length;
  if (left.jumps && left.jumps.length >= 2) {
    const lastIdx = left.jumps[left.jumps.length - 2];
    const lastOff = left.jumps[left.jumps.length - 1];
    expectedNext = lastOff + (leftVal.length - lastIdx);
  }
  if (right.offset !== expectedNext) {
    jumps.push(leftVal.length, right.offset);
  }
  if (right.jumps) {
    for (let i = 0; i < right.jumps.length; i += 2) {
      jumps.push(leftVal.length + right.jumps[i], right.jumps[i + 1]);
    }
  }
  return {
    type: 'text',
    value: leftVal + rightVal,
    offset: left.offset,
    ...(jumps.length > 0 ? { jumps } : {}),
  };
}

/** Incrementally extends a growing single `<p>` paragraph from the last safe
 *  whitespace boundary inside a top-level plain text node. Completed inline
 *  elements (bold, code, links, inline KaTeX math) before the boundary keep
 *  exact AST object identity and are never re-parsed. */
export function tryExtendParagraphTail(
  tailUnits: readonly MarkdownUnit[],
  tailStart: number,
  tailText: string,
  tailParseText: string,
  tailShownText: string | null,
  tailShownLength: number,
  h: IncrementalBlockHelpers
): MarkdownUnit[] | null {
  if (tailUnits.length !== 1 || !tailShownText || !tailParseText) return null;
  const unit = tailUnits[0];
  const para = unit.node;
  if (para?.type !== 'element' || para.tagName !== 'p' || para.offset === undefined) return null;
  if (tailText.includes(']:') || tailText.includes('[^')) return null;

  // A newline in newly added text can start a setext underline, list, heading, table, or fence.
  const addedRaw = tailText.slice(tailShownLength);
  if (addedRaw.includes('\n') || addedRaw.includes('\r')) return null;

  const pChildren = para.children ?? [];
  if (pChildren.length === 0) return null;

  // Find the rightmost direct plain-text child containing a safe space boundary,
  // even when the paragraph currently ends inside an inline code/emphasis/link element.
  let cutChildIdx = -1;
  let sp = -1;
  for (let i = pChildren.length - 1; i >= 0; i -= 1) {
    const child = pChildren[i];
    if (child.type !== 'text' || child.offset === undefined || child.jumps) continue;
    const val = String(child.value ?? '');
    const candidateSp = val.lastIndexOf(' ');
    if (candidateSp <= 0) continue;
    const before = pChildren[i - 1]?.tagName;
    if ((before === 'code' || before === 'a') && LOCATION_SO_FAR.test(val.slice(0, candidateSp + 1))) continue;
    cutChildIdx = i;
    sp = candidateSp;
    break;
  }
  if (cutChildIdx < 0) return null;
  const cutChild = pChildren[cutChildIdx];
  const cutVal = String(cutChild.value ?? '');

  const cutChildStart = unit.base + (cutChild.offset as number) - tailStart;
  const cutOffset = cutChildStart + sp + 1;
  if (cutOffset <= 0 || cutOffset > tailShownLength) return null;
  if (!prefixMatches(tailShownText, tailText, cutOffset) || !prefixMatches(tailParseText, tailText, cutOffset)) {
    return null;
  }

  // Ensure no direct plain-text child before `cutOffset` contains an unmatched inline opener.
  for (let i = 0; i < cutChildIdx; i += 1) {
    const child = pChildren[i];
    if (child.type === 'text' && INLINE_SYNTAX_CHAR.test(String(child.value ?? ''))) return null;
  }
  const keptTextPrefix = cutVal.slice(0, sp + 1);
  if (tailText.slice(cutChildStart, cutOffset) !== keptTextPrefix) return null;
  if (INLINE_SYNTAX_CHAR.test(keptTextPrefix)) return null;

  const healedSuffix = tailParseText.slice(cutOffset);
  if (healedSuffix.includes('\n') || healedSuffix.includes('\r')) return null;
  if (healedSuffix.length > MAX_INCREMENTAL_DELTA_CHARS) return null;

  const end = tailStart + tailText.length;
  if (!healedSuffix) {
    // Healing held back everything after `cutOffset` (e.g. an incomplete inline `$$` math span).
    const trimmedLast: MarkdownAstChild = {
      type: 'text',
      value: keptTextPrefix.trimEnd(),
      offset: cutChild.offset,
    };
    const nextChildren = [...pChildren.slice(0, cutChildIdx), trimmedLast];
    return [{ ...unit, node: { ...para, children: nextChildren }, end }];
  }

  const parsedRoot = h.parseDelta(`x ${healedSuffix}`);
  const parsedPara = h.soleElement(parsedRoot);
  if (parsedPara?.tagName !== 'p') return null;

  const parsedChildren = parsedPara.children ?? [];
  const first = parsedChildren[0];
  if (first?.type !== 'text' || !String(first.value ?? '').startsWith('x ')) return null;

  const by = tailStart + cutOffset - 2 - unit.base;
  const firstStripped = stripLeadingChars(first, 2);
  const shiftedFirst = firstStripped ? h.shifted(firstStripped, by) : null;
  const shiftedOthers = parsedChildren.slice(1).map((c) => h.shifted(c, by));

  const keptPrefixNode: MarkdownAstChild = { type: 'text', value: keptTextPrefix, offset: cutChild.offset };
  const merged = shiftedFirst ? mergeParagraphText(keptPrefixNode, shiftedFirst) : keptPrefixNode;
  const prevTail = pChildren.slice(cutChildIdx + 1);
  const heldOthers = shiftedOthers.map((node, idx) => h.holding(prevTail[idx], node));
  const nextChildren = [...pChildren.slice(0, cutChildIdx), merged, ...heldOthers];
  return [{ ...unit, node: { ...para, children: nextChildren }, end }];
}
