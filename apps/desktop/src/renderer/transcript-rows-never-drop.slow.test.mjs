// At the followed end of a session the rows only ever go up, or stand: nothing that comes with a message sent or a turn's
// work raises them and then brings them down again. The message box gives up its lines, the finished step list or job the
// strip above the composer carried is gone, a failed turn's card gives up its Retry, an agent's report lands while a reply
// streams, a turn ends and a report, a message or a wake comes before the next begins. And a reader above the end stays
// where they are, however the message box, an approval or the window changes the dock's place. Read as painted, frame by
// frame, in Chrome over the real workspace.
import assert from 'node:assert/strict';
import test from 'node:test';
import { launchSwitchBrowser, openSwitchPage, paneFrames } from './test-support/session-switch-rig.mjs';

let browser;
test.before(async () => {
  browser = await launchSwitchBrowser({ virtualTime: true });
});
test.after(() => browser?.close());

/** Under this a row stands: a device pixel is one here. */
const SAME = 0.5;

/** Session A at its followed end in a desktop window, `before(rig)` run once it is shown, `lines` typed in its composer.
 *  `taken(rig, sent)` is what the core does with a message sent, a moment later. */
async function ready(t, before, taken, lines) {
  const p = await openSwitchPage(browser, { virtualTime: true });
  t.after(async () => {
    const { errors } = p;
    await p.close();
    assert.deepEqual(errors, []);
  });
  await p.act(({ rig } = window) => {
    rig.core.seed('A', 20, { tools: 2 });
    rig.core.seed('B', 3);
    rig.ws.open(rig.ws.session('A'));
    rig.onSubmit(async (content, options) => {
      await new Promise((stored) => setTimeout(stored, 45));
      const sent = { id: options.id, text: String(content), at: options.submittedAt ?? Date.now() };
      window.taken(rig, sent);
      return true;
    });
    window.send = () =>
      document
        .querySelector('.persistent-pane-surface:not([data-retained]) form.composer textarea')
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true })
        );
  });
  await p.act(
    (source, answer) => {
      window.taken = new Function(`return (${answer})`)();
      new Function(`return (${source})`)()(window.rig);
    },
    before.toString(),
    taken.toString()
  );
  await p.page.focus('form.composer textarea');
  for (const [at, line] of lines.entries()) {
    if (at) {
      await p.page.keyboard.down('Shift');
      await p.page.keyboard.press('Enter');
      await p.page.keyboard.up('Shift');
    }
    await p.page.keyboard.type(line);
  }
  // The strip has eased open.
  await p.run(async () => {
    const slot = document.querySelector('.persistent-pane-surface:not([data-retained]) .composer-island-slot');
    for (let frame = 0; frame < 30 || slot.getAnimations().length > 0; frame += 1)
      await new Promise(requestAnimationFrame);
  });
  const [rest] = await p.act(() => {});
  return { p, rest };
}

/** From `rest` on, no row in view but the working line's comes down in any of `frames`, and each frame ends at the end;
 *  how far up `key` went. */
function assertNeverDown(rest, frames, label, key = 'A:A-r20') {
  let last = rest;
  let up = 0;
  for (const [at, view] of frames.entries()) {
    assert.ok(view.following && Math.abs(view.gap) <= 1, `${label}: frame ${at + 1} is at the end (${view.gap}px off)`);
    for (const [row, top] of Object.entries(view.offsets)) {
      const by = top - (last.offsets[row] ?? top);
      if (row === key) up -= by;
      if (!row.startsWith('A:thinking:'))
        assert.ok(by <= SAME, `${label}: ${row} came down ${by.toFixed(1)}px in frame ${at + 1}`);
    }
    last = view;
  }
  return up;
}

const FIVE = ['first line of it', 'second line', 'third line', 'fourth line', 'fifth line'];

/** The room between the last row and the dock. */
const room = (view) => view.dock - view.last.bottom;

/** The idle session takes the message in: its turn runs, and the finished step list goes. */
const takenIdle = (rig, sent) => {
  rig.core.prompt('A', sent);
  rig.core.runtime('A', { spinner: { active: true, startedAt: Date.now(), mode: 'requesting' } });
  rig.core.todo('A', 0, 0);
};
const finishedList = (rig) => rig.core.todo('A', 5, 5);
/** `count` frames of the pane from the send on. */
const sending = async (p, count, at) => paneFrames(await p.frames(() => window.send(), { count, at }));

/** The height of the strip above the composer: with nothing left to carry it stays, at zero. */
const stripHeight = (p) =>
  p.run(
    () =>
      document
        .querySelector('.persistent-pane-surface:not([data-retained]) .composer-island-slot')
        .getBoundingClientRect().height
  );

for (const [label, lines] of [
  ['one line', ['a short message']],
  ['five lines', FIVE],
])
  test(`${label} sent while no turn runs: the message box is one line again and the finished step list goes, and the rows stay where the message raised them`, async (t) => {
    const { p, rest } = await ready(t, finishedList, takenIdle, lines);
    const strip = await stripHeight(p);
    const frames = await sending(p, 90);
    assert.ok(assertNeverDown(rest, frames, 'the send') > 40, 'the message raised the rows');
    const given = frames.at(-1).dock - rest.dock;
    assert.ok(lines.length > 1 ? given > 40 : given === 0, `the message box gave up ${given}px`);
    assert.equal(await stripHeight(p), strip, 'the strip keeps its room');
    assert.equal(room(frames.at(-1)), room(rest), 'the rows end where the dock begins');
    const said = paneFrames(
      await p.frames((rig) => rig.core.stream('A', 'Here is what I found in it. '.repeat(30)), { count: 90 })
    );
    const up = assertNeverDown(frames.at(-1), said, 'the reply');
    const grown = said.at(-1).height - frames.at(-1).height;
    assert.ok(up > 0 && Math.abs(up - grown) <= 1, `the rows went up by what the view grew (${up}px, ${grown}px)`);
    assert.equal(room(said.at(-1)), room(rest), 'no room is left');
  });

test('a message sent while a turn runs: the message box is one line again and the last background job goes, and no row comes down', async (t) => {
  const running = (rig) => {
    rig.core.prompt('A');
    rig.core.runtime('A', { spinner: { active: true, startedAt: Date.now(), mode: 'responding' } });
    rig.core.stream('A', 'I start with the files. '.repeat(12));
    rig.core.shells('A', 1);
  };
  const { p, rest } = await ready(t, running, (rig, sent) => rig.core.queue('A', [sent]), FIVE);
  const strip = await stripHeight(p);
  // The job's row outlives it by two seconds.
  const frames = await sending(p, 220, { 10: (rig) => rig.core.shells('A', 0) });
  assert.ok(frames.at(-1).dock - rest.dock > 40, 'the message box gave up its lines');
  assert.equal(await stripHeight(p), strip, 'the strip keeps its room');
  assert.ok(assertNeverDown(rest, frames, 'the send') > 20, 'the message raised the rows');
});

const asks = (rig) => rig.core.ask('A', 'command');
const answers = (rig) => rig.core.answer('A');
test('an approval takes room above the composer and gives it back: at the end the rows go with the dock and back, and for a reader above it no row moves', async (t) => {
  const { p } = await ready(t, finishedList, takenIdle, ['a short message']);
  const sent = (await sending(p, 90)).at(-1);
  const asked = paneFrames(await p.frames(asks, { count: 60 }));
  const taken = sent.dock - asked.at(-1).dock;
  const answered = paneFrames(await p.frames(answers, { count: 60 }));
  for (const [at, view] of [...asked, ...answered].entries())
    assert.ok(
      view.following && Math.abs(view.gap) <= 1 && Math.abs(room(view) - room(sent)) <= 1,
      `frame ${at + 1}: the rows end where the dock begins (${view.gap}px off, ${room(view)}px)`
    );
  assert.deepEqual(answered.at(-1).offsets, sent.offsets, 'the rows are back where they stood');
  assert.ok(taken > 40, `the card takes ${taken}px`);
  await p.act(() => window.rig.wheel('pane-1', -120));
  const read = (await later(p)).at(-1);
  for (const act of [asks, answers])
    for (const [at, view] of paneFrames(await p.frames(act, { count: 60 })).entries())
      assert.deepEqual(
        [view.following, view.offsets['A:A-r20']],
        [false, read.offsets['A:A-r20']],
        `frame ${at + 1} (${view.gap}px off the end)`
      );
});

test('a message sent after a turn failed: its card gives up its Retry with the send, and no row comes down', async (t) => {
  const failed = (rig) => {
    rig.core.prompt('A');
    rig.core.reply('A');
    rig.core.end('A', { status: 'failed' });
  };
  const { p, rest } = await ready(t, failed, takenIdle, ['a short message']);
  assertNeverDown(rest, await sending(p, 40), 'the send');
});

test('an agent reports while a reply streams, then its calls run and join one line, and a background job comes and goes in the strip: no row comes down', async (t) => {
  const { p, rest } = await ready(t, () => {}, takenIdle, FIVE);
  // Each step in a frame of its own, in the order a session's log kept.
  const steps = {
    12: ({ core }) => core.agentReply('A', 'one'),
    30: ({ core }) => core.stream('A', 'I keep that one line and ', undefined, 'A-m1'),
    42: ({ core }) => core.agentReply('A', 'two'),
    54: ({ core }) => core.stream('A', 'try a few places for it.'),
    60: ({ core }) => core.started('A', 'c1', { name: 'shell', input: { command: 'npm test' } }),
    66: ({ core }) => core.started('A', 'c2', { name: 'read', input: { path: 'src/app.ts' } }),
    90: ({ core }) =>
      core.commit('A', ['c1', 'c2'], (id) => (id === 'c1' ? { command: 'npm test' } : { path: 'src/app.ts' })),
    96: ({ core }) => {
      core.answered('A', 'c1', { output: 'background task' });
      core.shells('A', 1);
    },
    102: ({ core }) => core.answered('A', 'c2'),
    120: ({ core }) => core.started('A', 'c3', { name: 'read', input: { path: 'src/next.ts' } }),
    132: ({ core }) => core.commit('A', ['c3'], () => ({ path: 'src/next.ts' })),
    138: ({ core }) => core.answered('A', 'c3'),
    144: ({ core }) => core.shells('A', 0),
    150: ({ core }) => core.agentReply('A', 'three'),
  };
  const frames = await sending(p, 340, steps);
  assert.ok(frames.at(-1).dock - rest.dock > 40, 'the message box gave up its lines');
  assert.deepEqual([...new Set(frames.map((view) => view.dock))], [frames.at(-1).dock], 'the dock stands from then on');
  assertNeverDown(rest, frames, 'the turn');
  const order = await p.run(() =>
    [...document.querySelectorAll('.transcript-virtual-row')]
      .slice(-4)
      .map((row) => (row.querySelector('.tool-activity-title') ?? row).textContent)
  );
  assert.match(order[0], /^Agent responses/, `the reports stand on one line above the text: ${order.join(' | ')}`);
  assert.match(order[1], /^I keep that one line and try a few places for it\./);
});

/** The tool row whose first call is `callId`, as `view` paints it. */
const callRow = (view, callId) => view.offsets[`A:call:${callId}:tool-activity`];
const toolTitles = (p) =>
  p.run(() =>
    [...document.querySelectorAll('.transcript-virtual-row .tool-activity-title')].map((title) => title.textContent)
  );
/** A response starts two calls, is cut in them and asked again. */
const cutAfter = {
  18: ({ core }) => core.started('A', 'c1', { name: 'shell', input: { command: 'npm test' } }),
  22: ({ core }) => core.started('A', 'c2', { name: 'read', input: { path: 'src/app.ts' } }),
  40: ({ core }) => {
    core.failedAttempt('A');
    core.runtime('A', { spinner: { active: true, startedAt: Date.now(), mode: 'reconnecting' } });
  },
};
/** The calls of the retry, stored in the message `order` names, and answered. */
const askedAgain = {
  84: ({ core }) => core.started('A', 'c3', { name: 'shell' }),
  88: ({ core }) => {
    core.started('A', 'c3', { name: 'shell', input: { command: 'npm test' } });
    core.started('A', 'c4', { name: 'read', input: { path: 'src/app.ts' } });
  },
  110: ({ core }) =>
    core.step('A', window.asked, (id) => (id === 'c3' ? { command: 'npm test' } : { path: 'src/app.ts' })),
  116: ({ core }) => core.answered('A', 'c3'),
  122: ({ core }) => core.answered('A', 'c4'),
};
const asking = (p, order) =>
  p.run((names) => {
    window.asked = names;
  }, order);

for (const said of [false, true])
  test(`a response is cut in its calls${said ? ' under a text' : ''} and asked again: the calls keep their row from the first frame to the stored message, and no row moves`, async (t) => {
    const { p, rest } = await ready(t, () => {}, takenIdle, ['go on']);
    await asking(p, ['c3', 'c4']);
    const text = {
      10: ({ core }) => core.stream('A', 'I run the tests.', undefined, 'A-x1'),
      17: ({ core }) => core.settleText('A'),
    };
    const frames = await sending(p, 150, { ...(said ? text : {}), ...cutAfter, ...askedAgain });
    const first = frames.findIndex((view) => callRow(view, 'c1') !== undefined);
    assert.ok(first > 0 && first < 24, `the calls are shown as they start (frame ${first + 1})`);
    for (const [at, view] of frames.entries())
      if (at >= first) assert.notEqual(callRow(view, 'c1'), undefined, `frame ${at + 1}: the calls are gone`);
    assert.equal((await toolTitles(p)).at(-1), 'Run 1 command, Read file', 'one row, for the calls that ran');
    assertNeverDown(rest, frames, 'the retry');
  });

test('a cut response that says something first when asked again: the row of its calls leaves once, and theirs comes below the text', async (t) => {
  const { p } = await ready(t, () => {}, takenIdle, ['go on']);
  await asking(p, ['A-x2', 'c3', 'c4']);
  const frames = await sending(p, 150, {
    ...cutAfter,
    60: ({ core }) => core.stream('A', 'I run the tests now.', undefined, 'A-x2'),
    83: ({ core }) => core.settleText('A'),
    ...askedAgain,
  });
  const steps = (callId) =>
    frames.flatMap((view, at) => {
      const shown = callRow(view, callId) !== undefined;
      return shown === (callRow(frames[at - 1] ?? { offsets: {} }, callId) !== undefined) ? [] : [[shown, at + 1]];
    });
  const [came, went, ...more] = steps('c1');
  assert.deepEqual([came[0], went[0], more], [true, false, []], 'the first row comes once and leaves once');
  assert.ok(went[1] >= 60 && went[1] < 84, `it leaves with the text, before the calls are back (frame ${went[1]})`);
  assert.equal(steps('c3').length, 1, 'the row of the retry comes once');
  assert.equal((await toolTitles(p)).at(-1), 'Run 1 command, Read file');
});

/** `names`, each a text's row or a call's, as `view` places them. */
const placed = (view, names) =>
  names.map((name) => (name.startsWith('c') ? callRow(view, name) : view.offsets[`A:${name}`]));
for (const [label, names] of [
  ['an update, the reply under it and a call', ['A-x1', 'A-x2', 'c1']],
  ['a text on each side of a call', ['A-x1', 'c1', 'A-x2']],
  ['texts and calls in turns', ['A-x1', 'A-x2', 'c1', 'A-x3', 'c2', 'A-x4']],
])
  test(`a response of ${label}, stored whole: each text stands as one row from its first frame on, and no row comes down`, async (t) => {
    const { p, rest } = await ready(t, () => {}, takenIdle, ['go on']);
    await p.run((order) => {
      window.begin = (name) => {
        const { core } = window.rig;
        core.settleText('A');
        if (name.startsWith('c')) core.started('A', name, { name: 'shell', input: { command: name } });
        else core.stream('A', 'I look at how the rows are placed. '.repeat(1 + (name.at(-1) % 3)), undefined, name);
      };
      window.store = () => window.rig.core.step('A', order, (name) => ({ command: name }));
      window.nodes = () => order.map((name) => document.querySelector(`[data-timeline-key="A:${name}"]`));
    }, names);
    const GAP = 40;
    const steps = Object.fromEntries(names.map((name, n) => [10 + n * GAP, `() => window.begin('${name}')`]));
    const stored = 10 + names.length * GAP;
    steps[stored - 1] = () => {
      window.streamed = window.nodes();
    };
    steps[stored] = () => window.store();
    const frames = await sending(p, stored + 40, steps);
    assertNeverDown(rest, frames, 'the response');
    for (const [n, name] of names.entries()) {
      const first = frames.findIndex((view) => placed(view, [name])[0] !== undefined);
      assert.ok(first >= 0 && first < 10 + (n + 1) * GAP, `${name} is shown as it streams`);
      for (const [at, view] of frames.entries())
        if (at >= first) assert.notEqual(placed(view, [name])[0], undefined, `frame ${at + 1}: ${name} is gone`);
    }
    const before = placed(frames[stored - 2], names);
    assert.deepEqual(
      before,
      before.toSorted((a, b) => a - b),
      'the rows stand in the order of the message'
    );
    assert.deepEqual(placed(frames.at(-1), names), before, 'the message moves none of them');
    assert.ok(
      await p.run(() => window.nodes().every((node, n) => node === window.streamed[n])),
      'nor mounts them again'
    );
  });

/** `count` frames with nothing done in them: the windows a reader's input stays open for pass. */
const later = async (p, count = 60) => paneFrames(await p.frames(() => {}, { count }));
/** Runs `input` of the browser's own with the page's clock held: its scroll takes real frames. */
async function readerInput(p, input) {
  await p.page.evaluate(() => {
    window.virtualClock.hold();
    window.readerScrolled = new Promise((resolve) =>
      document.addEventListener('scrollend', resolve, { capture: true, once: true })
    );
  });
  await input();
  await p.page.evaluate(() => window.readerScrolled);
}

/** A finger over the transcript drawn from one of `points` ([x, y]) to the next and held still before it lifts: no fling. */
async function fingerAlong(p, points, end = 'touchEnd') {
  const cdp = await p.page.createCDPSession();
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  let time = 1_000;
  const touch = (type, at) => {
    time += 0.05;
    return cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: at ? [{ x: at[0], y: at[1] }] : [],
      timestamp: time,
    });
  };
  await touch('touchStart', points[0]);
  let [x, y] = points[0];
  for (const [toX, toY] of points.slice(1))
    while (x !== toX || y !== toY) {
      x += Math.sign(toX - x) * Math.min(5, Math.abs(toX - x));
      y += Math.sign(toY - y) * Math.min(5, Math.abs(toY - y));
      await touch('touchMove', [x, y]);
    }
  for (let rest = 0; rest < 6; rest += 1) await touch('touchMove', [x, y]);
  await touch(end);
  await cdp.detach();
}
const finger = (p, by) =>
  fingerAlong(p, [
    [200, 300],
    [200, 300 + by],
  ]);
async function pressed(p, key) {
  await p.page.focus('.persistent-pane-surface:not([data-retained]) .transcript');
  await p.page.keyboard.press(key);
}
async function wheeled(p, deltaY) {
  await p.page.mouse.move(500, 300);
  await p.page.mouse.wheel({ deltaY });
}
const WAYS = {
  ArrowUp: (p) => readerInput(p, () => pressed(p, 'ArrowUp')),
  'a wheel': (p) => readerInput(p, () => wheeled(p, -36)),
  'a finger': (p) => readerInput(p, () => finger(p, 50)),
};
/** The ways to the end from where the view goes no further down: there is no scroll to wait for. */
const BACK = {
  'a wheel down': (p) => wheeled(p, 36),
  'a finger drawn up': (p) => finger(p, -50),
  End: (p) => pressed(p, 'End'),
  'Page Down': (p) => pressed(p, 'PageDown'),
  'the jump button': (p) => p.page.click('.persistent-pane-surface:not([data-retained]) .jump-to-latest'),
};
/** The message box gets `count` lines more, or less (below 0). */
async function boxLines(p, count) {
  await p.page.focus('form.composer textarea');
  if (count > 0) await p.page.keyboard.down('Shift');
  for (let line = 0; line < Math.abs(count); line += 1) await p.page.keyboard.press(count > 0 ? 'Enter' : 'Backspace');
  if (count > 0) await p.page.keyboard.up('Shift');
}
const grows = (p) => boxLines(p, 5);
const shrinks = (p) => boxLines(p, -5);

/** Session A at its followed end over a message box some lines tall (`lines` px of them): its turn running after a message
 *  sent, or no turn (`idle`). */
async function tallBox(t, { idle = false } = {}) {
  const { p, rest } = await ready(t, finishedList, takenIdle, ['a short message']);
  if (!idle) await sending(p, 90);
  await grows(p);
  const tall = (await later(p)).at(-1);
  const lines = rest.dock - tall.dock;
  assert.ok(lines > 48, `the message box takes ${lines}px more`);
  return { p, rest, tall, lines };
}

/** `views` leave the reader of `read` where they were. */
function assertStands(read, views, label) {
  for (const [at, view] of views.entries())
    assert.deepEqual(
      [view.following, view.offsets['A:A-r20']],
      [false, read.offsets['A:A-r20']],
      `${label}, frame ${at + 1}: the reader is where they were (${view.gap}px off the end)`
    );
}

/** A reader a little up from the end of `tallBox`, and the box one line again: it gave up more than stood under their view,
 *  and their rows end that much further above the dock. */
async function boxGone(t, options) {
  const { p, rest, lines } = await tallBox(t, options);
  await WAYS.ArrowUp(p);
  const read = (await later(p)).at(-1);
  await shrinks(p);
  const views = await later(p);
  assertStands(read, views, 'the box smaller');
  const held = room(views.at(-1)) - room(rest);
  assert.ok(held > 40 && Math.abs(held - (lines - read.gap)) <= 1, `${held}px are left under the rows`);
  return { p, rest, read };
}

/** Whether the reader sees the jump button: it stays mounted, faded out, while the end is kept. */
const jumpShown = (p) =>
  p.run(() => {
    const jump = document.querySelector('.persistent-pane-surface:not([data-retained]) .jump-to-latest');
    return jump.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !jump.ariaHidden;
  });
/** The end asked for: how the view stands there. */
async function askEnd(p) {
  await p.act(() => document.querySelector('.jump-to-latest').click());
  return (await later(p)).at(-1);
}

for (const [way, scroll] of Object.entries(WAYS))
  test(`${way} a little up from the end, less than the message box then gives up: the reader has left the end, and what comes next does not take them back`, async (t) => {
    const { p, tall } = await tallBox(t);
    await scroll(p);
    const read = (await later(p)).at(-1);
    const up = tall.top - read.top;
    assert.ok(up > 24 && up < 48, `the reader went ${up}px up`);
    assert.deepEqual(
      [read.following, read.gap, await jumpShown(p)],
      [false, up, true],
      'they stand where they went, off the end'
    );
    await shrinks(p);
    assertStands(read, await later(p), 'the box smaller');
    assert.ok(await jumpShown(p), 'they are still off the end');
    const said = paneFrames(
      await p.frames((rig) => rig.core.stream('A', 'Here is what I found in it. '.repeat(30)), { count: 90 })
    );
    assertStands(read, said, 'the reply');
    // Back at the end by their own move.
    await p.act(() => window.rig.wheel('pane-1', 5_000));
    assert.equal((await later(p)).at(-1).following, true, 'the end reached again is followed');
  });

const windowHeight = (height) => (p) => p.page.setViewport({ width: 1180, height });
for (const [label, steps] of [
  ['the message box shrinks and grows again', [shrinks, grows]],
  [
    'the message box shrinks, a waiting message comes and goes, and the box grows',
    [
      shrinks,
      (p) => p.act(() => window.rig.core.queue('A', ['one more thing'])),
      (p) => p.act(() => window.rig.core.queue('A', [])),
      grows,
    ],
  ],
  ['the window gets higher, lower and as high as before', [windowHeight(900), windowHeight(620), windowHeight(820)]],
])
  test(`a reader a little up from the end, less than the dock then moves: ${label}, and their rows stand, unfollowed`, async (t) => {
    const { p, lines } = await tallBox(t);
    await WAYS.ArrowUp(p);
    const read = (await later(p)).at(-1);
    assert.ok(read.gap > 24 && read.gap < lines, `the reader is ${read.gap}px up`);
    for (const [at, step] of steps.entries()) {
      await step(p);
      assertStands(read, await later(p), `step ${at + 1}`);
    }
    assert.equal((await later(p)).at(-1).gap, read.gap, 'as far from the end as before');
  });

test('a reader a little up from the end scrolls on while the message box is taller: it shrinks, and their rows stand, unfollowed', async (t) => {
  const { p, lines } = await tallBox(t);
  await WAYS.ArrowUp(p);
  await p.act(() => window.rig.wheel('pane-1', -60));
  await p.act(() => window.rig.wheel('pane-1', 70));
  const read = (await later(p)).at(-1);
  assert.ok(read.gap > 24 && read.gap < lines, `the reader is ${read.gap}px up`);
  await shrinks(p);
  assertStands(read, await later(p), 'the box smaller');
});

for (const [way, back] of Object.entries(BACK))
  test(`${way} over the room the message box left under a reader takes them to the end, followed, with none of it left`, async (t) => {
    const { p, rest } = await boxGone(t);
    assert.ok(await jumpShown(p), 'they see that the end is not kept');
    await back(p);
    const view = (await later(p)).at(-1);
    assert.deepEqual([view.following, view.gap, room(view), await jumpShown(p)], [true, 0, room(rest), false]);
  });

for (const [way, points, end] of [
  [
    'up and then on sideways',
    [
      [200, 300],
      [200, 270],
      [320, 270],
    ],
  ],
  [
    'down and a little back up',
    [
      [200, 300],
      [200, 340],
      [200, 325],
    ],
  ],
  [
    'down past it and a little back up',
    [
      [200, 300],
      [200, 450],
      [200, 435],
    ],
  ],
  [
    'up and taken away by the system',
    [
      [200, 300],
      [200, 250],
    ],
    'touchCancel',
  ],
])
  test(`a finger drawn ${way} over the room the message box left does not ask for the end`, async (t) => {
    const { p, read } = await boxGone(t);
    await fingerAlong(p, points, end);
    const view = (await later(p, 90)).at(-1);
    assert.deepEqual([view.following, await jumpShown(p)], [false, true]);
    assert.ok(view.offsets['A:A-r20'] >= read.offsets['A:A-r20'], 'their rows went with the finger, never up');
  });

test('a wheel over a block in a row with less left to scroll than its notch is the block’s: the reader stays over the room, and the next turn of the wheel takes them to the end', async (t) => {
  const { p, rest } = await boxGone(t);
  // The last reply scrolls inside its own box, 10px of it left.
  const block = await p.run(() => {
    const row = document.querySelector('.persistent-pane-surface:not([data-retained]) [data-timeline-key="A:A-r20"]');
    window.block = row.querySelector('.message-body, .markdown, p').closest('div, p');
    const { height } = window.block.getBoundingClientRect();
    Object.assign(window.block.style, { display: 'block', height: `${height}px`, overflowY: 'auto' });
    window.block.append(Object.assign(document.createElement('i'), { style: 'display:block;height:10px' }));
    const box = window.block.getBoundingClientRect();
    return {
      x: box.left + 20,
      y: box.top + box.height / 2,
      left: window.block.scrollHeight - window.block.clientHeight,
    };
  });
  assert.ok(block.left > 0 && block.left < 36, `${block.left}px are left in the block`);
  const before = (await later(p)).at(-1);
  await p.page.mouse.move(block.x, block.y);
  await readerInput(p, () => p.page.mouse.wheel({ deltaY: 36 }));
  const view = (await later(p)).at(-1);
  assert.equal(await p.run(() => window.block.scrollTop), block.left, 'the block took it');
  assert.deepEqual([view.following, view.offsets, await jumpShown(p)], [false, before.offsets, true]);
  await p.page.mouse.wheel({ deltaY: 36 });
  const back = (await later(p)).at(-1);
  assert.deepEqual([back.following, back.gap, room(back)], [true, 0, room(rest)]);
});

test('a jump to the last reply from over the room the message box left puts the reader at the end, and it is followed', async (t) => {
  const { p, rest } = await boxGone(t);
  await p.act(() => window.rig.openAt('A', 'A-r20'));
  const view = (await later(p)).at(-1);
  assert.deepEqual([view.following, view.gap, room(view), await jumpShown(p)], [true, 0, room(rest), false]);
});

test('End with a control of a row focused takes a reader over the room the message box left to the end', async (t) => {
  const { p } = await boxGone(t);
  await p.run(() =>
    [...document.querySelectorAll('.persistent-pane-surface:not([data-retained]) .transcript-virtual-row button')]
      .at(-1)
      .focus({ preventScroll: true })
  );
  await p.page.keyboard.press('End');
  assert.equal((await later(p)).at(-1).following, true);
});

test('a reader over the room the message box left scrolls up: their rows come down by as much, and they stay off the end', async (t) => {
  const { p, read } = await boxGone(t);
  await WAYS.ArrowUp(p);
  const view = (await later(p)).at(-1);
  const came = view.offsets['A:A-r20'] - read.offsets['A:A-r20'];
  assert.ok(came > 24, `the rows came down ${came}px`);
  assert.deepEqual([view.following, await jumpShown(p)], [false, true]);
});

test('a message box that gives up exactly what a reader is off the end leaves them unfollowed, and a wheel down follows again', async (t) => {
  const { p, lines } = await tallBox(t, { idle: true });
  await p.act((up) => window.rig.wheel('pane-1', -up), lines);
  const read = (await later(p)).at(-1);
  assert.equal(read.gap, lines);
  await shrinks(p);
  const views = await later(p);
  assertStands(read, views, 'the box smaller');
  assert.deepEqual([views.at(-1).gap, await jumpShown(p)], [0, true], 'at the end, which is not kept');
  await BACK['a wheel down'](p);
  assert.deepEqual([(await later(p)).at(-1).following, await jumpShown(p)], [true, false]);
});

test('an approval answered under a reader whose end its card passes on the way out: no frame of it follows', async (t) => {
  const { p } = await ready(t, finishedList, takenIdle, ['a short message']);
  const asked = paneFrames(await p.frames(asks, { count: 60 })).at(-1);
  const closing = paneFrames(await p.frames(answers, { count: 60 })).map((view) => view.dock - asked.dock);
  // A reader as far up as the card gave up by some frame of its way out stands at the end in that frame.
  const passed = closing.filter((given) => given > 24 && given < closing.at(-1) && Number.isInteger(given));
  assert.ok(passed.length > 0, `the card gives up ${closing.join(' ')}`);
  for (const up of new Set([passed[0], passed.at(-1)])) {
    await p.frames(asks, { count: 60 });
    await p.act((px) => window.rig.wheel('pane-1', -px), up);
    const read = (await later(p)).at(-1);
    assert.equal(read.gap, up);
    assertStands(read, paneFrames(await p.frames(answers, { count: 60 })), `${up}px up`);
    assert.ok(await jumpShown(p), 'they see that the end is not kept');
    await askEnd(p);
  }
});

test('a phone keyboard put away under a reader 100px above the end leaves their rows in place in every frame, unfollowed, and a finger drawn up follows again', async (t) => {
  const p = await openSwitchPage(browser, { width: 411, height: 870, phone: true, phoneApp: true, virtualTime: true });
  t.after(async () => {
    const { errors } = p;
    await p.close();
    assert.deepEqual(errors, []);
  });
  await p.act(({ rig } = window) => {
    // The keyboard covers the page's foot: only the visual viewport loses it.
    window.keyboard = (covered) => {
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: innerHeight - covered });
      visualViewport.dispatchEvent(new Event('resize'));
    };
    rig.core.seed('A', 8, { tools: 2 });
    rig.ws.open(rig.ws.session('A'));
  });
  const rest = (await later(p)).at(-1);
  await p.act(() => window.keyboard(300));
  const open = (await later(p)).at(-1);
  assert.deepEqual([open.following, rest.dock - open.dock], [true, 300], 'the dock stands on the keyboard');
  await p.act(() => window.rig.wheel('pane-1', -100));
  const read = (await later(p)).at(-1);
  assert.equal(read.gap, 100);
  // At 200 the end is where the reader stands.
  const closing = paneFrames(
    await p.frames(() => window.keyboard(250), {
      count: 60,
      at: { 10: () => window.keyboard(200), 20: () => window.keyboard(150), 30: () => window.keyboard(0) },
    })
  );
  for (const [at, view] of closing.entries())
    assert.deepEqual([view.following, view.offsets['A:A-r8']], [false, read.offsets['A:A-r8']], `frame ${at + 1}`);
  assert.equal(closing.at(-1).dock, rest.dock, 'the keyboard is gone');
  assert.ok(await jumpShown(p), 'they see that the end is not kept');
  await BACK['a finger drawn up'](p);
  const back = (await later(p)).at(-1);
  assert.deepEqual([back.following, back.gap, room(back)], [true, 0, room(rest)]);
});

for (const reply of [false, true])
  test(`the end asked for from above ${reply ? 'a reply that came meanwhile' : 'it'} has none of the room the message box left under a reader`, async (t) => {
    const { p, rest } = await boxGone(t);
    if (reply) await p.frames((rig) => rig.core.stream('A', 'Here is what I found in it. '.repeat(30)), { count: 90 });
    const view = await askEnd(p);
    assert.deepEqual([view.following, view.gap, room(view)], [true, 0, room(rest)]);
  });

test('a conversation shown again has no room of an approval answered while it was away', async (t) => {
  const { p, rest } = await ready(t, finishedList, takenIdle, ['a short message']);
  const asked = paneFrames(await p.frames(asks, { count: 60 })).at(-1);
  assert.ok(rest.dock - asked.dock > 40, 'the card takes room');
  await p.act(() => window.rig.ws.open(window.rig.ws.session('B')));
  await p.act(() => window.rig.core.answer('A'));
  const [back] = await p.act(() => window.rig.ws.open(window.rig.ws.session('A')));
  assert.equal(back.session, 'A');
  assert.deepEqual([back.following, back.gap, room(back)], [true, 0, room(rest)]);
  assert.equal((await later(p)).at(-1).dock, rest.dock, 'the card is gone');
});

for (const [side, size] of [
  ['narrower', { width: 1100, height: 820 }],
  ['lower', { width: 1180, height: 760 }],
])
  test(`the window made ${side} leaves a reader the message box left room under where they are, and the end they ask for has none of it`, async (t) => {
    const { p, rest, read } = await boxGone(t);
    await p.page.setViewport(size);
    assertStands(read, await later(p), `the window ${side}`);
    const view = await askEnd(p);
    assert.deepEqual([view.following, view.gap, room(view)], [true, 0, room(rest)]);
  });

test('the message box made smaller at the end takes the rows down with it, and leaves no room under them', async (t) => {
  const { p, rest } = await ready(t, finishedList, takenIdle, FIVE);
  await p.page.keyboard.type('x');
  assert.deepEqual((await later(p)).at(-1).offsets, rest.offsets, 'a box of the same height moves nothing');
  // From the start of the last line, wherever in it the caret stands: the line joins the one above.
  await p.page.keyboard.press('Home');
  await p.page.keyboard.press('Backspace');
  const views = await later(p);
  assert.ok(views.at(-1).dock > rest.dock, 'the box is smaller');
  for (const view of views) assert.deepEqual([view.following, view.gap, room(view)], [true, 0, room(rest)]);
});

/** The room under the rows beside what the dock covers and the list's own. */
const endRoom = (p) =>
  p.run(() => {
    const view = document.querySelector('.persistent-pane-surface:not([data-retained]) .transcript');
    const space = view.querySelector('.transcript-virtual-space');
    const last = [...space.querySelectorAll('.transcript-virtual-row')].at(-1);
    const under = space.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
    return Math.round(under - view.closest('.conversation').querySelector('.composer-region').offsetHeight - 24);
  });
for (const [when, idle] of [
  ['no turn runs', true],
  ['its turn runs', false],
])
  test(`a conversation emptied while ${when} has none of the room the message box left under a reader, nor does its first message`, async (t) => {
    const { p } = await boxGone(t, { idle });
    assert.ok((await endRoom(p)) > 40);
    await p.act(() => window.rig.core.clear('A'));
    await p.act(() => window.rig.core.prompt('A'));
    assert.equal(await endRoom(p), 0);
  });

test('a reply grows in place, then the strip above the composer closes: the growth takes none of the room the strip leaves, and no row comes down', async (t) => {
  const running = (rig) => {
    rig.core.prompt('A');
    rig.core.runtime('A', { spinner: { active: true, startedAt: Date.now(), mode: 'responding' } });
    rig.core.stream('A', 'I start with the files. ');
  };
  const { p } = await ready(t, running, takenIdle, ['a']);
  const said = paneFrames(
    await p.frames((rig) => rig.core.stream('A', 'Here is what I found in it. '.repeat(60)), { count: 120 })
  );
  const grown = said.at(-1);
  assert.ok(grown.height - said[0].height > 60, `the reply grew ${grown.height - said[0].height}px`);
  // The slot eases shut as composer-island-layout.ts closes it once nothing is carried.
  const close = [36, 24, 12, 0].map(
    (height) =>
      new Function(`
      const slot = document.querySelector('.persistent-pane-surface:not([data-retained]) .composer-island-slot');
      slot.dataset.presence = ${height} ? 'closing' : 'closed';
      slot.style.setProperty('--island-slot-height', '${height}px');
    `)
  );
  const closing = paneFrames(await p.frames(close[0], { count: 30, at: { 4: close[1], 8: close[2], 12: close[3] } }));
  const given = closing.at(-1).dock - grown.dock;
  assert.ok(given > 20, `the strip gave up ${given}px`);
  assertNeverDown(grown, closing, 'the strip closing');
  assert.ok(Math.abs((await endRoom(p)) - given) <= 1, 'the room under the rows is what the strip gave up');
});

test('a row that grew at the end before a frame reads the view: the read finds the view at the end', async (t) => {
  const { p } = await ready(t, () => {}, takenIdle, ['a']);
  const reads = await p.run(async () => {
    const view = document.querySelector('.persistent-pane-surface:not([data-retained]) .transcript');
    const row = [...view.querySelectorAll('.transcript-virtual-row')].at(-1);
    // The offset and the distance the edge fades are drawn by, as each frame's read finds them (scroll-progress.ts).
    const found = [];
    const { setProperty } = view.style;
    view.style.setProperty = (name, value) => {
      if (name === '--mx-scroll-top') found.push([Number(value)]);
      if (name === '--mx-scroll-max') found.at(-1).push(Number(value));
      setProperty.call(view.style, name, value);
    };
    for (let grown = 0; grown < 3; grown += 1) {
      requestAnimationFrame(() =>
        row.firstElementChild.append(Object.assign(document.createElement('i'), { style: 'display:block;height:60px' }))
      );
      view.dispatchEvent(new Event('scroll'));
      for (let frame = 0; frame < 6; frame += 1) await new Promise(requestAnimationFrame);
    }
    return found;
  });
  assert.ok(reads.length >= 3, `the view was read as it grew: ${JSON.stringify(reads)}`);
  assert.deepEqual(
    reads.filter(([top, max]) => Math.abs(max - top) > 1),
    [],
    'no read finds the row grown and the view not yet there'
  );
});
/** Runs in the page: what one publish of the core tells of session `id`, the `n`-th of its sequence. */
function publishes(id, step, n) {
  const { core } = window.rig;
  const at = Date.now();
  const said = 'The recording is done and the numbers are being compared frame by frame. '.repeat(3);
  const does = {
    text: () => core.stream(id, said, undefined, `${id}-x${n}`),
    stored: () => core.reply(id),
    tool: () => core.tool(id, `${id}-c${n}`),
    end: () => core.end(id, { at }),
    stop: () => core.end(id, { at, status: 'cancelled' }),
    idle: () => core.runtime(id, { busy: false }),
    report: () => core.agentReply(id, `job${n}`),
    wake: () => core.wake(id),
    waits: () => core.queue(id, [{ id: `${id}-q`, text: 'One more thing', at }]),
    joins: () => core.steered(id),
    taken: () => {
      core.queue(id, []);
      core.prompt(id, { id: `${id}-q`, text: 'One more thing', at });
    },
  };
  for (const name of step.split('+')) does[name]();
}

/** No row of `frames` but the working band and its rest comes down from the frame before: neither its top nor its end does
 *  so with the other (a row can take a line in at its foot, or give up the step over it). */
function assertNoneDown(rest, frames, label) {
  const ends = (view) => {
    const rows = Object.entries(view.offsets);
    return rows.map(([row, top], at) => [row, top, rows[at + 1]?.[1] ?? view.last.bottom]);
  };
  let last = rest;
  for (const [at, view] of frames.entries()) {
    assert.ok(view.following && Math.abs(view.gap) <= 1, `${label}: frame ${at + 1} is at the end (${view.gap}px off)`);
    const before = new Map(ends(last).map(([row, ...box]) => [row, box]));
    for (const [row, top, end] of ends(view)) {
      if (!before.has(row) || /:thinking:|:band-rest$/.test(row)) continue;
      const [stood, ended] = before.get(row);
      const by = Math.min(top - stood, end - ended);
      assert.ok(by <= SAME, `${label}: ${row} came down ${by.toFixed(1)}px in frame ${at + 1}`);
    }
    last = view;
  }
}

/** Frames between one publish and the next. A turn's end told a second and more after the idle session is still that turn's. */
const SPACINGS = [1, 2, 8, 20];
const LATE = [...SPACINGS, 75];
for (const [name, sequence, spacings = SPACINGS] of [
  ['a report comes after the end, and wakes the next', 'tool text stored end report wake tool text stored end'],
  ['a report comes with the answer, before the end', 'text stored report end wake text stored end'],
  ['the next is woken before its report comes', 'text stored end wake report text stored end'],
  ['the end, a report and a wake come at once', 'text stored end+report+wake text stored end'],
  ['the next is woken and says nothing', 'text stored end wake idle end'],
  ['it is stopped, then a report wakes the next', 'text stored stop report wake text stored end'],
  ['a message waits, and the next takes it', 'text waits stored end taken text stored end'],
  ['a message joins the running one', 'tool waits joins text stored end'],
  ['the session is idle before the end comes, after a text', 'text stored idle end', LATE],
  ['the session is idle before the end comes, after a call', 'tool idle end', LATE],
  ['the session is idle, then a report comes and wakes the next', 'text stored idle report wake text stored end', LATE],
  [
    'the session is idle with the answer still to be stored, and a report comes first',
    'text idle report stored end',
    LATE,
  ],
])
  test(`one turn ends and ${name}: no row comes down, however close the steps are`, async (t) => {
    const p = await openSwitchPage(browser, { virtualTime: true });
    t.after(async () => {
      const { errors } = p;
      await p.close();
      assert.deepEqual(errors, []);
    });
    await p.run((source) => {
      window.publishes = new Function(`return (${source})`)();
    }, publishes.toString());
    const steps = sequence.split(' ');
    for (const spacing of spacings) {
      const id = `S${spacing}`;
      await p.act((session) => {
        window.rig.core.seed(session, 10, { tools: 1 });
        window.rig.ws.open(window.rig.ws.session(session));
      }, id);
      await p.act(
        (session) => window.rig.core.prompt(session, { id: `sent-${session}`, text: 'Go on', at: Date.now() }),
        id
      );
      const rest = paneFrames(await p.frames(() => {}, { count: 2 })).at(-1);
      const [first, ...later] = steps.map(
        (step, n) => new Function(`window.publishes(${JSON.stringify(id)}, ${JSON.stringify(step)}, ${n});`)
      );
      const at = Object.fromEntries(later.map((step, n) => [1 + (n + 1) * spacing, step]));
      const frames = paneFrames(await p.frames(first, { count: steps.length * spacing + 40, at }));
      assertNoneDown(rest, frames, `${spacing} frames apart`);
    }
  });
