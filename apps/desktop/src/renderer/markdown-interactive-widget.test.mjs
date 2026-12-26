import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

import { parseMarkdownToHast } from './markdown-ast';
import MarkdownAstBody from './MarkdownAstBody';
import {
  interactiveChartDocument,
  interactiveUiDocument,
  subscribeWidgetTheme,
  widgetTheme,
  widgetThemeFromDocument,
} from './markdown-interactive-widget-page';
import {
  beginWidgetMount,
  clampWidgetHeight,
  claimLiveWidget,
  interactiveWidgetKind,
  interactiveWidgetTitle,
  isInteractiveWidgetLanguage,
  MarkdownInteractiveWidgetContext,
  MAX_LIVE_WIDGETS,
  nextWidgetHeight,
  noteSessionWidthBucket,
  parseWidgetChart,
  releaseLiveWidget,
  rememberedWidgetHeight,
  rememberWidgetHeight,
  resetInteractiveWidgetMemory,
  widgetContentHash,
  widgetKey,
  widgetMountInterrupted,
} from './markdown-interactive-widget-state';
import { containsFencedCodeMarkdown, MarkdownSourceFallback } from './MarkdownSourceFallback';
import { preloadSyncMarkdownParser } from './markdown-worker-client';
import { pageStart, sandboxedPageDocument } from './sandboxed-page-preview';
import { SurfaceActiveContext } from './surface-activity';
import { installTestDom } from './test-support/test-dom.mjs';
import { TranscriptRow } from './transcript-row';
import { HTML_THEME_PRELUDE } from '../shared/visualize-inline-page';
import { BLOCKED_NETWORK_CSP } from '../shared/visualize-network-policy';

const h = React.createElement;
const Copy = ({ value }) =>
  h('button', { type: 'button', 'data-copy': typeof value === 'string' ? value : value.text() });
const fence = (language, code) => `\`\`\`${language}\n${code}\n\`\`\``;
const UI = '<title>Tip &amp; split</title><button>go</button>';
const CHART = '{"title":{"text":"Sales"},"series":[]}';
const THEME = {
  scheme: 'dark',
  background: '#101010',
  text: '#eeeeee',
  muted: '#999999',
  border: 'rgba(255, 255, 255, 0.1)',
  accent: '#ff7a1a',
};
const scope = (streaming, enabled = true) => ({ enabled, streaming, sessionId: 's', itemId: 'i' });

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 60)));

function mount(t) {
  resetInteractiveWidgetMemory();
  const view = installTestDom(t, {
    expose: ['HTMLElement', 'HTMLIFrameElement', 'Node', 'Event', 'MouseEvent', 'MutationObserver', 'getComputedStyle'],
    rootId: 'root',
  });
  const { document, window, root } = view;
  const show = async (element) => {
    await act(async () => root.render(element));
    await settle();
  };
  const click = async (selector) => {
    await act(async () =>
      document.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    );
    await settle();
  };
  const say = async (data, source = document.querySelector('iframe').contentWindow) => {
    await act(async () => window.dispatchEvent(new window.MessageEvent('message', { data, source })));
  };
  return { ...view, show, click, say, frame: () => document.querySelector('iframe') };
}

/** The two ways a reply draws a fence: from its tree, and as source while its parse is still to land. */
const PATHS = {
  MarkdownCodeBlock: (text, value) =>
    h(
      MarkdownInteractiveWidgetContext.Provider,
      { value },
      h(MarkdownAstBody, { root: parseMarkdownToHast(text), copyControl: Copy })
    ),
  MarkdownSourceFallback: (text, value) =>
    h(MarkdownInteractiveWidgetContext.Provider, { value }, h(MarkdownSourceFallback, { text, copyControl: Copy })),
};

test('only the freedog fences are widgets', () => {
  assert.equal(interactiveWidgetKind('freedog-ui'), 'ui');
  assert.equal(interactiveWidgetKind('freedog-chart'), 'chart');
  for (const language of [
    'html',
    'svg',
    'chart',
    'echarts',
    'widget',
    'json',
    'freedog',
    'freedog-ui2',
    'Freedog-UI',
    '',
  ]) {
    assert.equal(isInteractiveWidgetLanguage(language), false, language);
  }
});

test('a chart is a JSON object; titles come from the widget itself', () => {
  assert.deepEqual(parseWidgetChart('{"series":[]}'), { series: [] });
  for (const source of ['', '{', '[]', 'null', '1', '"x"', '{series:[]}'])
    assert.equal(parseWidgetChart(source), null, source);
  assert.equal(interactiveWidgetTitle(UI, null), 'Tip & split');
  assert.equal(interactiveWidgetTitle('<p>x</p>', null), '');
  assert.equal(interactiveWidgetTitle(CHART, parseWidgetChart(CHART)), 'Sales');
  assert.equal(interactiveWidgetTitle('', { title: { text: 3 } }), '');
  assert.equal(interactiveWidgetTitle('', { title: null }), '');
});

for (const [name, render] of Object.entries(PATHS)) {
  test(`${name}: ordinary fences, and every fence outside an assistant reply, stay code cards`, async (t) => {
    const { document, show, frame } = mount(t);
    for (const streaming of [true, false]) {
      for (const language of ['html', 'svg', 'chart', 'echarts', 'json', 'widget']) {
        await show(render(fence(language, CHART), scope(streaming)));
        assert.ok(document.querySelector('.markdown-code > header'), language);
        assert.equal(document.querySelector('[data-freedog-widget]'), null, language);
      }
      for (const language of ['freedog-ui', 'freedog-chart']) {
        await show(render(fence(language, CHART), scope(streaming, false)));
        assert.equal(document.querySelector('.markdown-code > header').textContent, language);
        assert.equal(document.querySelector('[data-freedog-widget]'), null, language);
      }
    }
    assert.equal(frame(), null);
  });

  test(`${name}: a streaming widget is a placeholder with its source behind a toggle, then runs by itself`, async (t) => {
    const { document, show, click, frame } = mount(t);
    for (const [language, code] of [
      ['freedog-ui', UI],
      ['freedog-chart', '{"series":'],
    ]) {
      await show(render(fence(language, code).slice(0, -4), scope(true)));
      assert.equal(frame(), null);
      const { textContent } = document.getElementById('root');
      assert.match(textContent, /Building interactive UI…/);
      assert.equal(textContent.includes(code), false, 'the raw source never shows by itself');
      await click('[data-widget-peek]');
      assert.equal(document.querySelector('.freedog-widget-code').textContent.trim(), code);
      await click('[data-widget-peek]');
      assert.equal(document.querySelector('.freedog-widget-code').textContent, '');
    }
    await show(render(fence('freedog-ui', UI), scope(false)));
    assert.equal(document.querySelector('.freedog-widget-title').textContent, 'Tip & split');
    assert.ok(frame(), 'no click opens it');
    assert.equal(document.querySelector('[data-copy]').dataset.copy, UI);
  });

  test(`${name}: a chart that is no JSON object ends as its ordinary code card`, async (t) => {
    const { document, show, frame } = mount(t);
    for (const code of ['{"series": [}', '[1, 2]']) {
      await show(render(fence('freedog-chart', code), scope(false)));
      assert.equal(document.querySelector('[data-freedog-widget]'), null);
      assert.equal(document.querySelector('.markdown-code > header').textContent, 'freedog-chart');
      assert.equal(document.querySelector('pre').textContent.trim(), code);
      assert.equal(frame(), null);
    }
  });
}

test('only an assistant row runs widgets', async (t) => {
  await preloadSyncMarkdownParser();
  const { document, show, frame } = mount(t);
  const text = fence('freedog-ui', UI);
  await show(h(TranscriptRow, { item: { id: 'u', kind: 'user', text } }));
  assert.equal(document.querySelector('[data-freedog-widget]'), null);
  assert.ok(document.getElementById('root').textContent.includes('<button>go</button>'));
  await show(h(TranscriptRow, { key: 'a', item: { id: 'a', kind: 'assistant', text } }));
  assert.ok(document.querySelector('[data-freedog-widget="ui"]'));
  assert.ok(frame());
  await show(h(TranscriptRow, { key: 'b', item: { id: 'b', kind: 'assistant', text, streaming: true } }));
  assert.equal(frame(), null);
  assert.match(document.getElementById('root').textContent, /Building interactive UI…/);
});

test('the live frame is an opaque origin that is immediately interactive without a shield', async (t) => {
  const { document, show, click, say, frame } = mount(t);
  await show(PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false)));
  assert.equal(frame().getAttribute('sandbox'), 'allow-scripts allow-forms');
  assert.equal(frame().getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame().hasAttribute('allow'), false);
  assert.equal(frame().hasAttribute('allowfullscreen'), false);
  assert.equal(frame().getAttribute('src'), '/preview-frame?net=none');
  assert.equal(frame().hasAttribute('tabindex'), false);
  assert.equal(document.querySelector('[data-widget-shield]'), null);
  assert.equal(document.querySelector('[data-widget-release]'), null);

  const posted = [];
  frame().contentWindow.postMessage = (message) => posted.push(message);
  await say({ type: 'mixdog-preview-ready' });
  assert.ok(posted[0].html.includes(BLOCKED_NETWORK_CSP));
  assert.ok(posted[0].html.includes(UI));

  await click('[data-widget-view]');
  assert.equal(document.querySelector('.freedog-widget-code').textContent.trim(), UI);
  assert.equal(frame(), null, 'nothing runs behind its code');
  await click('[data-widget-view]');
  assert.equal(document.querySelector('.freedog-widget-code'), null);
  assert.ok(frame());
  await click('[data-widget-collapse]');
  assert.equal(frame(), null);
  assert.equal(document.querySelector('[data-widget-collapse]').getAttribute('aria-label'), 'Unfold');
  await click('[data-widget-collapse]');
  assert.ok(frame());
});

test('a reported height sizes the widget, and a remount starts from it', async (t) => {
  const { document, show, say, frame } = mount(t);
  const widget = () => PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false));
  const height = () => document.querySelector('.freedog-widget-stage').style.height;
  await show(widget());
  assert.equal(height(), '320px');
  await say({ type: 'mixdog-widget-height', height: 233.2 });
  assert.equal(height(), '234px');
  await say({ type: 'mixdog-widget-height', height: 500 }, document.defaultView);
  assert.equal(height(), '234px', 'another window sizes nothing');
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '400', 0, -5, 235]) {
    await say({ type: 'mixdog-widget-height', height: bad });
    assert.equal(height(), '234px', String(bad));
  }
  await say({ type: 'mixdog-widget-height', height: 9000 });
  assert.equal(height(), '560px');
  await show(null);
  await act(async () => {
    // Off screen, the box stands at the remembered height without a frame.
    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    };
  });
  t.after(() => delete globalThis.IntersectionObserver);
  await show(widget());
  assert.equal(frame(), null);
  assert.equal(height(), '560px');
});

test('a hidden surface runs no widget', async (t) => {
  const { document, show, frame } = mount(t);
  const at = (active) =>
    h(SurfaceActiveContext.Provider, { value: active }, PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false)));
  await show(at(false));
  assert.equal(frame(), null);
  assert.equal(document.querySelector('.freedog-widget-stage').style.height, '320px');
  await show(at(true));
  assert.ok(frame());
});

test('a session runs four widgets at once; the oldest makes room and can be asked back', async (t) => {
  const { document, show, click } = mount(t);
  const text = Array.from({ length: MAX_LIVE_WIDGETS + 1 }, (_, index) => fence('freedog-ui', `<p>${index}</p>`)).join(
    '\n\n'
  );
  await show(PATHS.MarkdownCodeBlock(text, scope(false)));
  const live = () =>
    [...document.querySelectorAll('.freedog-widget')].map((card) => Boolean(card.querySelector('iframe')));
  assert.deepEqual(live(), [false, true, true, true, true]);
  assert.equal(document.querySelector('[data-widget-run]').textContent, 'Click to run widget');
  await click('[data-widget-run]');
  assert.deepEqual(live(), [true, false, true, true, true]);
});

test('a widget showing its code holds no live place, scrolled away and back or not', async (t) => {
  const views = [];
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(card) {
      views.push((isIntersecting) => this.callback([{ isIntersecting }]));
      this.card = card;
    }
    disconnect() {}
  };
  t.after(() => delete globalThis.IntersectionObserver);
  const { document, show, click } = mount(t);
  const text = Array.from({ length: MAX_LIVE_WIDGETS + 1 }, (_, index) => fence('freedog-ui', `<p>${index}</p>`)).join(
    '\n\n'
  );
  await show(PATHS.MarkdownCodeBlock(text, scope(false)));
  const see = async (index, near) => {
    await act(async () => views[index](near));
    await settle();
  };
  const live = () =>
    [...document.querySelectorAll('.freedog-widget')].map((card) => Boolean(card.querySelector('iframe')));
  await see(0, true);
  await click('[data-widget-view]');
  for (let index = 1; index <= MAX_LIVE_WIDGETS; index += 1) await see(index, true);
  assert.deepEqual(live(), [false, true, true, true, true]);
  await see(0, false);
  await see(0, true);
  assert.deepEqual(live(), [false, true, true, true, true], 'its way back into view evicts no visible widget');
  await click('[data-widget-view]');
  assert.deepEqual(live(), [true, false, true, true, true], 'Preview runs it again');
});

test('a widget back from its code is drawn in the look the app has now', async (t) => {
  const { document, show, click, say, frame } = mount(t);
  const root = document.documentElement;
  root.style.setProperty('--mx-accent', '#ff7a1a');
  await show(PATHS.MarkdownCodeBlock(fence('freedog-ui', '<p>look</p>'), scope(false)));
  await click('[data-widget-view]');
  root.style.setProperty('--mx-accent', '#123456');
  await settle();
  await click('[data-widget-view]');
  const posted = [];
  frame().contentWindow.postMessage = (message) => posted.push(message);
  await say({ type: 'mixdog-preview-ready' });
  assert.ok(posted[0].html.includes('--mx-accent:#123456'));
  assert.equal(posted[0].html.includes('#ff7a1a'), false);
});

test('without a frame that runs scripts the source shows with a note, and Preview asks again', async (t) => {
  const { document, show, click, frame } = mount(t);
  const real = globalThis.setTimeout;
  // The frame page never answers: its three seconds pass at once.
  globalThis.setTimeout = (callback, delay, ...rest) => real(callback, delay === 3000 ? 0 : delay, ...rest);
  t.after(() => {
    globalThis.setTimeout = real;
  });
  await show(PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false)));
  assert.equal(frame(), null, 'no scriptless page stays');
  assert.match(document.querySelector('.freedog-widget-note').textContent, /could not be loaded/);
  assert.equal(document.querySelector('.freedog-widget-code').textContent.trim(), UI);
  globalThis.setTimeout = real;
  await click('[data-widget-view]');
  assert.ok(frame());
  assert.equal(document.querySelector('.freedog-widget-note'), null);
});

test('heights are clamped, move by two pixels or more, and are kept per widget and width', () => {
  resetInteractiveWidgetMemory();
  assert.deepEqual(
    [10, 300.1, 9000].map((height) => clampWidgetHeight(height, false)),
    [120, 301, 560]
  );
  assert.deepEqual(
    [10, 300, 9000].map((height) => clampWidgetHeight(height, true)),
    [120, 300, 360]
  );
  assert.equal(nextWidgetHeight(300, 301, false), 300);
  assert.equal(nextWidgetHeight(300, 302, false), 302);
  assert.equal(nextWidgetHeight(300, 298, false), 298);
  assert.equal(nextWidgetHeight(300, null, false), 300);
  const key = widgetKey({ sessionId: 's', itemId: 'i' }, 'b/0', widgetContentHash('a'));
  rememberWidgetHeight(key, 20, 240);
  assert.equal(rememberedWidgetHeight(key, 20), 240);
  assert.equal(rememberedWidgetHeight(key, 21), undefined);
  assert.equal(
    rememberedWidgetHeight(widgetKey({ sessionId: 's', itemId: 'i' }, 'b/0', widgetContentHash('b')), 20),
    undefined
  );
  noteSessionWidthBucket('s', 20);
  resetInteractiveWidgetMemory();
});

test('the live cap is per session and evicts the least recently used', () => {
  resetInteractiveWidgetMemory();
  const evicted = [];
  const widget = (name) => ({ evict: () => evicted.push(name) });
  const [a, b, c, d, e, f] = ['a', 'b', 'c', 'd', 'e', 'f'].map(widget);
  for (const one of [a, b, c, d]) claimLiveWidget('s', one);
  claimLiveWidget('other', widget('x'));
  assert.deepEqual(evicted, []);
  claimLiveWidget('s', a);
  claimLiveWidget('s', e);
  assert.deepEqual(evicted, ['b'], 'a was used since');
  releaseLiveWidget('s', c);
  claimLiveWidget('s', f);
  assert.deepEqual(evicted, ['b'], 'a released place is free');
  resetInteractiveWidgetMemory();
});

test('a height read on the desktop is capped once the column is a phone', async (t) => {
  const Real = globalThis.ResizeObserver;
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) {
      resize = (width) => callback([{ contentRect: { width } }]);
    }
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    if (Real) globalThis.ResizeObserver = Real;
    else delete globalThis.ResizeObserver;
  });
  const { document, window, show, say } = mount(t);
  await show(PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false)));
  const height = () => document.querySelector('.freedog-widget-stage').style.height;
  await act(async () => resize(700));
  await say({ type: 'mixdog-widget-height', height: 560 });
  assert.equal(height(), '560px');
  await act(async () => {
    document.documentElement.setAttribute('data-mixdog-mobile-tabs', '');
    window.dispatchEvent(new window.Event('resize'));
  });
  await settle();
  assert.equal(height(), '360px', 'the one read at this width');
  await act(async () => resize(340));
  assert.equal(height(), '360px', 'the last one, where none was read yet');
});

test('a widget whose load took the page down waits to be asked', async (t) => {
  const { document, window, show, click, say, frame } = mount(t);
  const latch = `mixdog.widget-mounting:${widgetContentHash(UI)}`;
  const widget = () => PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false));
  await show(widget());
  assert.equal(window.sessionStorage.getItem(latch), '1', 'loading');
  await say({ type: 'mixdog-widget-height', height: 200 });
  assert.equal(window.sessionStorage.getItem(latch), null, 'it came up');
  await show(null);
  await show(widget());
  await show(null);
  assert.equal(window.sessionStorage.getItem(latch), null, 'leaving is no crash');

  // The page before this one went down with the latch set.
  window.sessionStorage.setItem(latch, '1');
  await show(widget());
  assert.equal(frame(), null);
  assert.equal(document.querySelector('[data-widget-run]').textContent, 'Click to run widget');
  await click('[data-widget-run]');
  assert.ok(frame());
});

test('two mounts of one widget hold its latch together', (t) => {
  mount(t);
  const first = beginWidgetMount('x');
  const second = beginWidgetMount('x');
  assert.equal(widgetMountInterrupted('x'), false, 'this page is still loading it');
  first();
  first();
  assert.equal(window.sessionStorage.getItem('mixdog.widget-mounting:x'), '1');
  second();
  assert.equal(window.sessionStorage.getItem('mixdog.widget-mounting:x'), null);
});

test('a widget page takes the app look over the shared prelude, with no outside network', () => {
  const theme = widgetTheme(THEME);
  assert.match(theme.css, /^:root\{color-scheme:dark;--mx-bg-base:#101010;--mx-surface:[^;]+;--mx-text:#eeeeee;/);
  for (const name of [
    'text-muted',
    'border',
    'accent',
    'bg-layer-1',
    'bg-layer-2',
    'text-soft',
    'border-strong',
    'success',
    'success-bg',
    'warning',
    'warning-bg',
    'danger',
    'danger-bg',
    'bg',
    'canvas',
    'card',
    'bg-surface',
    'panel',
    'fg',
    'primary',
    'error',
    'error-bg',
  ])
    assert.ok(theme.css.includes(`--mx-${name}:`), name);
  assert.equal(theme.css.includes('--mx-accent-bg:'), false, 'solid accent button fill must not masquerade as badge bg');
  assert.equal(theme.css.includes('--mx-muted:'), false, 'ambiguous bg/ink alias omitted');
  assert.ok(theme.css.includes('--mx-bg:var(--mx-bg-base)'));
  assert.ok(theme.css.includes('--mx-card:var(--mx-surface)'));
  assert.ok(theme.css.includes('--mx-success:#3ddc6e'));
  const lightTheme = widgetTheme({ ...THEME, scheme: 'light', background: '#ffffff', text: '#222222' });
  assert.ok(lightTheme.css.includes('--mx-success:#077528'));
  assert.ok(lightTheme.css.includes('--mx-danger-bg:#fdeaea'));
  const sanitized = widgetTheme(
    { ...THEME, accent: 'red;}</style><script>' },
    { success: 'var(--mx-unresolved)', danger: 'green;}</style><script>' }
  );
  assert.equal(/[{}<;]/.test(sanitized.accent), false);
  assert.ok(sanitized.css.includes('--mx-success:#3ddc6e'), 'unresolved var() falls back');
  assert.equal(sanitized.css.includes('<script>'), false);
  for (const source of [
    '<p>fragment</p>',
    '<!doctype html><html><head><title>x</title></head><body><p>page</p></body></html>',
    '<html><body><p>page</p></body></html>',
  ]) {
    const page = interactiveUiDocument(source, theme);
    assert.match(page, /^<!doctype html>/i);
    assert.equal(page.match(/<!doctype/gi).length, 1);
    assert.ok(page.includes(`<style data-freedog-widget-theme>${theme.css}</style>`));
    assert.ok(page.includes(HTML_THEME_PRELUDE));
    assert.ok(page.includes('overscroll-behavior:auto'));
    assert.ok(page.includes('mixdog-widget-height'));
    assert.ok(page.indexOf(BLOCKED_NETWORK_CSP) < page.indexOf('<script'), 'the policy comes before any script');
  }
});

test('widgetThemeFromDocument reads app status tokens and preserves theme aliases', (t) => {
  const { document } = mount(t);
  document.documentElement.style.colorScheme = 'light';
  document.documentElement.style.setProperty('--mx-bg-base', '#ffffff');
  document.documentElement.style.setProperty('--mx-text', '#222222');
  document.documentElement.style.setProperty('--mx-success', '#118833');
  document.documentElement.style.setProperty('--mx-success-bg', '#ddffdd');
  const theme = widgetThemeFromDocument();
  assert.equal(theme.scheme, 'light');
  assert.ok(theme.css.includes('--mx-bg-base:#ffffff'));
  assert.ok(theme.css.includes('--mx-bg:var(--mx-bg-base)'));
  assert.ok(theme.css.includes('--mx-success:#118833'));
  assert.ok(theme.css.includes('--mx-success-bg:#ddffdd'));
});

test('a chart page holds its option and look as data and goes to the frame in one piece', () => {
  const echarts = readFileSync(new URL(import.meta.resolve('echarts/dist/echarts.min.js')), 'utf8');
  const page = interactiveChartDocument('{"title":{"text":"</script><b>"}}', widgetTheme(THEME), echarts);
  assert.ok(page.includes('{"title":{"text":"\\u003c/script>\\u003cb>"}}'));
  assert.ok(page.includes(BLOCKED_NETWORK_CSP));
  assert.equal(page.includes('mixdog-widget-height'), false, 'its height is fixed');
  assert.equal(pageStart(sandboxedPageDocument(page)), 0);
});

test('one observer tells every widget of a new look, once per change', async (t) => {
  const { document } = mount(t);
  let observers = 0;
  const Real = globalThis.MutationObserver;
  globalThis.MutationObserver = class extends Real {
    constructor(callback) {
      super(callback);
      observers += 1;
    }
  };
  const seen = [];
  const stops = ['a', 'b'].map((name) => subscribeWidgetTheme((theme) => seen.push([name, theme.accent])));
  assert.equal(observers, 1);
  document.documentElement.style.setProperty('--mx-accent', '#ff7a1a');
  await settle();
  assert.deepEqual(seen, [
    ['a', '#ff7a1a'],
    ['b', '#ff7a1a'],
  ]);
  document.documentElement.setAttribute('data-anything', '');
  await settle();
  assert.equal(seen.length, 2, 'the same look is no news');
  for (const stop of stops) stop();
  document.documentElement.style.setProperty('--mx-accent', '#000000');
  await settle();
  assert.equal(seen.length, 2);
});

test('the widget sheet loads at startup', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.ok(read('./component-styles.ts').includes("import './desktop/34-interactive-widget.css';"));
  assert.ok(read('./markdown-interactive-widget.tsx').includes("import './desktop/34-interactive-widget.css';"));
});

/** A widget page whose one block is `content.of(view)` tall, in a frame that takes each height it reports. */
async function runningPage({ of, held = 0, view = 320 }) {
  const content = { of };
  const reports = [];
  const frames = [];
  const dom = new JSDOM(
    interactiveUiDocument('<style>body{margin:0;padding:0}</style><div></div>', widgetTheme(THEME), held),
    {
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, {
          innerHeight: view,
          innerWidth: 700,
          requestAnimationFrame: (callback) => frames.push(callback),
          RTCPeerConnection: class {},
          webkitRTCPeerConnection: class {},
        });
        window.Element.prototype.getBoundingClientRect = () => ({
          top: 0,
          bottom: content.of(window.innerHeight),
        });
        const parent = {
          postMessage: (message) => message.type === 'mixdog-widget-height' && reports.push({ ...message }),
        };
        Object.defineProperty(window, 'parent', { value: parent });
      },
    }
  );
  const { window } = dom;
  await new Promise((resolve) => window.addEventListener('load', resolve));
  /** Lets the page and its frame answer each other, `rounds` times at most; the heights reported. */
  const run = (rounds = 40) => {
    const from = reports.length;
    window.dispatchEvent(new window.Event('resize'));
    for (let round = 0; round < rounds && frames.length; round += 1) {
      const known = reports.length;
      for (const callback of frames.splice(0)) callback();
      if (reports.length === known) continue;
      window.innerHeight = Math.min(560, Math.max(120, reports.at(-1).height));
      window.dispatchEvent(new window.Event('resize'));
    }
    assert.equal(frames.length, 0, 'it comes to rest');
    return reports.slice(from).map(({ height }) => height);
  };
  return { window, content, reports, run };
}

test('a layout that answers its height with another one comes to rest at the taller', async (t) => {
  // `@media (min-height: 300px)` halves it.
  const swinging = (view) => (view >= 300 ? 200 : 400);
  await t.test('at once', async () => {
    const page = await runningPage({ of: swinging });
    assert.deepEqual(page.run(), [200, 400, 200, 400]);
    assert.deepEqual([page.window.innerHeight, page.reports.at(-1).held], [400, true]);
    assert.deepEqual(page.run(), []);
  });
  await t.test('answering late, a frame of its own height in between', async () => {
    let seen = 320;
    const page = await runningPage({ of: () => swinging(seen) });
    const heights = [];
    for (let turn = 0; turn < 12; turn += 1) {
      heights.push(...page.run());
      seen = page.window.innerHeight;
    }
    assert.deepEqual(heights, [200, 400, 200, 400]);
  });
  await t.test('back in view it starts at rest', async () => {
    const page = await runningPage({ of: swinging, held: 400, view: 400 });
    assert.deepEqual(page.run(), [400]);
    assert.equal(page.reports.at(-1).held, true);
  });
  await t.test('a taller content still grows it, once', async () => {
    const page = await runningPage({ of: swinging });
    page.run();
    page.content.of = (view) => (view >= 300 ? 200 : 400) + (view === 400 ? 260 : 0);
    assert.deepEqual(page.run(), [460]);
    assert.deepEqual(page.run(), []);
  });
});

test('a held height comes back with its page', async (t) => {
  const { show, say, frame } = mount(t);
  const widget = () => PATHS.MarkdownCodeBlock(fence('freedog-ui', UI), scope(false));
  const heldAt = async () => {
    await show(widget());
    const posted = [];
    frame().contentWindow.postMessage = (message) => posted.push(message);
    await say({ type: 'mixdog-preview-ready' });
    return Number(/var held = (\d+);/.exec(posted[0].html)[1]);
  };
  assert.equal(await heldAt(), 0);
  await say({ type: 'mixdog-widget-height', height: 400, held: true });
  await show(null);
  assert.equal(await heldAt(), 400);
  await say({ type: 'mixdog-widget-height', height: 300, held: false });
  await show(null);
  assert.equal(await heldAt(), 0);
});

test('a widget page has no peer connections, before its own scripts and for good', async () => {
  const { window } = await runningPage({ of: () => 200 });
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    assert.equal(window[name], undefined);
    const { value, writable, configurable } = Object.getOwnPropertyDescriptor(window, name);
    assert.deepEqual({ value, writable, configurable }, { value: undefined, writable: false, configurable: false });
    assert.throws(
      () => window.eval(`'use strict'; window.${name} = function () {}`),
      /TypeError|read only|Cannot assign/
    );
  }
  const theme = widgetTheme(THEME);
  for (const page of [
    interactiveUiDocument('<script>window.own = 1</script>', theme),
    interactiveChartDocument('{}', theme, 'window.own = 1'),
  ]) {
    assert.ok(page.indexOf("'RTCPeerConnection'") > 0);
    assert.ok(page.indexOf("'RTCPeerConnection'") < page.indexOf('window.own'));
  }
});

test('a widget fence in a blockquote is a placeholder while its parse is still to land', async (t) => {
  const { document, show, click, frame } = mount(t);
  const quote = (text, marks = '> ') => text.replace(/^/gm, marks);
  const fallback = PATHS.MarkdownSourceFallback;
  for (const marks of ['> ', '>', '>\t', '>\t ', '> \t', '> > ', '> >\t', '   >  ']) {
    for (const [language, code] of [
      ['freedog-ui', '<p>one</p>\n\n<p>two</p>'],
      ['freedog-chart', '{"series":'],
    ]) {
      const open = quote(fence(language, code).slice(0, -4), marks);
      assert.ok(containsFencedCodeMarkdown(open), open);
      await show(fallback(`Look:\n\n${open}`, scope(true)));
      const root = document.getElementById('root');
      assert.ok(root.querySelector('blockquote > [data-freedog-widget]'), open);
      assert.equal(/<p>|series|freedog-|>/.test(root.textContent), false, root.textContent);
      await click('[data-widget-peek]');
      assert.equal(document.querySelector('.freedog-widget-code').textContent, code);
      await click('[data-widget-peek]');
    }
  }
  const closed = `${quote(`before\n${fence('freedog-ui', UI)}\nafter`)}\n\nnext\n\n${fence('js', 'let a')}`;
  await show(fallback(closed, scope(false)));
  assert.ok(frame());
  assert.equal(document.querySelector('[data-copy]').dataset.copy, UI);
  assert.match(document.getElementById('root').textContent, /before.*after.*next.*let a/s);
  // The end of the quote ends the fence.
  await show(fallback(`${quote(`\`\`\`freedog-ui\n${UI}`)}\n\nnext`, scope(true)));
  assert.match(document.getElementById('root').textContent, /Building interactive UI….*next/s);

  for (const [text, value] of [
    [quote(fence('js', 'let a')), scope(true)],
    [quote(fence('html', UI)), scope(true)],
    [quote(`\`\`\`${fence('freedog-ui', UI)}`.replace('```freedog', '`md\n```freedog')), scope(true)],
    [quote(fence('freedog-ui', UI)), scope(true, false)],
  ]) {
    await show(fallback(text, value));
    assert.equal(document.querySelector('[data-freedog-widget]'), null, text);
  }
});
