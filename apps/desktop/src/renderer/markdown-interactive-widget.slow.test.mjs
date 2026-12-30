// The widgets of a reply in a real Chrome, their pages served by the relay's own strict preview frame.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sendPreviewFrame } from '../../../relay/lib/relay-preview-frame.mjs';
import { appStyles } from './test-support/app-styles.mjs';
import { build } from './test-support/cached-build.mjs';
import { freshPage } from './test-support/shared-chrome.mjs';

const require = createRequire(import.meta.url);
const HARNESS = `
  import { createRoot } from 'react-dom/client';
  import { flushSync } from 'react-dom';
  import { initUiLanguage, setUiLanguagePreference } from './i18n';
  import { parseMarkdownToHast } from './markdown-ast';
  import MarkdownAstBody from './MarkdownAstBody';
  import { MarkdownInteractiveWidgetContext } from './markdown-interactive-widget-state';
  import { CopyControl } from './transcript-primitives';
  let root = null;
  window.show = async (text, language = 'en') => {
    setUiLanguagePreference(language);
    await initUiLanguage();
    root?.unmount();
    root = createRoot(document.getElementById('body'));
    const scope = { enabled: true, streaming: false, sessionId: 's', itemId: 'i' };
    flushSync(() =>
      root.render(
        <MarkdownInteractiveWidgetContext.Provider value={scope}>
          <MarkdownAstBody root={parseMarkdownToHast(text)} copyControl={CopyControl} />
        </MarkdownInteractiveWidgetContext.Provider>
      )
    );
  };
`;
/** Chrome opens no page on some ports up to this one, and the system may hand them out. */
const LAST_REFUSED_PORT = 10080;
const PAGE = `<!doctype html><html data-mixdog-theme="dark" style="color-scheme:dark">
  <head><link rel="stylesheet" href="/app.css"></head>
  <body style="overflow:auto"><div class="transcript" style="display:block;height:800px;overflow-y:auto">
    <article class="message assistant settled"><div class="message-body"><div class="markdown" id="body"></div></div></article>
  </div><script type="module" src="/stdin.js"></script></body></html>`;

let built;
function harness() {
  built ??= build({
    stdin: { resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'tsx', contents: HARNESS },
    outdir: 'interactive-widget',
    bundle: true,
    splitting: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: Object.fromEntries(
      ['woff', 'woff2', 'ttf', 'svg', 'png', 'webp', 'jpg', 'gif', 'mp4', 'webm'].map((name) => [`.${name}`, 'dataurl'])
    ),
    plugins: [
      {
        name: 'widget-imports',
        setup(builder) {
          builder.onResolve({ filter: /^echarts\/.*\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw' }));
          builder.onLoad({ filter: /.*/, namespace: 'raw' }, (args) => ({
            contents: `export default await (await fetch('/raw/${args.path.replace('?raw', '')}')).text();`,
          }));
          builder.onResolve({ filter: /^(virtual:|monaco-editor|mermaid|unpdf|@xterm)/ }, (args) => ({
            path: args.path,
            external: true,
          }));
        },
      },
    ],
  });
  return built;
}

async function openReply(t, { width = 700, scale = 1, phone = false } = {}) {
  const { outputFiles } = await harness();
  const files = new Map(outputFiles.map((file) => [`/${file.path.replaceAll('\\', '/').split('/').pop()}`, file]));
  const css = [...outputFiles.filter((file) => file.path.endsWith('stdin.css')).map((file) => file.text), await appStyles()];
  const server = createServer((request, response) => {
    const path = request.url.split('?')[0];
    if (path === '/preview-frame') return sendPreviewFrame(request, response);
    const send = (type, body) => response.setHeader('content-type', type).end(body);
    if (path === '/app.css') return send('text/css', css.join('\n'));
    if (path.startsWith('/raw/')) return send('text/plain', readFileSync(require.resolve(path.slice(5))));
    return files.has(path) ? send('text/javascript', files.get(path).contents) : send('text/html', PAGE);
  });
  for (;;) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    if (server.address().port > LAST_REFUSED_PORT) break;
    await new Promise((resolve) => server.close(resolve));
  }
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const page = await freshPage(t);
  await page.setViewport({ width, height: 800 });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.show);
  await page.evaluate(
    (scale, phone) => {
      document.documentElement.style.setProperty('--mx-chat-scale', scale);
      if (phone) document.documentElement.setAttribute('data-mixdog-mobile-tabs', '');
    },
    scale,
    phone
  );
  const show = (language, code, locale) =>
    page.evaluate((text, locale) => window.show(text, locale), `\`\`\`${language}\n${code}\n\`\`\``, locale);
  const shown = () => page.waitForSelector('.freedog-widget-stage[data-shown]');
  const frame = () => page.frames().find((one) => one.parentFrame());
  return { page, show, shown, frame };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The heights the stage takes over `ms`, each once as it changes. */
const heightsOver = (page, ms) =>
  page.evaluate(async (ms) => {
    const seen = [];
    const until = performance.now() + ms;
    while (performance.now() < until) {
      const height = document.querySelector('.freedog-widget-stage')?.style.height;
      if (height && seen.at(-1) !== height) seen.push(height);
      await new Promise(requestAnimationFrame);
    }
    return seen;
  }, ms);

const SWINGS = {
  'a height query': '<style>div{height:400px}@media (min-height:300px){div{height:200px}}</style><div></div>',
  'a height query with a transition':
    '<style>div{height:400px;transition:height .2s}@media (min-height:300px){div{height:200px}}</style><div></div>',
  'a script answering late':
    '<div id="a" style="height:200px"></div><script>onresize=()=>setTimeout(()=>{a.style.height=innerHeight>=300?"200px":"400px"},80)</script>',
};
for (const [name, source] of Object.entries(SWINGS)) {
  test(`${name}: the widget comes to rest, and back in the reply it starts there`, async (t) => {
    const { page, show, shown } = await openReply(t);
    await show('freedog-ui', source);
    await shown();
    await pause(3000);
    const rest = await heightsOver(page, 1000);
    assert.equal(rest.length, 1, String(rest));
    await show('freedog-ui', source);
    await shown();
    assert.deepEqual(await heightsOver(page, 1000), rest);
  });
}

test('the reader folds and unfolds a widget as often as they like', async (t) => {
  const { page, show, shown, frame } = await openReply(t);
  await show(
    'freedog-ui',
    '<style>body{margin:0;padding:0}</style><button style="display:block;height:40px" onclick="a.hidden=!a.hidden">fold</button><div id="a" style="height:260px"></div>'
  );
  await shown();
  const height = () => page.$eval('.freedog-widget-stage', (stage) => stage.style.height);
  await pause(300);
  assert.equal(await height(), '300px');
  const button = await frame().$('button');
  for (const expected of ['120px', '300px', '120px', '300px', '120px', '300px']) {
    await button.click();
    await pause(150);
    assert.equal(await height(), expected);
  }
});

test('a chart keeps the look of the app through its code and out of the layout', async (t) => {
  const { page, show, shown, frame } = await openReply(t);
  const theme = (accent) =>
    page.evaluate(async (accent) => {
      document.documentElement.style.setProperty('--mx-accent', accent);
      for (let round = 0; round < 6; round += 1) await new Promise(requestAnimationFrame);
    }, accent);
  const colour = () =>
    frame().evaluate(() => echarts.getInstanceByDom(document.getElementById('chart')).getModel().get('color')[0]);
  await theme('#112233');
  await show('freedog-chart', '{"xAxis":{"data":["a"]},"yAxis":{},"series":[{"type":"bar","data":[1]}]}');
  await shown();
  assert.equal(await colour(), 'rgba(17,34,51,1)');
  await theme('color-mix(in srgb, #ff0000 50%, #0000ff)');
  assert.equal(await colour(), 'rgba(128,0,128,1)');

  await page.click('[data-widget-view]');
  assert.equal(await page.$('iframe'), null);
  await theme('#445566');
  await page.click('[data-widget-view]');
  await shown();
  assert.equal(await colour(), 'rgba(68,85,102,1)');

  // The running page leaves the layout and comes back.
  const display = (value) =>
    page.evaluate((value) => {
      document.querySelector('.freedog-widget-stage').style.display = value;
    }, value);
  await display('none');
  await theme('#778899');
  await display('');
  await pause(200);
  assert.equal(await colour(), 'rgba(119,136,153,1)');
  // A Chromium that resolves no style out of the layout.
  await frame().evaluate(() => {
    const real = window.getComputedStyle;
    window.getComputedStyle = () => ({ color: '' });
    window.back = () => {
      window.getComputedStyle = real;
    };
  });
  await theme('#8899aa');
  await pause(100);
  assert.equal(await colour(), 'rgba(119,136,153,1)', 'no look is made of colors that are not there');
  await frame().evaluate(() => window.back());
  await pause(100);
  assert.equal(await colour(), 'rgba(136,153,170,1)');
});

test('no widget page reaches a peer connection, its own frames included', async (t) => {
  const { page, show, shown, frame } = await openReply(t);
  assert.equal(await page.evaluate(() => typeof RTCPeerConnection), 'function', 'this Chrome has them');
  await show(
    'freedog-ui',
    `<p id="out">-</p><script>
      const kinds = ['RTCPeerConnection', 'webkitRTCPeerConnection'];
      const found = [];
      const look = (name, view) => { try { for (const kind of kinds) if (view[kind]) found.push(name); } catch (error) {} };
      look('page', window);
      for (const kind of kinds) { try { delete window[kind]; } catch (error) {} }
      look('deleted', window);
      const say = '<script>parent.postMessage({ peer: typeof RTCPeerConnection }, "*")<\\/script>';
      addEventListener('message', ({ data }) => { if (data && data.peer) found.push('child ' + data.peer); });
      for (const [name, source] of [['blank', {}], ['srcdoc', { srcdoc: say }], ['data', { src: 'data:text/html,' + encodeURIComponent(say) }],
        ['blob', { src: URL.createObjectURL(new Blob([say], { type: 'text/html' })) }], ['script', { src: 'javascript:' + JSON.stringify(say) }]]) {
        const child = Object.assign(document.createElement('iframe'), source);
        document.body.append(child);
        look(name, child.contentWindow);
        setTimeout(() => look(name, child.contentWindow), 400);
      }
      // Pre-compute escaped payload and attribute name dynamically so bootstrap sanitization
      // and later RegExp tampering cannot alter the intended runtime inputs.
      const sayAttr = say.replace(/"/g, '&quot;');
      const srmAttr = 'shadow' + 'rootmode';
      // Ordinary JS identifier named shadowrootmode must not be corrupted by the bootstrap.
      const shadowrootmode = 1;
      if (shadowrootmode !== 1) found.push('js-identifier-corrupted');

      // Deeply nested template must not stack-overflow the live observer before stripping a later iframe.
      try {
        let outer = document.createElement('template');
        let cur = outer;
        for (let d = 0; d < 20000; d += 1) {
          const next = document.createElement('template');
          cur.content.append(next);
          cur = next;
        }
        document.body.prepend(outer);
        const tail = document.createElement('div');
        tail.innerHTML = '<iframe srcdoc="' + sayAttr + '"></iframe>';
        document.body.append(tail);
      } catch (e) {}

      // Tampered observer getters, Object.prototype pollution, Array/RegExp/String tampering,
      // declarative shadow DOM, mXSS, function-valued attachShadow, and split document.write.
      try { Object.defineProperty(MutationRecord.prototype, 'addedNodes', { get: () => [] }); } catch (e) {}
      try { Object.defineProperty(Array.prototype, 1, { set() {}, get() { return undefined; }, configurable: true }); } catch (e) {}
      try { Object.prototype.attributes = false; Object.prototype.attributeOldValue = true; } catch (e) {}
      try {
        const pollutedHost = document.createElement('div');
        const psr = pollutedHost.attachShadow({ mode: 'open' });
        psr.innerHTML = '<iframe srcdoc="' + sayAttr + '"></iframe>';
        document.body.append(pollutedHost);
      } catch (e) { found.push('polluted-err:' + e.name); }
      try { delete Object.prototype.attributes; delete Object.prototype.attributeOldValue; } catch (e) {}
      try { RegExp.prototype.exec = () => null; } catch (e) {}
      try { window.String = () => 'safe'; } catch (e) {}
      try {
        const attrFrame = document.createElement('iframe');
        attrFrame.setAttribute('srcdoc', say);
        document.body.append(attrFrame);
      } catch (e) { found.push('attr-err:' + e.name); }
      try {
        const host = document.createElement('div');
        if (typeof host.setHTMLUnsafe === 'function') {
          host.setHTMLUnsafe('<div><template ' + srmAttr + '="open"><iframe srcdoc="' + sayAttr + '"></iframe></template></div>');
          document.body.append(host);
          const mxss = document.createElement('div');
          mxss.setHTMLUnsafe('<form><math><mtext></form><form><mglyph><style></math><div><template ' + srmAttr + '="open"><iframe srcdoc="' + sayAttr + '"></iframe></template></div>');
          document.body.append(mxss);
          const mxssEnt = document.createElement('div');
          const entOpen = '&#' + '111;pen';
          mxssEnt.setHTMLUnsafe('<form><math><mtext></form><form><mglyph><style></math><div><template ' + srmAttr + '="' + entOpen + '"><iframe srcdoc="' + sayAttr + '"></iframe></template></div>');
          document.body.append(mxssEnt);
        }
      } catch (e) { found.push('unsafe-err:' + e.name); }
      try {
        const fnOpts = function () {};
        fnOpts.mode = 'open';
        fnOpts.clonable = true;
        const protoHost = document.createElement('div');
        protoHost.attachShadow(fnOpts);
        document.body.append(protoHost);
        const cloned = protoHost.cloneNode(true);
        if (cloned.shadowRoot !== null) found.push('clonable-shadow');
        document.body.append(cloned);
      } catch (e) { found.push('clone-err:' + e.name); }
      try {
        document.open();
        document.write('<div><tem');
        document.write('plate ' + srmAttr + '="open"><ifr');
        document.write('ame srcdoc="' + sayAttr + '"></iframe></template></div>');
        document.close();
      } catch (e) {}
      setTimeout(() => { out.textContent = JSON.stringify(found); }, 800);
    </script>`
  );
  await shown();
  await pause(1200);
  assert.equal(await frame().$eval('#out', (out) => out.textContent), '[]');
});

test('uniform height steps grow and shrink accurately, and absolute/fixed layouts stay visible', async (t) => {
  const { page, show, shown, frame } = await openReply(t);
  const stageHeight = () => page.$eval('.freedog-widget-stage', (el) => el.getBoundingClientRect().height);

  // 1. Uniform 40px step additions and removals on an intrinsic-height body.
  await show(
    'freedog-ui',
    `<style>html,body{margin:0;padding:0}.row{height:40px}</style>
     <div id="list">${'<div class="row">r</div>'.repeat(5)}</div>
     <script>
       window.__add = () => { const d = document.createElement('div'); d.className = 'row'; d.textContent = 'r'; list.appendChild(d); };
       window.__del = () => { if (list.lastElementChild) list.lastElementChild.remove(); };
     </script>`
  );
  await shown();
  await pause(120);
  assert.equal(await stageHeight(), 200);
  for (let step = 1; step <= 5; step += 1) {
    await frame().evaluate(() => window.__add());
    await pause(120);
    assert.equal(await stageHeight(), 200 + step * 40, `uniform grow step ${step}`);
  }
  for (let step = 1; step <= 3; step += 1) {
    await frame().evaluate(() => window.__del());
    await pause(120);
    assert.equal(await stageHeight(), 400 - step * 40, `uniform shrink step ${step}`);
  }

  // 2. 100vh body with an offset absolute panel keeps the panel's full bottom extent.
  await show(
    'freedog-ui',
    '<style>html,body{margin:0;padding:0;height:100vh}.panel{position:absolute;top:200px;left:0;right:0;height:200px;background:#ccc}</style><div class="panel">ok</div>'
  );
  await shown();
  await pause(150);
  assert.ok((await stageHeight()) >= 400, `offset absolute panel stays visible (got ${await stageHeight()})`);

  // 3. Fixed full-frame canvas does not collapse to the 120px minimum.
  await show(
    'freedog-ui',
    '<style>html,body{margin:0;padding:0}.canvas{position:fixed;inset:0;background:#ddd}</style><div class="canvas">full</div>'
  );
  await shown();
  await pause(150);
  assert.equal(await stageHeight(), 320, 'fixed container keeps default start height');

  // 4. A collapsed direct child that later becomes absolute with 400px height expands the stage.
  await show(
    'freedog-ui',
    `<style>html,body{margin:0;padding:0}.base{height:200px}.panel{height:0}.panel.open{position:absolute;top:0;left:0;right:0;height:400px}</style>
     <div class="base">base</div><div id="p" class="panel"></div>
     <script>window.__open = () => document.getElementById('p').classList.add('open');</script>`
  );
  await shown();
  await pause(120);
  assert.equal(await stageHeight(), 200);
  await frame().evaluate(() => window.__open());
  await pause(150);
  assert.ok((await stageHeight()) >= 400, `toggled absolute panel expands stage (got ${await stageHeight()})`);
});

test('transcript scrolls over live chart and UI widgets on wheel and touch while controls work immediately', async (t) => {
  // 1. Desktop mouse wheel over live chart and UI widget scrolls the outer transcript.
  {
    const { page, show, shown, frame } = await openReply(t);
    await page.evaluate(() => {
      const tr = document.querySelector('.transcript');
      tr.style.height = '420px';
      tr.style.overflowY = 'auto';
      const pad = document.createElement('div');
      pad.style.height = '900px';
      tr.appendChild(pad);
    });
    for (const [kind, source] of [
      ['freedog-chart', '{"xAxis":{"data":["A","B","C"]},"yAxis":{},"series":[{"type":"bar","data":[10,20,15]}]}'],
      ['freedog-ui', '<button id="btn" style="padding:12px" onclick="this.textContent=\'clicked\'">tap</button><div style="height:220px"></div>'],
    ]) {
      await show(kind, source);
      await shown();
      await pause(150);
      await page.evaluate(() => { document.querySelector('.transcript').scrollTop = 0; });
      const box = await page.$eval('.freedog-widget-frame', (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await page.mouse.move(box.x, box.y);
      await page.mouse.wheel({ deltaY: 220 });
      await pause(180);
      const scrolled = await page.$eval('.transcript', (el) => el.scrollTop);
      assert.ok(scrolled > 40, `desktop wheel over ${kind} scrolls transcript (got scrollTop=${scrolled})`);
      if (kind === 'freedog-ui') {
        await page.evaluate(() => { document.querySelector('.transcript').scrollTop = 0; });
        await (await frame().$('#btn')).click();
        assert.equal(await frame().$eval('#btn', (el) => el.textContent), 'clicked', 'UI button works immediately without shield');
      }
    }
  }

  // 2. Mobile touch vertical drag over live chart and UI widget scrolls the outer transcript.
  {
    const { page, show, shown } = await openReply(t, { width: 390, phone: true });
    await page.setViewport({ width: 390, height: 700, hasTouch: true, isMobile: true });
    await page.evaluate(() => {
      const tr = document.querySelector('.transcript');
      tr.style.height = '420px';
      tr.style.overflowY = 'auto';
      const pad = document.createElement('div');
      pad.style.height = '900px';
      tr.appendChild(pad);
    });
    const cdp = await page.createCDPSession();
    for (const [kind, source] of [
      ['freedog-chart', '{"xAxis":{"data":["A","B","C"]},"yAxis":{},"series":[{"type":"bar","data":[10,20,15]}]}'],
      ['freedog-ui', '<input id="sl" type="range" min="0" max="100" value="50" style="width:100%" /><div style="height:220px"></div>'],
    ]) {
      await show(kind, source);
      await shown();
      await pause(150);
      await page.evaluate(() => { document.querySelector('.transcript').scrollTop = 0; });
      const box = await page.$eval('.freedog-widget-frame', (el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: box.x, y: box.y + 80, id: 1 }],
      });
      for (let step = 1; step <= 8; step += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: box.x, y: box.y + 80 - step * 20, id: 1 }],
        });
        await pause(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await pause(200);
      const scrolled = await page.$eval('.transcript', (el) => el.scrollTop);
      assert.ok(scrolled > 40, `mobile touch drag over ${kind} scrolls transcript (got scrollTop=${scrolled})`);
    }
  }
});

test('every control of a widget stays in its header in a phone column, in the long languages at every text size', async (t) => {
  for (const [width, scale] of [
    [390, 1],
    [360, 1],
    [360, 1.3],
    [320, 1.3],
  ]) {
    const { page, show, shown } = await openReply(t, { width, scale, phone: true });
    for (const locale of ['ru', 'de', 'fr', 'it', 'es', 'pt-BR', 'ko']) {
      await show('freedog-ui', '<title>Quarterly revenue calculator for the whole team</title><p>x</p>', locale);
      await shown();
      const problems = await page.evaluate(() => {
        const head = document.querySelector('.freedog-widget-head');
        const box = head.getBoundingClientRect();
        const items = [...head.querySelectorAll('button, .freedog-widget-title')];
        const found = [];
        if (items.length !== 4) found.push(`${items.length} items`);
        for (const [index, item] of items.entries()) {
          const at = item.getBoundingClientRect();
          const name = item.textContent || item.getAttribute('aria-label');
          if (at.left < box.left || at.right > box.right || at.top < box.top || at.bottom > box.bottom)
            found.push(`${name} leaves the header`);
          if (
            item.tagName === 'BUTTON' &&
            (item.scrollWidth > item.clientWidth || item.scrollHeight > item.clientHeight)
          )
            found.push(`${name} is clipped`);
          if (at.width < 28) found.push(`${name} is ${at.width}px wide`);
          for (const other of items.slice(index + 1)) {
            const to = other.getBoundingClientRect();
            if (at.right > to.left && to.right > at.left && at.bottom > to.top && to.bottom > at.top)
              found.push(`${name} covers another control`);
          }
        }
        return found;
      });
      assert.deepEqual(problems, [], `${locale} at ${width}px, text x${scale}`);
      if (process.env.WIDGET_SHOTS)
        await page.screenshot({
          path: `${process.env.WIDGET_SHOTS}/head-${locale}-${width}-${scale}.png`,
          clip: { x: 0, y: 0, width, height: 180 },
        });
    }
  }
});

test('a ui widget using --mx-bg and status vars stays readable across light and dark themes', async (t) => {
  const { page, show, shown, frame } = await openReply(t);
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-mixdog-theme', 'light');
    document.documentElement.style.colorScheme = 'light';
  });
  const source =
    '<style>' +
    'body{background:var(--mx-bg,#0f1117);color:var(--mx-text,#e8ecf1);margin:0;padding:12px}' +
    '.card{background:var(--mx-card,#171b24);border:1px solid var(--mx-border,#272e3d);padding:8px}' +
    '.ok{background:var(--mx-success-bg,#123d20);color:var(--mx-success,#3ddc6e)}' +
    '.warn{background:var(--mx-warning-bg,#4a3913);color:var(--mx-warning,#ffb52e)}' +
    '.bad{background:var(--mx-danger-bg,#4a1618);color:var(--mx-danger,#ff6e69)}' +
    '</style>' +
    '<div class="card"><span class="ok">PASS</span><span class="warn">WARN</span><span class="bad">FAIL</span></div>';
  await show('freedog-ui', source);
  await shown();
  await pause(150);
  const readColors = () =>
    frame().evaluate(() => ({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyColor: getComputedStyle(document.body).color,
      okBg: getComputedStyle(document.querySelector('.ok')).backgroundColor,
      okColor: getComputedStyle(document.querySelector('.ok')).color,
      warnBg: getComputedStyle(document.querySelector('.warn')).backgroundColor,
      warnColor: getComputedStyle(document.querySelector('.warn')).color,
      badBg: getComputedStyle(document.querySelector('.bad')).backgroundColor,
      badColor: getComputedStyle(document.querySelector('.bad')).color,
    }));
  const light = await readColors();
  assert.equal(light.bodyBg, 'rgb(255, 255, 255)', 'light theme resolves --mx-bg instead of dark fallback');
  assert.equal(light.bodyColor, 'rgb(34, 34, 34)');
  assert.equal(light.okBg, 'rgb(225, 247, 231)');
  assert.equal(light.okColor, 'rgb(7, 117, 40)');
  assert.equal(light.warnBg, 'rgb(255, 243, 217)');
  assert.equal(light.warnColor, 'rgb(163, 82, 0)');
  assert.equal(light.badBg, 'rgb(253, 234, 234)');
  assert.equal(light.badColor, 'rgb(200, 32, 31)');

  await page.evaluate(async () => {
    document.documentElement.setAttribute('data-mixdog-theme', 'dark');
    document.documentElement.style.colorScheme = 'dark';
    for (let round = 0; round < 6; round += 1) await new Promise(requestAnimationFrame);
  });
  await pause(150);
  const dark = await readColors();
  assert.equal(dark.bodyBg, 'rgb(34, 34, 37)');
  assert.equal(dark.bodyColor, 'rgb(233, 233, 233)');
  assert.equal(dark.okBg, 'rgb(18, 61, 32)');
  assert.equal(dark.okColor, 'rgb(61, 220, 110)');
  assert.equal(dark.warnBg, 'rgb(74, 57, 19)');
  assert.equal(dark.warnColor, 'rgb(255, 181, 46)');
  assert.equal(dark.badBg, 'rgb(74, 22, 24)');
  assert.equal(dark.badColor, 'rgb(255, 110, 105)');
});
