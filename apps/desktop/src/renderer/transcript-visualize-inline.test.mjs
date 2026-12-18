import assert from 'node:assert/strict';
import test from 'node:test';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import { ToolVisualizeCards } from './transcript-visualize-card.tsx';
import { TurnChangesContext } from './TurnChangesCard.tsx';
import { noteVisualizeCards, resetVisualizeCardMemory } from './visualize-card-model.ts';
import {
  CHAT_SCRIPTED_FRAME_SANDBOX,
  CHAT_STATIC_FRAME_SANDBOX,
  MAX_CHAT_INLINE_PREVIEWS,
  chatInlineExpanded,
  chatInlineMode,
  collapseChatInline,
  expandChatInline,
  pruneChatInline,
  releaseChatInlinePreviews,
  resetChatInlineMemory,
  toggleChatInline,
} from './visualize-chat-inline.ts';
import { INLINE_FRAME_CSP, useInlinePurifier } from './visualize-inline.ts';
import { releaseVisualizeSession, resetVisualizePanelMemory, resyncVisualizeStates } from './visualize-store.ts';
import { SurfaceActiveContext } from './surface-activity.ts';

// biome-ignore lint/correctness/useHookAtTopLevel: useInlinePurifier is a module's test seam setter, not a React hook
useInlinePurifier(createDOMPurify(new JSDOM('').window));

const h = React.createElement;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="4" height="4"/></svg>';

const tokens = (sandbox) => sandbox.split(/\s+/).filter(Boolean);

test('chat frames never pair scripts with the app origin', () => {
  assert.deepEqual(tokens(CHAT_STATIC_FRAME_SANDBOX), ['allow-same-origin']);
  assert.deepEqual(tokens(CHAT_SCRIPTED_FRAME_SANDBOX), ['allow-scripts']);
});

test('only inline content previews in the chat; scripts run only where the relay frame runs them', () => {
  assert.equal(chatInlineMode(undefined, true), null, 'a file target stays a picture');
  for (const kind of ['svg', 'mermaid', 'markdown']) {
    assert.equal(chatInlineMode({ kind, source: 'x' }, false), 'static');
    assert.equal(chatInlineMode({ kind, source: 'x' }, true), 'static');
  }
  for (const kind of ['html', 'chart']) {
    assert.equal(chatInlineMode({ kind, source: 'x' }, false), 'static', `${kind} on the desktop`);
    assert.equal(chatInlineMode({ kind, source: 'x' }, true), 'scripted', `${kind} on a remote client`);
  }
});

const card = (id) => ({ id, tabId: `t-${id}` });

test('the store keeps at most two previews per transcript, collapsing the oldest', () => {
  resetVisualizeCardMemory();
  resetChatInlineMemory();
  assert.equal(MAX_CHAT_INLINE_PREVIEWS, 2);
  expandChatInline('s1', card('a'));
  expandChatInline('s1', card('b'));
  expandChatInline('s2', card('x'));
  expandChatInline('s1', card('c'));
  assert.deepEqual(chatInlineExpanded('s1'), ['b', 'c']);
  assert.deepEqual(chatInlineExpanded('s2'), ['x'], 'another transcript keeps its own');
  // Opening one again makes it the newest: the next to go is the other.
  expandChatInline('s1', card('b'));
  expandChatInline('s1', card('d'));
  assert.deepEqual(chatInlineExpanded('s1'), ['b', 'd']);
  toggleChatInline('s1', card('b'));
  assert.deepEqual(chatInlineExpanded('s1'), ['d']);
  collapseChatInline('s1', 'd');
  assert.deepEqual(chatInlineExpanded('s1'), []);
  resetChatInlineMemory();
});

test('a preview whose card a later open of its tab took over holds no slot, mounted or not', () => {
  resetVisualizeCardMemory();
  resetChatInlineMemory();
  expandChatInline('s', { id: 'o3', tabId: 'v3' });
  expandChatInline('s', { id: 'o1', tabId: 'v1' });
  // A later turn opens v1 again while o1's row is scrolled away.
  noteVisualizeCards('s', [{ id: 'o2', tabId: 'v1', at: 20, pending: false, targets: [], label: '' }]);
  expandChatInline('s', { id: 'o5', tabId: 'v5' });
  assert.deepEqual(chatInlineExpanded('s'), ['o3', 'o5'], 'the stale one goes, not the oldest live one');
  expandChatInline('s', { id: 'o6', tabId: 'v6' });
  noteVisualizeCards('s', [{ id: 'o7', tabId: 'v6', at: 30, pending: false, targets: [], label: '' }]);
  pruneChatInline('s');
  assert.deepEqual(chatInlineExpanded('s'), ['o5']);
  resetChatInlineMemory();
  resetVisualizeCardMemory();
});

test('a released session lets go of its open previews', () => {
  resetChatInlineMemory();
  expandChatInline('gone', card('a'));
  expandChatInline('kept', card('b'));
  releaseVisualizeSession('gone');
  assert.deepEqual(chatInlineExpanded('gone'), []);
  assert.deepEqual(chatInlineExpanded('kept'), ['b']);
  releaseChatInlinePreviews('kept');
  assert.deepEqual(chatInlineExpanded('kept'), []);
});

const contentOpen = (id, tab, at, content) => ({
  id,
  kind: 'tool',
  name: 'visualize',
  args: { action: 'open', input: { content } },
  result: `Showing ${content.title} as tab ${tab} (version 1).`,
  status: 'done',
  startedAt: at,
  completedAt: at + 1,
});

const fileOpen = (id, tab, at, target) => ({
  id,
  kind: 'tool',
  name: 'visualize',
  args: { action: 'open', input: { targets: [target], label: 'Page' } },
  result: `Showing ${target} (html) in the side panel as tab ${tab}.`,
  status: 'done',
  startedAt: at,
  completedAt: at + 1,
});

/** Mounts one card per turn (`turns`: item lists) of session `s`. */
async function mountTurns(t, turns, { remote = false, phone = false } = {}) {
  resetVisualizeCardMemory();
  resetChatInlineMemory();
  resyncVisualizeStates([]);
  resetVisualizePanelMemory();
  const { dom, document, root } = installTestDom(t, {
    expose: ['HTMLElement', 'HTMLIFrameElement', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'MutationObserver', 'getComputedStyle'],
    rootId: 'root',
  });
  const commands = [];
  dom.window.mixdogDesktop = {
    visualizeCommand: async (command) => {
      commands.push(command);
    },
  };
  if (remote) dom.window.mixdogRemoteServer = 'wss://relay.test';
  if (phone) document.documentElement.setAttribute('data-mixdog-mobile-tabs', '');
  t.after(() => {
    resetChatInlineMemory();
    resyncVisualizeStates([]);
    resetVisualizePanelMemory();
  });
  const render = () =>
    act(async () => {
      root.render(
        h(
          TurnChangesContext.Provider,
          { value: { sessionId: 's', busy: false, turnRunning: false, onOpenSessionDiff() {}, onOpenFile() {} } },
          turns.map((items, index) => h('div', { key: index, 'data-turn': index }, h(ToolVisualizeCards, { items, sessionId: 's' })))
        )
      );
    });
  await render();
  await settle();
  const toggles = () => [...document.querySelectorAll('[data-visualize-inline-toggle]')];
  const toggleOf = (id) => document.querySelector(`[data-visualize-inline-toggle="${id}"]`);
  const frames = () => [...document.querySelectorAll('.transcript-visualize-inline-frame')];
  const click = async (element) => {
    await act(async () => element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    await settle();
  };
  const unmount = () => act(async () => root.render(null));
  return { window: dom.window, document, commands, render, toggles, toggleOf, frames, click, unmount };
}

async function settle() {
  for (let round = 0; round < 8; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

test('only the newest card of a tab offers the inline toggle; file targets never do', async (t) => {
  const view = await mountTurns(t, [
    [contentOpen('o1', 'v2', 10, { kind: 'svg', title: 'Logo', source: SVG })],
    [contentOpen('o2', 'v2', 20, { kind: 'svg', title: 'Logo', source: SVG }), fileOpen('f1', 'v3', 21, 'site/a.html')],
  ]);
  assert.deepEqual(
    view.toggles().map((toggle) => toggle.dataset.visualizeInlineToggle),
    ['o2']
  );
  assert.equal(view.toggleOf('o2').getAttribute('aria-label'), 'Show inline');
  assert.equal(view.toggleOf('o2').getAttribute('aria-expanded'), 'false');
});

test('a static preview renders the sanitized document in a script-free frame and survives a remount', async (t) => {
  const view = await mountTurns(t, [[contentOpen('o1', 'v2', 10, { kind: 'svg', title: 'Logo', source: SVG })]]);
  await view.click(view.toggleOf('o1'));
  const [frame] = view.frames();
  assert.ok(frame, 'the preview is drawn under the tiles');
  assert.equal(frame.getAttribute('sandbox'), 'allow-same-origin');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame.dataset.visualizeInlineFrame, 'static');
  const doc = frame.getAttribute('srcdoc');
  assert.ok(doc.includes(INLINE_FRAME_CSP));
  assert.match(doc, /<rect/);
  assert.equal(/<script/i.test(doc), false);
  assert.ok(frame.closest('[data-height-seat]'), 'the preview sits in a height seat');
  assert.equal(view.toggleOf('o1').getAttribute('aria-label'), 'Collapse');
  // The virtual list unmounting the row and bringing it back keeps it open.
  await view.unmount();
  await view.render();
  await settle();
  assert.equal(view.frames().length, 1);
  // The preview's own Collapse folds it back to the picture.
  await view.click(view.document.querySelector('[data-visualize-inline-collapse]'));
  assert.equal(view.frames().length, 0);
  assert.equal(view.toggleOf('o1').getAttribute('aria-expanded'), 'false');
});

test('a third preview collapses the oldest open one', async (t) => {
  const view = await mountTurns(t, [
    [
      contentOpen('o1', 'v1', 10, { kind: 'svg', title: 'One', source: SVG }),
      contentOpen('o2', 'v2', 11, { kind: 'svg', title: 'Two', source: SVG }),
      contentOpen('o3', 'v3', 12, { kind: 'svg', title: 'Three', source: SVG }),
    ],
  ]);
  for (const id of ['o1', 'o2', 'o3']) await view.click(view.toggleOf(id));
  const open = () =>
    [...view.document.querySelectorAll('[data-visualize-inline-call]')].map((node) => node.dataset.visualizeInlineCall);
  assert.deepEqual(open(), ['o2', 'o3']);
  assert.equal(view.frames().length, 2);
  assert.equal(view.toggleOf('o1').getAttribute('aria-expanded'), 'false');
});

test('the preview opens its tab in the side panel', async (t) => {
  const content = { kind: 'svg', title: 'Logo', source: SVG };
  const view = await mountTurns(t, [[contentOpen('o1', 'v2', 10, content)]]);
  await view.click(view.toggleOf('o1'));
  await view.click(view.document.querySelector('.transcript-visualize-inline-action'));
  assert.ok(
    view.commands.some((command) => command.action === 'reopen' && command.content?.source === SVG),
    JSON.stringify(view.commands)
  );
  assert.equal(view.frames().length, 1, 'the inline preview stays');
});

test('desktop html stays a static render with a note; no frame runs scripts', async (t) => {
  const view = await mountTurns(t, [
    [contentOpen('o1', 'v2', 10, { kind: 'html', title: 'Page', source: '<p>hi</p><script>alert(1)</script>' })],
  ]);
  await view.click(view.toggleOf('o1'));
  const [frame] = view.frames();
  assert.equal(frame.getAttribute('sandbox'), 'allow-same-origin');
  assert.equal(/<script>alert/i.test(frame.getAttribute('srcdoc')), false);
  assert.ok(view.document.querySelector('.transcript-visualize-inline-note'));
});

test('a remote client runs scripted html only in an opaque-origin frame', async (t) => {
  const view = await mountTurns(
    t,
    [[contentOpen('o1', 'v2', 10, { kind: 'html', title: 'Page', source: '<button>go</button>' })]],
    { remote: true }
  );
  await view.click(view.toggleOf('o1'));
  const [frame] = view.frames();
  assert.equal(frame.dataset.visualizeInlineFrame, 'scripted');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('src'), '/preview-frame');
  assert.equal(frame.hasAttribute('srcdoc'), false);
  assert.equal(view.document.querySelector('.transcript-visualize-inline-note'), null);
  for (const node of view.document.querySelectorAll('iframe')) {
    const sandbox = tokens(node.getAttribute('sandbox') ?? '');
    assert.ok(!(sandbox.includes('allow-scripts') && sandbox.includes('allow-same-origin')), node.outerHTML);
  }
  // The page keeps its scroll at its edges.
  const posted = [];
  frame.contentWindow.postMessage = (message) => posted.push(message);
  await act(async () => {
    view.window.dispatchEvent(
      new view.window.MessageEvent('message', {
        data: { type: 'mixdog-preview-ready' },
        source: frame.contentWindow,
      })
    );
  });
  assert.equal(posted.length, 1);
  assert.match(posted[0].html, /<style>html,body\{overscroll-behavior:contain\}<\/style>/);
  // Until clicked, a pointer's wheel over the page lands on the shield, in the transcript's own document.
  const shield = view.document.querySelector('[data-visualize-inline-shield]');
  assert.equal(shield.textContent, 'Click to interact');
  const heard = [];
  view.document.getElementById('root').addEventListener('wheel', (event) => heard.push(event.target));
  shield.dispatchEvent(new view.window.WheelEvent('wheel', { bubbles: true, deltaY: -100 }));
  assert.deepEqual(heard, [shield]);
  await view.click(shield);
  assert.equal(view.document.querySelector('[data-visualize-inline-shield]'), null);
  await view.unmount();
});

test('a static preview grows to its content even when the page sizes itself to the frame', async (t) => {
  const view = await mountTurns(t, [[contentOpen('o1', 'v2', 10, { kind: 'svg', title: 'Logo', source: SVG })]]);
  await view.click(view.toggleOf('o1'));
  const [frame] = view.frames();
  // `html,body{height:100%}`: the page is as tall as the frame (160px), its content 300px.
  Object.defineProperty(frame.contentDocument.documentElement, 'scrollHeight', {
    configurable: true,
    get: () => (frame.style.height === '0px' ? 300 : Math.max(300, Number.parseInt(frame.style.height, 10) || 160)),
  });
  await act(async () => frame.dispatchEvent(new view.window.Event('load')));
  assert.equal(frame.style.height, '300px');
  // A narrower content measured again: it shrinks, never held at the height it had.
  Object.defineProperty(frame.contentDocument.documentElement, 'scrollHeight', {
    configurable: true,
    get: () => (frame.style.height === '0px' ? 120 : Number.parseInt(frame.style.height, 10) || 160),
  });
  await act(async () => frame.dispatchEvent(new view.window.Event('load')));
  assert.equal(frame.style.height, '120px');
});

test('a static preview tells the transcript the wheel and finger it cannot take', async (t) => {
  const view = await mountTurns(t, [[contentOpen('o1', 'v2', 10, { kind: 'svg', title: 'Logo', source: SVG })]]);
  await view.click(view.toggleOf('o1'));
  const [frame] = view.frames();
  const inner = frame.contentDocument;
  const innerRoot = inner.scrollingElement ?? inner.documentElement;
  let innerTop = 0;
  Object.defineProperty(innerRoot, 'scrollTop', { configurable: true, get: () => innerTop });
  Object.defineProperty(innerRoot, 'scrollHeight', { configurable: true, value: 900 });
  Object.defineProperty(innerRoot, 'clientHeight', { configurable: true, value: 300 });
  frame.getBoundingClientRect = () => ({ left: 10, top: 500, right: 410, bottom: 800, width: 400, height: 300 });
  await act(async () => frame.dispatchEvent(new view.window.Event('load')));
  const heard = [];
  const root = view.document.getElementById('root');
  for (const type of ['wheel', 'touchstart', 'touchmove', 'touchend']) {
    root.addEventListener(type, (event) =>
      heard.push([type, event.target === frame, event.deltaY ?? event.touches?.[0]?.clientY])
    );
  }
  const wheel = (deltaY) =>
    inner.body.dispatchEvent(new frame.contentWindow.WheelEvent('wheel', { bubbles: true, deltaY }));
  const touch = (type, clientY) => {
    const event = new frame.contentWindow.Event(type, { bubbles: true });
    const points = type === 'touchend' ? [] : [{ identifier: 1, clientX: 5, clientY }];
    Object.defineProperties(event, {
      touches: { value: points },
      targetTouches: { value: points },
      changedTouches: { value: [{ identifier: 1, clientX: 5, clientY }] },
    });
    inner.body.dispatchEvent(event);
  };
  wheel(-120);
  wheel(120);
  assert.deepEqual(heard, [['wheel', true, -120]], 'at its top: up passes on, down the frame takes');
  heard.length = 0;
  innerTop = 200;
  wheel(-120);
  assert.deepEqual(heard, [], 'with room above, the frame takes the notch');
  innerTop = 0;
  touch('touchstart', 40);
  touch('touchmove', 30);
  touch('touchmove', 70);
  touch('touchend', 70);
  assert.deepEqual(
    heard,
    [
      ['touchstart', true, 530],
      ['touchmove', true, 570],
      ['touchend', true, undefined],
    ],
    'deferred touchstart seeded at the prior touch point when chaining begins, in the transcript’s coordinates'
  );
});

test('on a phone the frame takes no swipe until tapped, and can be let go again', async (t) => {
  const view = await mountTurns(t, [[contentOpen('o1', 'v2', 10, { kind: 'svg', title: 'Logo', source: SVG })]], {
    phone: true,
  });
  await view.click(view.toggleOf('o1'));
  const shield = () => view.document.querySelector('[data-visualize-inline-shield]');
  assert.ok(shield(), 'the frame is covered');
  assert.equal(shield().textContent, 'Tap to interact');
  await view.click(shield());
  assert.equal(shield(), null);
  const release = [...view.document.querySelectorAll('.transcript-visualize-inline button')].find(
    (button) => button.textContent === 'Stop interacting'
  );
  assert.ok(release);
  await view.click(release);
  assert.ok(shield(), 'covered again');
});

test('hidden surface unmounts static and scripted inline iframes and remounts cleanly on return', async (t) => {
  for (const remote of [false, true]) {
    await t.test(remote ? 'scripted' : 'static', async (sub) => {
      resetVisualizeCardMemory();
      resetChatInlineMemory();
      resyncVisualizeStates([]);
      resetVisualizePanelMemory();
      const { dom, document, root } = installTestDom(sub, {
        expose: [
          'HTMLElement',
          'HTMLIFrameElement',
          'Node',
          'Event',
          'MouseEvent',
          'CustomEvent',
          'MutationObserver',
          'getComputedStyle',
        ],
        rootId: 'root',
      });
      if (remote) dom.window.mixdogRemoteServer = 'wss://relay.test';
      const content = remote
        ? { kind: 'html', title: 'Interactive', source: '<button>ok</button>' }
        : { kind: 'svg', title: 'Logo', source: SVG };
      const turns = [[contentOpen('o1', 'v1', 10, content)]];
      const renderActive = (active) =>
        act(async () => {
          root.render(
            h(
              SurfaceActiveContext.Provider,
              { value: active },
              h(
                TurnChangesContext.Provider,
                { value: { sessionId: 's', busy: false, turnRunning: false, onOpenSessionDiff() {}, onOpenFile() {} } },
                turns.map((items, index) => h('div', { key: index }, h(ToolVisualizeCards, { items, sessionId: 's' })))
              )
            )
          );
        });
      await renderActive(true);
      await settle();
      await act(async () =>
        document
          .querySelector('[data-visualize-inline-toggle="o1"]')
          .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      );
      await settle();
      const expectedKind = remote ? 'scripted' : 'static';
      assert.equal(
        document.querySelectorAll(`.transcript-visualize-inline-frame[data-visualize-inline-frame="${expectedKind}"]`)
          .length,
        1
      );

      await renderActive(false);
      await settle();
      assert.equal(
        document.querySelectorAll('.transcript-visualize-inline-frame').length,
        0,
        `${expectedKind} iframe unmounts when surface hides`
      );

      await renderActive(true);
      await settle();
      assert.equal(
        document.querySelectorAll(`.transcript-visualize-inline-frame[data-visualize-inline-frame="${expectedKind}"]`)
          .length,
        1,
        `${expectedKind} iframe remounts cleanly when surface returns`
      );
      await act(async () => root.render(null));
      resetChatInlineMemory();
      resyncVisualizeStates([]);
      resetVisualizePanelMemory();
    });
  }
});
