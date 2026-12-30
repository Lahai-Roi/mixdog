import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import { mountTranscriptPane } from './test-support/transcript-pane.mjs';
import { saveReplyStyle } from './reply-style-store';
import { TranscriptResponseFooter, TranscriptRow } from './transcript-row';
import { createSettledProjector } from './transcript-rows';
import { liveLoopOf, TurnLoopContext, turnLoopOf } from './turn-loop';

const NOW = 1_800_000_000_000;
const LOOP = NOW - 300_000;
/** The loop's first turn: it started agents, which still ran as it ended. */
const first = {
  kind: 'turndone',
  id: 'end-1',
  status: 'complete',
  toolCount: 3,
  elapsedMs: 40_000,
  at: LOOP + 40_000,
  loopStartedAt: LOOP,
  backgroundRemaining: true,
};
const reply = { kind: 'assistant', id: 'reply-1', text: 'Started the agents.', at: LOOP + 39_000 };
/** The core's runtime `turnLoop` while two agents of the loop run. */
const agentsRunning = { startedAt: LOOP, turnId: 't1', running: 2, queued: 0, shells: 0, reports: 0 };
function mount(t) {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const dom = installTestDom(t, { rootId: 'root', globals: { React } });
  /** `snapshot`: the core's live fields; `running`: a turn runs. */
  const show = (items, { snapshot = {}, running = false } = {}, ...children) =>
    act(async () =>
      dom.root.render(
        React.createElement(
          TurnLoopContext.Provider,
          { value: turnLoopOf(items, liveLoopOf(snapshot, running)) },
          ...children
        )
      )
    );
  return { ...dom, show, advance: (ms) => (now += ms) };
}

const statuses = (document) => [...document.querySelectorAll('.turn-status')].map((node) => node.textContent);
test('a turn ending with its agents still running names the work the core counts, with no loop clock and no end time', async (t) => {
  const { document, show } = mount(t);
  const footer = React.createElement(TranscriptResponseFooter, { item: reply, completion: first });
  await show([first], { snapshot: { turnLoop: agentsRunning } }, footer);
  assert.deepEqual(statuses(document), ['2 agents running']);
  assert.equal(document.querySelector('.response-time'), null, 'a loop still running has no end time');
});

const iso = (at) => new Date(at).toISOString();
const timesOf = (node, selector) => [...node.querySelectorAll(selector)].map((time) => time.getAttribute('datetime'));

test('an end with no reply to close shows its time beside its status, once what it waits on is done, and is no reply footer', async (t) => {
  const { document, show } = mount(t);
  const row = React.createElement(TranscriptRow, { item: first, showTime: true });
  const ended = () => timesOf(document, '.turn-status + .response-time');
  await show([first], { snapshot: { turnLoop: agentsRunning } }, row);
  assert.deepEqual(statuses(document), ['2 agents running']);
  assert.deepEqual(ended(), [], 'a loop still running has no end time');
  const status = document.querySelector('.turn-end-line');
  await show([{ ...first, backgroundRemaining: false }], {}, row);
  assert.match(statuses(document)[0], /40s/);
  assert.deepEqual(ended(), [iso(first.at)]);
  assert.equal(document.querySelector('.turn-end-line'), status, 'the line stays as the wait ends');
  assert.equal(document.querySelector('.response-footer'), null);
  await show([], {}, React.createElement(TranscriptRow, { item: { ...first, at: undefined }, showTime: true }));
  assert.deepEqual(ended(), [], 'no time is made up');
  await show([], {}, React.createElement(TranscriptRow, { item: first }));
  assert.equal(document.querySelector('time'), null, 'a chat times its own bubbles');
});

const T = NOW - 60_000;
const ask = { kind: 'user', id: 'u1', text: 'go', at: T };
const said = (id, at) => ({ kind: 'assistant', id, text: `words of ${id}`, at });
const call = (id) => ({ kind: 'tool', id, name: 'read', args: { path: 'a.ts' }, result: 'ok', completedAt: T });
const done = (at, extra) => ({ kind: 'turndone', id: 'd1', status: 'completed', elapsedMs: 5_000, at, ...extra });
const partTimes = (view) => timesOf(view.document, '.message.assistant > .reply-time');

test('a reply shows its own time once the turn went on past it, and not while it may be the last', async (t) => {
  const view = await mountTranscriptPane(t);
  const a1 = said('a1', T + 1_000);
  const a2 = said('a2', T + 3_000);
  await view.render({ items: [ask, a1], busy: true });
  assert.deepEqual(partTimes(view), [], 'its end can still be on its way');
  await view.render({ items: [ask, a1, call('t1')], busy: true });
  assert.deepEqual(partTimes(view), [iso(a1.at)], 'a call after it');
  await view.render({ items: [ask, a1, call('t1'), a2], busy: true });
  assert.deepEqual(partTimes(view), [iso(a1.at)], 'the newest one has none');
  await view.render({ items: [ask, a1, call('t1'), a2, done(T + 3_500)] });
  assert.deepEqual(partTimes(view), [iso(a1.at)]);
  assert.deepEqual(timesOf(view.document, '.response-footer > .response-time'), [iso(T + 3_500)]);
  await view.render({ items: [ask, a1, call('t1'), done(T + 2_000)] });
  assert.deepEqual(partTimes(view), [iso(a1.at)]);
  assert.deepEqual(timesOf(view.document, '.turn-end-line > .response-time'), [iso(T + 2_000)]);
  await view.render({ items: [ask, a1, done(T + 2_000, { status: 'cancelled' })] });
  assert.deepEqual(partTimes(view), [iso(a1.at)], 'a stop leaves it no footer to tell its time');
});

test('the last reply of a turn that was stopped, taken over or failed keeps its time, as does what ended it', async (t) => {
  const a1 = said('a1', T + 1_000);
  const ends = [
    ['stopped', { status: 'cancelled' }, '.turn-end-line > .response-time'],
    ['taken over', { status: 'cancelled', cause: 'message' }, '.turn-end-line > .response-time'],
    ['failed', { status: 'failed', errorDetails: 'boom' }, '.turn-error-line > .response-time'],
  ];
  for (const [name, extra, line] of ends)
    await t.test(name, async (sub) => {
      const view = await mountTranscriptPane(sub);
      const end = done(T + 2_000, extra);
      const failedTurnKeys = name === 'failed' ? ['turn:u1'] : [];
      await view.render({ items: [ask, a1], busy: true });
      assert.deepEqual(partTimes(view), []);
      await view.render({ items: [ask, a1, end], failedTurnKeys });
      assert.deepEqual(partTimes(view), [iso(a1.at)]);
      assert.deepEqual(timesOf(view.document, line), [iso(end.at)]);
      assert.equal(view.document.querySelector('.response-footer'), null);
      await view.render({ items: [ask, a1, done(T + 3_000)] });
      assert.deepEqual(partTimes(view), [], 'the footer of a completed one tells its time');
    });
  await t.test('a failure with no time makes none up', async (sub) => {
    const view = await mountTranscriptPane(sub);
    const end = done(undefined, { status: 'failed', errorDetails: 'boom' });
    await view.render({ items: [ask, a1, end], failedTurnKeys: ['turn:u1'] });
    assert.ok(view.document.querySelector('.transcript-error-notice'));
    assert.equal(view.document.querySelector('.response-time'), null);
  });
  await t.test('a failure with no end recorded does not take the time of what stood before it', async (sub) => {
    const view = await mountTranscriptPane(sub);
    for (const items of [[ask], [ask, a1], [ask, { ...call('t1'), at: T + 1_500 }]]) {
      await view.render({ items, failedTurnKeys: ['turn:u1'] });
      assert.ok(view.document.querySelector('.transcript-error-notice'));
      assert.equal(view.document.querySelector('.turn-error-line, .response-time'), null, items.at(-1).kind);
    }
  });
  await t.test('a bot chat times its own bubbles', async (sub) => {
    const view = await mountTranscriptPane(sub, { agentMode: true });
    const end = done(T + 2_000, { status: 'failed', errorDetails: 'boom' });
    await view.render({ items: [ask, a1, end], failedTurnKeys: ['turn:u1'] });
    assert.equal(view.document.querySelector('.reply-time, .response-time'), null);
  });
});

test('a stop keeps the time it came at while agents it started still run', async (t) => {
  const { document, show } = mount(t);
  const end = { ...first, status: 'cancelled' };
  const row = React.createElement(TranscriptRow, { item: end, showTime: true });
  await show([end], { snapshot: { turnLoop: agentsRunning } }, row);
  assert.deepEqual(timesOf(document, '.turn-end-line > .response-time'), [iso(end.at)]);
});

test('a prompt that reads as a stop shows its time', async (t) => {
  const { document, show } = mount(t);
  const item = { kind: 'user', id: 'u9', text: '[Request interrupted]', at: T };
  await show([], {}, React.createElement(TranscriptRow, { item, showTime: true }));
  assert.deepEqual(timesOf(document, '.turn-end-line > .response-time'), [iso(T)]);
});

test('a message the run took says that it went on past the reply before it, whatever notices stand between', () => {
  const taken = { kind: 'user', id: 's1', text: 'also', at: T + 1_500, steered: true };
  const items = [
    ask,
    said('a1', T + 1_000),
    { kind: 'notice', id: 'n1', text: 'note' },
    { kind: 'statusdone', id: 'n2', status: 'model-switched' },
  ];
  const turnKeys = ['turn:u1', 'turn:u1', 'segment:n1', 'segment:n1'];
  const projector = createSettledProjector();
  const passed = (shown, keys) =>
    projector
      .project({ sessionKey: 's', items: shown, turnKeys: keys, failedTurns: new Set() })
      .rows.find((row) => row.item?.id === 'a1').intermediate;
  assert.equal(passed(items, turnKeys), undefined);
  assert.equal(passed([...items, taken], [...turnKeys, 'turn:s1']), true);
  assert.equal(passed(items, turnKeys), undefined, 'and no more once it is taken back');
});

test('live words, a live thought or a message the run took say that it went on past a reply', async (t) => {
  const view = await mountTranscriptPane(t);
  const a1 = said('a1', T + 1_000);
  const live = { kind: 'assistant', id: 'a2', text: 'And on.', streaming: true };
  await view.render({ items: [ask, a1], busy: true, liveItem: live });
  assert.deepEqual(partTimes(view), [iso(a1.at)], 'words arriving after it');
  await view.render({ items: [ask, a1], busy: true, liveThought: { kind: 'thought', id: 'h1', text: 'Hm.' } });
  assert.deepEqual(partTimes(view), [iso(a1.at)], 'a thought after it');
  const waiting = { kind: 'user', id: 's1', text: 'also', pending: true, steer: 'pending', submittedAt: T + 1_500 };
  await view.render({ items: [ask, a1], busy: true, steerItems: [waiting] });
  assert.deepEqual(partTimes(view), [], 'a message still waiting says nothing');
  const taken = { kind: 'user', id: 's1', text: 'also', at: T + 1_500, steered: true };
  await view.render({ items: [ask, a1, taken], busy: true });
  assert.deepEqual(partTimes(view), [iso(a1.at)], 'a message the run took');
  const next = { kind: 'user', id: 'u2', text: 'next', at: T + 9_000 };
  await view.render({ items: [ask, a1, done(T + 2_000), next], busy: true });
  assert.deepEqual(partTimes(view), [], 'a prompt after the end does not');
});

test('a concise conversation shows a passed reply with its time, under the closed line and in the work it opens', async (t) => {
  const items = [ask, said('a1', T + 1_000), call('t1'), said('a2', T + 3_000), call('t2'), done(T + 5_000)];
  const view = await mountTranscriptPane(t);
  view.dom.window.mixdogDesktop.writeReplyStyle = async (style) => style;
  await act(() => saveReplyStyle('concise'));
  await view.render({ items });
  assert.deepEqual(partTimes(view), [iso(T + 3_000)], 'the words that stand under the closed line');
  await act(async () => view.document.querySelector('.turn-work button, button.turn-work').click());
  assert.deepEqual(partTimes(view), [iso(T + 1_000), iso(T + 3_000)], 'the line opened');
  await act(() => saveReplyStyle('full'));
  assert.deepEqual(partTimes(view), [iso(T + 1_000), iso(T + 3_000)], 'the full style');
});

test('a bot chat shows no time under a passed reply', async (t) => {
  const view = await mountTranscriptPane(t, { agentMode: true });
  await view.render({ items: [ask, said('a1', T + 1_000), call('t1'), said('a2', T + 3_000), done(T + 5_000)] });
  assert.equal(view.document.querySelector('.reply-time'), null);
});
