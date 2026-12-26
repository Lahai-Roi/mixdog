import { withHeadMarkup } from '../shared/sandbox-storage-shim';
import { HTML_THEME_PRELUDE } from '../shared/visualize-inline-page';
import { MIN_WIDGET_HEIGHT } from './markdown-interactive-widget-state';
import { registerWidgetChartScript, WIDGET_CHART_HEAD, WIDGET_CHART_SCRIPT } from './sandboxed-page-preview';
import { withBlockedNetwork } from './visualize-blocked-network';
import { cssValue, inlineThemeFromDocument, type InlineTheme } from './visualize-inline';
import { isBundledEcharts } from './visualize-inline-remote';

export const WIDGET_HEIGHT_REPORT = 'mixdog-widget-height';
export const WIDGET_THEME_UPDATE = 'mixdog-widget-theme';
export const WIDGET_TOUCH_REPORT = 'mixdog-widget-touch';

type ChartColors = Omit<InlineTheme, 'scheme'>;

/** The app's look as a widget's page takes it: the colors, and the rule that sets them as its `--mx-*` variables. */
export interface WidgetTheme extends InlineTheme {
  surface: string;
  css: string;
  plain?: ChartColors;
}

export interface WidgetExtraColors {
  layer1?: string;
  layer2?: string;
  textSoft?: string;
  borderStrong?: string;
  success?: string;
  successBg?: string;
  warning?: string;
  warningBg?: string;
  danger?: string;
  dangerBg?: string;
}

const DARK_STATUS = {
  success: '#3ddc6e',
  successBg: '#123d20',
  warning: '#ffb52e',
  warningBg: '#4a3913',
  danger: '#ff6e69',
  dangerBg: '#4a1618',
} as const;

const LIGHT_STATUS = {
  success: '#077528',
  successBg: '#e1f7e7',
  warning: '#a35200',
  warningBg: '#fff3d9',
  danger: '#c8201f',
  dangerBg: '#fdeaea',
} as const;

function safeColor(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const cleaned = cssValue(value).trim();
  if (!cleaned || /\bvar\s*\(/i.test(cleaned)) return fallback;
  return cleaned;
}

const chartKeys = ['background', 'text', 'muted', 'border', 'accent'] as const;
const literalColor = /^#[\da-f]{6}$|^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*[\d.]+\s*)?\)$/i;
let resolvedColors: { css: string; colors: ChartColors } | undefined;

function resolveChartColors(css: string, colors: ChartColors): ChartColors | undefined {
  if (resolvedColors?.css === css) return resolvedColors.colors;
  if (chartKeys.every((key) => literalColor.test(colors[key]))) {
    for (const key of chartKeys) {
      if (colors[key][0] !== '#') continue;
      const rgb = Number.parseInt(colors[key].slice(1), 16);
      colors[key] = `rgba(${rgb >> 16},${(rgb >> 8) & 255},${rgb & 255},1)`;
    }
    resolvedColors = { css, colors };
    return colors;
  }
  if (typeof document === 'undefined' || typeof CanvasRenderingContext2D === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = chartKeys.length;
  canvas.height = 1;
  const ink = canvas.getContext('2d', { willReadFrequently: true });
  if (!ink) return undefined;
  for (const [i, key] of chartKeys.entries()) {
    const value = colors[key];
    if (/currentcolor|var\(|light-dark\(/i.test(value)) return undefined;
    ink.fillStyle = '#000';
    ink.fillStyle = value;
    if (ink.fillStyle === '#000000') {
      ink.fillStyle = '#fff';
      ink.fillStyle = value;
      if (ink.fillStyle !== '#000000') return undefined;
    }
    ink.fillRect(i, 0, 1, 1);
  }
  const pixels = ink.getImageData(0, 0, chartKeys.length, 1).data;
  for (const [i, key] of chartKeys.entries()) {
    const p = i * 4;
    const alpha = Math.round(pixels[p + 3] / 2.55) / 100;
    colors[key] = `rgba(${pixels[p]},${pixels[p + 1]},${pixels[p + 2]},${alpha})`;
  }
  resolvedColors = { css, colors };
  return colors;
}

export function widgetTheme(theme: InlineTheme, extra?: WidgetExtraColors): WidgetTheme {
  const background = cssValue(theme.background);
  const text = cssValue(theme.text);
  const muted = cssValue(theme.muted);
  const border = cssValue(theme.border);
  const accent = cssValue(theme.accent);
  const surface = `color-mix(in srgb, ${text} 6%, ${background})`;
  const defaults = theme.scheme === 'light' ? LIGHT_STATUS : DARK_STATUS;
  const layer1 = safeColor(extra?.layer1, surface);
  const layer2 = safeColor(extra?.layer2, `color-mix(in srgb, ${text} 10%, ${background})`);
  const textSoft = safeColor(extra?.textSoft, `color-mix(in srgb, ${text} 85%, transparent)`);
  const borderStrong = safeColor(extra?.borderStrong, `color-mix(in srgb, ${text} 24%, transparent)`);
  const success = safeColor(extra?.success, defaults.success);
  const successBg = safeColor(extra?.successBg, defaults.successBg);
  const warning = safeColor(extra?.warning, defaults.warning);
  const warningBg = safeColor(extra?.warningBg, defaults.warningBg);
  const danger = safeColor(extra?.danger, defaults.danger);
  const dangerBg = safeColor(extra?.dangerBg, defaults.dangerBg);
  const css =
    `:root{color-scheme:${theme.scheme};--mx-bg-base:${background};--mx-surface:${surface};--mx-text:${text};` +
    `--mx-text-muted:${muted};--mx-border:${border};--mx-accent:${accent};` +
    `--mx-bg-layer-1:${layer1};--mx-bg-layer-2:${layer2};--mx-text-soft:${textSoft};` +
    `--mx-border-strong:${borderStrong};` +
    `--mx-success:${success};--mx-success-bg:${successBg};--mx-warning:${warning};--mx-warning-bg:${warningBg};` +
    `--mx-danger:${danger};--mx-danger-bg:${dangerBg};` +
    `--mx-bg:var(--mx-bg-base);--mx-canvas:var(--mx-bg-base);--mx-card:var(--mx-surface);` +
    `--mx-bg-surface:var(--mx-surface);--mx-panel:var(--mx-surface);` +
    `--mx-fg:var(--mx-text);--mx-primary:var(--mx-accent);` +
    `--mx-error:var(--mx-danger);--mx-error-bg:var(--mx-danger-bg)}`;
  const plain = resolveChartColors(css, { background, text, muted, border, accent });
  return { scheme: theme.scheme, background, surface, text, muted, border, accent, css, plain };
}

export function widgetThemeFromDocument(): WidgetTheme {
  const inline = inlineThemeFromDocument();
  if (typeof document === 'undefined') return widgetTheme(inline);
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => style.getPropertyValue(name).trim() || undefined;
  return widgetTheme(inline, {
    layer1: read('--mx-bg-layer-1'),
    layer2: read('--mx-bg-layer-2'),
    textSoft: read('--mx-text-soft'),
    borderStrong: read('--mx-border-strong'),
    success: read('--mx-success'),
    successBg: read('--mx-success-bg'),
    warning: read('--mx-warning'),
    warningBg: read('--mx-warning-bg'),
    danger: read('--mx-danger'),
    dangerBg: read('--mx-danger-bg'),
  });
}

const themeListeners = new Set<(theme: WidgetTheme) => void>();
let stopThemeWatch: (() => void) | null = null;

/** One observer on the root for every live widget: its attributes carry each look the app takes. */
function watchTheme(): () => void {
  let last = widgetThemeFromDocument().css;
  let frame = 0;
  const observer = new MutationObserver(() => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const theme = widgetThemeFromDocument();
      if (theme.css === last) return;
      last = theme.css;
      for (const listener of [...themeListeners]) listener(theme);
    });
  });
  observer.observe(document.documentElement, { attributes: true });
  return () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
  };
}

export function subscribeWidgetTheme(listener: (theme: WidgetTheme) => void): () => void {
  themeListeners.add(listener);
  stopThemeWatch ??= watchTheme();
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size > 0) return;
    stopThemeWatch?.();
    stopThemeWatch = null;
  };
}

// The in-page halves: plain ES5, no `</script`.

/** The connections no fetch policy covers: Chromium knows no CSP that refuses WebRTC. Gone before the page's own scripts
 *  run, and for good. */
const NO_PEERS_SCRIPT = `(function () {
  ['RTCPeerConnection', 'webkitRTCPeerConnection'].forEach(function (name) {
    Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false, enumerable: false });
  });
})();`;

const THEME_SCRIPT = `(function () {
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== window.parent || !data || data.type !== '${WIDGET_THEME_UPDATE}' || !data.theme) return;
    var style = document.querySelector('style[data-freedog-widget-theme]');
    if (style) style.textContent = data.theme.css;
  });
})();`;

/** Reports the height of what the body holds, not of the body: `100vh` on it fills the frame whatever the frame's height.
 *  Content that itself grows with the frame (`tracked`: how much taller it stays) asks for no more.
 *  A layout that answers its frame's height with another one (a `min-height` media query, a script or a transition doing
 *  the same) goes back and forth for ever: once the height went to and fro with nothing done by the reader, the taller
 *  one is `held`. It gives way only to a taller one, or once what the reader does changes the content at that height.
 *  `held`: the height the page was held at when it last ran here (0: none). */
const heightScript = (held: number): string => `(function () {
  var parentWindow = window.parent;
  if (!parentWindow || parentWindow === window) return;
  var sendHeight = window.mixdogWidgetHeight;
  delete window.mixdogWidgetHeight;
  var sent = 0;
  var last = null;
  var lastWidth = 0;
  var tracked = null;
  var queued = false;
  // Which way the height last went, and how often it turned since the reader last did something.
  var way = 0;
  var turns = 0;
  var held = ${held};
  // The content's height within the held one, and whether the reader did something since it was read.
  var rest = 0;
  var asked = false;
  function px(value) { return parseFloat(value) || 0; }
  var rootHeight = 0;
  var measuringChildren = true;
  var bodyStyle;
  var rootStyle;
  var outOfFlow = false;
  var styles = typeof WeakMap === 'function' ? new WeakMap() : null;
  function styleOf(node) {
    if (!styles) return getComputedStyle(node);
    var style = styles.get(node);
    if (!style) {
      style = getComputedStyle(node);
      styles.set(node, style);
    }
    return style;
  }
  function intrinsic(style) {
    if (!style || String(style.get('height')) !== 'auto' || String(style.get('max-height')) !== 'none') return false;
    var min = style.get('min-height');
    return String(min) === 'auto' || min.value === 0;
  }
  function isOutOfFlow(node) {
    if (!node || node.nodeType !== 1 || !node.computedStyleMap) return false;
    var pos = String(node.computedStyleMap().get('position'));
    return pos === 'absolute' || pos === 'fixed';
  }
  function scanOutOfFlow(body) {
    for (var child = body.firstElementChild; child; child = child.nextElementSibling) {
      if (isOutOfFlow(child)) return true;
    }
    return false;
  }
  function contentHeight() {
    var body = document.body;
    // The root's auto border box includes collapsed margins but has no viewport floor, unlike scrollHeight.
    // Out-of-flow (absolute/fixed) direct children do not expand the root box and need child-extent measurement.
    measuringChildren =
      !rootHeight ||
      outOfFlow ||
      !intrinsic(rootStyle) ||
      !intrinsic(bodyStyle) ||
      body.scrollHeight > body.clientHeight ||
      (body.firstElementChild && rootHeight < ${MIN_WIDGET_HEIGHT} && scanOutOfFlow(body));
    if (!measuringChildren) return Math.ceil(rootHeight);
    // A constrained body (notably 100vh) or overflowing/out-of-flow children need their actual extents.
    var top = Infinity;
    var bottom = -Infinity;
    var bodyTop = null;
    function take(from, to) {
      if (to <= from) return;
      if (from < top) top = from;
      if (to > bottom) bottom = to;
    }
    for (var node = body.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3 && /\\S/.test(node.data)) {
        var range = document.createRange();
        range.selectNode(node);
        var line = range.getBoundingClientRect();
        take(line.top, line.bottom);
      } else if (node.nodeType === 1) {
        var style = styleOf(node);
        if (style.display === 'none' || style.position === 'fixed') continue;
        var box = node.getBoundingClientRect();
        var end = style.overflowY === 'visible' && node.scrollHeight ? Math.max(box.bottom, box.top + node.scrollHeight) : box.bottom;
        var start = box.top - px(style.marginTop);
        if (style.position === 'absolute') {
          if (bodyTop === null) bodyTop = body.getBoundingClientRect().top;
          if (bodyTop < start) start = bodyTop;
        }
        take(start, end + px(style.marginBottom));
      }
    }
    if (bottom <= top) return 0;
    var edge = styleOf(body);
    return Math.ceil(bottom - top + px(edge.paddingTop) + px(edge.paddingBottom) + px(edge.borderTopWidth) +
      px(edge.borderBottomWidth) + px(edge.marginTop) + px(edge.marginBottom));
  }
  function report(height) {
    sent = height;
    var message = { type: '${WIDGET_HEIGHT_REPORT}', height: height, held: held > 0 };
    if (sendHeight) sendHeight(message);
    else parentWindow.postMessage(message, '*');
  }
  function check() {
    queued = false;
    var view = window.innerHeight;
    var width = window.innerWidth;
    if (!view || !width) return;
    var height = contentHeight() || (sent ? ${MIN_WIDGET_HEIGHT} : 0);
    if (!height) return;
    var before = last;
    var resized = width !== lastWidth;
    last = { view: view, height: height };
    lastWidth = width;
    if (before && resized) act();
    if (held) {
      if (!asked || Math.abs(height - rest) < 2) {
        if (!asked) rest = height;
        if (height > held + 1) held = height;
        else if (!resized) return;
        report(held);
        return;
      }
      held = 0;
    }
    if (before && view !== before.view && Math.abs(height - before.height - (view - before.view)) < 2) tracked = height - view;
    if (tracked !== null) {
      if (Math.abs(height - view - tracked) < 2) return;
      tracked = null;
    }
    if (Math.abs(height - sent) < 2 && !resized) return;
    if (sent && !resized) {
      var next = height > sent ? 1 : -1;
      if (way && next !== way) turns += 1;
      way = next;
      if (turns > 1) {
        held = Math.max(height, sent);
        rest = height;
        asked = false;
        report(held);
        return;
      }
    }
    report(height);
  }
  function act() {
    asked = true;
    way = 0;
    turns = 0;
  }
  function queue() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(check);
  }
  function start() {
    var body = document.body;
    var root = document.documentElement;
    if (body.computedStyleMap) {
      bodyStyle = body.computedStyleMap();
      rootStyle = root.computedStyleMap();
    }
    var sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
      var childChanged = false;
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry.target !== root) {
          if (entry.target !== body) childChanged = true;
          continue;
        }
        var box = entry.borderBoxSize && entry.borderBoxSize[0];
        rootHeight = box && String(rootStyle && rootStyle.get('writing-mode')) === 'horizontal-tb'
          ? box.blockSize : entry.contentRect.height;
      }
      if (childChanged) outOfFlow = scanOutOfFlow(body);
      queue();
    }) : null;
    function watch(nodes, added) {
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].nodeType !== 1) continue;
        if (added) {
          if (isOutOfFlow(nodes[i])) outOfFlow = true;
          if (sizes) sizes.observe(nodes[i]);
        } else {
          if (sizes) sizes.unobserve(nodes[i]);
        }
      }
    }
    if (sizes) {
      sizes.observe(root, { box: 'border-box' });
      sizes.observe(body);
    }
    watch(body.children, true);
    new MutationObserver(function (records) {
      var removed = false;
      for (var i = 0; i < records.length; i++) {
        if (records[i].removedNodes.length) removed = true;
        watch(records[i].removedNodes, false);
        watch(records[i].addedNodes, true);
      }
      if (removed && outOfFlow) outOfFlow = scanOutOfFlow(body);
      if (measuringChildren || outOfFlow) queue();
    }).observe(body, { childList: true });
    window.addEventListener('resize', queue);
    if (!sizes) {
      window.addEventListener('load', queue);
      queue();
    }
    ['pointerdown', 'click', 'keydown', 'input'].forEach(function (name) {
      // The page's own scripts dispatch events too: those are not the reader.
      window.addEventListener(name, function (event) { if (event.isTrusted) act(); }, true);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, true);
  else start();
})();`;

const CHART_SCRIPT = `(function () {
  var box = document.getElementById('chart');
  var note = document.getElementById('error');
  var chart;
  function fail(message) {
    note.textContent = message;
    note.hidden = false;
  }
  // ECharts reads plain colors only: use host-resolved colors when present, else cache fallback reads.
  var ink;
  var colors = Object.create(null);
  function plain(color) {
    if (/^#[0-9a-f]{6}$/i.test(color)) {
      var rgb = parseInt(color.slice(1), 16);
      return 'rgba(' + (rgb >> 16) + ',' + (rgb >> 8 & 255) + ',' + (rgb & 255) + ',1)';
    }
    note.style.color = color;
    var resolved = getComputedStyle(note).color;
    note.style.color = '';
    if (colors[resolved]) return colors[resolved];
    if (!ink) {
      var canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      ink = canvas.getContext('2d', { willReadFrequently: true });
      if (!ink) return color;
    }
    ink.clearRect(0, 0, 1, 1);
    ink.fillStyle = resolved;
    ink.fillRect(0, 0, 1, 1);
    var rgba = ink.getImageData(0, 0, 1, 1).data;
    return colors[resolved] = 'rgba(' + rgba[0] + ',' + rgba[1] + ',' + rgba[2] + ',' + (Math.round(rgba[3] / 2.55) / 100) + ')';
  }
  // A page out of the layout may resolve no color: its look waits for the first frame it is drawn in.
  var waiting = null;
  function dress(theme) {
    waiting = getComputedStyle(note).color ? null : theme;
    if (!waiting) return look(theme);
    requestAnimationFrame(function () { if (waiting === theme) wear(theme); });
    return null;
  }
  function look(theme) {
    var dark = theme.scheme === 'dark';
    var p = theme.plain;
    var text = { color: p ? p.text : plain(theme.text) };
    var muted = { color: p ? p.muted : plain(theme.muted) };
    var line = { lineStyle: { color: p ? p.border : plain(theme.border) } };
    var bg = p ? p.background : plain(theme.background);
    var axis = { axisLine: line, axisTick: line, splitLine: line, axisLabel: muted, nameTextStyle: muted };
    return {
      darkMode: dark,
      backgroundColor: 'transparent',
      color: [p ? p.accent : plain(theme.accent)].concat(dark
        ? ['#4fc3b0', '#8fa8ff', '#f2c14e', '#e58fb1', '#9ccc65', '#b39ddb']
        : ['#0f8f7e', '#4a63d0', '#b7791f', '#b8437a', '#4d8b31', '#7450b8']),
      textStyle: text,
      title: { textStyle: text, subtextStyle: muted },
      legend: { textStyle: text, pageTextStyle: muted, pageIconColor: muted.color },
      tooltip: {
        backgroundColor: bg,
        borderColor: line.lineStyle.color,
        textStyle: text,
        axisPointer: { lineStyle: muted, crossStyle: muted, label: { color: bg, backgroundColor: muted.color } }
      },
      toolbox: { iconStyle: { borderColor: muted.color } },
      dataZoom: { textStyle: muted, borderColor: line.lineStyle.color },
      visualMap: { textStyle: muted },
      timeline: { label: muted, lineStyle: line.lineStyle },
      categoryAxis: axis,
      valueAxis: axis,
      logAxis: axis,
      timeAxis: axis,
      radar: { axisName: muted, axisLine: line, splitLine: line }
    };
  }
  if (typeof echarts === 'undefined') return fail('ECharts failed to load.');
  try {
    var option = JSON.parse(document.getElementById('option').textContent);
    var inspectOpt = function (opt) {
      if (!opt || typeof opt !== 'object') return false;
      var gestures = Boolean(opt.dataZoom || opt.brush || opt.parallelAxis);
      var feat = opt.toolbox && opt.toolbox.feature;
      if (feat && (feat.brush || feat.dataZoom)) gestures = true;
      var vm = Array.isArray(opt.visualMap) ? opt.visualMap : opt.visualMap ? [opt.visualMap] : [];
      for (var i = 0; i < vm.length; i++) {
        if (vm[i] && vm[i].calculable && vm[i].orient !== 'horizontal') gestures = true;
      }
      var geo = Array.isArray(opt.geo) ? opt.geo : opt.geo ? [opt.geo] : [];
      for (var g = 0; g < geo.length; g++) {
        if (geo[g] && geo[g].roam) gestures = true;
      }
      var series = Array.isArray(opt.series) ? opt.series : opt.series ? [opt.series] : [];
      for (var s = 0; s < series.length; s++) {
        var item = series[s];
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'treemap' && item.roam === undefined) item.roam = false;
        if (item.roam || item.type === 'parallel' || item.draggable || (item.type === 'sankey' && item.draggable !== false)) gestures = true;
      }
      if (inspectOpt(opt.baseOption)) gestures = true;
      if (Array.isArray(opt.options)) {
        for (var o = 0; o < opt.options.length; o++) if (inspectOpt(opt.options[o])) gestures = true;
      }
      if (Array.isArray(opt.media)) {
        for (var m = 0; m < opt.media.length; m++) if (opt.media[m] && inspectOpt(opt.media[m].option)) gestures = true;
      }
      return gestures;
    };
    // Keep transcript scroll responsive over charts unless the chart explicitly opts into gestures.
    var origAdd = !inspectOpt(option) && Element.prototype.addEventListener;
    if (origAdd) {
      box.classList.add('is-scroll-pass');
      Element.prototype.addEventListener = function (type, listener, opts) {
        if (type === 'touchstart' || type === 'touchmove' || type === 'wheel') {
          var next = opts && typeof opts === 'object' ? Object.assign({}, opts, { passive: true }) : { capture: Boolean(opts), passive: true };
          return origAdd.call(this, type, listener, next);
        }
        return origAdd.call(this, type, listener, opts);
      };
    }
    try {
      chart = echarts.init(box, dress(JSON.parse(document.getElementById('theme').textContent)));
      chart.setOption(option);
    } finally {
      if (origAdd) Element.prototype.addEventListener = origAdd;
    }
  } catch (error) {
    return fail(error.message);
  }
  function wear(theme) {
    var worn = dress(theme);
    if (worn) chart.setTheme(worn);
  }
  var resizing = false;
  window.addEventListener('resize', function () {
    if (resizing) return;
    resizing = true;
    requestAnimationFrame(function () {
      resizing = false;
      chart.resize();
    });
  });
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== window.parent || !data || data.type !== '${WIDGET_THEME_UPDATE}' || !data.theme) return;
    wear(data.theme);
  });
})();`;

const WIDGET_HEAD =
  withBlockedNetwork('') +
  `<script>${NO_PEERS_SCRIPT}</script>` +
  `<style>html,body{overscroll-behavior:auto}</style><style data-freedog-widget-theme>`;
const uiHead = (held: number) =>
  `</style><script>${THEME_SCRIPT}</script><script>${heightScript(held)}</script>${HTML_THEME_PRELUDE}`;
const UI_HEAD = uiHead(0);

/** A `freedog-ui` page: the author's document or fragment over the app's look, with no outside network. `held`: the height
 *  it was held at when it last ran here (0: none). */
export function interactiveUiDocument(source: string, theme: WidgetTheme, held = 0): string {
  const page = /^\s*<!doctype/i.test(source) ? source : `<!doctype html>${source}`;
  return withHeadMarkup(page, WIDGET_HEAD + theme.css + (held === 0 ? UI_HEAD : uiHead(held)));
}

/** JSON as the text of a data script block: no `<` that could end it. */
const jsonBlock = (json: string): string => json.replace(/</g, '\\u003c');

const CHART_STYLE =
  `</style><style>html,body{margin:0;height:100%}body{background:var(--mx-bg-base);color:var(--mx-text);` +
  `font:13px system-ui,sans-serif}#chart{box-sizing:border-box;width:100%;height:100%;padding:8px}` +
  `#chart.is-scroll-pass,#chart.is-scroll-pass>div,#chart.is-scroll-pass canvas{touch-action:pan-y!important}` +
  `#error{margin:12px;color:var(--mx-text-muted);white-space:pre-wrap}</style>`;
const CHART_BODY = `</head><body><div id="error" role="alert" hidden></div><div id="chart"></div>`;
const CHART_BOOT = THEME_SCRIPT + CHART_SCRIPT;

/** A `freedog-chart` page. `echarts`: the library's own source. */
export function interactiveChartDocument(option: string, theme: WidgetTheme, echarts: string): string {
  const shared = isBundledEcharts(echarts);
  if (shared) registerWidgetChartScript(echarts, CHART_BOOT);
  const head = shared ? WIDGET_CHART_HEAD : '<!doctype html><html><head><meta charset="utf-8">';
  const library = shared ? '' : `<script>${echarts.replace(/<\/(script)/gi, '<\\/$1')}</script>`;
  const script = shared ? WIDGET_CHART_SCRIPT : `<script>${CHART_BOOT}</script>`;
  const { scheme, background, text, muted, border, accent, plain } = theme;
  const look = JSON.stringify({ scheme, background, text, muted, border, accent, plain });
  return (
    head +
    WIDGET_HEAD +
    theme.css +
    CHART_STYLE +
    library +
    CHART_BODY +
    `<script type="application/json" id="option">${jsonBlock(option)}</script>` +
    `<script type="application/json" id="theme">${jsonBlock(look)}</script>${script}</body></html>`
  );
}
