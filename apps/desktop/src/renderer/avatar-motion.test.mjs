import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
  expose: ['HTMLElement', 'Event'],
});
const { createRoot } = await import('react-dom/client');
const { AgentAvatar, customAvatarSource } = await import('./agent-avatar.tsx');
test.after(() => dom.window.close());

const pup = { kind: 'mascot', species: 'labrador', accessory: 'none', expression: 'calm', color: '#e6e6e6' };

async function mount(t, faces) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const render = (list) =>
    act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          list.map(([key, state, priority]) =>
            React.createElement(AgentAvatar, { key, agentId: key, avatar: pup, className: key, state, priority })
          )
        )
      )
    );
  await render(faces);
  const shown = () =>
    Object.fromEntries([...host.querySelectorAll('svg')].map((svg) => [svg.classList[1], svg.dataset.state]));
  return { render, shown };
}

test('one avatar moves at a time: the strongest, newest claim', async (t) => {
  const { render, shown } = await mount(t, [['header', 'idle']]);
  assert.deepEqual(shown(), { header: 'idle' }, 'alone, the header blinks');
  await render([
    ['header', 'idle'],
    ['row', 'typing', 2],
  ]);
  assert.deepEqual(shown(), { header: 'still', row: 'typing' }, 'a working row outranks the blink');
  await render([
    ['header', 'idle'],
    ['row', 'typing', 2],
    ['bubble', 'typing'],
  ]);
  assert.deepEqual(shown(), { header: 'still', row: 'still', bubble: 'typing' }, 'the chat bubble outranks the row');
  await render([
    ['header', 'idle'],
    ['row', 'message', 4],
    ['bubble', 'typing'],
  ]);
  assert.deepEqual(shown(), { header: 'still', row: 'message', bubble: 'still' }, 'a new message bounces once');
  await render([['header', 'idle']]);
  assert.deepEqual(shown(), { header: 'idle' }, 'the blink comes back');
});

test('a failed custom avatar read leaves the mascot but does not cache it across remounts', async (t) => {
  const previous = window.mixdogDesktop;
  const url = 'data:image/png;base64,AAAA';
  let reads = 0;
  window.mixdogDesktop = {
    async invokeCapability() {
      if (++reads === 1) throw new Error('offline');
      return { value: { states: { idle: { file: 'idle.png', url } } } };
    },
  };
  const host = document.createElement('main');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    window.mixdogDesktop = previous;
  });
  const avatar = { kind: 'custom', states: { idle: 'idle.png' } };
  const show = () => act(async () => root.render(React.createElement(AgentAvatar, { agentId: 'reload', avatar })));
  await show();
  assert.ok(host.querySelector('svg'));
  await act(async () => root.render(null));
  await show();
  assert.equal(host.querySelector('img')?.getAttribute('src'), url);
});

test('reduced motion keeps every avatar on its still frame', async (t) => {
  const listeners = new Set();
  dom.window.matchMedia = () => ({
    matches: true,
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  });
  t.after(() => delete dom.window.matchMedia);
  const { shown } = await mount(t, [
    ['header', 'idle'],
    ['bubble', 'typing'],
  ]);
  assert.deepEqual(shown(), { header: 'still', bubble: 'still' });
});

test('a custom face: the moving state animates, a missing state uses idle, still and reduced show first frames', () => {
  const images = {
    idle: { url: 'data:image/gif;base64,IDLE', poster: 'data:image/png;base64,IDLE0' },
    typing: { url: 'data:image/png;base64,TYPE', poster: '' },
  };
  const image = (state) => images[state] ?? images.idle;
  assert.equal(customAvatarSource(image, 'typing', 'typing', false), images.typing.url);
  assert.equal(customAvatarSource(image, 'message', 'message', false), images.idle.url, 'message falls back to idle');
  assert.equal(customAvatarSource(image, 'typing', 'still', false), images.idle.poster, 'not on stage: idle, still');
  assert.equal(customAvatarSource(image, 'idle', 'still', true), images.idle.poster, 'reduced motion: the first frame');
  assert.equal(customAvatarSource(image, 'typing', 'still', true), images.typing.url, 'a still image is its own frame');
});

test('an independent avatar animates alongside the shared stage and pauses when hidden or reduced', async (t) => {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const render = (hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    return act(async () => {
      document.dispatchEvent(new dom.window.Event('visibilitychange'));
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(AgentAvatar, { key: 'row', agentId: 'row', avatar: pup, className: 'row', state: 'typing', priority: 2 }),
          React.createElement(AgentAvatar, {
            key: 'chat',
            agentId: 'chat',
            avatar: pup,
            className: 'chat',
            state: 'idle',
            independent: true,
          })
        )
      );
    });
  };
  t.after(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new dom.window.Event('visibilitychange'));
  });
  const shown = () =>
    Object.fromEntries([...host.querySelectorAll('svg')].map((svg) => [svg.classList[1], svg.dataset.state]));
  await render(false);
  assert.deepEqual(shown(), { row: 'typing', chat: 'idle' }, 'both sidebar row and independent chat face move');
  await render(true);
  assert.deepEqual(shown(), { row: 'still', chat: 'still' }, 'hidden document pauses both faces');
});

test('a custom avatar reattaches IntersectionObserver from placeholder svg to loaded img without freezing', async (t) => {
  const previousDesktop = window.mixdogDesktop;
  const previousIO = globalThis.IntersectionObserver;
  const observed = new Set();
  let ioCallback = null;
  globalThis.IntersectionObserver = class {
    constructor(cb) {
      ioCallback = cb;
    }
    observe(el) {
      observed.add(el);
    }
    unobserve(el) {
      observed.delete(el);
    }
  };
  let resolveImage;
  window.mixdogDesktop = {
    invokeCapability: () =>
      new Promise((resolve) => {
        resolveImage = resolve;
      }),
  };
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.mixdogDesktop = previousDesktop;
    globalThis.IntersectionObserver = previousIO;
  });
  const avatar = { kind: 'custom', states: { idle: 'idle-1234567890ab.webp' } };
  await act(async () => {
    root.render(React.createElement(AgentAvatar, { agentId: 'custom-io', avatar, state: 'idle', independent: true }));
  });
  const svg = host.querySelector('svg');
  assert.ok(svg, 'initial placeholder mascot renders');
  await act(async () => {
    resolveImage({
      value: {
        states: {
          idle: {
            file: 'idle-1234567890ab.webp',
            url: 'data:image/webp;base64,ANIM',
            poster: 'data:image/png;base64,POSTER',
          },
        },
      },
    });
  });
  const img = host.querySelector('img');
  assert.ok(img, 'loaded custom image replaces svg');
  // Simulate stale non-intersection event for the detached svg: must not freeze the new img.
  await act(async () => {
    ioCallback?.([{ target: svg, isIntersecting: false }]);
  });
  assert.equal(img.getAttribute('src'), 'data:image/webp;base64,ANIM', 'loaded img stays animated');
  assert.equal(observed.has(img), true, 'observer tracks the new img');
  assert.equal(observed.has(svg), false, 'detached svg is unobserved');
});

test('an independent avatar pauses under a parked conversation pane and resumes when unparked', async (t) => {
  // Real PaneWorkspace mounts .pane-conversation-slot with data-conversation-parked absent until parked.
  const slot = document.createElement('div');
  slot.className = 'pane-conversation-slot';
  document.body.append(slot);
  const root = createRoot(slot);
  t.after(async () => {
    await act(async () => root.unmount());
    slot.remove();
  });
  await act(async () => {
    root.render(React.createElement(AgentAvatar, { agentId: 'parked-bot', avatar: pup, state: 'idle', independent: true }));
  });
  assert.equal(slot.querySelector('svg')?.dataset.state, 'idle', 'active pane animates');
  await act(async () => {
    slot.setAttribute('data-conversation-parked', 'true');
    await Promise.resolve();
  });
  assert.equal(slot.querySelector('svg')?.dataset.state, 'still', 'parked pane pauses animation');
  await act(async () => {
    slot.removeAttribute('data-conversation-parked');
    await Promise.resolve();
  });
  assert.equal(slot.querySelector('svg')?.dataset.state, 'idle', 'unparked pane resumes animation');
  const plainHidden = document.createElement('div');
  plainHidden.setAttribute('hidden', '');
  document.body.append(plainHidden);
  const hiddenRoot = createRoot(plainHidden);
  t.after(async () => {
    await act(async () => hiddenRoot.unmount());
    plainHidden.remove();
  });
  await act(async () => {
    hiddenRoot.render(
      React.createElement(AgentAvatar, { agentId: 'hidden-bot', avatar: pup, state: 'idle', independent: true })
    );
  });
  assert.equal(plainHidden.querySelector('svg')?.dataset.state, 'still', 'plain [hidden] container pauses animation');
  await act(async () => {
    plainHidden.removeAttribute('hidden');
    await Promise.resolve();
  });
  assert.equal(plainHidden.querySelector('svg')?.dataset.state, 'idle', 'removing [hidden] resumes animation');
});

test('useArrivalPulse handles streaming-settled keys, key clears, scope switches, and pulseOnFirst', async (t) => {
  const { useArrivalPulse } = await import('./avatar-motion.ts');
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  let value = false;
  function Probe({ k, scope, suppressed, pulseOnFirst }) {
    value = useArrivalPulse(k, scope, suppressed, { durationMs: 30, pulseOnFirst });
    return null;
  }
  const show = (props) => act(async () => root.render(React.createElement(Probe, props)));
  await show({ k: '', scope: 's1', suppressed: false, pulseOnFirst: false });
  assert.equal(value, false);
  await show({ k: 'm1', scope: 's1', suppressed: false, pulseOnFirst: false });
  assert.equal(value, false, 'first history load does not pulse when pulseOnFirst is false');
  // Reply arrives while still busy (suppressed=true), then busy clears with the same key.
  await show({ k: 'm2', scope: 's1', suppressed: true, pulseOnFirst: false });
  assert.equal(value, false, 'suppressed while busy');
  await show({ k: 'm2', scope: 's1', suppressed: false, pulseOnFirst: false });
  assert.equal(value, true, 'busy-to-settled with unchanged new key still fires pulse');
  // Clearing the key mid-pulse resets active state and restoring the same key stays false.
  await show({ k: '', scope: 's1', suppressed: false, pulseOnFirst: false });
  assert.equal(value, false, 'clearing key resets pulse immediately');
  await show({ k: 'm2', scope: 's1', suppressed: false, pulseOnFirst: false });
  assert.equal(value, false, 'restoring already-seen key does not get stuck pulsing');
  await show({ k: 'm3', scope: 's1', suppressed: false, pulseOnFirst: false });
  assert.equal(value, true, 'subsequent new reply pulses');
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  assert.equal(value, false, 'pulse settles back to false after duration');
  await show({ k: 'm4', scope: 's2', suppressed: false, pulseOnFirst: true });
  assert.equal(value, false, 'switching scope resets without pulsing');
  await show({ k: '', scope: 's3', suppressed: true, pulseOnFirst: true });
  assert.equal(value, false);
  await show({ k: 'first', scope: 's3', suppressed: true, pulseOnFirst: true });
  assert.equal(value, false, 'first live reply suppressed until busy clears');
  await show({ k: 'first', scope: 's3', suppressed: false, pulseOnFirst: true });
  assert.equal(value, true, 'pulseOnFirst fires once busy clears');
  await show({ k: 'first', scope: 's3', suppressed: true, pulseOnFirst: true });
  assert.equal(value, false, 'suppressed cancels pulse immediately');
});

test('petPictureStates and petPictureForState resolve animated per-state images and fall back to idle/still', async () => {
  const { petPictureStates, petPictureForState } = await import('../shared/desktop-pet-art.ts');
  const avatar = {
    states: {
      idle: 'idle-0123456789ab.webp',
      typing: 'typing-0123456789ab.webp',
    },
  };
  const answer = {
    states: {
      idle: {
        file: 'idle-0123456789ab.webp',
        url: 'data:image/webp;base64,IDLE',
        poster: 'data:image/png;base64,IDLE0',
      },
      typing: {
        file: 'typing-0123456789ab.webp',
        url: 'data:image/webp;base64,TYPE',
        poster: 'data:image/png;base64,TYPE0',
      },
    },
  };
  const images = petPictureStates(avatar, answer);
  assert.ok(images);
  assert.equal(petPictureForState(avatar, images, 'idle', false), 'data:image/webp;base64,IDLE');
  assert.equal(petPictureForState(avatar, images, 'typing', false), 'data:image/webp;base64,TYPE');
  assert.equal(petPictureForState(avatar, images, 'message', false), 'data:image/webp;base64,IDLE');
  assert.equal(petPictureForState(avatar, images, 'typing', true), 'data:image/png;base64,TYPE0');
  assert.equal(petPictureStates(avatar, { states: {} }), null);
});
