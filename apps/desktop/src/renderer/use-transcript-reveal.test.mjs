import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import { takeScrollWrite } from './own-scroll-writes';
import {
  TRANSCRIPT_REVEAL_READER_BOUND_MS,
  TRANSCRIPT_REVEAL_SETTLE_BOUND_MS,
  useTranscriptReveal,
} from './use-transcript-reveal';

// Longer than any settle bound: elapsed time never puts a visit up before its reader is placed.
const LONG_MS = 60_000;

// A visit is shown once its rows are mounted where they rest: its reader where the visit puts it (on the end, or on its
// place's row) and the rows in view at their final boxes. In its commit when that holds there, else in the frame it
// does. What changes out of view, or arrives later, is the list's anchor's to keep, never a hold.
function mount(t, { scrollHeight = 100, pinned = false, draft = false, hasScrollGesture = () => false } = {}) {
  let now = 0;
  let frameId = 0;
  const frames = new Map();
  const { root, document } = installTestDom(t, {
    html: '<!doctype html><div id="root"></div><section id="scope"><span hidden data-entry-pending></span><div id="viewport"><div id="content" style="height:100px"><div class="transcript-virtual-row" data-index="0" data-timeline-key="r0" style="top:0px"></div></div></div></section>',
    rootId: 'root',
    globals: {
      requestAnimationFrame(callback) {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame(id) {
        frames.delete(id);
      },
    },
  });
  t.mock.method(performance, 'now', () => now);
  const viewport = { current: document.getElementById('viewport') };
  const content = { current: document.getElementById('content') };
  // The viewport rests at scrollTop 0: a taller content is read off its end.
  Object.defineProperties(viewport.current, {
    clientHeight: { value: 100 },
    scrollHeight: { get: () => scrollHeight },
  });
  const waits = { current: null };
  let revealed = false;
  let identity = 'entry';
  // The pane's count of the times it put the conversation up (pane-presentation.ts): each is a visit of its own.
  let visit = 0;
  let placed = true;
  let provisional = false;
  let enabled = true;
  function Harness() {
    revealed = useTranscriptReveal({
      identity,
      visit,
      pinned,
      placed: () => placed,
      provisional,
      enabled,
      draft,
      viewport,
      content,
      hasScrollGesture,
      waits,
    });
    return null;
  }
  const render = () => act(() => root.render(React.createElement(Harness)));
  render();
  const tick = (time) => {
    now = time;
    act(() => {
      const scheduled = [...frames.values()];
      frames.clear();
      scheduled.forEach((callback) => {
        callback(time);
      });
    });
  };
  return {
    document,
    tick,
    waits,
    revealed: () => revealed,
    /** The commit's microtasks run: where the commit's own position is read. */
    settleCommit: () => act(async () => {}),
    visit: (next) => {
      identity = next;
      render();
    },
    /** The pane puts the same timeline up again. */
    again: () => {
      visit += 1;
      render();
    },
    authoritative: () => {
      provisional = false;
      render();
    },
    preview: () => {
      provisional = true;
      render();
    },
    /** The list's rows are in hand (`enabled`), or not yet. */
    rows: (next) => {
      enabled = next;
      render();
    },
    scrollOffEnd: () => {
      scrollHeight = 300;
    },
    scrollToEnd: () => {
      scrollHeight = 100;
    },
    place: (next) => {
      placed = next;
    },
    framesAsked: () => frames.size,
  };
}

test('a visit whose reader is placed is revealed in its commit, before any frame callback, and asks no frame after', async (t) => {
  const entry = mount(t);
  assert.equal(entry.revealed(), false, 'never painted before its microtasks ran');
  await entry.settleCommit();
  assert.equal(entry.revealed(), true);
  assert.equal(entry.framesAsked(), 0);
});

/** The row of `entry` (its only one) is `box` high from the top of a view 100 px high, still to parse its body. */
function pendingRow(entry, box) {
  const { document } = entry;
  document.getElementById('viewport').getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100 });
  const row = document.querySelector('[data-index="0"]');
  row.getBoundingClientRect = () => box;
  const marker = document.createElement('span');
  marker.hidden = true;
  marker.setAttribute('data-transcript-pending', '');
  row.append(marker);
  return marker;
}

test('the rows in view rest at their final boxes: a body in view still to parse, or sizes to relearn, hold the visit until they settle', async (t) => {
  const entry = mount(t);
  const marker = pendingRow(entry, { height: 140, top: 0, bottom: 140 });
  const view = entry.document.getElementById('viewport');
  view.setAttribute('data-transcript-relearn', '');
  entry.visit('other');
  await entry.settleCommit();
  assert.equal(entry.revealed(), false, 'a body in view is still to parse');
  marker.remove();
  entry.tick(16);
  assert.equal(entry.revealed(), false, 'sizes are still to relearn');
  view.removeAttribute('data-transcript-relearn');
  entry.tick(32);
  assert.equal(entry.revealed(), true, 'shown in the frame they settle');
});

test('a body covered by the composer does not delay entry, but a partially visible one does', async (t) => {
  const entry = mount(t);
  const view = entry.document.getElementById('viewport');
  view.style.setProperty('--transcript-dock-inset', '30px');
  const box = { height: 25, top: 70, bottom: 95 };
  const marker = pendingRow(entry, box);
  await entry.settleCommit();
  assert.equal(entry.revealed(), true, 'entire body below the visible edge');
  box.top = 69;
  box.bottom = 94;
  entry.again();
  await entry.settleCommit();
  assert.equal(entry.revealed(), false, 'one pixel of the pending row visible');
  marker.remove();
  entry.tick(16);
  assert.equal(entry.revealed(), true);
});

test('what lies out of view or arrives later holds nothing: a body above the view, dock chrome undecided', async (t) => {
  const entry = mount(t);
  pendingRow(entry, { height: 140, top: -200, bottom: -60 });
  entry.visit('other');
  await entry.settleCommit();
  assert.ok(entry.document.querySelector('[data-entry-pending]'), 'the dock chrome is still undecided');
  assert.equal(entry.revealed(), true);
});

test('returning to a session after an interrupted entry waits for its own reveal again', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  assert.equal(entry.revealed(), true);
  entry.place(false);
  entry.visit('other');
  entry.tick(16);
  assert.equal(entry.revealed(), false, 'the incoming entry is not placed yet');
  entry.visit('entry');
  assert.equal(entry.revealed(), false, 'an earlier reveal never carries over to a new visit');
  entry.place(true);
  entry.tick(32);
  assert.equal(entry.revealed(), true);
});

test('the same timeline put up again by its pane is shown in that commit, before it paints, when its rows kept their boxes', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  entry.again();
  assert.equal(entry.revealed(), false, 'the visit is looked at before it is shown');
  await entry.settleCommit();
  assert.equal(entry.revealed(), true, 'shown in the commit that puts it up again');
  assert.equal(entry.framesAsked(), 0, 'and it asks no frame');
});

test('the same timeline put up again after its rows must lay out anew is shown once they have', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  const view = entry.document.getElementById('viewport');
  view.setAttribute('data-transcript-relearn', '');
  entry.again();
  await entry.settleCommit();
  assert.equal(entry.revealed(), false, 'its rows relearn their sizes');
  view.removeAttribute('data-transcript-relearn');
  entry.tick(16);
  assert.equal(entry.revealed(), true);
});

test('a visit that follows its end waits for its end pin inside the reader bound, then snaps to end and reveals', async (t) => {
  const entry = mount(t, { pinned: true, scrollHeight: 300 });
  await entry.settleCommit();
  entry.tick(16);
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 1);
  assert.equal(entry.revealed(), false, 'the end pin has not placed the tail');
  assert.deepEqual(entry.waits.current, ['reader'], 'its diagnostic names the reader');
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS);
  assert.equal(entry.revealed(), true, 'revealed once the reader bound passes');
  const view = entry.document.getElementById('viewport');
  assert.equal(view.scrollTop, 200, 'snapped to the end before revealing');
});

// At fractional display scaling the end pin's whole-pixel write can leave the reader short of the end by a fraction of a
// pixel or two: the follow logic counts that as the end (transcript-follow-rules.ts END_TOLERANCE_PX).
test('a visit that follows its end is revealed when its end pin lands within the end tolerance', async (t) => {
  const entry = mount(t, { pinned: true, scrollHeight: 101.5 });
  await entry.settleCommit();
  entry.tick(16);
  assert.equal(entry.revealed(), true);
});

test('a visit handed a place waits inside the reader bound, then reveals if placement never completes', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  entry.place(false);
  entry.visit('other');
  await entry.settleCommit();
  entry.tick(16);
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 1);
  assert.equal(entry.revealed(), false);
  entry.place(true);
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 1 + 16);
  assert.equal(entry.revealed(), true);
});

test("a reader's scroll in this visit owns the position: a visit off its end is revealed", async (t) => {
  let gesture = false;
  const entry = mount(t, { pinned: true, scrollHeight: 300, hasScrollGesture: () => gesture });
  await entry.settleCommit();
  entry.tick(16);
  assert.equal(entry.revealed(), false, 'the end pin has not placed the tail');
  gesture = true;
  entry.tick(32);
  assert.equal(entry.revealed(), true);
});

test("a reader's scroll from an earlier visit owns nothing of this one", async (t) => {
  let gesture = false;
  const entry = mount(t, { hasScrollGesture: () => gesture });
  await entry.settleCommit();
  entry.place(false);
  gesture = true;
  entry.visit('other');
  await entry.settleCommit();
  entry.tick(16);
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 100);
  assert.equal(entry.revealed(), false, 'the gesture under way when the visit began is not its reader');
  assert.deepEqual(entry.waits.current, ['reader']);
  gesture = false;
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 84);
  gesture = true;
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 68);
  assert.equal(entry.revealed(), true, 'a gesture made in this visit owns it');
});

test('a stored preview is not revealed until the live frame arrives', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  entry.preview();
  entry.again();
  await entry.settleCommit();
  entry.tick(LONG_MS);
  assert.equal(entry.revealed(), false);
  entry.authoritative();
  await entry.settleCommit();
  assert.equal(entry.revealed(), true);
});

test('a draft is revealed at once', (t) => {
  const entry = mount(t, { draft: true, pinned: true, scrollHeight: 300 });
  assert.equal(entry.revealed(), true);
});

test('a pending visible entry layout holds reveal through microtask and frames until TranscriptList commits ready', async (t) => {
  const entry = mount(t, { pinned: true, scrollHeight: 100 });
  const space = entry.document.getElementById('content');
  space.setAttribute('data-entry-layout', 'pending');
  entry.visit('uncommitted-window');
  await entry.settleCommit();
  assert.equal(entry.revealed(), false, 'held while visible list geometry is pending');
  assert.deepEqual(entry.waits.current, ['layout']);
  entry.tick(16);
  assert.equal(entry.revealed(), false, 'still held across rAF while pending');
  space.setAttribute('data-entry-layout', 'ready');
  entry.tick(32);
  assert.equal(entry.revealed(), true, 'revealed immediately once entry layout commits ready');
});

test('clearing relearn before a requested window commits stays held via data-entry-layout', async (t) => {
  const entry = mount(t, { pinned: true, scrollHeight: 100 });
  const view = entry.document.getElementById('viewport');
  const space = entry.document.getElementById('content');
  view.setAttribute('data-transcript-relearn', '');
  space.setAttribute('data-entry-layout', 'pending');
  entry.visit('relearn-window');
  await entry.settleCommit();
  assert.equal(entry.revealed(), false);
  assert.deepEqual(entry.waits.current, ['relearn']);
  view.removeAttribute('data-transcript-relearn');
  entry.tick(16);
  assert.equal(entry.revealed(), false, 'removing relearn marker cannot reveal before the new window commits');
  assert.deepEqual(entry.waits.current, ['layout']);
  space.setAttribute('data-entry-layout', 'ready');
  entry.tick(32);
  assert.equal(entry.revealed(), true);
});

test('rows that never settle in view are shown at the settle bound, not before', async (t) => {
  const entry = mount(t);
  pendingRow(entry, { height: 140, top: 0, bottom: 140 });
  const view = entry.document.getElementById('viewport');
  view.setAttribute('data-transcript-relearn', '');
  entry.visit('other');
  await entry.settleCommit();
  entry.tick(TRANSCRIPT_REVEAL_SETTLE_BOUND_MS - 1);
  assert.equal(entry.revealed(), false, 'still settling inside the bound');
  assert.deepEqual(entry.waits.current, ['relearn']);
  entry.tick(TRANSCRIPT_REVEAL_SETTLE_BOUND_MS);
  assert.equal(entry.revealed(), true, 'shown as it stands once the bound passes');
});

test('the settle bound counts from the first look at the rows, not from the visit', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  entry.document.getElementById('viewport').setAttribute('data-transcript-relearn', '');
  entry.rows(false);
  entry.visit('late-rows');
  entry.tick(LONG_MS);
  entry.rows(true);
  await entry.settleCommit();
  entry.tick(LONG_MS + 16);
  assert.equal(entry.revealed(), false, 'rows that arrive late still get the whole bound to settle');
  entry.tick(LONG_MS + TRANSCRIPT_REVEAL_SETTLE_BOUND_MS);
  assert.equal(entry.revealed(), true);
});

test('a visit stuck on reader past the reader bound reveals even when rows are still settling', async (t) => {
  const entry = mount(t);
  await entry.settleCommit();
  entry.place(false);
  entry.document.getElementById('viewport').setAttribute('data-transcript-relearn', '');
  entry.visit('other');
  await entry.settleCommit();
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS - 1);
  assert.equal(entry.revealed(), false);
  assert.deepEqual(entry.waits.current, ['reader']);
  entry.tick(TRANSCRIPT_REVEAL_READER_BOUND_MS);
  assert.equal(entry.revealed(), true, 'past the reader bound, the visit is no longer stuck behind a spinner');
});

test('pinned sub-2px fractional bottom residuals reveal immediately while gaps above 2px still wait', async (t) => {
  const fallbacks = [];
  let now = 0;
  let frameId = 0;
  const frames = new Map();
  const { root, document } = installTestDom(t, {
    html: '<!doctype html><div id="root"></div><section id="scope"><div id="viewport"><div id="content" style="height:300px"><div class="transcript-virtual-row" data-index="0" data-timeline-key="r0" style="top:0px"></div></div></div></section>',
    rootId: 'root',
    globals: {
      requestAnimationFrame(callback) {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame(id) {
        frames.delete(id);
      },
    },
  });
  t.mock.method(performance, 'now', () => now);
  const viewport = { current: document.getElementById('viewport') };
  const content = { current: document.getElementById('content') };
  let scrollTop = 198.5;
  Object.defineProperties(viewport.current, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 300 },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value;
      },
    },
  });
  const waits = { current: null };
  let revealed = false;
  let visit = 0;
  function Harness() {
    revealed = useTranscriptReveal({
      identity: 'fractional',
      visit,
      pinned: true,
      enabled: true,
      draft: false,
      viewport,
      content,
      hasScrollGesture: () => false,
      waits,
      onFallback: (details) => fallbacks.push(details),
    });
    return null;
  }
  const render = () => act(() => root.render(React.createElement(Harness)));
  render();
  await act(async () => {});
  assert.equal(revealed, true, '1.5px residual reveals immediately without hitting 2500ms fallback');
  assert.equal(fallbacks.length, 0);

  scrollTop = 198.9;
  visit += 1;
  render();
  await act(async () => {});
  assert.equal(revealed, true, '1.1px residual reveals immediately');

  scrollTop = 198.2;
  visit += 1;
  render();
  await act(async () => {});
  assert.equal(revealed, true, '1.8px residual (>1.5px, <=2px) reveals immediately');

  scrollTop = 198;
  visit += 1;
  render();
  await act(async () => {});
  assert.equal(revealed, true, 'exact 2.0px tolerance reveals immediately');

  scrollTop = 197.5;
  visit += 1;
  render();
  await act(async () => {});
  assert.equal(revealed, false, '2.5px gap still waits for reader placement');
  assert.deepEqual(waits.current, ['reader']);
  now = TRANSCRIPT_REVEAL_READER_BOUND_MS;
  act(() => {
    const scheduled = [...frames.values()];
    frames.clear();
    for (const cb of scheduled) cb(now);
  });
  assert.equal(revealed, true);
  assert.equal(fallbacks.length, 1);
  assert.deepEqual(fallbacks[0].waits, ['reader']);
  assert.equal(fallbacks[0].pinned, true);
  assert.equal(fallbacks[0].domGap, 2.5);
  assert.equal(scrollTop, 200);
  const write = takeScrollWrite(viewport.current);
  assert.ok(write, '2,500ms fallback snap registers programmatic scroll write');
  assert.equal(write.top, 200);
  assert.equal(write.reader, false);
});

test('reader-bound fallback reports both reader and active settle waits before snapping', async (t) => {
  const fallbacks = [];
  let now = 0;
  let frameId = 0;
  const frames = new Map();
  const { root, document } = installTestDom(t, {
    html: '<!doctype html><div id="root"></div><section id="scope"><div id="viewport"><div id="content" style="height:300px"><div class="transcript-virtual-row" data-index="0" data-timeline-key="r0" style="top:0px"></div></div></div></section>',
    rootId: 'root',
    globals: {
      requestAnimationFrame(callback) {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame(id) {
        frames.delete(id);
      },
    },
  });
  t.mock.method(performance, 'now', () => now);
  const viewport = { current: document.getElementById('viewport') };
  const content = { current: document.getElementById('content') };
  viewport.current.setAttribute('data-transcript-relearn', '');
  content.current.setAttribute('data-entry-layout', 'pending');
  Object.defineProperties(viewport.current, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 300 },
  });
  let revealed = false;
  function Harness() {
    revealed = useTranscriptReveal({
      identity: 'fallback-waits',
      pinned: true,
      enabled: true,
      draft: false,
      viewport,
      content,
      hasScrollGesture: () => false,
      onFallback: (details) => fallbacks.push(details),
    });
    return null;
  }
  act(() => root.render(React.createElement(Harness)));
  await act(async () => {});
  now = TRANSCRIPT_REVEAL_READER_BOUND_MS;
  act(() => {
    const scheduled = [...frames.values()];
    frames.clear();
    for (const cb of scheduled) cb(now);
  });
  assert.equal(revealed, true);
  assert.equal(fallbacks.length, 1);
  assert.deepEqual(fallbacks[0].waits, ['reader', 'relearn', 'layout']);
  assert.equal(fallbacks[0].domGap, 200);
});

test('TranscriptList marks entry and flow layout ready on a clamped 1.8px residual without repeating row geometry or selector walks', async (t) => {
  const { TranscriptList } = await import('./TranscriptList.tsx');
  const { root, document, window } = installTestDom(t, {
    html: '<!doctype html><div id="root"></div>',
    rootId: 'root',
    jsdom: { url: 'http://localhost/', pretendToBeVisual: true },
    expose: ['HTMLElement', 'Element', 'ResizeObserver'],
    globals: {
      requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
    },
  });
  const viewport = document.createElement('div');
  viewport.style.visibility = 'hidden';
  document.body.append(viewport);
  const content = { current: null };
  // Simulate Chromium fractional-DPI clamping where assigning scrollTop = 200 lands 1.8px short at 198.2
  // (strictly above the old 1.5px threshold and within END_TOLERANCE_PX = 2px).
  let clampedTop = 198.2;
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, get: () => 200 },
    offsetHeight: { configurable: true, get: () => 200 },
    offsetWidth: { configurable: true, get: () => 600 },
    clientWidth: { configurable: true, get: () => 600 },
    scrollHeight: { configurable: true, get: () => 400 },
    scrollTop: {
      configurable: true,
      get: () => clampedTop,
      set: (value) => {
        clampedTop = Math.min(value, 198.2);
      },
    },
  });
  const rowRectCalls = new Map();
  const streamingSelectorCalls = new Map();
  const pendingSelectorCalls = new Map();
  const origGetRect = window.HTMLElement.prototype.getBoundingClientRect;
  const origQuerySelector = window.HTMLElement.prototype.querySelector;
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this === viewport) {
      return { top: 0, bottom: 200, height: 200, left: 0, right: 600, width: 600, x: 0, y: 0 };
    }
    if (this.classList?.contains('transcript-virtual-row')) {
      const key = this.dataset.timelineKey;
      rowRectCalls.set(key, (rowRectCalls.get(key) ?? 0) + 1);
      if (key === 'r4') {
        return { top: 150, bottom: 150, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0 };
      }
      const index = Number(this.dataset.index) || 0;
      const top = index * 50;
      return { top, bottom: top + 50, height: 50, left: 0, right: 600, width: 600, x: 0, y: 0 };
    }
    return origGetRect.call(this);
  };
  window.HTMLElement.prototype.querySelector = function querySelector(selector) {
    if (this.classList?.contains('transcript-virtual-row')) {
      const key = this.dataset.timelineKey;
      if (selector === '.message.streaming') {
        streamingSelectorCalls.set(key, (streamingSelectorCalls.get(key) ?? 0) + 1);
      } else if (selector.startsWith('[data-transcript-pending]:not(')) {
        pendingSelectorCalls.set(key, (pendingSelectorCalls.get(key) ?? 0) + 1);
      }
    }
    return origQuerySelector.call(this, selector);
  };
  const rows = [
    ...Array.from({ length: 4 }, (_, i) => ({
      _tag: 'UserMessage',
      key: `r${i}`,
      turnKey: `t${i}`,
      item: { kind: 'user', id: `u${i}`, text: `msg ${i}` },
    })),
    // Unmeasured 0-height row (marked data-transcript-pending="read" so measureMountedRows skips caching its height
    // and syncLayoutReadiness hits the unmeasured box check while overlapping flow & entry ranges).
    {
      _tag: 'UserMessage',
      key: 'r4',
      turnKey: 't4',
      item: { kind: 'user', id: 'u4', text: 'msg 4' },
    },
  ];
  await act(async () => {
    root.render(
      React.createElement(TranscriptList, {
        sessionKey: 'clamped-dpi',
        rows,
        viewport: { current: viewport },
        content,
        shouldAnchorBottom: true,
        scrollToEndRef: { current: () => {} },
        renderRow: (row) =>
          row.key === 'r4'
            ? React.createElement('div', { 'data-transcript-pending': 'read' }, row.key)
            : React.createElement('div', null, row.key),
        markProgrammaticScroll: () => {},
        hasScrollGesture: () => false,
        onSelectionAutoScroll: () => {},
      })
    );
  });
  // Clear counters before the relearn rAF pass so we measure exact per-pass syncLayoutReadiness DOM reads.
  rowRectCalls.clear();
  streamingSelectorCalls.clear();
  pendingSelectorCalls.clear();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const space = content.current;
  assert.ok(space);
  assert.equal(space.getAttribute('data-flow-layout'), 'ready');
  assert.equal(space.getAttribute('data-entry-layout'), 'ready');
  assert.equal(rowRectCalls.size, 5);
  assert.equal(streamingSelectorCalls.size, 5);
  assert.equal(pendingSelectorCalls.size, 5);
  assert.ok(
    [...rowRectCalls.values()].every((count) => count === 1),
    'each row rect read once per readiness pass'
  );
  assert.ok(
    [...streamingSelectorCalls.values()].every((count) => count === 1),
    'streaming selector checked once per row'
  );
  assert.ok(
    [...pendingSelectorCalls.values()].every((count) => count === 1),
    'pending selector checked once per row'
  );
});

test('TranscriptList reading scroll reads live anchors before mutating minHeight, and MutationObserver skips fade-only style writes and readiness scans when ready', async (t) => {
  const { TranscriptList } = await import('./TranscriptList.tsx');
  const { root, document, window } = installTestDom(t, {
    html: '<!doctype html><div id="root"></div>',
    rootId: 'root',
    jsdom: { url: 'http://localhost/', pretendToBeVisual: true },
    expose: ['HTMLElement', 'Element', 'ResizeObserver', 'MutationObserver'],
    globals: {
      requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
    },
  });
  const viewport = document.createElement('div');
  document.body.append(viewport);
  const content = { current: null };
  let scrollTop = 100;
  let scrollHeight = 500;
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, get: () => 200 },
    offsetHeight: { configurable: true, get: () => 200 },
    offsetWidth: { configurable: true, get: () => 600 },
    clientWidth: { configurable: true, get: () => 600 },
    scrollHeight: { configurable: true, get: () => scrollHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = Math.min(value, scrollHeight - 200);
      },
    },
  });
  const pendingSelectorCalls = [];
  const origGetRect = window.HTMLElement.prototype.getBoundingClientRect;
  const origQuerySelector = window.HTMLElement.prototype.querySelector;
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this === viewport) {
      return { top: 0, bottom: 200, height: 200, left: 0, right: 600, width: 600, x: 0, y: 0 };
    }
    if (this.classList?.contains('transcript-virtual-row')) {
      const index = Number(this.dataset.index) || 0;
      const top = index * 50 - scrollTop;
      return { top, bottom: top + 50, height: 50, left: 0, right: 600, width: 600, x: 0, y: 0 };
    }
    return origGetRect.call(this);
  };
  window.HTMLElement.prototype.querySelector = function querySelector(selector) {
    if (this.classList?.contains('transcript-virtual-row') && selector.startsWith('[data-transcript-pending]:not(')) {
      pendingSelectorCalls.push(this.dataset.timelineKey);
    }
    return origQuerySelector.call(this, selector);
  };
  const rows = Array.from({ length: 10 }, (_, i) => ({
    _tag: 'UserMessage',
    key: `r${i}`,
    turnKey: `t${i}`,
    item: { kind: 'user', id: `u${i}`, text: `msg ${i}` },
  }));
  const renderList = (shouldAnchorBottom) =>
    act(async () => {
      root.render(
        React.createElement(TranscriptList, {
          sessionKey: 'scroll-and-mutation',
          rows,
          viewport: { current: viewport },
          content,
          shouldAnchorBottom,
          scrollToEndRef: { current: () => {} },
          renderRow: (row) =>
            row.key === 'r9'
              ? React.createElement('mx-fade', { 'data-stream-fade': '' }, row.key)
              : React.createElement('div', null, row.key),
          markProgrammaticScroll: () => {},
          hasScrollGesture: () => false,
          onSelectionAutoScroll: () => {},
        })
      );
    });
  await renderList(false);
  const space = content.current;
  assert.ok(space);
  assert.equal(space.getAttribute('data-flow-layout'), 'ready');
  assert.equal(space.getAttribute('data-entry-layout'), 'ready');
  assert.equal(space.style.minHeight, '');

  // Reading scroll captures live anchor rects before writing space.style.minHeight (no write-before-read thrash)
  // while keeping the reading-floor upward-scroll-clamp protection active.
  const events = [];
  const prevRowRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function patchedRect() {
    if (this.classList?.contains('transcript-virtual-row')) events.push('read-rect');
    return prevRowRect.call(this);
  };
  let minHeightValue = space.style.minHeight;
  Object.defineProperty(space.style, 'minHeight', {
    configurable: true,
    get: () => minHeightValue,
    set: (value) => {
      events.push(`write-minHeight:${value}`);
      minHeightValue = value;
    },
  });
  scrollTop = 120;
  await act(async () => viewport.dispatchEvent(new window.Event('scroll')));
  const firstWrite = events.findIndex((entry) => entry.startsWith('write-minHeight:'));
  assert.ok(firstWrite > 0, 'minHeight floor updates after reading live anchors');
  assert.ok(
    events.slice(0, firstWrite).includes('read-rect'),
    'live anchor geometry reads happen before minHeight write'
  );
  assert.equal(events.slice(firstWrite + 1).includes('read-rect'), false, 'no row rect read after minHeight write');
  // The floor reaches the rows' end: the scrolls that follow, either way, write nothing.
  events.length = 0;
  for (const top of [80, 160]) {
    scrollTop = top;
    await act(async () => viewport.dispatchEvent(new window.Event('scroll')));
  }
  assert.deepEqual(
    events.filter((entry) => entry.startsWith('write-minHeight:')),
    []
  );
  window.HTMLElement.prototype.getBoundingClientRect = prevRowRect;
  // Switch back to following at end and verify MutationObserver ignores pure <mx-fade> style updates
  // and pins end without triggering syncLayoutReadiness DOM scans on streaming content mutations.
  await renderList(true);
  scrollTop = 250;
  scrollHeight = 500;
  pendingSelectorCalls.length = 0;
  const fadeEl = space.querySelector('mx-fade');
  assert.ok(fadeEl);
  fadeEl.style.setProperty('--mx-fade-delay', '0ms');
  await act(async () => {});
  assert.equal(scrollTop, 250, 'fade-only style mutation does not trigger end-pin');
  assert.equal(pendingSelectorCalls.length, 0, 'fade-only style mutation does not scan rows');

  scrollHeight = 560;
  fadeEl.textContent = 'updated streaming token';
  await act(async () => {});
  assert.equal(scrollTop, 360, 'content mutation while following still pins end immediately');
  assert.equal(pendingSelectorCalls.length, 0, 'ready streaming mutation skips full readiness scan');
});

test('TranscriptList leaves no floor of a held end written once follow is let go, under a dock that covers the view too', async (t) => {
  const { TranscriptList } = await import('./TranscriptList.tsx');
  const { root, document, window } = installTestDom(t, {
    html: `<!doctype html><div id="root"></div>
      <div class="conversation">
        <div class="transcript-shell"><div class="transcript"></div></div><div class="composer-region"></div>
      </div>`,
    rootId: 'root',
    jsdom: { url: 'http://localhost/', pretendToBeVisual: true },
    expose: ['HTMLElement', 'Element', 'MutationObserver'],
  });
  const viewport = document.querySelector('.transcript');
  Object.defineProperties(viewport, {
    clientHeight: { value: 200 },
    clientWidth: { value: 600 },
    scrollHeight: { value: 800 },
    // Near the top: the dock covers what stands under the reader.
    scrollTop: { get: () => 5, set: () => {} },
  });
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const height = this.matches('.composer-region') ? 190 : this.matches('.transcript-virtual-row') ? 50 : 200;
    return { top: 0, bottom: height, height, left: 0, right: 600, width: 600, x: 0, y: 0 };
  };
  // The rows begin this far down the content, and 3000px of them are laid out.
  Object.defineProperties(window.HTMLElement.prototype, { offsetTop: { value: 44 }, offsetHeight: { value: 3_000 } });
  const content = { current: null };
  const setAnchorBottomRef = { current: () => {} };
  await act(async () =>
    root.render(
      React.createElement(TranscriptList, {
        sessionKey: 'covered',
        rows: Array.from({ length: 10 }, (_, i) => ({
          _tag: 'UserMessage',
          key: `r${i}`,
          turnKey: `t${i}`,
          item: { kind: 'user', id: `u${i}`, text: `msg ${i}` },
        })),
        viewport: { current: viewport },
        content,
        shouldAnchorBottom: true,
        scrollToEndRef: { current: () => {} },
        setAnchorBottomRef,
        renderRow: (row) => React.createElement('div', null, row.key),
        markProgrammaticScroll: () => {},
        hasScrollGesture: () => false,
        onSelectionAutoScroll: () => {},
      })
    )
  );
  const space = content.current;
  await act(async () => setAnchorBottomRef.current(false, true));
  assert.equal(space.style.minHeight, '3000px', 'the held end keeps the height it stood on');
  await act(async () => setAnchorBottomRef.current(false));
  const laid = space.style.minHeight;
  assert.notEqual(laid, '3000px');
  await act(async () => viewport.dispatchEvent(new window.Event('scroll')));
  assert.equal(space.style.minHeight, laid, 'it is the floor a scroll there lays');
});
