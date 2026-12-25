/** A string or raw text: what closes it, what lets it hold that closer, whether it goes on past a line end, and whether
 *  `${` opens code in it. */
interface Quote {
  readonly open: string;
  readonly close: string;
  readonly escape: 'backslash' | 'double' | null;
  readonly spans: boolean;
  readonly interpolates?: boolean;
}

interface CodeRules {
  readonly lineComments: readonly string[];
  readonly blockComments: boolean;
  /** Longer openers first. */
  readonly quotes: readonly Quote[];
  /** What a cut cannot be placed around: a heredoc, a raw string with a delimiter of its own. */
  readonly refuses: readonly string[];
  /** `(` … `)` and a brace opened inside one, neither of which a highlighter colours line by line. */
  readonly brackets: boolean;
  /** `'` also stands alone: a lifetime, a symbol. */
  readonly loneQuotes?: boolean;
  /** Regular expressions, elements in code, and calls told apart from parameter lists. */
  readonly script?: boolean;
  /** Rules end only at `;` and `}`, nothing being open. */
  readonly sheet?: boolean;
}

const line = (mark: string): Quote => ({ open: mark, close: mark, escape: 'backslash', spans: false });
const block = (mark: string, escapes: Quote['escape'] = 'backslash'): Quote => ({
  open: mark,
  close: mark,
  escape: escapes,
  spans: true,
});
const C: CodeRules = {
  lineComments: ['//'],
  blockComments: true,
  quotes: [line('"'), line("'")],
  refuses: ['R"'],
  brackets: true,
};
const SCRIPT: CodeRules = {
  ...C,
  quotes: [{ ...block('`'), interpolates: true }, line('"'), line("'")],
  refuses: [],
  script: true,
};
const TRIPLE: CodeRules = { ...C, quotes: [block('"""'), line('"'), line("'")], refuses: [] };
const SHELL: CodeRules = {
  lineComments: ['#'],
  blockComments: false,
  quotes: [block('"'), block("'", null), block('`')],
  refuses: ['<<'],
  brackets: true,
};
const SHEET: CodeRules = { ...C, refuses: [], lineComments: [], sheet: true };
const PLAIN: CodeRules = { lineComments: [], blockComments: false, quotes: [], refuses: [], brackets: false };

const RULES: readonly (readonly [string, CodeRules])[] = [
  ['text txt plaintext', PLAIN],
  ['js javascript mjs cjs jsx ts typescript mts cts tsx', SCRIPT],
  ['c h cpp cc cxx hpp objc objectivec', C],
  ['java', TRIPLE],
  ['kotlin kt', { ...TRIPLE, quotes: [block('"""', null), line('"'), line("'")] }],
  ['scala', { ...TRIPLE, quotes: [block('"""', null), line('"'), line("'")], loneQuotes: true }],
  ['swift', { ...TRIPLE, quotes: [block('"""'), line('"')], refuses: ['#"'] }],
  ['dart', { ...TRIPLE, quotes: [block('"""'), block("'''"), line('"'), line("'")] }],
  [
    'cs csharp',
    {
      ...TRIPLE,
      quotes: [
        block('"""', null),
        { ...block('"', 'double'), open: '@"' },
        { ...block('"', 'double'), open: '@$"' },
        line('"'),
        line("'"),
      ],
    },
  ],
  ['go golang', { ...C, quotes: [block('`', null), line('"'), line("'")], refuses: [] }],
  [
    'rust rs',
    {
      ...C,
      quotes: [{ ...block('"#', null), open: 'r#"' }, { ...block('"', null), open: 'r"' }, block('"'), line("'")],
      refuses: ['r##'],
      loneQuotes: true,
    },
  ],
  ['php', { ...C, lineComments: ['//', '#'], quotes: [block('"'), block("'")], refuses: ['<<<'] }],
  [
    'py python',
    { ...C, lineComments: ['#'], blockComments: false, quotes: [block('"""'), block("'''"), line('"'), line("'")] },
  ],
  ['css', SHEET],
  ['scss less', { ...SHEET, lineComments: ['//'] }],
  ['sh bash shell zsh', SHELL],
  ['json', { ...C, brackets: false, quotes: [line('"')], refuses: [] }],
  [
    'sql',
    { ...C, lineComments: ['--'], brackets: false, quotes: [block("'", 'double'), block('"', 'double')], refuses: [] },
  ],
];
const RULES_BY_NAME = new Map(
  RULES.flatMap(([names, rules]) => names.split(' ').map((name) => [name, rules] as const))
);
/** The characters anything the rules tell of starts with: any other stands for nothing but itself. */
const marksOf = ({ lineComments, quotes, refuses }: CodeRules): ReadonlySet<string> =>
  new Set([
    ...'\\/()[]{}<>',
    ...[...lineComments, ...quotes.map((quote) => quote.open), ...refuses].map((mark) => mark[0]),
  ]);

/** What is open around a place in the code. `held`: brackets whose lines belong together. `body`: a brace opened inside
 *  them that starts statements of its own. An element's opening tag and its content, and code inside a string, hold all
 *  that is inside them. */
type Open = { readonly kind: 'held' | 'body' | 'tag' | 'element' } | { readonly kind: 'code'; readonly quote: Quote };

const HELD: Open = { kind: 'held' };
const BODY: Open = { kind: 'body' };
const TAG: Open = { kind: 'tag' };
const ELEMENT: Open = { kind: 'element' };

/** A `(` after this opens a parameter list, an arrow function's or an element's, not a call's arguments. */
const SCRIPT_PARAMETERS =
  /(?:^|[^\w$.])(?:function\b\s*\*?\s*[\w$]*(?:<[^()]*>)?|async)\s*$|(?:^|[^\w$)\]\s])\s*$|^\s*(?:(?:public|private|protected|static|async|get|set|override|abstract)\s+)*[\w$#]+(?:<[^()]*>)?\s*$/;
/** After this a value starts: an element or a regular expression may. */
const SCRIPT_VALUE = /(?:^|[(=,[!&|?:;{}~+\-*%^<>]|\b(?:return|case|throw|typeof|in|of|yield|await|default))\s*$/;
const SCRIPT_UNFINISHED = /(?:[=?:([]|&&|\|\||\breturn)\s*$/;
/** A declaration whose body, or end, is still to come. */
const DECLARES =
  /^\s*(?:[\w@]+\s+)*(?:class|interface|struct|enum|trait|impl|record|namespace|func|fun|fn|def|extends|implements)\b(?:[^{;=]*[^{;=:\s])?\s*$/;
/** Type parameters, not an element. */
const SCRIPT_GENERIC = /^<[A-Z]\w*\s*(?:,|extends\b|>\s*\()/;

/** Reads a code block line by line for the ends of lines it can be cut at: the lines before and after one highlight apart
 *  as they do together, as far as a reader without the highlighter's grammar can tell. A cut shows while the block grows;
 *  a block that ended is highlighted whole (markdown-document). */
export class CodeCuts {
  private quote: Quote | null = null;
  private inComment = false;
  private readonly open: Open[] = [];
  /** How many of `open` hold all that is inside them. */
  private enclosing = 0;
  private refused = false;

  private constructor(
    private readonly rules: CodeRules,
    private readonly marks: ReadonlySet<string>
  ) {}

  /** Null for a language whose cuts are not known. */
  static of(language: string): CodeCuts | null {
    const name = language.trim().toLowerCase();
    const rules = name ? RULES_BY_NAME.get(name) : PLAIN;
    return rules ? new CodeCuts(rules, marksOf(rules)) : null;
  }

  /** Whether the block turned out to hold what no cut can be placed around. */
  isRefused(): boolean {
    return this.refused;
  }

  private push(entry: Open): void {
    this.open.push(entry);
    if (entry.kind !== 'held' && entry.kind !== 'body') this.enclosing += 1;
  }

  private pop(): Open | undefined {
    const entry = this.open.pop();
    if (entry && entry.kind !== 'held' && entry.kind !== 'body') this.enclosing -= 1;
    return entry;
  }

  /** Reads the next line; whether the block can be cut after it. */
  read(text: string): boolean {
    if (this.rules === PLAIN) return true;
    for (let at = 0; at < text.length && !this.refused; ) at = this.step(text, at);
    if (this.quote && !this.quote.spans) this.quote = null;
    if (this.refused || this.quote || this.inComment || this.enclosing > 0) return false;
    if (text.endsWith('\\') && /(?:^|[^\\])(?:\\\\)*\\$/.test(text)) return false;
    if (this.rules.sheet) return this.open.length === 0 && (!text.trim() || /[;}]\s*(?:\/\*.*\*\/\s*)?$/.test(text));
    const top = this.open[this.open.length - 1];
    if (top?.kind === 'held') return false;
    if (this.rules.brackets && DECLARES.test(text)) return false;
    return !this.rules.script || !SCRIPT_UNFINISHED.test(text);
  }

  /** Reads on from `at` in the line `text`; where it stopped. */
  private step(text: string, at: number): number {
    if (this.inComment) {
      const end = text.indexOf('*/', at);
      if (end < 0) return text.length;
      this.inComment = false;
      return end + 2;
    }
    if (this.quote) return this.readQuote(text, at, this.quote);
    const { rules } = this;
    const top = this.open[this.open.length - 1]?.kind;
    const char = text[at];
    if (top === 'element' ? char !== '<' && char !== '{' : !this.marks.has(char)) return at + 1;
    if (top !== 'element') {
      if (top !== 'tag') {
        const comment = rules.lineComments.some((mark) => text.startsWith(mark, at));
        if (comment && (char !== '#' || rules !== SHELL || at === 0 || /[\s;]/.test(text[at - 1]))) return text.length;
        if (rules.blockComments && text.startsWith('/*', at)) {
          this.inComment = true;
          return at + 2;
        }
        if (rules.refuses.some((mark) => text.startsWith(mark, at))) {
          this.refused = true;
          return text.length;
        }
        if (rules.script && char === '/' && SCRIPT_VALUE.test(text.slice(0, at))) {
          const end = regexEnd(text, at);
          if (end > at) return end;
        }
      }
      if (char === '\\') return at + 2;
      if (char === "'" && rules.loneQuotes)
        return at + (/^'(?:\\.[^']*|[^'\\])'/u.exec(text.slice(at))?.[0].length ?? 1);
      const quote = rules.quotes.find((known) => text.startsWith(known.open, at));
      if (quote) {
        this.quote = quote;
        return at + quote.open.length;
      }
    }
    if (rules.script && this.element(text, at, top)) return this.elementEnd(text, at);
    if (!rules.brackets) return at + 1;
    if (char === '(') this.push(rules.script && !SCRIPT_PARAMETERS.test(text.slice(0, at)) ? BODY : HELD);
    else if (char === '[' && (text[at - 1] === '#' || text.startsWith('#!', at - 2))) this.push(HELD);
    else if (char === '{') {
      const starts = top === undefined || top === 'body' || /(?:\)|=>|->)\s*$/.test(text.slice(0, at));
      this.push(starts ? BODY : HELD);
    } else if (char === ')' || char === '}') {
      const closed = this.pop();
      if (closed?.kind === 'code') this.quote = closed.quote;
    } else if (char === ']' && top === 'held' && /#!?\[[^\]]*$/.test(text.slice(0, at))) this.pop();
    return at + 1;
  }

  private readQuote(text: string, from: number, quote: Quote): number {
    for (let at = from; at < text.length; at += 1) {
      if (quote.escape === 'backslash' && text[at] === '\\') at += 1;
      else if (quote.interpolates && text[at] === '$' && text[at + 1] === '{') {
        this.quote = null;
        this.push({ kind: 'code', quote });
        return at + 2;
      } else if (text[at] === quote.close[0] && text.startsWith(quote.close, at)) {
        if (quote.escape === 'double' && text.startsWith(quote.close, at + 1)) at += 1;
        else {
          this.quote = null;
          return at + quote.close.length;
        }
      }
    }
    return text.length;
  }

  /** Whether `at` opens, closes or ends the tag of an element. */
  private element(text: string, at: number, top: Open['kind'] | undefined): boolean {
    if (top === 'tag') return text[at] === '>' || text.startsWith('/>', at);
    if (text[at] !== '<') return false;
    if (top === 'element') return /^<(?:\/|[A-Za-z>])/.test(text.slice(at, at + 2));
    return (
      /^<[A-Za-z>]/.test(text.slice(at, at + 2)) &&
      SCRIPT_VALUE.test(text.slice(0, at)) &&
      !SCRIPT_GENERIC.test(text.slice(at))
    );
  }

  private elementEnd(text: string, at: number): number {
    if (text[at] === '<') {
      if (text[at + 1] === '/') {
        this.pop();
        const end = text.indexOf('>', at);
        return end < 0 ? text.length : end + 1;
      }
      this.push(TAG);
      return at + 1;
    }
    this.pop();
    if (text[at] === '/') return at + 2;
    this.push(ELEMENT);
    return at + 1;
  }
}

/** Where the regular expression opening at `at` ends; `at` when it does not on this line. */
function regexEnd(text: string, at: number): number {
  let inClass = false;
  for (let index = at + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') index += 1;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return index + 1;
  }
  return at;
}
