// The sandboxed page frame never adds in-frame history entries: on a phone
// such an entry takes the Back press meant for the app's panel.
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { installTestDom } from './test-support/test-dom.mjs';

installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://relay.test/' },
  expose: ['window'],
});

const { resolvePreviewFrameUrl } = await import('./sandboxed-page-preview.ts');

const { loadSandboxedPage } = await import('./sandboxed-page-preview.ts');

function fakeFrame() {
  const replaced = [];
  const srcs = [];
  const listeners = new Set();
  return {
    replaced,
    srcs,
    style: { visibility: '' },
    addEventListener: (type, listener) => type === 'load' && listeners.add(listener),
    removeEventListener: (type, listener) => type === 'load' && listeners.delete(listener),
    fireLoad: () => {
      for (const listener of [...listeners]) listener();
    },
    contentWindow: { location: { replace: (url) => replaced.push(url) }, postMessage() {} },
    set src(value) {
      srcs.push(value);
    },
    removeAttribute() {},
  };
}

/** The page in `contentWindow` says `type`. */
const say = (contentWindow, type) =>
  window.dispatchEvent(new window.MessageEvent('message', { data: { type }, source: contentWindow }));
const turn = () => new Promise((resolve) => setTimeout(resolve));

test('resolvePreviewFrameUrl selects the strict relay path only in non-Electron renderers', (t) => {
  assert.equal(resolvePreviewFrameUrl(), '/preview-frame');
  assert.equal(resolvePreviewFrameUrl({ strictNetwork: true }), '/preview-frame?net=none');
  const remoteWindow = window;
  const desktopUrl = 'mixdog-media://preview-frame/index.html';
  t.after(() => {
    globalThis.window = remoteWindow;
  });
  globalThis.window = { location: { protocol: 'file:' } };
  assert.equal(resolvePreviewFrameUrl(), desktopUrl);
  for (const bridge of ['mixdogDesktopHost', 'mixdogDesktop']) {
    globalThis.window = { location: { protocol: 'http:', href: 'http://localhost:5173/' }, [bridge]: {} };
    assert.equal(resolvePreviewFrameUrl({ strictNetwork: true }), desktopUrl, bridge);
  }
  globalThis.window.mixdogRemoteServer = 'connected';
  assert.equal(resolvePreviewFrameUrl({ strictNetwork: true }), '/preview-frame?net=none');
});

test('widget preview uses its configured URL and forwards only its own unrecognized object messages', (t) => {
  const frame = fakeFrame();
  const messages = [];
  const options = {
    frameUrl: '/preview-frame?net=none',
    allowLinks: false,
    onMessage: (...args) => messages.push(args),
  };
  const activation = Object.getOwnPropertyDescriptor(window.navigator, 'userActivation');
  Object.defineProperty(window.navigator, 'userActivation', { configurable: true, value: { isActive: true } });
  const opened = t.mock.method(window, 'open', () => {});
  t.after(() => {
    if (activation) Object.defineProperty(window.navigator, 'userActivation', activation);
    else delete window.navigator.userActivation;
  });
  const load = () => loadSandboxedPage(frame, '<p>a</p>', undefined, undefined, undefined, undefined, options);
  const unload = load();
  t.after(unload);
  assert.deepEqual(frame.srcs, ['/preview-frame?net=none']);
  const send = (data, source = frame.contentWindow) =>
    window.dispatchEvent(new window.MessageEvent('message', { data, source }));
  const custom = { type: 'widget-event', value: 1 };
  send(custom, {});
  send('widget-event');
  send([]);
  send(new Map());
  send({ type: 'mixdog-preview-ready' });
  send({ type: 'mixdog-preview-ready' });
  send({ type: 'mixdog-preview-link', href: 'https://outside.test/' });
  send(custom);
  assert.deepEqual(messages, [[custom, frame]]);
  assert.equal(opened.mock.callCount(), 0);
  unload();
  send(custom);
  assert.equal(messages.length, 1);
  load()();
  assert.deepEqual(frame.replaced, ['https://relay.test/preview-frame?net=none']);
});

test('onShown waits for the page’s paint report; only a scriptless srcdoc fallback is shown by its load', () => {
  const frame = fakeFrame();
  let shown = 0;
  const unload = loadSandboxedPage(frame, '<p>a</p>', () => (shown += 1));
  const fromFrame = (type) => say(frame.contentWindow, type);
  fromFrame('mixdog-preview-ready');
  frame.fireLoad(); // /preview-frame itself
  frame.fireLoad(); // the document written into it
  assert.equal(frame.style.visibility, '', 'the load unhides the frame');
  assert.equal(shown, 0, 'a load is not a paint');
  fromFrame('mixdog-preview-painted');
  fromFrame('mixdog-preview-painted');
  assert.equal(shown, 1);
  unload();

  // No relay frame answered: the srcdoc fallback runs no script, so its load is the paint.
  mock.timers.enable({ apis: ['setTimeout'] });
  const fallback = fakeFrame();
  let fallbackShown = 0;
  const unloadFallback = loadSandboxedPage(fallback, '<p>b</p>', () => (fallbackShown += 1));
  fallback.fireLoad(); // /preview-frame, which never says it is ready
  mock.timers.tick(3100);
  mock.timers.reset();
  assert.equal(fallbackShown, 0);
  fallback.fireLoad(); // the srcdoc document
  assert.equal(fallbackShown, 1);
  unloadFallback();

  // Cleaned up first: never reported.
  const early = fakeFrame();
  let earlyShown = 0;
  loadSandboxedPage(early, '<p>c</p>', () => (earlyShown += 1))();
  assert.equal(earlyShown, 0);
});

/** A frame that keeps what it is posted, and answers for the page in it. */
function talkingFrame() {
  const frame = fakeFrame();
  const sent = [];
  frame.contentWindow.postMessage = (message) => sent.push(message);
  const fromFrame = async (type) => {
    say(frame.contentWindow, type);
    await turn();
  };
  const parts = () => sent.filter(({ type }) => type === 'mixdog-preview-part');
  return { frame, sent, fromFrame, parts };
}

test('a page written again whose frame does not answer ends in the scriptless page, never hidden', async () => {
  const start = '<html><body><p>one</p><p>';
  const moved = '<html><body>moved<p>one</p></body></html>';
  for (const [whole, shows] of [
    [undefined, /moved/],
    [async () => '<p>whole</p>', /whole/],
  ]) {
    const { frame, fromFrame } = talkingFrame();
    let shown = 0;
    let fellBack = 0;
    let asked = 0;
    const rest = async () => {
      asked += 1;
      return moved;
    };
    const unload = loadSandboxedPage(
      frame,
      start,
      () => (shown += 1),
      whole,
      rest,
      () => (fellBack += 1)
    );
    mock.timers.enable({ apis: ['setTimeout'] });
    say(frame.contentWindow, 'mixdog-preview-ready');
    say(frame.contentWindow, 'mixdog-preview-started');
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    assert.equal(frame.style.visibility, 'hidden');
    assert.equal(frame.replaced.length, 1);
    frame.fireLoad(); // the error page in place of /preview-frame
    mock.timers.tick(3100);
    mock.timers.reset();
    await turn();
    assert.match(frame.srcdoc, shows);
    frame.fireLoad();
    assert.deepEqual([frame.style.visibility, shown, fellBack, asked], ['', 1, 1, 1]);
    await fromFrame('mixdog-preview-ready');
    unload();
  }
});

test('onFallback fires once when /preview-frame times out, and never when ready arrives or cleanup runs first', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const timedOut = fakeFrame();
    let fallbackCount = 0;
    const unloadTimedOut = loadSandboxedPage(
      timedOut,
      '<p>timeout</p>',
      undefined,
      undefined,
      undefined,
      () => (fallbackCount += 1)
    );
    mock.timers.tick(3100);
    assert.equal(fallbackCount, 1);
    unloadTimedOut();

    const ready = fakeFrame();
    let readyFallback = 0;
    const unloadReady = loadSandboxedPage(
      ready,
      '<p>ready</p>',
      undefined,
      undefined,
      undefined,
      () => (readyFallback += 1)
    );
    window.dispatchEvent(
      new window.MessageEvent('message', { data: { type: 'mixdog-preview-ready' }, source: ready.contentWindow })
    );
    mock.timers.tick(3100);
    assert.equal(readyFallback, 0);
    unloadReady();

    const early = fakeFrame();
    let earlyFallback = 0;
    const unloadEarly = loadSandboxedPage(
      early,
      '<p>early</p>',
      undefined,
      undefined,
      undefined,
      () => (earlyFallback += 1)
    );
    unloadEarly();
    mock.timers.tick(3100);
    assert.equal(earlyFallback, 0);
  } finally {
    mock.timers.reset();
  }
});
