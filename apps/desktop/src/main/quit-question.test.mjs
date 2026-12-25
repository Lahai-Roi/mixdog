import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { HOST_CONFIRM_SURFACE_IPC } from '../shared/host-confirm-surface.ts';
import { createQuitQuestion, programsEndedWith } from './quit-question.ts';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeWindow() {
  const window = new EventEmitter();
  window.webContents = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(),
    mainFrame: {},
    isDestroyed: () => false,
  });
  window.destroyed = false;
  window.isDestroyed = () => window.destroyed;
  window.destroy = () => {
    if (window.destroyed) return;
    window.destroyed = true;
    window.emit('closed');
  };
  window.loadURL = async (url) => {
    window.page = decodeURIComponent(url);
  };
  return window;
}

const quitEvent = () => ({
  defaultPrevented: false,
  preventDefault() {
    this.defaultPrevented = true;
  },
});

/** The app around the question: `programs` answers as the core would, `askNatively` as the system's dialog. */
function app(programs, askNatively = async () => assert.fail('the card is there to ask on')) {
  const t = { quits: 0, kept: 0, reads: 0, quitting: false, cards: [], window: fakeWindow() };
  t.askedNatively = [];
  t.question = createQuitQuestion({
    quitting: () => t.quitting,
    programs: () => {
      t.reads += 1;
      return programs();
    },
    timeoutMs: 20,
    window: () => t.window,
    askNatively: (text) => {
      t.askedNatively.push(text);
      return askNatively();
    },
    nativeT: (key) => key,
    quit: () => {
      t.quitting = true;
      t.quits += 1;
    },
    kept: () => {
      t.kept += 1;
    },
    openSurface: () => {
      const card = fakeWindow();
      t.cards.push(card);
      return card;
    },
  });
  t.answer = async (accepted) => {
    const { webContents } = t.cards.at(-1);
    webContents.ipc.emit(
      HOST_CONFIRM_SURFACE_IPC,
      { senderFrame: webContents.mainFrame },
      { type: 'answer', accepted }
    );
    await settle();
  };
  return t;
}

test('a quit that would end programs started from terminals names them and waits for the answer', async () => {
  const t = app(async () => ['Code', 'node']);
  const event = quitEvent();
  assert.equal(t.question.holdsQuit(event), true);
  assert.equal(event.defaultPrevented, true);
  await settle();
  assert.equal(t.cards.length, 1);
  assert.match(t.cards[0].page, /Quit the app while programs started from a terminal are running\?/);
  assert.match(t.cards[0].page, /Code, node/);
  t.question.holdsQuit(quitEvent());
  await settle();
  assert.equal(t.cards.length, 1, 'asked again while it is open, it is the same question');
  await t.answer(false);
  assert.deepEqual([t.quits, t.kept], [0, 1], 'the app stays');

  t.question.holdsQuit(quitEvent());
  await settle();
  await t.answer(true);
  assert.deepEqual([t.quits, t.kept], [1, 1]);
  assert.equal(t.question.holdsQuit(quitEvent()), false, 'the quit it let through is asked about no more');
});

test('no question when only idle shells are open', async () => {
  const t = app(async () => []);
  t.question.holdsQuit(quitEvent());
  await settle();
  assert.deepEqual([t.quits, t.cards.length], [1, 0]);
});

test('a core that cannot say what runs is asked about too, and the person can still quit', async () => {
  const cases = {
    'the core refuses': async () => {
      throw new Error('control listener answered 500');
    },
    'the core never answers': () => new Promise(() => {}),
  };
  for (const [name, programs] of Object.entries(cases)) {
    const t = app(programs);
    for (const accepted of [false, true]) {
      t.question.holdsQuit(quitEvent());
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(t.quits, 0, name);
      assert.match(t.cards.at(-1)?.page ?? '', /The app could not check whether programs/, name);
      await t.answer(accepted);
    }
    assert.deepEqual([t.quits, t.kept], [1, 1], name);
  }
});

test('a core of this app that runs and does not say what runs in its terminals is unknown, never "no programs"', async () => {
  const running = { pid: 7, exitCode: null, signalCode: null };
  const answering = (status, pid = 7) => ({ status: async () => ({ status, discovery: { pid } }) });
  assert.deepEqual(await programsEndedWith(running, answering({ terminalPrograms: ['Code'] })), ['Code']);
  assert.deepEqual(await programsEndedWith(running, answering({ terminalPrograms: [] })), []);
  const unknown = {
    'no record of it': { status: async () => null },
    'the record is of another core': answering({ terminalPrograms: [] }, 8),
    'its answer has no list': answering({ terminalPrograms: null }),
    'it does not answer': { status: () => Promise.reject(new Error('control listener answered 500')) },
  };
  for (const [name, control] of Object.entries(unknown))
    await assert.rejects(programsEndedWith(running, control), name);

  const asked = { status: () => assert.fail('nothing of this app is left to ask') };
  assert.deepEqual(await programsEndedWith(null, asked), []);
  assert.deepEqual(await programsEndedWith({ ...running, signalCode: 'SIGKILL' }, asked), []);
  const crashing = { ...running };
  const gone = {
    status: async () => {
      crashing.exitCode = 1;
      return null;
    },
  };
  assert.deepEqual(await programsEndedWith(crashing, gone), [], 'it ended while it was asked');
});

test("a question that cannot be shown on the app's card is asked in the system's dialog; one shown nowhere holds up no quit", async () => {
  const fail = async (t) => {
    t.cards.at(-1).webContents.emit('render-process-gone');
    await settle();
  };
  const natively = {
    yes: [async () => true, [1, 0]],
    no: [async () => false, [0, 1]],
    'not shown either': [() => Promise.reject(new Error('no display')), [1, 0]],
  };
  for (const [name, [askNatively, outcome]] of Object.entries(natively)) {
    const t = app(async () => ['Code'], askNatively);
    t.question.holdsQuit(quitEvent());
    await settle();
    await fail(t);
    assert.deepEqual([t.quits, t.kept], outcome, name);
    assert.match(t.askedNatively[0].description, /Code/, name);
    assert.equal(t.askedNatively.length, 1);
  }

  // Closed by the person, the card is their no; with no window to put it on, the system's dialog asks.
  const t = app(
    async () => ['Code'],
    async () => true
  );
  t.question.holdsQuit(quitEvent());
  await settle();
  t.cards[0].emit('close');
  await settle();
  assert.deepEqual([t.quits, t.kept, t.askedNatively.length], [0, 1, 0]);
  t.window = null;
  t.question.holdsQuit(quitEvent());
  await settle();
  assert.deepEqual([t.quits, t.askedNatively.length], [1, 1]);
});

test('an open question that the end of the OS session overtakes is not asked again anywhere', async () => {
  const t = app(async () => ['Code']);
  t.question.holdsQuit(quitEvent());
  await settle();
  t.quitting = true;
  t.cards[0].emit('closed');
  await settle();
  assert.deepEqual([t.quits, t.kept, t.askedNatively.length], [0, 0, 0]);
});

test('a quit under way (a deploy, the end of the OS session) is never held, not even by an open question', async () => {
  const t = app(async () => ['Code']);
  t.quitting = true;
  const event = quitEvent();
  assert.equal(t.question.holdsQuit(event), false);
  t.question.onLastClose(event, t.window);
  assert.deepEqual([event.defaultPrevented, t.reads], [false, 0]);

  t.quitting = false;
  t.question.holdsQuit(quitEvent());
  await settle();
  assert.equal(t.cards.length, 1);
  t.quitting = true;
  assert.equal(t.question.holdsQuit(quitEvent()), false);
  await t.answer(false);
  assert.deepEqual([t.quits, t.kept], [0, 0], 'its answer changes nothing');
});

test('the last window asks while it is still there and closes once the person agreed', async () => {
  const t = app(async () => ['Code']);
  const closes = [];
  t.window.close = () => {
    const event = quitEvent();
    t.question.onLastClose(event, t.window);
    closes.push(event.defaultPrevented ? 'held' : 'closed');
  };
  t.window.close();
  await settle();
  await t.answer(false);
  assert.deepEqual(closes, ['held']);
  t.window.close();
  await settle();
  await t.answer(true);
  assert.deepEqual(closes, ['held', 'held', 'closed']);
  assert.equal(t.quits, 0, 'the window closes first, as closed by the person');
  t.window.destroy();
  assert.equal(t.quits, 1);

  const hidden = quitEvent();
  hidden.preventDefault();
  t.question.onLastClose(hidden, t.window);
  assert.equal(t.reads, 2, 'a window that hides to the tray asks nothing');
});

test('a yes to closing the last window quits, whatever became of the windows meanwhile', async () => {
  const lastWindowOf = (t) => {
    // As main wires it: the last window's close asks, and the app quits by itself once no window is left.
    const windows = new Set([t.window]);
    t.window.close = () => {
      const event = quitEvent();
      t.question.onLastClose(event, t.window);
      if (!event.defaultPrevented) t.window.destroy();
    };
    t.window.on('closed', () => {
      windows.delete(t.window);
      if (windows.size === 0) t.heldAfterClose = t.question.holdsQuit(quitEvent());
    });
    return windows;
  };

  const gone = app(
    async () => ['Code'],
    async () => true
  );
  lastWindowOf(gone);
  const { window } = gone;
  window.close();
  gone.window = null;
  window.destroy();
  await settle();
  assert.equal(gone.quits, 1, 'the asked window is gone when the yes comes');

  const second = app(async () => ['Code']);
  const windows = lastWindowOf(second);
  second.window.close();
  await settle();
  windows.add(fakeWindow());
  await second.answer(true);
  assert.equal(second.window.destroyed, true);
  assert.equal(second.quits, 1, 'another window was opened while it was asked');

  const only = app(async () => ['Code']);
  lastWindowOf(only);
  only.window.close();
  await settle();
  await only.answer(true);
  assert.deepEqual([only.heldAfterClose, only.reads], [false, 1], 'one yes is enough');
});

test('a yes quits although the app was set to run in the background while it was asked', async () => {
  // As main wires it: the window hides to the tray first, then its close is asked about.
  let background = false;
  let hidden = 0;
  const t = app(async () => ['Code']);
  t.window.on('close', (event) => {
    if (t.quitting || !background) return;
    event.preventDefault();
    hidden += 1;
  });
  t.window.on('close', (event) => t.question.onLastClose(event, t.window));
  t.window.close = () => {
    const event = quitEvent();
    t.window.emit('close', event);
    if (!event.defaultPrevented) t.window.destroy();
  };
  t.window.close();
  await settle();
  background = true;
  await t.answer(true);
  assert.deepEqual([hidden, t.quits], [1, 1]);
});

test('the quit after a last window the core closed is asked about: nobody was asked at its close', async () => {
  const t = app(
    async () => ['Code'],
    async () => false
  );
  t.window.destroy();
  t.window = null;
  const event = quitEvent();
  assert.equal(t.question.holdsQuit(event), true);
  assert.equal(event.defaultPrevented, true);
  await settle();
  assert.deepEqual([t.quits, t.kept, t.askedNatively.length], [0, 1, 1]);
});
