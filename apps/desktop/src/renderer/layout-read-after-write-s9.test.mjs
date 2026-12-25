import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S9: useTabRunWidth reads layout before writing data-geometry-snap on resize', async (t) => {
  let resizeCb = null;
  class CapturingResizeObserver {
    constructor(cb) {
      resizeCb = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
    expose: ['HTMLElement', 'Element', 'Node', 'Event'],
    globals: { ResizeObserver: CapturingResizeObserver },
  });

  const { useTabRunWidth } = await import('./workspace-tab-strip-state.ts');
  let shellEl = null;
  let lastWidth = 0;

  function Probe() {
    const shellRef = useRef(null);
    const sizeRun = useRef(() => false);
    lastWidth = useTabRunWidth(shellRef, 3, true, sizeRun);
    return React.createElement(
      'div',
      {
        ref: (node) => {
          shellRef.current = node;
          shellEl = node;
        },
        className: 'workspace-tabs-shell',
      },
      React.createElement('button', { type: 'button', className: 'workspace-tab-home' }),
      React.createElement('button', { type: 'button', className: 'workspace-tab-new' }),
      React.createElement('div', { className: 'workspace-tabs-trailing' })
    );
  }

  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });
  await act(async () => root.render(React.createElement(Probe)));
  assert.ok(shellEl && resizeCb);

  const ops = [];
  const recordRead = (name, val) => () => {
    ops.push(`read:${name}`);
    return val;
  };
  Object.defineProperty(shellEl, 'clientWidth', { configurable: true, get: recordRead('clientWidth', 500) });
  const home = shellEl.querySelector('.workspace-tab-home');
  const add = shellEl.querySelector('.workspace-tab-new');
  const trailing = shellEl.querySelector('.workspace-tabs-trailing');
  Object.defineProperty(home, 'offsetWidth', { configurable: true, get: recordRead('home', 32) });
  Object.defineProperty(add, 'offsetWidth', { configurable: true, get: recordRead('new', 32) });
  Object.defineProperty(trailing, 'offsetWidth', { configurable: true, get: recordRead('trailing', 96) });
  const origDataset = shellEl.dataset;
  Object.defineProperty(shellEl, 'dataset', {
    configurable: true,
    get: () =>
      new Proxy(origDataset, {
        set(target, prop, value) {
          if (prop === 'geometrySnap') ops.push('write:geometrySnap');
          target[prop] = value;
          return true;
        },
        deleteProperty(target, prop) {
          return Reflect.deleteProperty(target, prop);
        },
      }),
  });

  ops.length = 0;
  await act(async () => resizeCb([{ target: shellEl }]));
  assert.equal(lastWidth, 340);
  const firstWrite = ops.indexOf('write:geometrySnap');
  assert.ok(firstWrite >= 0, 'geometrySnap was written');
  const readsAfterWrite = ops.slice(firstWrite + 1).filter((entry) => entry.startsWith('read:'));
  assert.equal(
    readsAfterWrite.length,
    0,
    `expected 0 layout reads after data-geometry-snap write, got ${readsAfterWrite.length} (${ops.join(', ')})`
  );
  assert.ok(window);
});

test('S9: markLineStarts finishes all layout reads before toggling data-line-start attributes', async (t) => {
  const { document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node'],
  });
  t.after(restore);

  const { markLineStarts } = await import('./composer-island-layout.ts');
  const pill = document.createElement('div');
  const ops = [];
  const rows = [
    { top: 0, height: 24 },
    { top: 0, height: 24 },
    { top: 28, height: 24 },
    { top: 28, height: 24 },
    { top: 56, height: 24 },
  ];
  for (const [index, box] of rows.entries()) {
    const child = document.createElement('span');
    child.getClientRects = () => {
      ops.push(`read:rects:${index}`);
      return [{ top: box.top, height: box.height }];
    };
    Object.defineProperty(child, 'offsetTop', {
      configurable: true,
      get: () => {
        ops.push(`read:top:${index}`);
        return box.top;
      },
    });
    Object.defineProperty(child, 'offsetHeight', {
      configurable: true,
      get: () => {
        ops.push(`read:height:${index}`);
        return box.height;
      },
    });
    const origToggle = child.toggleAttribute.bind(child);
    child.toggleAttribute = (name, force) => {
      ops.push(`write:${name}:${index}`);
      return origToggle(name, force);
    };
    pill.append(child);
  }

  markLineStarts(pill);
  assert.deepEqual(
    [...pill.children].map((el) => el.hasAttribute('data-line-start')),
    [false, false, true, false, true]
  );
  const firstWrite = ops.findIndex((entry) => entry.startsWith('write:'));
  assert.ok(firstWrite > 0, 'at least one line-start attribute was written');
  const readsAfterWrite = ops.slice(firstWrite + 1).filter((entry) => entry.startsWith('read:'));
  assert.equal(
    readsAfterWrite.length,
    0,
    `expected 0 layout reads after first attribute write, got ${readsAfterWrite.length} (${ops.join(', ')})`
  );
});
