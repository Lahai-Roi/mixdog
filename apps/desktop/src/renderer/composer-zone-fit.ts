import { type RefObject, useLayoutEffect, useMemo } from 'react';
import {
  evictOldest,
  FIT_EXPAND_MARGIN_PX,
  FOLD_FORMS,
  foldTo,
  layOutFold,
  REST_HEIGHT,
  REST_WIDTH,
  restOnNothing,
  sameFoldFit,
} from './composer-island-layout';
import { petIslandReserveFor, subscribePetIslandReserve } from './composer-island-state';
import { fitZone, idleSeparators, separatorKind, type Zone, type ZoneFit, type ZoneMeasure } from './composer-layout';
import { type ComposerView, isPinned } from './composer-surface-layout';
import { useSurfaceActive } from './surface-activity';

/** The boxes 15-composer-zones.css gives a zone, in px; a separator's own is read with the elements. */
const SPACING = { items: 2, capsules: 7, places: 8 };
/** The room of a capsule's frame around its items; only the island draws one. */
const CAPSULE = 10;
const MEASURES_MAX = 200;
const LAST_STEP = FOLD_FORMS - 1;
const PET_RESERVE = '--island-pet-reserve';

const ITEM = '.composer-item';
const PENDING = '[data-island-pending]';
/** A capsule of the island, or a place of the other zones: what separators part things in. */
const HOLDER = '[data-capsule]';
const DRAWN_CAPSULE = '.composer-island-capsule:not([data-empty])';
const NO_HIDDEN: ReadonlySet<string> = new Set();

interface Measure {
  widths: Map<string, number[]>;
  fixed: number[];
  /** What stands there besides the layout's elements (isPinned) and shows. */
  pinned: Set<string>;
  spacing: ZoneMeasure['spacing'];
  /** How many of the steps' forms are read, from the words on. */
  forms: number;
}
/** Told what a zone hides, whenever it is fitted. */
export type ZoneHidden = (zone: Zone, hidden: readonly string[]) => void;

/** Each content's widths by what decides them (contentKey): a zone drawn again with the same content reads nothing. */
const measures = new Map<string, Measure>();
const zoneFits = new Set<ZoneFitter>();
/** How many font faces had loaded when `measures` was read, and a revision bumped whenever `measures` resets. */
let facesRead = 0;
let fontsRev = 0;

/** Type that landed since, whoever was on screen then, starts the widths over. */
function forgetOtherType(): void {
  let loaded = 0;
  document.fonts?.forEach?.((face) => {
    if (face.status === 'loaded') loaded += 1;
  });
  if (loaded === facesRead) return;
  facesRead = loaded;
  fontsRev += 1;
  measures.clear();
}

/** Fits every shown composer again, in the caller's layout effect: a pane whose width changed in this commit.
 *  Reads all zones' geometry before any zone writes attributes or styles to avoid cross-zone reflow thrashing. */
export function syncZoneFits(): void {
  const fitters = [...zoneFits];
  const snapshots = fitters.map((fitter) => fitter.readResize());
  for (let i = 0; i < fitters.length; i += 1) {
    (fitters[i] as ZoneFitter).applyResize(snapshots[i] as ResizeSnapshot);
  }
}

const itemId = (item: Element) => item.getAttribute('data-item') ?? '';
const itemsIn = (zone: Element) => [...zone.querySelectorAll<HTMLElement>(ITEM)];

function toggleAttrIfChanged(element: Element, name: string, force: boolean): void {
  if (element.hasAttribute(name) !== force) element.toggleAttribute(name, force);
}

/** What an item draws, from its first box to its last, in boxes `scale` as large as the layout has them; 0 for one with
 *  nothing to tell. */
function drawnWidth(item: Element, scale: number): number {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const child of item.children) {
    if (child.getClientRects().length === 0) continue;
    const box = child.getBoundingClientRect();
    start = Math.min(start, box.left);
    end = Math.max(end, box.right);
  }
  return Math.max(0, end - start) / scale || 0;
}

/** A changing value in the room of a wider one (ReadoutItem.room): it moves nothing, so it asks for no fit. */
const steadyValue = (node: Node) =>
  Boolean((node instanceof Element ? node : node.parentElement)?.closest('.composer-readout-steady'));

/** Root theme/text-size attributes without `JSON.stringify(root.dataset)`. */
function fastRootFitKey(): string {
  const root = document.documentElement;
  let key = `${root.className}|${root.getAttribute('style') ?? ''}`;
  const attrs = root.attributes;
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs[i] as Attr;
    if (attr.name.startsWith('data-')) key += `|${attr.name}=${attr.value}`;
  }
  return key;
}

/** What moves no box: the marks a fit writes itself, words for assistive tech, the shape an svg draws in its own box, and
 *  the share, tone and open state something is painted by. */
function isIgnoredAttr(name: string): boolean {
  return (
    name === 'data-folded' ||
    name === 'data-idle' ||
    name === 'data-empty' ||
    name === 'title' ||
    name === 'd' ||
    name === 'data-percent' ||
    name === 'stroke-dasharray' ||
    name === 'stroke-width' ||
    name === 'style' ||
    name === 'data-lit' ||
    name === 'data-tone' ||
    name === 'data-open' ||
    name.startsWith('aria-')
  );
}

function appendNodeKey(node: Node, out: string[], inSteady: boolean): void {
  if (node.nodeType === 3) {
    if (!inSteady) {
      const text = node.nodeValue;
      if (text) out.push(text);
    }
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  out.push('<', el.tagName);
  const attrs = el.attributes;
  let steady = inSteady;
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs[i] as Attr;
    const name = attr.name;
    if (isIgnoredAttr(name)) continue;
    if (name === 'class' && attr.value.includes('composer-readout-steady')) steady = true;
    out.push(' ', name, '=', attr.value);
  }
  out.push('>');
  for (let child = el.firstChild; child; child = child.nextSibling) {
    appendNodeKey(child, out, steady);
  }
  out.push('</>');
}

/** Structural/text fingerprint of `content` without `innerHTML` serialization or regex passes. Of its own attributes only
 *  `data-shares` changes what the narrower forms draw (15-composer-zones.css). */
function contentKey(content: Element, zone: Zone, scale: number, rootKey: string): string {
  const out = [rootKey, '|', zone, '|', String(scale), '|', content.hasAttribute('data-shares') ? '1' : '0', '|'];
  for (let child = content.firstChild; child; child = child.nextSibling) {
    appendNodeKey(child, out, false);
  }
  return out.join('');
}

function rememberedMeasure(key: string): Measure {
  const known = measures.get(key) ?? {
    widths: new Map(),
    fixed: [],
    pinned: new Set(),
    spacing: { ...SPACING, capsule: 0, line: 0, dot: 0 },
    forms: 0,
  };
  measures.delete(key);
  measures.set(key, known);
  evictOldest(measures, MEASURES_MAX);
  return known;
}

interface ResizeSnapshot {
  reserve: number;
  room: number;
  boxed: boolean;
  mode: string | null;
}

/** One zone of a mounted composer. `content` holds its items; the island's is the pill inside the frame that folds. What it
 *  shows outlasts a time off screen, when it watches nothing. */
class ZoneFitter {
  private readonly zone: Zone;
  private readonly view: ComposerView;
  private readonly onHidden: ZoneHidden | undefined;
  private content!: HTMLElement;
  private frame!: HTMLElement;
  private stage: HTMLElement | null = null;
  private changedObserver: MutationObserver | null = null;
  private padding = 0;
  private room = 0;
  /** Of the settings page's preview, drawn under a CSS `zoom`: boxes are read in it, the room is not. */
  private scale = 1;
  private shown: ZoneFit | undefined;
  private contentRev = 0;
  private cachedRev = -1;
  private cachedFontsRev = -1;
  private cachedRootKey = '';
  private cachedScale = -1;
  private cachedMeasure: Measure | null = null;
  private lastReserve: number | undefined;
  private lastRestWidth = -1;
  private lastRestHeight = -1;
  private lastRestBare = false;
  private lastRestRootKey = '';

  constructor(zone: Zone, view: ComposerView, onHidden?: ZoneHidden) {
    this.zone = zone;
    this.view = view;
    this.onHidden = onHidden;
  }

  watch(content: HTMLElement): () => void {
    this.content = content;
    const { zone } = this;
    const island = zone === 'island' ? content.parentElement : null;
    this.frame = island ?? content;
    this.stage = island?.parentElement ?? null;
    this.contentRev += 1;
    this.cachedMeasure = null;
    this.lastReserve = undefined;
    this.lastRestWidth = -1;
    this.lastRestHeight = -1;
    this.lastRestBare = false;
    this.lastRestRootKey = '';
    const style = window.getComputedStyle(content);
    this.padding = island ? 0 : Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight) || 0;
    forgetOtherType();
    const resized = new ResizeObserver(() => this.resize());
    resized.observe(this.stage ?? this.content);
    // Type that lands later (a font, another text size) resizes what stands there, with no change of room or content. The
    // places of an island of one capsule have no box: the pill resizes there.
    if (this.stage) resized.observe(this.content);
    for (const place of this.content.querySelectorAll('.composer-place')) resized.observe(place);
    // Of the content's own attributes only the island pill's `hidden` counts: the line folds by its own. Of what stands in
    // it, every attribute contentKey reads does.
    const changed = new MutationObserver((records) => {
      if (this.processMutations(records)) this.fit();
    });
    changed.observe(this.content, { subtree: true, childList: true, characterData: true, attributes: true });
    const slot = this.stage?.parentElement;
    if (slot) changed.observe(slot, { attributeFilter: ['data-presence'] });
    this.changedObserver = changed;
    this.resize();
    const reread = () => {
      forgetOtherType();
      this.fit();
    };
    document.fonts?.addEventListener?.('loadingdone', reread);
    const stopReserve = this.stage ? subscribePetIslandReserve(() => this.resize()) : undefined;
    zoneFits.add(this);
    return () => {
      zoneFits.delete(this);
      stopReserve?.();
      document.fonts?.removeEventListener?.('loadingdone', reread);
      changed.disconnect();
      this.changedObserver = null;
      resized.disconnect();
    };
  }

  private processMutations(records: readonly MutationRecord[]): boolean {
    let asks = false;
    let mutated = false;
    for (let i = 0; i < records.length; i += 1) {
      const { target, type, attributeName } = records[i] as MutationRecord;
      if (target === this.content) {
        if (type === 'childList') {
          mutated = true;
          if (this.stage !== null) asks = true;
        } else if (this.stage !== null && attributeName === 'hidden') {
          mutated = true;
          asks = true;
        }
        continue;
      }
      if (this.stage && target === this.stage.parentElement) {
        asks = true;
        continue;
      }
      if (type === 'attributes') {
        if (isIgnoredAttr(attributeName as string)) continue;
        mutated = true;
        if (attributeName !== 'class') asks = true;
      } else if (type === 'childList' || !steadyValue(target)) {
        mutated = true;
        asks = true;
      }
    }
    if (mutated) this.contentRev += 1;
    return asks;
  }

  /** Read phase of resize: performs all geometry/attribute reads before any style writes. */
  readResize(): ResizeSnapshot {
    const reserve = this.stage ? petIslandReserveFor(this.frame) : 0;
    const host = this.stage ?? this.content;
    const room = host.clientWidth - this.padding - 2 * reserve;
    const boxed = host.getClientRects().length > 0;
    const mode = this.mode();
    return { reserve, room, boxed, mode };
  }

  /** Write/fit phase of resize paired with `readResize()`. */
  applyResize({ reserve, room, boxed, mode }: ResizeSnapshot): void {
    if (this.stage && reserve !== this.lastReserve) {
      this.lastReserve = reserve;
      this.stage.style.setProperty(PET_RESERVE, `${reserve}px`);
    }
    const moved = room !== this.room;
    this.room = room;
    if (moved && room > 0 && mode === 'panel') this.fitBehindPanel();
    else if (boxed && room > 0 && mode === 'pill') this.fitContent();
  }

  private resize(): void {
    this.applyResize(this.readResize());
  }

  private mode(): string | null {
    return this.stage ? this.frame.getAttribute('data-mode') : 'pill';
  }

  /** A hidden surface has no room to decide by, and an open panel, a card or a notice stands in the island's place. An
   *  empty island's slot is closed, before any resize tells: what is read there would be remembered as no width. */
  private fit(): void {
    const boxed = (this.stage ?? this.content).getClientRects().length > 0;
    if (boxed && this.room > 0 && this.mode() === 'pill') this.fitContent();
  }

  /** The panel keeps the width and the floor of the pill it opened from, which the new room may have changed. */
  private fitBehindPanel(): void {
    this.frame.style.setProperty('--island-measure-room', `${this.room}px`);
    this.frame.setAttribute('data-measuring-rest', '');
    this.fitContent();
    this.frame.removeAttribute('data-measuring-rest');
    this.frame.style.removeProperty('--island-measure-room');
  }

  private resolveMeasure(rootKey: string, scale: number): Measure {
    const pending = this.changedObserver?.takeRecords();
    if (pending && pending.length > 0) this.processMutations(pending);
    if (
      this.cachedMeasure &&
      this.cachedRev === this.contentRev &&
      this.cachedFontsRev === fontsRev &&
      this.cachedScale === scale &&
      this.cachedRootKey === rootKey
    ) {
      return this.cachedMeasure;
    }
    const measure = rememberedMeasure(contentKey(this.content, this.zone, scale, rootKey));
    this.cachedMeasure = measure;
    this.cachedRev = this.contentRev;
    this.cachedFontsRev = fontsRev;
    this.cachedScale = scale;
    this.cachedRootKey = rootKey;
    return measure;
  }

  private fitContent(): void {
    const scale = this.content.currentCSSZoom ?? 1;
    this.scale = scale;
    const rootKey = fastRootFitKey();
    const measure = this.resolveMeasure(rootKey, scale);
    const fit = this.solve(measure);
    if (this.frame.hasAttribute('data-measuring')) this.frame.removeAttribute('data-measuring');
    this.shown = fit;
    this.draw(measure, fit, rootKey);
  }

  /** The words are read first; the narrower forms only where the words do not fit. */
  private solve(measure: Measure): ZoneFit {
    if (measure.forms === 0) this.read(measure, 1);
    const { room, shown } = this;
    const { layout, keep } = this.view;
    const wraps = this.view.wraps === this.zone;
    // Words wait for a segment still to come, which could fold them again.
    const spare = this.content.querySelector(PENDING) ? Number.POSITIVE_INFINITY : FIT_EXPAND_MARGIN_PX;
    const fitted = () => fitZone(layout, this.zone, { ...measure, room, keep, wraps, shown, spare });
    const fit = fitted();
    if (fit.step === 0 || measure.forms === FOLD_FORMS) return fit;
    this.read(measure, FOLD_FORMS);
    return fitted();
  }

  private read(measure: Measure, forms: number): void {
    const items = itemsIn(this.content);
    // Usage alone narrows at the other steps (composer-usage-face.css).
    const everyStep = this.content.querySelector('.usage-face') !== null;
    for (let step = measure.forms; step < forms; step += 1) {
      if (!everyStep && step > 0 && sameFoldFit(step - 1, step)) {
        for (const widths of [...measure.widths.values(), measure.fixed]) widths[step] = widths[step - 1];
        continue;
      }
      layOutFold(this.frame, step);
      this.readStep(measure, items, step);
    }
    measure.forms = forms;
  }

  private readStep(measure: Measure, items: HTMLElement[], step: number): void {
    let fixed = 0;
    for (const item of items) {
      const id = itemId(item);
      const width = drawnWidth(item, this.scale);
      if (isPinned(id)) {
        if (width === 0) continue;
        measure.pinned.add(id);
        const alone = item.parentElement?.querySelectorAll(ITEM).length === 1;
        fixed += width + (alone && this.stage ? CAPSULE + SPACING.capsules : SPACING.items);
      } else if (width > 0) {
        const widths = measure.widths.get(id) ?? [];
        widths[step] = width;
        measure.widths.set(id, widths);
      }
    }
    measure.fixed[step] = fixed;
    if (step > 0) return;
    measure.spacing.capsule = this.stage ? CAPSULE : 0;
    for (const kind of ['line', 'dot'] as const) {
      const separator = this.content.querySelector(`.composer-separator[data-kind="${kind}"]`);
      if (!separator) continue;
      const style = window.getComputedStyle(separator);
      measure.spacing[kind] =
        separator.getBoundingClientRect().width / this.scale +
        (Number.parseFloat(style.marginLeft) || 0) +
        (Number.parseFloat(style.marginRight) || 0);
    }
  }

  private draw(measure: Measure, { step, hidden }: ZoneFit, rootKey: string): void {
    // Phase 1: compute all attribute updates from current DOM structure before mutating.
    const hiddenSet = hidden.length > 0 ? new Set(hidden) : NO_HIDDEN;
    const isShown = (id: string) => measure.pinned.has(id) || (measure.widths.has(id) && !hiddenSet.has(id));
    const items = itemsIn(this.content);
    const itemFolds: boolean[] = new Array(items.length);
    for (let i = 0; i < items.length; i += 1) {
      itemFolds[i] = hiddenSet.has(itemId(items[i] as HTMLElement));
    }
    const holders = this.content.querySelectorAll(HOLDER);
    const holderUpdates: { holder: Element; empty: boolean; idleMarks: [Element, boolean][] }[] = [];
    let any = false;
    for (let h = 0; h < holders.length; h += 1) {
      const holder = holders[h] as Element;
      const members = [...holder.querySelectorAll(`${ITEM}, .composer-separator`)];
      const ids = members.map(itemId);
      const idle = idleSeparators(ids, isShown);
      const idleSet = idle.length > 0 ? new Set(idle) : NO_HIDDEN;
      const empty = !ids.some((id) => !separatorKind(id) && isShown(id));
      const idleMarks: [Element, boolean][] = [];
      for (let i = 0; i < members.length; i += 1) {
        const id = ids[i] as string;
        if (separatorKind(id)) idleMarks.push([members[i] as Element, idleSet.has(id)]);
      }
      holderUpdates.push({ holder, empty, idleMarks });
      any ||= !empty;
    }

    // Phase 2: apply only changed attribute mutations.
    foldTo(this.frame, step);
    for (let i = 0; i < items.length; i += 1) {
      toggleAttrIfChanged(items[i] as HTMLElement, 'data-folded', itemFolds[i] as boolean);
    }
    for (const { holder, empty, idleMarks } of holderUpdates) {
      for (const [member, isIdle] of idleMarks) {
        toggleAttrIfChanged(member, 'data-idle', isIdle);
      }
      toggleAttrIfChanged(holder, 'data-empty', empty);
    }
    this.onHidden?.(this.zone, hidden);
    if (!this.stage) return;
    toggleAttrIfChanged(this.frame, 'data-bare', !any);
    toggleAttrIfChanged(this.stage, 'data-bare', !any);
    if (this.frame.hasAttribute('data-crowded')) this.frame.removeAttribute('data-crowded');
    let premeasuredRest: { width: number; height: number } | undefined;
    if (step === LAST_STEP) {
      const { crowded, width, height } = this.measureCrowded();
      if (crowded) {
        this.frame.setAttribute('data-crowded', '');
      } else if (any && this.frame.hasAttribute('data-spread')) {
        premeasuredRest = { width, height };
      }
    }
    this.rest(any, rootKey, premeasuredRest);
  }

  /** Whether what never hides, a branch's name included, takes more than the island's room, plus capsule size for rest. */
  private measureCrowded(): { crowded: boolean; width: number; height: number } {
    const capsules = this.content.querySelectorAll(DRAWN_CAPSULE);
    let left = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let width = 0;
    let height = 0;
    for (let i = 0; i < capsules.length; i += 1) {
      const box = (capsules[i] as Element).getBoundingClientRect();
      if (box.left < left) left = box.left;
      if (box.right > right) right = box.right;
      if (box.width > width) width = box.width;
      if (i === 0) height = box.height;
    }
    const span = right - left;
    return { crowded: span > this.room * this.scale + 1, width, height };
  }

  /** The pill's size at rest, which an opened panel takes; over an empty island one opens right above the composer. */
  private rest(any: boolean, rootKey: string, premeasured?: { width: number; height: number }): void {
    const stage = this.stage as HTMLElement;
    if (!any) {
      if (!this.lastRestBare || this.lastRestRootKey !== rootKey) {
        restOnNothing(stage);
        this.lastRestBare = true;
        this.lastRestRootKey = rootKey;
        this.lastRestWidth = -1;
        this.lastRestHeight = -1;
      }
      return;
    }
    this.lastRestBare = false;
    this.lastRestRootKey = rootKey;
    let width: number;
    let height: number;
    if (premeasured) {
      width = premeasured.width;
      height = premeasured.height;
    } else if (this.frame.hasAttribute('data-spread')) {
      const capsules = this.content.querySelectorAll(DRAWN_CAPSULE);
      width = 0;
      height = 0;
      for (let i = 0; i < capsules.length; i += 1) {
        const box = (capsules[i] as Element).getBoundingClientRect();
        if (box.width > width) width = box.width;
        if (i === 0) height = box.height;
      }
    } else {
      const box = this.content.getBoundingClientRect();
      width = box.width;
      height = box.height;
    }
    if (width > 0 && width !== this.lastRestWidth) {
      this.lastRestWidth = width;
      stage.style.setProperty(REST_WIDTH, `${width}px`);
    }
    if (height > 0 && height !== this.lastRestHeight) {
      this.lastRestHeight = height;
      stage.style.setProperty(REST_HEIGHT, `${height}px`);
    }
  }
}

/** Takes off what the fit wrote on an island: over a phone's own look another one decides (useIslandFit). */
export function leaveZone(island: HTMLElement): void {
  const stage = island.parentElement;
  for (const name of ['data-composer-fold', 'data-crowded']) island.removeAttribute(name);
  for (const element of [island, stage]) element?.removeAttribute('data-bare');
  for (const name of [REST_WIDTH, REST_HEIGHT, PET_RESERVE]) stage?.style.removeProperty(name);
}

/** Folds a zone of the composer into its room: `fitZone` decides, from the items' natural widths. It works on the
 *  drawn zone, outside React, so neither a keystroke nor a streamed value renders or reads anything for it. A surface kept
 *  off screen fits nothing; the commit that shows it does. */
export function useZoneFit(
  content: RefObject<HTMLElement | null>,
  zone: Zone,
  view: ComposerView,
  enabled = true,
  onHidden?: ZoneHidden
): void {
  const active = useSurfaceActive();
  const fitter = useMemo(() => new ZoneFitter(zone, view, onHidden), [zone, view, onHidden]);
  useLayoutEffect(() => {
    if (!enabled || !active || !content.current) return undefined;
    return fitter.watch(content.current);
  }, [content, fitter, enabled, active]);
}
