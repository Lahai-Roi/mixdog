import assert from 'node:assert/strict';
import { test } from 'node:test';

import { freshPage } from '../../renderer/test-support/shared-chrome.mjs';
import { createEgoRemote } from '../ego-remote/remote.ts';
import { createFocusMemory, readFocus } from './remote-field.ts';

const PAGE = `<input id="text"><input id="password" type="password"><div id="plain" tabindex="0">p</div>
<div id="editor" contenteditable>a</div><pre id="block" contenteditable>b</pre>
<div id="open"></div><div id="closed"></div><div id="both" contenteditable></div>
<iframe srcdoc="<body contenteditable>mail</body>"></iframe>
<script>
  const editor = '<div id="inside" contenteditable>c</div>';
  document.querySelector('#open').attachShadow({ mode: 'open' }).innerHTML = editor;
  const shadow = document.querySelector('#closed').attachShadow({ mode: 'closed' });
  shadow.innerHTML = editor;
  const both = document.querySelector('#both').attachShadow({ mode: 'closed' });
  both.innerHTML = '<input type="password">';
  window.focusOn = {
    open: () => document.querySelector('#open').shadowRoot.querySelector('#inside').focus(),
    closed: () => shadow.querySelector('#inside').focus(),
    both: () => both.querySelector('input').focus(),
    frame: () => frames[0].document.body.focus(),
  };
</script>`;

async function openPage(t) {
  const page = await freshPage(t);
  await page.setContent(PAGE);
  await page.waitForFunction(() => frames[0]?.document.body?.isContentEditable);
  const cdp = await page.createCDPSession();
  const focus = (name) =>
    page.evaluate((to) => (window.focusOn[to] ? window.focusOn[to]() : document.getElementById(to).focus()), name);
  return { page, cdp, focus };
}

test('an editor keeps an id of its own while it is typed in, in frames and shadow roots as well', async (t) => {
  const { page, cdp, focus } = await openPage(t);
  const readerOf = (refused = () => false) => {
    const memory = createFocusMemory();
    return () =>
      readFocus(
        {
          port: {
            sendCommand: (method, params) =>
              refused(method, params, memory) ? Promise.reject(new Error('no session')) : cdp.send(method, params),
          },
          sessions: () => undefined,
          focusedFrame: () => ({
            executeJavaScript: (script) => page.frames()[1].evaluate(script),
            isDestroyed: () => false,
            frameTreeNodeId: 5,
          }),
        },
        memory
      );
  };
  const read = readerOf();
  assert.deepEqual(await read(), { id: '', secret: false }, 'no field has the focus');
  const ids = new Set();
  for (const name of ['editor', 'block', 'open', 'closed', 'frame']) {
    await focus(name);
    const field = await read();
    assert.equal(field.secret, false, name);
    assert.notEqual(field.id, '', name);
    await page.keyboard.type('x');
    await page.keyboard.press('Enter');
    await page.keyboard.type('y');
    assert.deepEqual(await read(), field, name);
    ids.add(field.id);
  }
  assert.equal(ids.size, 5);
  await focus('plain');
  assert.deepEqual(await read(), { id: '', secret: false });
  for (const name of ['password', 'both']) {
    await focus(name);
    assert.equal((await read()).secret, true, name);
  }

  // A frame no session reaches is read in its own world instead.
  await focus('frame');
  const outside = readerOf(
    (method, { frameId }, memory) => method === 'Page.createIsolatedWorld' && frameId !== memory.mainFrame
  );
  const field = await outside();
  assert.equal(field?.secret, false);
  assert.notEqual(field.id, '');
  await page.keyboard.type('z');
  assert.deepEqual(await outside(), field);
});

test('typing on in an editor of an Ego page never masks it, and the way to a password field does first', async (t) => {
  const { page, cdp, focus } = await openPage(t);
  await cdp.send('Page.enable');
  const frames = [];
  const bridge = {
    request: async (op, { method, params } = {}) => {
      if (op === 'tabs') return { tabs: [{ targetId: 'T', title: 'Mail', url: 'https://mail.test/' }] };
      return op === 'cdp' && method !== 'Page.startScreencast' ? { result: await cdp.send(method, params) } : {};
    },
    onEvent: () => () => {},
    onExit: () => () => {},
    dispose: async () => {},
  };
  const remote = createEgoRemote({
    enabled: () => true,
    isEgoRunning: async () => true,
    startBridge: async () => bridge,
    normalizeUrl: (url) => url,
    publishFrame: async (frame) => void frames.push(frame),
    tabsChanged: () => {},
    disable: () => {},
  });
  t.after(() => remote.stop());
  const options = { maxWidth: 800, maxHeight: 600 };
  await focus('editor');
  await remote.stream('main-browser-ego-home', options);
  const { id } = remote.tabs()[1];
  await remote.stream(id, options);
  /** Text waits for the field to be read after what was sent before it. */
  const text = (value) => remote.control(id, { type: 'text', documentId: 'p1:1', text: value });
  await text('a');
  const told = frames.length;
  for (const letter of 'bcd') await text(letter);
  await remote.control(id, { type: 'key', documentId: 'p1:1', key: 'e' });
  await text('f');
  assert.equal(frames.length, told);
  assert.match(await page.$eval('#editor', (element) => element.textContent), /abcdef/);

  await page.$eval('#editor', (element) =>
    element.addEventListener('keydown', (event) => {
      event.preventDefault();
      document.querySelector('#password').focus();
    })
  );
  const before = frames.length;
  await remote.control(id, { type: 'key', documentId: 'p1:1', key: 'Tab' });
  await assert.rejects(text('hunter2'), /focus left the field/);
  const fields = frames.slice(before).map(({ focusedField }) => focusedField);
  assert.deepEqual(fields[0], { id: '', secret: true, pending: true });
  assert.equal(fields.at(-1).secret, true);
  assert.equal(fields.at(-1).pending, undefined);
  assert.equal(await page.$eval('#password', (element) => element.value), '');
});
