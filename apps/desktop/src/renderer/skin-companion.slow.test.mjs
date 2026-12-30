import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const prompt = (id, at = 0) => ({ kind: 'user', id, text: 'do it', at });
const reply = (id, text) => ({ kind: 'assistant', id, text });
const done = (id, at, extra = {}) => ({ kind: 'turndone', id, status: 'done', at, ...extra });

// ---- The pet (drawn in the pet window) ---------------------------------------

async function mountPet(t, props = {}) {
  const dom = installTestDom(t, {
    rootId: 'root',
    expose: ['MouseEvent', 'KeyboardEvent', 'Event', 'HTMLElement'],
  });
  const { CompanionPet } = await import('./skin-companion-pet');
  const calls = {
    send: [],
    open: 0,
    menu: 0,
    drag: [],
    nudge: [],
    reset: 0,
    focus: [],
    dismiss: [],
    read: [],
    copy: [],
  };
  let current = {
    face: React.createElement('span', { className: 'skin-companion-face' }),
    bubble: { kind: 'idle' },
    collapsed: false,
    canSend: true,
    onOpen: () => calls.open++,
    onSend: async (text) => {
      calls.send.push(text);
      return true;
    },
    onDismiss: (key) => calls.dismiss.push(key),
    onMenu: () => calls.menu++,
    onDrag: (drag) => calls.drag.push(drag),
    onNudge: (dx, dy) => calls.nudge.push([dx, dy]),
    onReset: () => calls.reset++,
    onInputFocus: (open) => calls.focus.push(open),
    onRead: (key) => calls.read.push(key),
    onCopy: (key) => calls.copy.push(key),
    blurSignal: 0,
    ...props,
  };
  const render = (next = {}) => {
    current = { ...current, ...next };
    return act(async () => dom.root.render(React.createElement(CompanionPet, current)));
  };
  await render();
  const $ = (selector) => dom.document.querySelector(selector);
  const typeInto = (input, value) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  const key = (target, init) =>
    act(async () => {
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });
  return {
    ...dom,
    $,
    pet: () => $('.skin-companion'),
    mascot: () => $('.skin-companion-pet'),
    render,
    typeInto,
    key,
    calls,
  };
}

async function mountOverlay(t, { api = {}, query = '' } = {}) {
  const dom = installTestDom(t, {
    expose: ['MouseEvent', 'KeyboardEvent', 'Event', 'HTMLElement'],
    actEnvironment: false,
  });
  const calls = { interactive: [], focusInput: [], listened: new Set() };
  const events = dom.window.EventTarget.prototype;
  const { addEventListener } = events;
  events.addEventListener = function (type, ...rest) {
    if (this.id === 'root') calls.listened.add(type);
    return addEventListener.call(this, type, ...rest);
  };
  const noop = () => {};
  const page = { showView: null, readied: false };
  dom.window.mixdogPet = {
    onView: (listener) => {
      page.showView = listener;
      return noop;
    },
    onBlurred: () => noop,
    ready: () => {
      page.readied = true;
    },
    painted: noop,
    send: async () => true,
    open: noop,
    command: noop,
    area: noop,
    drag: noop,
    nudge: noop,
    reset: noop,
    read: noop,
    copy: noop,
    interactive: (on) => calls.interactive.push(on),
    focusInput: (open) => calls.focusInput.push(open),
    ...api,
  };
  await import(`./desktop-pet-main.tsx${query}`);
  const $ = (selector) => dom.document.querySelector(selector);
  return { dom, calls, page, $ };
}

test('the overlay window claims the pointer over the bot only; a system focus hands the keys to the bot', async (t) => {
  const { dom, calls, page, $ } = await mountOverlay(t);
  for (let wait = 0; wait < 200 && (!$('.skin-companion-pet') || !page.readied); wait += 1)
    await new Promise((r) => setTimeout(r, 10));
  const bot = $('.skin-companion-pet');
  assert.ok(bot && page.readied, 'the overlay drew the bot and attached its listeners');
  const move = (target) =>
    target.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 256, clientY: 176 }));
  // A forwarded move over the bot claims the pointer; over the empty window it passes through again.
  move(bot);
  assert.deepEqual(calls.interactive, [true]);
  move($('.skin-companion'));
  assert.deepEqual(calls.interactive, [true, false]);
  // Focused by the system with nothing focused inside: the bot takes the keys.
  assert.equal(dom.document.activeElement, dom.document.body);
  const root = dom.document.documentElement;
  dom.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
  dom.window.dispatchEvent(new dom.window.Event('focus'));
  assert.equal(dom.document.activeElement, bot, 'Shift+F10 / Enter reach the bot');
  // ...without a ring: that focus was a script's, the key that switched windows was pressed elsewhere.
  assert.equal(root.dataset.petKeys, undefined, 'no ring on a window focus');
  // A real key in the overlay shows it; a press hides it again. (Shift+F10 on
  // the document: on the bot it would open the menu after this test ends.)
  dom.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }));
  assert.equal(root.dataset.petKeys, 'true', 'Shift+F10: ring');
  bot.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }));
  assert.equal(root.dataset.petKeys, undefined, 'a press: no ring');
  bot.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
  assert.equal(root.dataset.petKeys, 'true', 'Enter: ring');
});

/** `count` of the overlay page's own animation frames: what its last view queued for them (the "painted" handshake's
 *  two frames among it) has run before the test's DOM, and its frame clock, are torn down. */
const pageFrames = async (count) => {
  for (let frame = 0; frame < count; frame += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
};

test('a picture face (#178): an empty box while it loads, the picture once read, the mascot only if it cannot be read', async (t) => {
  const asked = [];
  const { flushSync } = await import('react-dom');
  const { dom, page, $ } = await mountOverlay(t, {
    query: `?picture=${Date.now()}`,
    api: {
      avatarImage: (id) =>
        new Promise((resolve, reject) => {
          asked.push({ id, resolve, reject });
        }),
    },
  });
  const showView = (next) => page.showView(next);
  const turn = () => new Promise((r) => setTimeout(r, 10));
  for (let wait = 0; wait < 200 && (!$('.skin-companion-pet') || !page.showView); wait += 1) await turn();
  assert.ok(page.showView, 'the page subscribed to its view');
  const { MIXY_AGENT_ID: lead } = await import('../shared/core-src/runtime/agent/orchestrator/session/agent-home.mjs');
  const view = (idle) => ({
    sessionId: 's1',
    bubble: { kind: 'idle' },
    face: { room: false, members: [{ id: lead, name: '하치와레', avatar: { kind: 'custom', states: { idle } } }] },
    quiet: false,
    collapsed: false,
    keepAbove: false,
    pinned: true,
    theme: null,
    visible: true,
    scale: 100,
    screenRight: 512,
    bubbleSpan: { left: 0, right: 512 },
    cutouts: [],
  });
  const face = () => $('.skin-companion-pet .skin-companion-face');
  const feetGap = () => dom.document.documentElement.style.getPropertyValue('--pet-feet-gap');
  flushSync(() => showView(view('idle-0123456789ab.png')));
  for (let wait = 0; wait < 100 && !asked.length; wait += 1) await turn();
  assert.deepEqual(
    asked.map(({ id }) => id),
    [lead]
  );
  assert.ok(face(), 'the sprite box stands');
  assert.equal(face().children.length, 0, 'loading: nothing drawn (no mascot first)');
  assert.equal(feetGap(), '0', "loading: the picture face's geometry");
  asked[0].resolve({
    states: { idle: { file: 'idle-0123456789ab.png', url: 'data:image/png;base64,AAAA', poster: '' } },
  });
  for (let wait = 0; wait < 100 && !face()?.querySelector('img'); wait += 1) await turn();
  assert.equal(face().querySelector('img')?.getAttribute('src'), 'data:image/png;base64,AAAA', 'the picture');
  assert.equal(face().querySelector('svg'), null);
  // Multi-state animated webp: switches across idle / working(typing) / reply(message) / quiet motion and pauses when hidden.
  const realImgForWebp = globalThis.Image;
  const hiddenDesc = Object.getOwnPropertyDescriptor(dom.document, 'hidden');
  Object.defineProperty(dom.document, 'hidden', { configurable: true, get: () => false });
  dom.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  globalThis.Image = class {
    naturalWidth = 64;
    naturalHeight = 64;
    set src(_value) {
      queueMicrotask(() => this.onload?.());
    }
  };
  try {
    const multiView = (overrides = {}) => ({
      ...view('idle-aaaaaaaaaaaa.webp'),
      face: {
        room: false,
        members: [
          {
            id: lead,
            name: '하치와레',
            avatar: {
              kind: 'custom',
              states: {
                idle: 'idle-aaaaaaaaaaaa.webp',
                typing: 'typing-bbbbbbbbbbbb.webp',
                message: 'message-cccccccccccc.webp',
              },
            },
          },
        ],
      },
      ...overrides,
    });
    flushSync(() => showView(multiView()));
    for (let wait = 0; wait < 100 && asked.length < 2; wait += 1) await turn();
    asked[1].resolve({
      states: {
        idle: {
          file: 'idle-aaaaaaaaaaaa.webp',
          url: 'data:image/webp;base64,IDLE',
          poster: 'data:image/png;base64,IDLE0',
        },
        typing: {
          file: 'typing-bbbbbbbbbbbb.webp',
          url: 'data:image/webp;base64,TYPE',
          poster: 'data:image/png;base64,TYPE0',
        },
        message: {
          file: 'message-cccccccccccc.webp',
          url: 'data:image/webp;base64,MSG',
          poster: 'data:image/png;base64,MSG0',
        },
      },
    });
    for (
      let wait = 0;
      wait < 100 && face()?.querySelector('img')?.getAttribute('src') !== 'data:image/webp;base64,IDLE';
      wait += 1
    )
      await turn();
    assert.equal(face().querySelector('img')?.getAttribute('src'), 'data:image/webp;base64,IDLE', 'idle animated webp');
    flushSync(() => showView(multiView({ bubble: { kind: 'working' }, motion: 'typing' })));
    assert.equal(
      face().querySelector('img')?.getAttribute('src'),
      'data:image/webp;base64,TYPE',
      'working shows typing webp'
    );
    flushSync(() => showView(multiView({ bubble: { kind: 'reply', key: 'r1', text: 'done' }, motion: 'message' })));
    assert.equal(
      face().querySelector('img')?.getAttribute('src'),
      'data:image/webp;base64,MSG',
      'reply shows message webp'
    );
    flushSync(() => showView(multiView({ quiet: true, bubble: { kind: 'idle' }, motion: 'typing' })));
    assert.equal(
      face().querySelector('img')?.getAttribute('src'),
      'data:image/webp;base64,TYPE',
      'quiet working still shows typing webp'
    );
    flushSync(() => showView(multiView({ visible: false, bubble: { kind: 'working' }, motion: 'typing' })));
    assert.equal(
      face().querySelector('img')?.getAttribute('src'),
      'data:image/png;base64,TYPE0',
      'hidden pet drops to still poster'
    );
  } finally {
    globalThis.Image = realImgForWebp;
    if (hiddenDesc) Object.defineProperty(dom.document, 'hidden', hiddenDesc);
    else delete dom.document.hidden;
    dom.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  }
  // A new picture that cannot be read: empty while asked, then the mascot.
  flushSync(() => showView(view('idle-ffffffffffff.png')));
  for (let wait = 0; wait < 100 && asked.length < 3; wait += 1) await turn();
  assert.equal(face().children.length, 0, 'the new picture loading: nothing drawn');
  asked[2].reject(new Error('gone'));
  for (let wait = 0; wait < 100 && !face()?.querySelector('svg'); wait += 1) await turn();
  assert.ok(face().querySelector('svg'), 'unreadable: the mascot in its place');
  assert.equal(face().querySelector('img'), null);
  // A moving picture that decodes to nothing (zero size) cannot be read either: the mascot, not an empty image.
  const { HTMLCanvasElement } = dom.window;
  const realToDataURL = HTMLCanvasElement.prototype.toDataURL;
  const realGetContext = HTMLCanvasElement.prototype.getContext;
  const realImage = globalThis.Image;
  HTMLCanvasElement.prototype.toDataURL = () => 'data:,';
  HTMLCanvasElement.prototype.getContext = () => null;
  globalThis.Image = class {
    naturalWidth = 0;
    naturalHeight = 0;
    set src(_value) {
      queueMicrotask(() => this.onload?.());
    }
  };
  t.after(() => {
    HTMLCanvasElement.prototype.toDataURL = realToDataURL;
    HTMLCanvasElement.prototype.getContext = realGetContext;
    globalThis.Image = realImage;
  });
  flushSync(() => showView(view('idle-eeeeeeeeeeee.gif')));
  for (let wait = 0; wait < 100 && asked.length < 4; wait += 1) await turn();
  asked[3].resolve({
    states: { idle: { file: 'idle-eeeeeeeeeeee.gif', url: 'data:image/gif;base64,R0lGODlh', poster: '' } },
  });
  for (let wait = 0; wait < 100 && !face()?.querySelector('svg'); wait += 1) await turn();
  assert.ok(face().querySelector('svg'), 'zero-size decode: the mascot in its place');
  assert.equal(face().querySelector('img'), null);
  // #179: main's flip at the screen's top marks the page (desktop-pet.css html[data-pet-flipped]).
  const html = dom.document.documentElement;
  flushSync(() => showView({ ...view('idle-ffffffffffff.png'), flipped: true }));
  assert.equal(html.dataset.petFlipped, 'true');
  flushSync(() => showView({ ...view('idle-ffffffffffff.png'), flipped: false }));
  assert.equal(html.dataset.petFlipped, undefined);
  await pageFrames(2);
});

test('a refused quick message comes back into the input; no session, no input', async (t) => {
  const { $, mascot, render, typeInto } = await mountPet(t, { onSend: async () => false });
  await act(async () => mascot().click());
  await typeInto($('.skin-companion-quick input'), 'hello');
  await act(async () => $('.skin-companion-quick').requestSubmit());
  assert.equal($('.skin-companion-quick input').value, 'hello');
  await render({ canSend: false });
  assert.equal($('.skin-companion-quick'), null);
  assert.equal(mascot().hasAttribute('aria-expanded'), false);
  await act(async () => mascot().click());
  assert.equal($('.skin-companion-quick'), null);
});

test('IME: Enter or Esc while composing neither sends nor closes; the committed syllable sends once', async (t) => {
  const { $, mascot, calls, typeInto, key, window } = await mountPet(t);
  await act(async () => mascot().click());
  const input = $('.skin-companion-quick input');
  const compose = (type) => act(async () => input.dispatchEvent(new window.CompositionEvent(type, { bubbles: true })));
  await compose('compositionstart');
  await typeInto(input, '안녀');
  await typeInto(input, '안녕');
  // The IME's commit key: keydown Enter (isComposing / keyCode 229).
  const enter = new window.KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    isComposing: true,
  });
  await act(async () => input.dispatchEvent(enter));
  assert.equal(enter.defaultPrevented, true, 'no implicit submit while composing');
  await act(async () => $('.skin-companion-quick').requestSubmit());
  assert.deepEqual(calls.send, [], 'a submit mid-composition is ignored');
  await key(input, { key: 'Escape', isComposing: true });
  assert.ok($('.skin-companion-quick'), 'Esc cancelling the IME does not close the input');
  assert.equal(input.value, '안녕', 'the controlled value keeps the composition');
  await compose('compositionend');
  const plain = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => input.dispatchEvent(plain));
  assert.equal(plain.defaultPrevented, false, 'after the commit Enter submits as usual');
  await act(async () => $('.skin-companion-quick').requestSubmit());
  assert.deepEqual(calls.send, ['안녕'], 'the last syllable is neither dropped nor doubled');
  assert.equal(input.value, '', 'sent: cleared, still open for the next line');
  assert.equal(window.document.activeElement, input);
});

function fakeDesktop(
  initial = {
    enabled: true,
    pinned: true,
    keepAbove: false,
    collapsed: false,
    autoAdvance: true,
    autoClose: true,
    scale: 100,
  }
) {
  let config = { ...initial };
  const calls = {
    scale: [],
    enabled: [],
    published: [],
    composer: [],
    theme: [],
    layers: [],
    backdrop: [],
    available: [],
    options: [],
    reset: 0,
  };
  let push = null;
  return {
    calls,
    push: (next) => push?.(next),
    api: {
      getDesktopPetConfig: async () => config,
      setDesktopPetEnabled: async (on) => {
        calls.enabled.push(on);
        config = { ...config, enabled: on };
        return config;
      },
      setDesktopPetOption: async (name, value) => {
        calls.options.push([name, value]);
        // Main keeps the three placements mutually exclusive.
        const exclusive = ['pinned', 'pinnedHere', 'onScreen'];
        const others = value && exclusive.includes(name) ? Object.fromEntries(exclusive.map((k) => [k, false])) : {};
        config = { ...config, ...others, [name]: value };
        return config;
      },
      setDesktopPetScale: async (scale) => {
        calls.scale.push(scale);
        config = { ...config, scale };
        return config;
      },
      resetDesktopPetPosition: async () => {
        calls.reset += 1;
        config = { ...config, pinned: true };
        return config;
      },
      publishDesktopPetTheme: (theme) => calls.theme.push(theme),
      publishDesktopPetLayers: (layers) => {
        calls.layers.push(layers.rects);
        calls.backdrop.push(layers.backdrop);
      },
      publishDesktopPetAvailable: (on) => calls.available.push(on),
      subscribeDesktopPetConfig: (listener) => {
        push = listener;
        return () => {};
      },
      publishDesktopPet: (state) => calls.published.push(state),
      publishDesktopPetComposer: (rect) => calls.composer.push(rect),
      subscribeDesktopPetAppLayout: (listener) => {
        calls.layout = listener;
        return () => {
          calls.layout = null;
        };
      },
    },
  };
}

/** ResizeObserver stand-in: the test fires what the browser would. */
class FakeResizeObserver {
  static live = new Set();
  constructor(callback) {
    this.callback = callback;
    this.targets = new Set();
  }
  observe(target) {
    this.targets.add(target);
    FakeResizeObserver.live.add(this);
  }
  unobserve(target) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    FakeResizeObserver.live.delete(this);
  }
  static fire() {
    for (const observer of [...FakeResizeObserver.live]) observer.callback([]);
  }
}

async function mountSettings(t, desktop, { legacy = null, remote = false, mixy = true } = {}) {
  // Whether the representative bot exists: the host's answer, as the Bots page reads it.
  const { publishMixyStatus } = await import('./mixy-identity');
  publishMixyStatus({ created: mixy });
  const dom = installTestDom(t, {
    rootId: 'root',
    expose: ['MouseEvent', 'Event', 'HTMLElement', 'MutationObserver'],
    globals: { ResizeObserver: FakeResizeObserver },
  });
  dom.window.mixdogDesktop = desktop?.api;
  if (remote) dom.window.mixdogRemoteServer = 'wss://relay.test';
  if (legacy !== null) dom.window.localStorage.setItem('mixdog.desktop.skin-buddy.v1', legacy);
  const publisher = await import('./desktop-pet-publisher');
  publisher.resetDesktopPetConfigForTests();
  t.after(() => publisher.resetDesktopPetConfigForTests());
  const { BotsPanel } = await import('./settings/desktop-pet-toggle');
  await act(async () =>
    dom.root.render(React.createElement(BotsPanel, { data: {}, pending: '', run: async () => undefined }))
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return { ...dom, publisher };
}

test("on Mixy's own view the pet goes quiet: no symbols or reply, the reply counts as seen, a click focuses the composer", async (t) => {
  const desktop = fakeDesktop({ enabled: true });
  let opened;
  desktop.api.onNotificationOpenSession = (listener) => {
    opened = listener;
    return () => {};
  };
  const { publisher, root, document } = await mountSettings(t, desktop);
  publisher.resetDesktopPetSeenForTests();
  t.after(() => publisher.resetDesktopPetSeenForTests());
  const { defaultSessionLaneStore } = await import('./session-lane-store.ts');
  t.after(() => defaultSessionLaneStore.clear());
  const sessionId = publisher.DESKTOP_PET_SESSION_ID;
  const later = Date.now() + 60_000;
  let revision = 0;
  const lane = (items, busy = false) =>
    act(async () => {
      revision += 1;
      defaultSessionLaneStore.apply({
        sessionId,
        frameSource: 'live',
        snapshot: { sessionId, contentRevision: revision, busy, items },
      });
    });
  const show = (mixyFocused) =>
    act(async () => root.render(React.createElement(publisher.DesktopPetPublisher, { mixyFocused })));
  const last = () => desktop.calls.published.at(-1);
  // The composer the click should focus.
  const composer = document.createElement('div');
  composer.className = 'pane-cell is-focused';
  composer.innerHTML = '<form class="composer"><textarea></textarea></form>';
  document.body.append(composer);

  await show(true);
  await lane([prompt('u1')], true);
  assert.deepEqual(last().bubble, { kind: 'idle' }, 'working: no "…" on Mixy\'s view');
  assert.equal(last().quiet, true);
  assert.equal(last().motion, 'typing', 'quiet working still publishes typing motion');
  // Approval outranks working even while quiet.
  await act(async () => {
    revision += 1;
    defaultSessionLaneStore.apply({
      sessionId,
      frameSource: 'live',
      snapshot: {
        sessionId,
        contentRevision: revision,
        busy: true,
        items: [prompt('u1')],
        toolApproval: { id: 'req1', kind: 'command', command: 'echo ok' },
      },
    });
  });
  assert.equal(last().motion, 'message', 'quiet approval outranks working');
  await lane([prompt('u1'), reply('a1', 'Fixed it'), done('d1', later)]);
  assert.deepEqual(last().bubble, { kind: 'idle' }, 'the reply is in the chat: no bubble');
  assert.equal(last().motion, 'message', 'quiet completion triggers message motion');
  // A click on the quiet pet: main opens Mixy's chat; its message field takes the keyboard.
  await act(async () => opened('other-session'));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  assert.notEqual(document.activeElement, composer.querySelector('textarea'), 'only for Mixy');
  await act(async () => opened(sessionId));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  assert.equal(document.activeElement, composer.querySelector('textarea'));

  // Leaving Mixy's view: normal again, the seen reply is not replayed.
  await show(false);
  assert.equal(last().quiet, false);
  assert.deepEqual(last().bubble, { kind: 'idle' }, 'not replayed');
  await lane([prompt('u1'), reply('a1', 'Fixed it'), done('d1', later), prompt('u2')], true);
  assert.deepEqual(last().bubble, { kind: 'working' });
  await lane([
    prompt('u1'),
    reply('a1', 'Fixed it'),
    done('d1', later),
    prompt('u2'),
    reply('a2', 'Next'),
    done('d2', later + 1),
  ]);
  assert.deepEqual(last().bubble, { kind: 'reply', key: 'd2', text: 'Next' }, 'a new reply shows');
  composer.querySelector('textarea').blur();
  await act(async () => opened(sessionId));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
  assert.notEqual(
    document.activeElement,
    composer.querySelector('textarea'),
    "off Mixy's view the open path is untouched"
  );
});
