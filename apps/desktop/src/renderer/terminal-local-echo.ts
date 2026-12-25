interface PendingPrediction {
  kind: 'char' | 'erase';
  /** The typed character ("char") or the character being erased ("erase"). */
  text: string;
  width: 1 | 2;
  /** Rendered predictions already painted the screen; their echo bytes are
   *  consumed on match instead of being written a second time. */
  rendered: boolean;
  /** The reader it was typed to (TerminalLocalEcho.reader). */
  reader: number;
  at: number;
}

interface TerminalLocalEchoHooks {
  /** Ordered write into the SAME pump that writes server output. */
  write(data: string): void;
  /** Cursor column when a fresh prediction may render (primary buffer, cursor
   *  at end of line, no queued server output), else null. */
  renderAnchor(): number | null;
  cols(): number;
  now?(): number;
}

/** Consecutive clean echo matches required before predictions become visible
 *  (mosh-style validation: the first keystrokes only measure the shell). A
 *  single one may be a password field's mask or a piece of a prompt. */
const VALIDATION_STREAK = 2;
/** A prediction whose echo never arrives (dropped frame, silent shell) must
 *  not leave ghost glyphs behind. */
const PREDICTION_TIMEOUT_MS = 2_000;
/** An OSC longer than this is not a title update; stop carrying it. */
const MAX_CARRY = 4_096;

function cellWidth(char: string): 1 | 2 {
  const cp = char.codePointAt(0) ?? 0;
  return cp >= 0x1100 &&
    (cp <= 0x115f ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
    ? 2
    : 1;
}

function predictableChar(data: string): boolean {
  const points = [...data];
  if (points.length !== 1) return false;
  const cp = points[0].codePointAt(0) ?? 0;
  return cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f);
}

/** Echo variants shells use to erase one character at the end of the line. */
function eraseAlternatives(width: 1 | 2): string[] {
  return width === 2 ? ['\b\b  \b\b', '\b\b\x1b[K'] : ['\b \b', '\b\x1b[K'];
}

/** Erases one character of that width, drawn at the end of the line. */
const eraseGlyph = (width: 1 | 2): string => (width === 2 ? '\b\b  \b\b' : '\b \b');

type HeadMatch = { kind: 'match'; length: number } | { kind: 'partial' } | { kind: 'no' };

export class TerminalLocalEcho {
  private pending: PendingPrediction[] = [];
  private carry = '';
  /** Echoes in a row by the program reading the keys now, each of another character than the one before: a masked field prints the same one
   *  for every key. Whatever may hand the keys to another program starts it anew, so the first key of a password (after `ssh host`, a `sudo`
   *  in a script) waits for an echo that never comes, and none of the next is drawn. */
  private streak = 0;
  private lastEcho = '';
  /** Counts those hand-overs: the echo of a key typed before the last one confirms nothing. */
  private reader = 0;
  /** Screen column where the still-unconfirmed rendered region starts. */
  private anchorCol = -1;
  private timer: ReturnType<typeof setTimeout> | 0 = 0;

  constructor(private readonly hooks: TerminalLocalEchoHooks) {}

  reset(): void {
    this.forget();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = 0;
    }
  }

  private forget(): void {
    this.pending = [];
    this.carry = '';
    this.distrust();
    this.anchorCol = -1;
  }

  private distrust(): void {
    this.streak = 0;
    this.lastEcho = '';
  }

  /** Input on its way to the PTY. */
  onInput(data: string): void {
    this.expire();
    if (data === '\x7f') {
      this.predictBackspace();
      return;
    }
    if (!predictableChar(data)) {
      // Enter, a control key, a paste, a whole command.
      this.reader += 1;
      this.distrust();
      return;
    }
    this.pending.push({
      kind: 'char',
      text: data,
      width: cellWidth(data),
      rendered: false,
      reader: this.reader,
      at: this.now(),
    });
    if (this.streak >= VALIDATION_STREAK) this.drawPending();
    this.armTimer();
  }

  /** Draws the keys typed since the last one drawn: also those typed faster than the echoes that confirmed the shell came back. */
  private drawPending(): void {
    const first = this.pending.findIndex((p) => !p.rendered);
    const undrawn = this.pending.slice(first);
    if (undrawn.some((p) => p.rendered)) return;
    const col = first ? this.anchorCol + this.netWidth(this.pending.slice(0, first)) : this.hooks.renderAnchor();
    const width = this.netWidth(undrawn.filter((p) => p.kind === 'char'));
    if (col === null || col < 0 || col + width > this.hooks.cols() - 2) return;
    if (!first) this.anchorCol = col;
    this.hooks.write(undrawn.map((p) => (p.kind === 'char' ? p.text : eraseGlyph(p.width))).join(''));
    for (const p of undrawn) p.rendered = true;
  }

  /** Server output; returns what should actually reach xterm (rollback
   *  sequences prepended, already-rendered echo bytes consumed). */
  onIncoming(data: string): string {
    this.expire();
    if (!data) return data;
    if (!this.pending.length && !this.carry) {
      this.noteOutput(data);
      return data;
    }
    let input = this.carry + data;
    this.carry = '';
    let out = '';
    while (this.pending.length && input) {
      const head = this.matchHead(input);
      if (head.kind === 'partial') {
        if (input.length > MAX_CARRY) return this.mismatch(out, input);
        this.carry = input;
        return out;
      }
      if (head.kind === 'match') {
        const p = this.pending.shift()!;
        const eaten = input.slice(0, head.length);
        input = input.slice(head.length);
        if (!p.rendered) out += eaten;
        else if (p.kind === 'char') this.anchorCol += p.width;
        if (p.reader === this.reader && p.text !== this.lastEcho) {
          this.streak = Math.min(this.streak + 1, 99);
          this.lastEcho = p.text;
        }
        if (!this.pending.length) this.anchorCol = -1;
        continue;
      }
      const skip = this.safeSkip(input);
      if (skip === 'partial') {
        if (input.length > MAX_CARRY) return this.mismatch(out, input);
        this.carry = input;
        return out;
      }
      if (skip) {
        out += input.slice(0, skip);
        input = input.slice(skip);
        continue;
      }
      return this.mismatch(out, input);
    }
    this.noteOutput(input);
    return out + input;
  }

  /** Output that is no echo: a prompt may be among it. */
  private noteOutput(data: string): void {
    for (let at = 0; at < data.length; ) {
      const skip = this.safeSkip(data.slice(at));
      if (skip === 'partial') return;
      if (skip === null) {
        this.distrust();
        return;
      }
      at += skip;
    }
  }

  private predictBackspace(): void {
    // Only a still-pending predicted character can be erased safely: its glyph
    // and width are known, so the erase echo is predictable and reversible.
    const stack: PendingPrediction[] = [];
    for (const p of this.pending) {
      if (p.kind === 'char') stack.push(p);
      else stack.pop();
    }
    const target = stack.at(-1);
    if (!target) return;
    if (target.rendered) {
      this.hooks.write(eraseGlyph(target.width));
    }
    this.pending.push({
      kind: 'erase',
      text: target.text,
      width: target.width,
      rendered: target.rendered,
      reader: this.reader,
      at: this.now(),
    });
    this.armTimer();
  }

  private matchHead(input: string): HeadMatch {
    const p = this.pending[0];
    const alternatives = p.kind === 'char' ? [p.text] : eraseAlternatives(p.width);
    let partial = false;
    for (const alt of alternatives.sort((a, b) => b.length - a.length)) {
      if (input.startsWith(alt)) return { kind: 'match', length: alt.length };
      if (alt.startsWith(input)) partial = true;
    }
    return partial ? { kind: 'partial' } : { kind: 'no' };
  }

  /** Sequences that may pass through the matcher without breaking predictions:
   *  they never move the cursor (SGR colors, cursor visibility, private modes,
   *  OSC titles, keypad modes, BEL). Anything cursor-moving is a mismatch. */
  private safeSkip(input: string): number | 'partial' | null {
    if (input[0] === '\x07') return 1;
    if (input[0] !== '\x1b') return null;
    if (input.length === 1) return 'partial';
    const kind = input[1];
    if (kind === '=' || kind === '>') return 2;
    if (kind === ']') {
      const bel = input.indexOf('\x07', 2);
      const st = input.indexOf('\x1b\\', 2);
      if (bel === -1 && st === -1) return 'partial';
      if (bel !== -1 && (st === -1 || bel < st)) return bel + 1;
      return st + 2;
    }
    if (kind === '[') {
      for (let i = 2; i < input.length; i++) {
        const code = input.charCodeAt(i);
        if (code >= 0x40 && code <= 0x7e) {
          const final = input[i];
          const params = input.slice(2, i);
          if (final === 'm') return i + 1;
          if ((final === 'h' || final === 'l') && params.startsWith('?')) return i + 1;
          return null;
        }
        if (!(code >= 0x20 && code <= 0x3f)) return null;
      }
      return 'partial';
    }
    return null;
  }

  private mismatch(out: string, rest: string): string {
    const rollback = this.rollbackSequence();
    this.forget();
    return rollback + out + rest;
  }

  private rollbackSequence(): string {
    if (this.anchorCol < 0 || !this.pending.some((p) => p.rendered)) return '';
    return `\x1b[${this.anchorCol + 1}G\x1b[K`;
  }

  private netWidth(keys: readonly PendingPrediction[]): number {
    let width = 0;
    for (const p of keys) width += p.kind === 'char' ? p.width : -p.width;
    return width;
  }

  private expire(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = 0;
    }
    const oldest = this.pending[0];
    if (oldest && this.now() - oldest.at > PREDICTION_TIMEOUT_MS) {
      const rollback = this.rollbackSequence();
      this.forget();
      if (rollback) this.hooks.write(rollback);
      return;
    }
    this.armTimer();
  }

  private armTimer(): void {
    if (this.timer || !this.pending.length) return;
    const oldest = this.pending[0];
    const delay = Math.max(50, PREDICTION_TIMEOUT_MS - (this.now() - oldest.at) + 50);
    this.timer = setTimeout(() => {
      this.timer = 0;
      this.expire();
    }, delay);
  }

  private now(): number {
    return this.hooks.now ? this.hooks.now() : Date.now();
  }
}
