import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  expose: [
    'Element',
    'HTMLElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'WheelEvent',
    'MutationObserver',
    'navigator',
  ],
});
dom.window.setTimeout = (...args) => globalThis.setTimeout(...args);
dom.window.clearTimeout = (...args) => globalThis.clearTimeout(...args);
dom.window.setInterval = (...args) => globalThis.setInterval(...args);
dom.window.clearInterval = (...args) => globalThis.clearInterval(...args);
beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }));
afterEach(() => mock.timers.reset());
globalThis.ResizeObserver = window.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { setHistoryPositions } = await import('../../../../packages/protocol-client/src/rows.ts');
const { PaneKeyContext } = await import('./pane-key-context.ts');
const { pendingReaderPlace, voidReaderPlace } = await import('./transcript-list-reader-place.ts');
const { PROMPT_LABEL_MAX } = await import('./prompt-nav-model.ts');
const { PROMPT_HOVER_OPEN_DELAY_MS, PromptNav } = await import('./prompt-nav.tsx');
const { TooltipLayer } = await import('./TooltipLayer.tsx');

const PANE = 'pane-1';
const SESSION = 'session-1';
/** A dot's size (desktop/prompt-nav.css). */
const DOT = 5;

/** `count` turns: each prompt (stored at `positionOf(n)`) followed by a reply row. */
function turns(count, text = (n) => `Prompt number ${n}`, positionOf = (i) => `p${i}`) {
  return Array.from({ length: count }, (_, i) => [
    {
      _tag: 'UserMessage',
      key: `u${i}`,
      turnKey: `t${i}`,
      item: setHistoryPositions({ kind: 'user', typed: true, text: text(i + 1) }, positionOf(i), positionOf(i)),
    },
    { _tag: 'AssistantPart', key: `a${i}`, turnKey: `t${i}`, item: { kind: 'assistant', text: 'ok' } },
  ]).flat();
}

const rect = (top, height = 0, left = 0) => ({ top, height, left, width: 0, right: left, bottom: top + height });

/** A conversation pane: the transcript's viewport, a composer field and the navigator, in one `.conversation`. */
async function mount(rows, { sessionId = '', before } = {}) {
  const pane = document.createElement('section');
  pane.className = 'conversation';
  const view = document.createElement('div');
  view.tabIndex = 0;
  const space = document.createElement('div');
  space.className = 'transcript-virtual-space';
  view.append(space);
  const composer = document.createElement('div');
  composer.className = 'composer-text-field';
  const field = document.createElement('textarea');
  composer.append(field);
  const shell = document.createElement('div');
  pane.append(view, shell, composer);
  document.body.append(pane);
  before?.({ view, space });
  const calls = { paused: 0, toEnd: 0 };
  const viewport = { current: view };
  const root = createRoot(shell);
  let shownRows = rows;
  let shownKey = SESSION;
  const render = () =>
    root.render(
      React.createElement(
        PaneKeyContext.Provider,
        { value: PANE },
        React.createElement(PromptNav, {
          rows: shownRows,
          viewport,
          sessionKey: shownKey,
          sessionId,
          liveEnd: true,
          pauseFollow: () => calls.paused++,
          toEnd: () => calls.toEnd++,
        })
      )
    );
  await act(async () => render());
  const hit = () => shell.querySelector('.prompt-nav-hit');
  return {
    view,
    space,
    field,
    calls,
    hit,
    nav: () => shell.querySelector('.prompt-nav'),
    list: () => shell.querySelector('.prompt-nav-list'),
    row: (index) => shell.querySelector(`.prompt-nav-row[data-index="${index}"]`),
    open: () => shell.querySelector('.prompt-nav')?.dataset.open === 'true',
    hovered: () => shell.querySelector('.prompt-nav-row[data-hover]')?.dataset.index,
    current: () => shell.querySelector('.prompt-nav-row[aria-current="true"]')?.dataset.index,
    labels: () => [...shell.querySelectorAll('.prompt-nav-label')].map((node) => node.textContent),
    /** Each dot's top on the rail. */
    dots: () => [...shell.querySelectorAll('.prompt-nav-mark')].map((node) => Number.parseFloat(node.style.top)),
    /** The dots lit as `state` (`active`, `hover`), by their place on the rail. */
    lit: (state) =>
      [...shell.querySelectorAll('.prompt-nav-mark')].flatMap((node, dot) => (node.dataset[state] ? [dot] : [])),
    railHeight: () => shell.querySelector('.prompt-nav-rail')?.style.getPropertyValue('--prompt-nav-rail-height'),
    /** Points at prompt `index` of `count` on a laid-out rail and waits out hover-intent when closed. */
    async pointAt(index, count, { waitHover = true } = {}) {
      const height = Number.parseFloat(this.railHeight());
      const node = hit();
      node.getBoundingClientRect = () => rect(100, height, 8);
      const clientY = 100 + DOT / 2 + (index / (count - 1)) * (height - DOT);
      await act(async () => {
        node.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientY }));
        if (waitHover) mock.timers.tick(PROMPT_HOVER_OPEN_DELAY_MS);
      });
    },
    async click(node, init = { detail: 1 }) {
      await act(async () => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ...init })));
    },
    async key(node, init) {
      const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      await act(async () => node.dispatchEvent(event));
      return event;
    },
    async update(next, sessionKey = shownKey) {
      shownRows = next;
      shownKey = sessionKey;
      await act(async () => render());
    },
    async scrollTo(top) {
      view.scrollTop = top;
      await act(async () => view.dispatchEvent(new window.Event('scroll')));
    },
    label: () => hit().getAttribute('aria-label'),
    async unmount() {
      await act(async () => root.unmount());
      pane.remove();
      voidReaderPlace(PANE, SESSION);
    },
  };
}
const placed = () => pendingReaderPlace(PANE, SESSION);

/** A drawn transcript row (the list's `.transcript-virtual-row-content`). */
function drawnRow(index, tag = 'UserMessage') {
  const node = document.createElement('div');
  node.className = 'transcript-virtual-row-content';
  node.dataset.index = String(index);
  node.dataset.tag = tag;
  return node;
}

const wheel = (node, deltaY, deltaMode = 0) => {
  const event = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, deltaMode });
  node.dispatchEvent(event);
  return event;
};

test('pointing at a dot of a short conversation names its own prompt from edge to edge', async () => {
  const nav = await mount(turns(7));
  try {
    const node = nav.hit();
    node.getBoundingClientRect = () => rect(100, Number.parseFloat(nav.railHeight()));
    for (const [dot, top] of nav.dots().entries()) {
      for (const clientY of [100 + top, 100 + top + DOT]) {
        await act(async () => {
          node.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientY }));
          if (!nav.open()) mock.timers.tick(PROMPT_HOVER_OPEN_DELAY_MS);
        });
        assert.equal(nav.hovered(), String(dot), `${clientY - 100}px down`);
      }
    }
  } finally {
    await nav.unmount();
  }
});

test('picking a prompt opens the transcript at it, 20px under the top, and tints its bubble', async () => {
  const nav = await mount(turns(12));
  try {
    await nav.pointAt(3, 12);
    await nav.click(nav.row(3));
    assert.deepEqual(placed(), { position: 'p3', key: 'u3', top: 20 });
    assert.equal(nav.calls.paused, 1);
    assert.equal(nav.open(), false);
    // The list reads the prompt's row in after the jump: it is tinted once it is on the page.
    const drawn = drawnRow(6);
    await act(async () => nav.space.append(drawn));
    assert.equal(drawn.hasAttribute('data-prompt-landing'), true);
    assert.equal(nav.current(), '3');
  } finally {
    await nav.unmount();
  }
});

test('brushing across the rail without dwelling never pops the list open, and closed rows ignore hover', async () => {
  const nav = await mount(turns(8));
  try {
    await nav.pointAt(2, 8, { waitHover: false });
    assert.equal(nav.open(), false);
    await act(async () => {
      mock.timers.tick(PROMPT_HOVER_OPEN_DELAY_MS - 20);
      nav.nav().dispatchEvent(new window.MouseEvent('mouseleave'));
      mock.timers.tick(100);
    });
    assert.equal(nav.open(), false);

    // Moving over a row while closed must not reopen the list.
    await act(async () => nav.row(2).dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true })));
    assert.equal(nav.open(), false);

    // Dwelling past the hover intent delay opens at the latest pointed prompt, then tracks immediately.
    await nav.pointAt(1, 8, { waitHover: false });
    await nav.pointAt(5, 8, { waitHover: false });
    assert.equal(nav.open(), false);
    await act(async () => mock.timers.tick(PROMPT_HOVER_OPEN_DELAY_MS));
    assert.equal(nav.open(), true);
    assert.equal(nav.hovered(), '5');
    await nav.pointAt(2, 8, { waitHover: false });
    assert.equal(nav.hovered(), '2');

    // Leaving directly on the rail button also cancels a pending hover.
    await act(async () => nav.nav().dispatchEvent(new window.MouseEvent('mouseleave')));
    assert.equal(nav.open(), false);
    await nav.pointAt(3, 8, { waitHover: false });
    await act(async () => {
      nav.hit().dispatchEvent(new window.MouseEvent('mouseleave'));
      mock.timers.tick(PROMPT_HOVER_OPEN_DELAY_MS + 20);
    });
    assert.equal(nav.open(), false);
  } finally {
    await nav.unmount();
  }
});

test('wheeling or pressing Escape during hover-intent delay respects the pointed prompt and dismisses cleanly', async () => {
  const nav = await mount(turns(20));
  try {
    // Current prompt is 19 (live end). Point at 5 and wheel down before hover-intent fires -> steps to 6.
    await nav.pointAt(5, 20, { waitHover: false });
    assert.equal(nav.open(), false);
    await act(async () => {
      wheel(nav.hit(), 100);
    });
    assert.equal(nav.open(), true);
    assert.equal(nav.hovered(), '6');

    // Focused rail: Escape closes, moving over another dot arms pending hover, second Escape cancels it.
    await act(async () => nav.hit().focus());
    await nav.key(nav.hit(), { key: 'Escape' });
    assert.equal(nav.open(), false);
    await nav.pointAt(2, 20, { waitHover: false });
    await nav.key(nav.hit(), { key: 'Escape' });
    await act(async () => mock.timers.tick(PROMPT_HOVER_OPEN_DELAY_MS + 20));
    assert.equal(nav.open(), false);
  } finally {
    await nav.unmount();
  }
});

test('long prompt labels truncate with an ellipsis and the rail suppresses duplicate TooltipLayer bubbles', async () => {
  const longText = `긴 프롬프트 테스트 ${'가나다라마바사아자차'.repeat(12)} 끝부분`;
  const emojiText = '🙂'.repeat(PROMPT_LABEL_MAX + 5);
  const nav = await mount(turns(3, (n) => (n === 1 ? longText : n === 2 ? emojiText : '짧은 질문')));
  const tooltipHost = document.createElement('div');
  document.body.append(tooltipHost);
  const tooltipRoot = createRoot(tooltipHost);
  await act(async () => tooltipRoot.render(React.createElement(TooltipLayer)));
  try {
    const [first, second, third] = nav.labels();
    assert.ok(first.endsWith('…'));
    assert.ok(Array.from(first).length <= PROMPT_LABEL_MAX + 1);
    assert.equal(second, `${'🙂'.repeat(PROMPT_LABEL_MAX)}…`);
    assert.equal(third, '짧은 질문');
    assert.equal(nav.hit().getAttribute('data-tooltip'), '');

    // Neither brushing across nor dwelling over the rail spawns a TooltipLayer bubble.
    await act(async () => {
      nav.hit().dispatchEvent(new window.MouseEvent('pointerover', { bubbles: true }));
      nav.hit().dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true }));
      mock.timers.tick(700);
    });
    assert.equal(document.querySelector('[role="tooltip"]'), null);
  } finally {
    await act(async () => tooltipRoot.unmount());
    tooltipHost.remove();
    await nav.unmount();
  }
});
