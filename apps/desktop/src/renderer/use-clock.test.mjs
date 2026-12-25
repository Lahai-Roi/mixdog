import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S1: off-screen clock ignores unrelated scrolls, coalesces ancestor scrolls to once per frame, and catches up when scrolled into view', async (t) => {
  const { window, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
    expose: ['HTMLElement', 'Node', 'Event', 'DOMRect', 'getComputedStyle'],
  });
  let root = null;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    restore();
  });

  // Deterministic frame queue so the test counts frames and layout reads without sleeping.
  const frames = [];
  let nextFrameId = 1;
  const scheduled = new Map();
  const fakeRaf = (cb) => {
    const id = nextFrameId++;
    scheduled.set(id, cb);
    frames.push(id);
    return id;
  };
  const fakeCaf = (id) => {
    scheduled.delete(id);
  };
  globalThis.requestAnimationFrame = fakeRaf;
  globalThis.cancelAnimationFrame = fakeCaf;
  window.requestAnimationFrame = fakeRaf;
  window.cancelAnimationFrame = fakeCaf;

  const flushFrames = async () => {
    const entries = [...scheduled.entries()];
    scheduled.clear();
    await act(async () => {
      for (const [, cb] of entries) cb(performance.now());
    });
  };

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { catchUpClocks, useClock } = await import('./use-clock.ts');

  const container = document.createElement('div');
  const unrelated = document.createElement('div');
  const outer = document.createElement('div');
  const scroller = document.createElement('div');
  scroller.style.overflowY = 'auto';
  const host = document.createElement('div');
  scroller.append(host);
  outer.append(scroller);
  container.append(outer, unrelated);
  document.body.append(container);

  let clockRect = new window.DOMRect(0, 500, 80, 20);
  const scrollerRect = new window.DOMRect(0, 0, 200, 200);

  let styleReads = 0;
  let rectReads = 0;
  const origGetComputedStyle = window.getComputedStyle.bind(window);
  const countedGetComputedStyle = (el) => {
    styleReads += 1;
    return origGetComputedStyle(el);
  };
  globalThis.getComputedStyle = countedGetComputedStyle;
  window.getComputedStyle = countedGetComputedStyle;
  scroller.getBoundingClientRect = () => {
    rectReads += 1;
    return scrollerRect;
  };

  let clockNode = null;
  function ClockProbe() {
    const ref = useRef(null);
    const now = useClock(true, ref);
    return React.createElement(
      'span',
      {
        ref: (node) => {
          ref.current = node;
          if (node && node !== clockNode) {
            clockNode = node;
            node.getBoundingClientRect = () => {
              rectReads += 1;
              return clockRect;
            };
          }
        },
      },
      String(now)
    );
  }

  root = createRoot(host);
  await act(async () => root.render(React.createElement(ClockProbe)));
  const initialText = host.textContent;

  // One interval tick marks the off-screen clock as owed and attaches sight watchers.
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(host.textContent, initialText, 'off-screen clock did not tick');

  // 1) Scrolling an unrelated container must not walk ancestors or read styles/layout.
  styleReads = 0;
  rectReads = 0;
  frames.length = 0;
  for (let i = 0; i < 10; i += 1) {
    unrelated.dispatchEvent(new window.Event('scroll', { bubbles: false }));
  }
  await flushFrames();
  assert.equal(styleReads, 0, `unrelated scrolls read computed style ${styleReads} times`);
  assert.equal(rectReads, 0, `unrelated scrolls read layout rects ${rectReads} times`);
  assert.equal(frames.length, 0, `unrelated scrolls scheduled ${frames.length} frames`);

  // 2) Multiple scroll events on the clock's own scroll ancestor coalesce within one frame
  //    (leading check runs at once; burst scrolls in the same frame defer to one frame flush).
  styleReads = 0;
  rectReads = 0;
  frames.length = 0;
  for (let i = 0; i < 10; i += 1) {
    await act(async () => scroller.dispatchEvent(new window.Event('scroll', { bubbles: false })));
  }
  assert.equal(rectReads, 2, `10 burst scrolls should run only 1 leading check (2 rect reads), got ${rectReads}`);
  assert.equal(frames.length, 1, `10 burst scrolls should schedule 1 trailing frame, got ${frames.length}`);

  // Scroll the clock into view before the trailing frame flushes.
  clockRect = new window.DOMRect(0, 50, 80, 20);
  await flushFrames();
  assert.equal(Number(host.textContent), Number(initialText) + 1000, 'clock catches up on the trailing frame');
  assert.equal(rectReads, 4, `expected 4 total rect reads (leading + trailing), got ${rectReads}`);

  // 3) Single scroll bringing an off-screen clock into view catches up immediately.
  clockRect = new window.DOMRect(0, 500, 80, 20);
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(Number(host.textContent), Number(initialText) + 1000, 'off-screen again');
  clockRect = new window.DOMRect(0, 50, 80, 20);
  await act(async () => scroller.dispatchEvent(new window.Event('scroll', { bubbles: false })));
  assert.equal(Number(host.textContent), Number(initialText) + 2000, 'single scroll updates at once');

  // 4) Direct catchUpClocks() catches up synchronously (e.g. when a fold opens).
  clockRect = new window.DOMRect(0, 500, 80, 20);
  await act(async () => t.mock.timers.tick(1000));
  clockRect = new window.DOMRect(0, 50, 80, 20);
  await act(async () => catchUpClocks());
  assert.equal(Number(host.textContent), Number(initialText) + 3000, 'direct catchUpClocks updates at once');
});
