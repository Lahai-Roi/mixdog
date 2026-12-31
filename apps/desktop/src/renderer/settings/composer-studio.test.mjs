import assert from 'node:assert/strict';
import test from 'node:test';
import { PHONE_UA } from '../test-support/phone-pane-dom.mjs';
import { installTestDom } from '../test-support/test-dom.mjs';

const { restore } = installTestDom(null, {
  jsdom: { pretendToBeVisual: true },
  expose: ['navigator', 'Node', 'Element', 'HTMLElement', 'MutationObserver', 'getComputedStyle'],
  globals: {
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  },
});
test.after(() => restore());
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.mixdogDesktop = {};

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ComposerStudioPanel } = await import('./composer-studio.tsx');

async function open(t, { phone }) {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: phone ? PHONE_UA : 'Electron' });
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () => root.render(React.createElement(ComposerStudioPanel, { snapshot: null })));
  const looks = () => [...host.querySelectorAll('.composer-studio-looks button')];
  const press = (button) => act(async () => button.click());
  return {
    names: () => looks().map((button) => button.textContent),
    pressed: () => looks().find((button) => button.getAttribute('aria-pressed') === 'true')?.textContent,
    pick: (name) => press(looks().find((button) => button.textContent === name)),
    newTask: () => press(host.querySelectorAll('.composer-studio-stage .mx-segments button')[1]),
    /** What Freedog's thumb draws over and under the field. */
    thumb: () => {
      const thumb = host.querySelector('.composer-studio-thumb[data-look="freedog"]');
      return {
        island: thumb.querySelector(':scope > i:not([data-bar], [data-start])') !== null,
        pickers: thumb.querySelector(':scope > [data-start]') !== null,
        below: thumb.querySelectorAll(':scope > span > i').length,
      };
    },
    in: (place) =>
      [...host.querySelectorAll(`[data-place="${place}"] [data-studio-id]`)].map((item) => item.dataset.studioId),
  };
}

for (const phone of [false, true]) {
  test(`the ${phone ? 'phone' : 'PC'} page shows Freedog first and pressed, and goes back to it`, async (t) => {
    const page = await open(t, { phone });
    const field = phone ? 'composer-left' : 'composer-right';
    assert.deepEqual(page.names(), ['Freedog', 'Simple', 'Normal', 'Detailed', 'Two rows']);
    assert.equal(page.pressed(), 'Freedog');
    assert.deepEqual(page.thumb(), { island: true, pickers: false, below: 2 });
    assert.ok(page.in(field).includes('model'));
    await page.pick('Simple');
    assert.equal(page.pressed(), 'Simple');
    assert.deepEqual(page.in(field), []);
    await page.pick('Freedog');
    assert.equal(page.pressed(), 'Freedog');
    assert.ok(page.in(field).includes('model'));

    await page.newTask();
    assert.deepEqual(page.names(), ['Freedog', 'Normal', 'Two rows']);
    assert.equal(page.pressed(), 'Freedog');
    assert.deepEqual(page.thumb(), { island: false, pickers: phone, below: phone ? 0 : 2 });
    assert.deepEqual(page.in(field), ['model']);
    assert.ok(page.in(phone ? 'island-start' : 'below-left').includes('project'));
  });
}
