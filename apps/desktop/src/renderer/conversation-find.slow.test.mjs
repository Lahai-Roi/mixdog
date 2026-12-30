import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

// React DOM reads the DOM it runs in once, as it loads: it loads over one, or it never hears an input event.
const boot = new JSDOM('');
globalThis.window = boot.window;
globalThis.document = boot.window.document;
const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { createPortal } = await import('react-dom');

// The conversation's find bar over the virtual transcript list, as a pane mounts both: a match is opened through the
// reader's place, marked once its row is mounted, and nothing else moves the view.
const VIEWPORT = 400;
const ROW = 100;
const h = React.createElement;

function installLayout(dom, heights) {
  const viewport = dom.window.document.getElementById('viewport');
  const flowRowTops = () => {
    const space = viewport.querySelector('.transcript-virtual-space');
    const tops = new Map();
    if (!space) return { tops, total: 0 };
    const topSpacer =
      Number.parseFloat(space.querySelector('.transcript-virtual-spacer-top')?.style.height || '0') || 0;
    const bottomSpacer =
      Number.parseFloat(space.querySelector('.transcript-virtual-spacer-bottom')?.style.height || '0') || 0;
    let cursor = topSpacer;
    for (const row of space.querySelectorAll('.transcript-virtual-row')) {
      tops.set(row, cursor);
      cursor += heights.get(row.dataset?.timelineKey) ?? 0;
    }
    return { tops, total: cursor + bottomSpacer };
  };
  const spacerHeight = () => flowRowTops().total;
  let top = 0;
  Object.defineProperties(viewport, {
    clientHeight: { configurable: true, get: () => VIEWPORT },
    offsetHeight: { configurable: true, get: () => VIEWPORT },
    clientWidth: { configurable: true, get: () => 600 },
    offsetWidth: { configurable: true, get: () => 600 },
    scrollHeight: { configurable: true, get: () => Math.max(VIEWPORT, spacerHeight()) },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (value) => {
        top = Math.max(0, Math.min(Number(value) || 0, Math.max(0, spacerHeight() - VIEWPORT)));
      },
    },
  });
  viewport.scrollTo = ({ top: next }) => {
    viewport.scrollTop = next;
  };
  const rowTop = (element) => (flowRowTops().tops.get(element) ?? 0) - viewport.scrollTop;
  dom.window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this === viewport)
      return { top: 0, bottom: VIEWPORT, height: VIEWPORT, left: 0, right: 600, width: 600, x: 0, y: 0 };
    if (heights.has(this.dataset?.timelineKey)) {
      const height = heights.get(this.dataset.timelineKey) ?? 0;
      const y = rowTop(this);
      return { top: y, bottom: y + height, height, left: 0, right: 600, width: 600, x: 0, y };
    }
    return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0 };
  };
  const observers = new Set();
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      observers.add(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    unobserve(target) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
      observers.delete(this);
    }
  }
  const deliver = () => {
    for (const observer of [...observers]) {
      const entries = [...observer.targets]
        .filter((target) => target.isConnected)
        .map((target) => {
          const height = target === viewport ? VIEWPORT : (heights.get(target.dataset?.timelineKey) ?? 0);
          return {
            target,
            borderBoxSize: [{ blockSize: height, inlineSize: 600 }],
            contentRect: { height, width: 600 },
          };
        });
      if (entries.length) observer.callback(entries, observer);
    }
  };
  return { viewport, deliver, FakeResizeObserver, rowTop };
}

/** A highlight registry as Chromium keeps one: named sets of ranges. */
class FakeHighlight extends Set {
  priority = 0;
}

let mounts = 0;

/** `panel`: the conversation is a dock's sub-agent panel, in no pane, under its own reader scope. `follow`: the pane's
 *  real follow (use-transcript-follow.ts) drives the list's end and the find's moves, on the clock `follow` gives.
 *  `sizes`: a row's height by its index, where it is not `ROW`. `body`: what a row's message body shows, where it is not
 *  its text in one paragraph (null). */
async function mountFind(
  t,
  texts,
  { older = null, panel = false, follow: clock = null, sizes = {}, body = null } = {}
) {
  mounts += 1;
  const session = `s${mounts}`;
  const dom = new JSDOM("<div id='viewport'></div><div id='bar'></div><textarea id='composer'></textarea>", {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const heights = new Map();
  const { viewport, deliver, FakeResizeObserver, rowTop } = installLayout(dom, heights);
  const globals = {
    window: dom.window,
    document: dom.window.document,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: dom.window.MutationObserver,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    CSS: { highlights: new Map() },
    Highlight: FakeHighlight,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  dom.window.ResizeObserver = FakeResizeObserver;
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { TranscriptList } = await import('./TranscriptList.tsx');
  const { useTranscriptFollow } = await import('./use-transcript-follow.ts');
  const { ConversationFindBar, useConversationFind } = await import('./ConversationFindBar.tsx');
  const { PaneKeyContext } = await import('./pane-key-context.ts');
  const { SurfaceActiveContext } = await import('./surface-activity.ts');
  const { ReaderPlaceScope, keepReaderPlaces, pendingReaderPlace, voidReaderPlace } = await import(
    './transcript-list-reader-place.ts'
  );
  // The pane holds a tab of the session, as the workspace tells it (PaneWorkspace.tsx); a panel's session is no tab.
  if (!panel) keepReaderPlaces(new Map([['pane-1', new Set([session, 'main'])]]));
  const { setHistoryPositions } = await import('../../../../packages/protocol-client/src/rows.ts');

  const made = new Map();
  const rowOf = (index, text, room) => {
    const key = `row-${index}`;
    heights.set(key, sizes[index] ?? ROW);
    const held = made.get(key);
    if (held?.item.text === text && held.item.room === room) return held;
    const item = room
      ? { kind: 'notice', id: `m-${index}`, text, room }
      : { kind: 'assistant', id: `m-${index}`, text };
    const row = {
      _tag: 'AssistantPart',
      key,
      turnKey: `turn-${index}`,
      item: setHistoryPositions(item, `p-${index}`, `p-${index}`),
    };
    made.set(key, row);
    return row;
  };
  const rowsOf = (entries) => entries.map(([index, text, room]) => rowOf(index, text, room));
  const viewportRef = { current: viewport };
  const renderRow = (row) =>
    h(
      'article',
      { className: 'message assistant' },
      h('div', { className: 'message-body' }, body?.(row) ?? h('p', null, row.item.text)),
      row.item.pending ? h('span', { hidden: true, 'data-transcript-pending': '' }) : null
    );
  const state = { find: null, follow: null, paused: 0, ends: 0, ranges: 0 };
  // Every range the marks are built from.
  const createRange = dom.window.document.createRange.bind(dom.window.document);
  dom.window.document.createRange = () => {
    state.ranges += 1;
    return createRange();
  };
  const scrollToEndRef = { current: () => {} };
  const setAnchorBottomRef = { current: () => {} };
  const contentRef = { current: null };
  function Body({ rows, olderHistory, follow }) {
    const find = useConversationFind({
      rows,
      sessionKey: session,
      sessionId: session,
      viewport: viewportRef,
      pauseFollow: () => {
        state.paused += 1;
        follow?.pause();
      },
      toEnd: () => {
        state.ends += 1;
        follow?.resume();
      },
      older: olderHistory,
      offered: false,
    });
    state.find = find;
    return [
      createPortal(
        h(TranscriptList, {
          sessionKey: session,
          rows,
          viewport: viewportRef,
          content: contentRef,
          shouldAnchorBottom: follow ? follow.following : surface.following,
          scrollToEndRef,
          ...(follow ? { setAnchorBottomRef } : {}),
          renderRow,
          markProgrammaticScroll: follow ? follow.markProgrammaticScroll : () => {},
          hasScrollGesture: follow ? follow.hasScrollGesture : () => false,
          ...(follow
            ? { hasTouchScroll: follow.holdsScrollCorrections, touchHoldsCorrections: follow.touchHoldsCorrections }
            : {}),
          onSelectionAutoScroll: () => {},
        }),
        viewport,
        'list'
      ),
      find.open ? h(ConversationFindBar, { key: 'bar', find }) : null,
    ];
  }
  function Following(props) {
    const follow = useTranscriptFollow({
      viewport: viewportRef,
      content: contentRef,
      sessionKey: session,
      setAnchorBottomRef,
      scrollToEndRef,
    });
    state.follow = follow;
    // The transcript's scroll handler (conversation-pane-transcript.tsx).
    React.useEffect(() => {
      const onScroll = () => follow.handleScroll();
      viewport.addEventListener('scroll', onScroll);
      return () => viewport.removeEventListener('scroll', onScroll);
    }, [follow]);
    return h(Body, { ...props, follow });
  }
  const barRoot = createRoot(dom.window.document.getElementById('bar'));
  // One tree, as a conversation is: the list's rows go into the viewport, the bar beside it.
  // The panel's surface: shown or hidden by its dock, following its end or not.
  const surface = { shown: true, following: false };
  const owner = (children) =>
    h(
      SurfaceActiveContext.Provider,
      { value: surface.shown },
      panel
        ? h(ReaderPlaceScope, { session, shown: surface.shown }, children)
        : h(PaneKeyContext.Provider, { value: 'pane-1' }, children)
    );
  const realNow = Date.now;
  if (clock) Date.now = () => clock.now;
  let rows = rowsOf(texts);
  const render = (nextRows = rows, olderHistory = older) =>
    act(async () => {
      rows = nextRows;
      barRoot.render(owner(h(clock ? Following : Body, { rows, olderHistory })));
    });
  const settle = async () => {
    for (let pass = 0; pass < 6; pass += 1) {
      await act(async () => {
        deliver();
        viewport.dispatchEvent(new dom.window.Event('scroll'));
        await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
      });
    }
  };
  const input = () => dom.window.document.querySelector('.conversation-find-input');
  const type = async (text) => {
    const field = input();
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
    await act(async () => {
      setter.call(field, text);
      field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await settle();
  };
  const key = async (name, init = {}) => {
    await act(async () => {
      dom.window.document.activeElement.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })
      );
    });
    await settle();
  };
  const count = () => dom.window.document.querySelector('.conversation-find-count')?.textContent ?? null;
  const currentRow = () => viewport.querySelector('.transcript-virtual-row[data-find-current]');
  const marked = (name) => [...(globalThis.CSS.highlights.get(name) ?? [])];
  const rowElement = (rowKey) => viewport.querySelector(`.transcript-virtual-row[data-timeline-key="${rowKey}"]`);
  t.after(async () => {
    await act(async () => {
      barRoot.unmount();
    });
    voidReaderPlace('pane-1', session);
    Date.now = realNow;
    dom.window.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  await render();
  await settle();
  return {
    dom,
    viewport,
    heights,
    state,
    render,
    rowsOf,
    settle,
    input,
    type,
    key,
    count,
    currentRow,
    marked,
    rowElement,
    rowTop,
    session,
    surface,
    pendingPlace: () => pendingReaderPlace('pane-1', session),
  };
}

const filler = (count, hits = {}) =>
  Array.from({ length: count }, (_, index) => [index, hits[index] ?? `Filler message ${index}.`]);

test('a match in a row the list has not mounted is opened mid-view and marked once mounted', async (t) => {
  const view = await mountFind(t, filler(40, { 35: 'The virtual scroll Needle is here.' }));
  assert.equal(view.rowElement('row-35'), null, 'the matching row starts unmounted');
  await act(async () => view.state.find.openFind());
  await view.type('needle');
  assert.equal(view.count(), '1/1 messages');
  assert.equal(view.state.paused, 1, 'follow is let go before the reader is opened at the match');
  assert.equal(view.pendingPlace(), null, 'the list took the place');
  const row = view.rowElement('row-35');
  assert.ok(row, 'the matching row is mounted');
  const top = view.rowTop(row);
  assert.ok(top >= 0 && top + ROW <= VIEWPORT, `the row is in view (top ${top})`);
  assert.equal(row.getAttribute('data-find-current'), 'text');
  const [current] = view.marked('conversation-find-current');
  assert.equal(current?.toString(), 'Needle');
  assert.ok(row.contains(current.startContainer));
});

test('TranscriptList owed place does not undo word-centering on a near-end row across subsequent resizes', async (t) => {
  const { owedReaderPlace } = await import('./transcript-list-reader-place.ts');
  const clock = { now: 6_000_000 };
  const view = await mountFind(t, filler(40, { 38: 'near-end needle' }), { follow: clock });
  const rangeProto = view.dom.window.document.createRange().constructor.prototype;
  const realRangeRect = rangeProto.getBoundingClientRect;
  t.after(() => {
    if (realRangeRect) rangeProto.getBoundingClientRect = realRangeRect;
    else delete rangeProto.getBoundingClientRect;
  });
  let rangeReady = false;
  rangeProto.getBoundingClientRect = function rangeRect() {
    if (!rangeReady) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    const row = this.startContainer?.parentElement?.closest?.('.transcript-virtual-row');
    if (row) {
      const top = view.rowTop(row) + 20;
      return { top, bottom: top + 20, left: 20, right: 120, width: 100, height: 20 };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  };
  await act(async () => view.state.find.openFind());
  await act(async () => {
    view.state.follow.pause();
    view.viewport.scrollTop = 0;
    view.viewport.dispatchEvent(new view.dom.window.Event('scroll'));
  });
  await view.settle();
  // Row-38 (200px) + row-39 (40px) = 240px < 400px viewport: 'center' (top 100) clamps at top=160 -> owed=true.
  view.heights.set('row-38', 200);
  view.heights.set('row-39', 40);
  const field = view.input();
  const setter = Object.getOwnPropertyDescriptor(view.dom.window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(field, 'needle');
    field.dispatchEvent(new view.dom.window.Event('input', { bubbles: true }));
  });
  assert.equal(owedReaderPlace('pane-1', view.session), true, 'clamped near-end row leaves owed place active');
  const clampedTop = view.rowTop(view.rowElement('row-38'));
  assert.ok(clampedTop > 100, `row-38 landed clamped below 100px (got ${clampedTop})`);
  rangeReady = true;
  await act(async () => {
    await new Promise((resolve) => view.dom.window.requestAnimationFrame(resolve));
    await new Promise((resolve) => view.dom.window.requestAnimationFrame(resolve));
  });
  const centeredScrollTop = view.viewport.scrollTop;
  const centeredRowTop = view.rowTop(view.rowElement('row-38'));
  assert.ok(Math.abs(centeredRowTop + 30 - 200) <= 6, `word centered near 200 (rowTop ${centeredRowTop})`);
  assert.equal(owedReaderPlace('pane-1', view.session), false, 'owed place settled once word centered');
  // Trigger subsequent layout/resize settle passes on TranscriptList: owed place must NOT undo word-centering.
  await view.settle();
  assert.equal(view.viewport.scrollTop, centeredScrollTop, 'TranscriptList resize does not undo word-centering');
});

test('find waits for pending layout below a matched row, centers the word once settled, and stays centered', async (t) => {
  const { owedReaderPlace } = await import('./transcript-list-reader-place.ts');
  const clock = { now: 6_500_000 };
  const entries = filler(40, { 38: 'settling needle' });
  const view = await mountFind(t, entries, { follow: clock });
  const rangeProto = view.dom.window.document.createRange().constructor.prototype;
  const realRangeRect = rangeProto.getBoundingClientRect;
  t.after(() => {
    if (realRangeRect) rangeProto.getBoundingClientRect = realRangeRect;
    else delete rangeProto.getBoundingClientRect;
  });
  rangeProto.getBoundingClientRect = function rangeRect() {
    const row = this.startContainer?.parentElement?.closest?.('.transcript-virtual-row');
    if (row) {
      const top = view.rowTop(row) + 220;
      return { top, bottom: top + 20, left: 20, right: 120, width: 100, height: 20 };
    }
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  };
  await act(async () => view.state.find.openFind());
  await act(async () => {
    view.state.follow.pause();
    view.viewport.scrollTop = 0;
    view.viewport.dispatchEvent(new view.dom.window.Event('scroll'));
  });
  await view.settle();
  // Mark row-39 as pending and short (40px) while row-38 is 300px tall with word at +220 (needs row-39 taller to center).
  const pendingRows = view
    .rowsOf(entries)
    .map((row) => (row.key === 'row-39' ? { ...row, item: { ...row.item, pending: true } } : row));
  view.heights.set('row-38', 300);
  view.heights.set('row-39', 40);
  await view.render(pendingRows);
  await view.type('needle');
  // Now row-39 resolves taller (500px) and clears pending: find finishes centering word at rowTop + 230 = 200.
  const settledRows = pendingRows.map((row) =>
    row.key === 'row-39' ? { ...row, item: { ...row.item, pending: false } } : row
  );
  view.heights.set('row-39', 500);
  await view.render(settledRows);
  await view.settle();
  const centeredScrollTop = view.viewport.scrollTop;
  const centeredRowTop = view.rowTop(view.rowElement('row-38'));
  assert.ok(
    Math.abs(centeredRowTop + 230 - 200) <= 6,
    `word centered near 200 after settle (rowTop ${centeredRowTop})`
  );
  assert.equal(owedReaderPlace('pane-1', view.session), false);
  await view.settle();
  assert.equal(view.viewport.scrollTop, centeredScrollTop);
});
