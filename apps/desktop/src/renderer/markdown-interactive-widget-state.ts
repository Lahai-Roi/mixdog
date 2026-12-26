import { createContext } from 'react';

export type InteractiveWidgetKind = 'ui' | 'chart';

/** Which reply the markdown below belongs to, and whether its widget fences run: only an assistant row says so
 *  (transcript-row). While it streams a widget is a placeholder. */
export interface MarkdownInteractiveWidgetScope {
  enabled: boolean;
  streaming: boolean;
  sessionId: string;
  itemId: string;
}

export const MarkdownInteractiveWidgetContext = createContext<MarkdownInteractiveWidgetScope>({
  enabled: false,
  streaming: false,
  sessionId: '',
  itemId: '',
});

const WIDGET_LANGUAGES = new Map<string, InteractiveWidgetKind>([
  ['freedog-ui', 'ui'],
  ['freedog-chart', 'chart'],
]);

/** The widget a fence of this language is; null for every ordinary one (`html`, `svg`, `echarts`, `json`…). */
export function interactiveWidgetKind(language: string): InteractiveWidgetKind | null {
  return WIDGET_LANGUAGES.get(language) ?? null;
}

export function isInteractiveWidgetLanguage(language: string): boolean {
  return WIDGET_LANGUAGES.has(language);
}

/** The ECharts option `source` holds; null when it is not a JSON object. */
export function parseWidgetChart(source: string): Record<string, unknown> | null {
  try {
    const option: unknown = JSON.parse(source);
    return option && typeof option === 'object' && !Array.isArray(option) ? (option as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const TITLE_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

/** The widget's own title ('' when it has none). `chart`: the parsed option of a chart. */
export function interactiveWidgetTitle(source: string, chart: Record<string, unknown> | null): string {
  if (chart) {
    const text = (chart.title as { text?: unknown } | null | undefined)?.text;
    return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  }
  const title = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title\s*>/i.exec(source)?.[1] ?? '';
  return title
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => TITLE_ENTITIES[name])
    .replace(/\s+/g, ' ')
    .trim();
}

/** FNV-1a of the text, with its length. */
export function widgetContentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return `${(hash >>> 0).toString(36)}.${text.length.toString(36)}`;
}

export function widgetKey(scope: { sessionId: string; itemId: string }, blockKey: string, hash: string): string {
  return [scope.sessionId, scope.itemId, blockKey, hash].join('\0');
}

// ── Height: kept outside React, since a row unmounts past the list's overscan and a block parks.

export const MIN_WIDGET_HEIGHT = 120;
export const MAX_WIDGET_HEIGHT = 560;
export const MAX_MOBILE_WIDGET_HEIGHT = 360;
/** What a page takes before it reported its content's height. */
const START_WIDGET_HEIGHT = 320;
const START_MOBILE_WIDGET_HEIGHT = 280;
const CHART_HEIGHT = 360;
const MOBILE_CHART_HEIGHT = 300;
const MIN_HEIGHT_CHANGE = 2;
const WIDTH_BUCKET = 32;
/** Widgets whose height and view are remembered; the oldest goes first. */
const MAX_REMEMBERED = 512;

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MAX_REMEMBERED) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

/** `held`: the page itself holds it there (its layout would go back and forth for ever). */
interface WidgetHeight {
  readonly height: number;
  readonly held: boolean;
}

const heights = new Map<string, WidgetHeight>();
const sessionBuckets = new Map<string, number>();

export function widgetWidthBucket(width: number): number {
  return Math.round(width / WIDTH_BUCKET);
}

/** The width bucket widgets of this session last had: a first render has no box to measure. */
export function sessionWidthBucket(sessionId: string): number {
  return sessionBuckets.get(sessionId) ?? 0;
}

export function noteSessionWidthBucket(sessionId: string, bucket: number): void {
  remember(sessionBuckets, sessionId, bucket);
}

export function rememberedWidgetHeight(key: string, bucket: number): number | undefined {
  return heights.get(`${key}\0${bucket}`)?.height;
}

/** The height the page was held at there; 0 when it was not. */
export function heldWidgetHeight(key: string, bucket: number): number {
  const known = heights.get(`${key}\0${bucket}`);
  return known?.held ? known.height : 0;
}

export function rememberWidgetHeight(key: string, bucket: number, height: number, held = false): void {
  remember(heights, `${key}\0${bucket}`, { height, held });
}

export function startWidgetHeight(kind: InteractiveWidgetKind, mobile: boolean): number {
  if (kind === 'chart') return mobile ? MOBILE_CHART_HEIGHT : CHART_HEIGHT;
  return mobile ? START_MOBILE_WIDGET_HEIGHT : START_WIDGET_HEIGHT;
}

export function clampWidgetHeight(height: number, mobile: boolean): number {
  return Math.min(
    mobile ? MAX_MOBILE_WIDGET_HEIGHT : MAX_WIDGET_HEIGHT,
    Math.max(MIN_WIDGET_HEIGHT, Math.ceil(height))
  );
}

/** The height a page's report makes of `current`: itself when the report is no height or moves it under two pixels. */
export function nextWidgetHeight(current: number, reported: unknown, mobile: boolean): number {
  if (typeof reported !== 'number' || !Number.isFinite(reported) || reported <= 0) return current;
  const next = clampWidgetHeight(reported, mobile);
  return Math.abs(next - current) < MIN_HEIGHT_CHANGE ? current : next;
}

// ── What the reader made of a widget.

export interface WidgetView {
  readonly collapsed: boolean;
  readonly code: boolean;
  /** Its frame could not be loaded: its source shows instead. */
  readonly unavailable: boolean;
}

const OPEN_VIEW: WidgetView = { collapsed: false, code: false, unavailable: false };
const views = new Map<string, WidgetView>();

export function widgetView(key: string): WidgetView {
  return views.get(key) ?? OPEN_VIEW;
}

export function rememberWidgetView(key: string, view: WidgetView): void {
  remember(views, key, view);
}

// ── Live frames: each session runs at most this many, the least recently used one leaving first.

export const MAX_LIVE_WIDGETS = 4;

export interface LiveWidget {
  /** Another widget took its place. */
  evict(): void;
}

const liveWidgets = new Map<string, LiveWidget[]>();

/** `widget` is the session's most recently used one. */
export function claimLiveWidget(sessionId: string, widget: LiveWidget): void {
  const live = [...(liveWidgets.get(sessionId) ?? []).filter((other) => other !== widget), widget];
  const evicted = live.splice(0, Math.max(0, live.length - MAX_LIVE_WIDGETS));
  liveWidgets.set(sessionId, live);
  for (const other of evicted) other.evict();
}

export function releaseLiveWidget(sessionId: string, widget: LiveWidget): void {
  const live = (liveWidgets.get(sessionId) ?? []).filter((other) => other !== widget);
  if (live.length) liveWidgets.set(sessionId, live);
  else liveWidgets.delete(sessionId);
}

// ── Crash loop: a widget that took the page down while it loaded leaves its mark, and is not run again unasked.

const LATCH_PREFIX = 'mixdog.widget-mounting:';
/** By content: the mounts of this page still loading. Their marks are no crash. */
const mounting = new Map<string, number>();

function latchStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The page went away while this widget was loading. */
export function widgetMountInterrupted(hash: string): boolean {
  return !mounting.has(hash) && latchStorage()?.getItem(LATCH_PREFIX + hash) != null;
}

/** The widget starts loading. Call the result once it has shown, failed or left. */
export function beginWidgetMount(hash: string): () => void {
  mounting.set(hash, (mounting.get(hash) ?? 0) + 1);
  try {
    latchStorage()?.setItem(LATCH_PREFIX + hash, '1');
  } catch {
    // Full storage: this mount goes unguarded.
  }
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (mounting.get(hash) ?? 1) - 1;
    if (left > 0) {
      mounting.set(hash, left);
      return;
    }
    mounting.delete(hash);
    latchStorage()?.removeItem(LATCH_PREFIX + hash);
  };
}

/** Test seam. */
export function resetInteractiveWidgetMemory(): void {
  heights.clear();
  sessionBuckets.clear();
  views.clear();
  liveWidgets.clear();
  mounting.clear();
}
