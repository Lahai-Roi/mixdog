import { renderCount, resetRenderCount } from './test-support/react-render-count.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import {
  cancelLayoutFrame,
  createFrameCoordinator,
  hasPendingLayoutFrame,
  scheduleLayoutFrame,
} from './interaction-frame-scheduler.ts';
import { parseMarkdownToHast } from './markdown-ast.ts';
import { STREAM_FADE_DURATION_MS, StreamFadeTimeline } from './markdown-stream-fade.ts';
import MarkdownAstBody from './MarkdownAstBody.tsx';
import { useTranscriptTextReveal } from './use-transcript-text-reveal.ts';

test('frame coordinator runs read phase before write phase and same-frame writes queued during reads', () => {
  const scheduled = [];
  let cancelled = 0;
  let nextId = 1;
  const coordinator = createFrameCoordinator({
    requestFrame: (cb) => {
      const id = nextId++;
      scheduled.push({ id, cb });
      return id;
    },
    cancelFrame: () => {
      cancelled += 1;
    },
  });
  const readKey = {};
  const writeKey = {};
  const chainedWriteKey = {};
  const order = [];

  assert.equal(coordinator.hasPending(), false);
  coordinator.schedule(writeKey, (ts) => order.push(`write:${ts}`));
  coordinator.scheduleRead(readKey, (ts) => {
    order.push(`read:${ts}`);
    coordinator.schedule(chainedWriteKey, (writeTs) => order.push(`chained:${writeTs}`));
  });
  assert.equal(coordinator.hasPending(), true);
  assert.equal(scheduled.length, 1, 'read and write share one animation frame');

  scheduled.shift().cb(42);
  assert.deepEqual(order, ['read:42', 'write:42', 'chained:42']);
  assert.equal(scheduled.length, 0, 'write queued during read phase does not request a second frame');
  assert.equal(coordinator.hasPending(), false);

  const cancelKey = {};
  coordinator.scheduleRead(cancelKey, () => order.push('never'));
  assert.equal(coordinator.hasPending(), true);
  coordinator.cancelRead(cancelKey);
  assert.equal(coordinator.hasPending(), false);
  assert.equal(cancelled, 1);
});

test('a write asked for while only reads wait keeps the frame it asked for; one a read asks for runs with it', () => {
  const scheduled = new Map();
  let next = 1;
  const coordinator = createFrameCoordinator({
    requestFrame: (cb) => scheduled.set(next, cb) && next++,
    cancelFrame: (id) => scheduled.delete(id),
  });
  const run = (at) => {
    const [id, cb] = [...scheduled][0];
    scheduled.delete(id);
    cb(at);
  };
  const order = [];
  const [read, write, chained] = [{}, {}, {}];
  coordinator.scheduleRead(read, (at) => {
    order.push(`read:${at}`);
    coordinator.schedule(chained, () => order.push(`chained:${at}`));
  });
  coordinator.schedule(write, (at) => order.push(`write:${at}`));
  assert.equal(scheduled.size, 2);
  run(1);
  assert.deepEqual(order, ['read:1', 'chained:1']);
  run(2);
  assert.deepEqual(order, ['read:1', 'chained:1', 'write:2']);
  assert.equal(coordinator.hasPending(), false);

  // A write let go leaves the read waiting with it its frame.
  coordinator.schedule(write, () => order.push('never'));
  coordinator.scheduleRead(read, (at) => order.push(`read:${at}`));
  coordinator.cancel(write);
  assert.equal(scheduled.size, 1);
  run(3);
  assert.deepEqual(order.slice(3), ['read:3']);
  assert.equal(coordinator.hasPending(), false);
});

test('what settles a view runs before the frame reads it, once, and asks for no frame of its own', () => {
  const scheduled = [];
  const coordinator = createFrameCoordinator({ requestFrame: (cb) => scheduled.push(cb), cancelFrame: () => {} });
  const order = [];
  const [settle, read, write] = [{}, {}, {}];
  coordinator.settleBeforeReads(settle, () => order.push('settle'));
  assert.equal(scheduled.length, 0, 'no frame is asked for');
  coordinator.schedule(write, () => order.push('write'));
  scheduled.shift()(1);
  assert.deepEqual(order, ['write'], 'a frame that reads nothing leaves the view to its own settling');
  coordinator.scheduleRead(read, () => order.push('read'));
  scheduled.shift()(2);
  coordinator.scheduleRead(read, () => order.push('read'));
  scheduled.shift()(3);
  assert.deepEqual(order, ['write', 'settle', 'read', 'read']);
  coordinator.settleBeforeReads(settle, () => order.push('never'));
  coordinator.cancelSettle(settle);
  coordinator.scheduleRead(read, () => order.push('read'));
  scheduled.shift()(4);
  assert.equal(order.includes('never'), false, 'settled meanwhile, it is not settled again');
});

test('host-element stream fades and table cells skip wrapper components and preserve sibling DOM identity', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement'] });
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const text = 'Hello **bold** world\n\n| 영문 | 漢字 |\n| --- | --- |\n| en | かな |\n';
  const timeline = new StreamFadeTimeline();
  timeline.commit(timeline.read(text, clock));
  const ast = parseMarkdownToHast(text);

  resetRenderCount();
  await act(async () =>
    root.render(
      React.createElement(MarkdownAstBody, {
        root: ast,
        copyControl: () => null,
        fadeTimeline: timeline,
      })
    )
  );
  const { names } = renderCount();
  assert.equal(names.StreamFadeWord, undefined, 'no StreamFadeWord wrapper component rendered');
  assert.equal(names.StreamFadeBox, undefined, 'no StreamFadeBox wrapper component rendered');
  assert.equal(names.MarkdownTableCell, undefined, 'no MarkdownTableCell wrapper component rendered');

  const strongBefore = document.querySelector('strong');
  assert.ok(strongBefore, 'strong element mounted');
  assert.ok(document.querySelectorAll('mx-fade[data-stream-fade]').length > 0, 'host mx-fade wrappers rendered');
  assert.equal(
    document.querySelectorAll('th[data-cjk], td[data-cjk]').length,
    2,
    'Han/Kana cells marked with data-cjk'
  );
  assert.equal(
    document.querySelectorAll('th:not([data-cjk]), td:not([data-cjk])').length,
    2,
    'Latin/Hangul cells omit data-cjk'
  );

  clock += STREAM_FADE_DURATION_MS + 1;
  await act(async () => t.mock.timers.tick(STREAM_FADE_DURATION_MS + 1));

  assert.equal(document.querySelectorAll('mx-fade[data-stream-fade]').length, 0, 'fade wrappers unwrapped on expiry');
  assert.equal(document.querySelector('strong'), strongBefore, 'sibling element identity preserved after fade ends');
  timeline.dispose();
});

test('timeline fade expiry coalesces into a pending layout frame and unwraps multiple bodies in one commit', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement'] });
  let clock = 2000;
  t.mock.method(performance, 'now', () => clock);
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const frames = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  let rafId = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = rafId++;
    frames.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const idx = frames.findIndex((entry) => entry.id === id);
    if (idx >= 0) frames.splice(idx, 1);
  };
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  });

  const first = 'First block';
  const second = 'Second block';
  const full = `${first}\n\n${second}`;
  const timeline = new StreamFadeTimeline();
  timeline.commit(timeline.read(full, clock));
  const astA = parseMarkdownToHast(first);
  const astB = parseMarkdownToHast(second);

  await act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(MarkdownAstBody, {
          root: astA,
          copyControl: () => null,
          fadeTimeline: timeline,
          fadeOffset: 0,
          fadeFrom: 0,
          fadeEnd: first.length,
        }),
        React.createElement(MarkdownAstBody, {
          root: astB,
          copyControl: () => null,
          fadeTimeline: timeline,
          fadeOffset: first.length + 2,
          fadeFrom: first.length + 2,
          fadeEnd: full.length,
        })
      )
    )
  );
  assert.equal(document.querySelectorAll('[data-stream-fade]').length, 2, 'both bodies fading');

  // Queue an unrelated layout frame so expiry coalesces into that frame instead of committing immediately.
  const peerKey = {};
  let peerRan = false;
  scheduleLayoutFrame(peerKey, () => {
    peerRan = true;
  });
  assert.equal(hasPendingLayoutFrame(), true);

  resetRenderCount();
  clock += STREAM_FADE_DURATION_MS + 1;
  await act(async () => t.mock.timers.tick(STREAM_FADE_DURATION_MS + 1));
  assert.equal(renderCount().commits, 0, 'expiry waited for the pending layout frame');
  assert.equal(document.querySelectorAll('[data-stream-fade]').length, 2, 'still wrapped before frame flush');

  await act(async () => {
    for (const frame of frames.splice(0)) frame.cb(clock);
  });
  assert.equal(peerRan, true);
  assert.equal(renderCount().commits, 1, 'both expiring bodies settled in one commit');
  assert.equal(document.querySelectorAll('[data-stream-fade]').length, 0, 'all fade wrappers cleared');

  cancelLayoutFrame(peerKey);
  timeline.dispose();
});

test('a paced reveal commits on exactly the frames that show more, paying back a long word, holding one still arriving and draining', async (t) => {
  const { root } = installTestDom(t, {
    rootId: 'root',
    jsdom: { pretendToBeVisual: true },
    expose: ['HTMLElement'],
  });
  let clock = 3000;
  t.mock.method(performance, 'now', () => clock);

  const frames = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  let rafId = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = rafId++;
    frames.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const idx = frames.findIndex((entry) => entry.id === id);
    if (idx >= 0) frames.splice(idx, 1);
  };
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  });

  const key = 'reveal-hold-noop-test';
  let latestText = '';
  function Probe({ text, streaming }) {
    const revealed = useTranscriptTextReveal({ key, text, streaming, paced: true, source: 1 });
    latestText = revealed.text;
    return React.createElement('span', null, revealed.text);
  }

  const show = (text, streaming) => act(async () => root.render(React.createElement(Probe, { text, streaming })));
  /** Runs the queued frames until none is queued or `done()`: how many showed more, and how many nothing. */
  const run = async (done = () => false) => {
    const counts = { more: 0, nothing: 0 };
    for (let at = 0; at < 200 && frames.length > 0 && !done(); at += 1) {
      const before = latestText;
      resetRenderCount();
      clock += 20;
      await act(async () => {
        for (const frame of frames.splice(0)) frame.cb(clock);
      });
      const grew = latestText !== before;
      assert.equal(
        renderCount().commits > 0,
        grew,
        `frame ${at}: ${JSON.stringify(before)} -> ${JSON.stringify(latestText)}`
      );
      counts[grew ? 'more' : 'nothing'] += 1;
    }
    return counts;
  };

  await show('Hi supercalifragilistic next word here', true);
  assert.ok(frames.length > 0, 'paced reveal queued an animation frame');
  await run(() => latestText.includes('supercalifragilistic'));
  assert.ok(latestText.includes('supercalifragilistic'), 'long word revealed whole');
  // What the word showed past its share is paid back by frames that show nothing.
  const paid = await run(() => latestText.endsWith('here'));
  assert.ok(paid.nothing > 0 && paid.more > 0, JSON.stringify(paid));
  await show('Hi supercalifragilistic next word here and a wonderf', true);
  await run();
  await show('Hi supercalifragilistic next word here and a wonderful day to come', false);
  await run();
  assert.equal(
    latestText,
    'Hi supercalifragilistic next word here and a wonderful day to come',
    'all of it shows at the end'
  );

  await act(async () => root.unmount());
  assert.equal(frames.length, 0, 'unmounting cancels pending reveal frame');
});
