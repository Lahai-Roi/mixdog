import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { overlayHtml, overlayScript } from '../computer/overlay/content.ts';
import { overlayBounds, REMOTE_PILL_GAP } from '../computer/overlay/overlay-layout.ts';
import {
  computerUsePillShown,
  onComputerUsePillShownChange,
  setComputerUsePillShown,
} from '../computer/overlay/overlay-presence.ts';
import { createRemoteScreenIndicatorHost, handleRemoteIndicatorControl } from './screen-indicator-core.ts';

const DISPLAYS = [
  { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  { id: 2, workArea: { x: 1920, y: 0, width: 1280, height: 720 } },
];

function fixture() {
  const state = { cu: false, shown: [], displays: DISPLAYS, handlers: null };
  const cuListeners = new Set();
  const displayListeners = new Set();
  const windows = [];
  const host = createRemoteScreenIndicatorHost({
    displays: () => state.displays,
    primaryDisplayId: () => 1,
    createWindow(bounds, handlers) {
      if (state.refuse) throw new Error('no window');
      const window = { bounds, tooltip: '', destroyed: false, moves: [] };
      window.setBounds = (next) => {
        window.bounds = next;
        window.moves.push(next);
      };
      window.setTooltip = (value) => {
        window.tooltip = value;
      };
      window.destroy = () => {
        window.destroyed = true;
      };
      window.handlers = handlers;
      windows.push(window);
      return window;
    },
    retryMs: 5,
    computerPillShown: () => state.cu || computerUsePillShown(),
    onComputerPillChange: (listener) => {
      cuListeners.add(listener);
      const off = onComputerUsePillShownChange(listener);
      return () => {
        cuListeners.delete(listener);
        off();
      };
    },
    onDisplaysChange: (listener) => {
      displayListeners.add(listener);
      return () => displayListeners.delete(listener);
    },
  });
  return {
    host,
    windows,
    state,
    setCu(value) {
      state.cu = value;
      for (const listener of cuListeners) listener();
    },
    changeDisplays(next) {
      state.displays = next;
      for (const listener of displayListeners) listener();
    },
  };
}

const cuY = overlayBounds(DISPLAYS[0]).y;
const belowY = cuY + 50 + REMOTE_PILL_GAP;

test('Computer Use already up: the remote pill sits below it on the same centre line', () => {
  const f = fixture();
  f.state.cu = true;
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  const cu = overlayBounds(DISPLAYS[0]);
  assert.deepEqual(f.windows[0].bounds, { ...cu, y: belowY });
  // Pill tops are 10px inside their windows: the pills are exactly 8px apart.
  assert.equal(f.windows[0].bounds.y + 10 - (cu.y + 10 + 50), REMOTE_PILL_GAP);
});

test('alone it takes the top slot, and keeps its place when Computer Use ends', () => {
  const f = fixture();
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  assert.equal(f.windows[0].bounds.y, cuY);
  f.setCu(true);
  assert.equal(f.windows[0].bounds.y, belowY);
  f.setCu(false);
  assert.equal(f.windows[0].bounds.y, belowY);
  assert.equal(f.windows[0].moves.length, 1);
  f.setCu(true);
  f.setCu(false);
  assert.equal(f.windows[0].moves.length, 1);
});

test('a pill that began below does not climb when Computer Use ends', () => {
  const f = fixture();
  f.state.cu = true;
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  f.setCu(false);
  assert.equal(f.windows[0].bounds.y, belowY);
});

test('after the pill closes, the next one starts fresh in the top slot', () => {
  const f = fixture();
  const first = f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  f.setCu(true);
  first.close();
  f.setCu(false);
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  assert.equal(f.windows[1].bounds.y, cuY);
});

test('it follows the viewed display, else the primary, and tracks display changes', () => {
  const f = fixture();
  f.host.show({ deviceLabel: 'Pixel', displayId: 2, onStop() {} });
  assert.equal(f.windows[0].bounds.x, overlayBounds(DISPLAYS[1]).x);
  f.changeDisplays([DISPLAYS[0]]);
  assert.equal(f.windows[0].bounds.x, overlayBounds(DISPLAYS[0]).x);
  const g = fixture();
  g.host.show({ deviceLabel: 'Pixel', displayId: 99, onStop() {} });
  assert.equal(g.windows[0].bounds.x, overlayBounds(DISPLAYS[0]).x);
});

test('Stop ends only the remote sessions, every one of them', async () => {
  const f = fixture();
  const stopped = [];
  f.host.show({ deviceLabel: 'Pixel', onStop: () => void stopped.push('a') });
  f.host.show({
    deviceLabel: 'iPhone',
    onStop: async () => {
      stopped.push('b');
      throw new Error('boom');
    },
  });
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].tooltip, 'Pixel\niPhone');
  await f.windows[0].handlers.stop();
  assert.deepEqual(stopped, ['a', 'b']);
});

test('update renames, close removes one phone, the last close removes the pill', () => {
  const f = fixture();
  const a = f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  const b = f.host.show({ deviceLabel: 'iPhone', onStop() {} });
  a.update('Pixel 9');
  assert.equal(f.windows[0].tooltip, 'Pixel 9\niPhone');
  a.close();
  a.close();
  assert.equal(f.windows[0].tooltip, 'iPhone');
  assert.equal(f.windows[0].destroyed, false);
  b.update('Phone');
  b.close();
  assert.equal(f.windows[0].destroyed, true);
  f.setCu(true);
  assert.equal(f.windows[0].moves.length, 0);
});

test('a shell-drawn Computer Use pill holds the top slot; an Electron fade ending never clears it', (t) => {
  t.after(() => {
    setComputerUsePillShown(false, 'shell');
    setComputerUsePillShown(false, 'electron');
  });
  const f = fixture();
  setComputerUsePillShown(true, 'shell');
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  assert.equal(f.windows[0].bounds.y, belowY);
  setComputerUsePillShown(false, 'electron');
  assert.equal(computerUsePillShown(), true);
  setComputerUsePillShown(false, 'shell');
  assert.equal(computerUsePillShown(), false);
  assert.equal(f.windows[0].bounds.y, belowY);
});

test('a display coming back opens exactly one pill when there was none', () => {
  const f = fixture();
  f.state.displays = [];
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  assert.equal(f.windows.length, 0);
  f.changeDisplays(DISPLAYS);
  assert.equal(f.windows.length, 1);
  f.changeDisplays(DISPLAYS);
  assert.equal(f.windows.length, 1);
});

test('a display lost during a recreate is recovered when one returns', async () => {
  const f = fixture();
  f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  f.state.displays = [];
  f.windows[0].handlers.shown();
  f.windows[0].handlers.gone();
  // A display event while the retry is pending leaves the reopen to the timer.
  f.changeDisplays([]);
  assert.equal(f.windows.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(f.windows.length, 1);
  f.changeDisplays(DISPLAYS);
  assert.equal(f.windows.length, 2);
  assert.equal(f.windows[1].tooltip, 'Pixel');
});

test('a pill that cannot be shown ends the sessions instead of leaving them unseen', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const stopped = [];
  const onStop = () => void stopped.push('stop');
  // The first window dies before it was on screen.
  const first = f.host.show({ deviceLabel: 'Pixel', onStop });
  f.windows[0].handlers.gone();
  assert.deepEqual(stopped, ['stop']);
  first.close();
  // One that was on screen is opened again; when that one does not show, the session ends.
  f.host.show({ deviceLabel: 'Pixel', onStop });
  f.windows[1].handlers.shown();
  f.windows[1].handlers.gone();
  assert.equal(stopped.length, 1, 'the pill comes back first');
  t.mock.timers.tick(5);
  assert.equal(f.windows.length, 3);
  f.windows[2].handlers.gone();
  assert.equal(stopped.length, 2);
});

test('a pill that cannot be shown is no Stop to a view that goes on without it, which gets its pill back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const told = [];
  f.host.show({ deviceLabel: 'Pixel', onStop: () => void told.push('screen') }).close();
  const screen = f.host.show({ deviceLabel: 'Pixel', onStop: () => void told.push('screen') });
  f.host.show({ deviceLabel: 'Ego Lite', onStop: () => void told.push('ego'), onUnseen() {} });
  const opened = f.windows.length;
  f.windows.at(-1).handlers.gone();
  assert.deepEqual(told, ['screen']);
  screen.close();
  f.state.refuse = true;
  t.mock.timers.tick(5);
  assert.equal(f.windows.length, opened, 'no window yet');
  f.state.refuse = false;
  t.mock.timers.tick(5);
  assert.equal(f.windows.length, opened + 1);
  assert.deepEqual(told, ['screen']);
  await f.windows.at(-1).handlers.stop();
  assert.deepEqual(told, ['screen', 'ego'], 'its Stop still is one');
});

test('a pill window that cannot be made refuses the show and holds no session', () => {
  const f = fixture();
  f.state.refuse = true;
  assert.throws(() => f.host.show({ deviceLabel: 'Pixel', onStop() {} }), /no window/);
  f.state.refuse = false;
  f.host.show({ deviceLabel: 'iPhone', onStop() {} });
  assert.equal(f.windows[0].tooltip, 'iPhone');
});

test('the page may only report a press or Stop', async () => {
  let stops = 0;
  const stop = async () => {
    stops += 1;
  };
  assert.deepEqual(await handleRemoteIndicatorControl({ action: 'press', control: 'stop' }, stop), { accepted: true });
  assert.equal(stops, 0);
  assert.deepEqual(await handleRemoteIndicatorControl({ action: 'stop', generation: 0 }, stop), { accepted: true });
  assert.equal(stops, 1);
  for (const bad of [{ action: 'resume' }, null, [], 'stop']) {
    await assert.rejects(handleRemoteIndicatorControl(bad, stop), /Invalid overlay request/);
  }
});

test('the remote page: phone mark, Korean copy, tooltip only on request, Stop posts stop', async (t) => {
  const dom = new JSDOM(overlayHtml('ko', 'remote'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const calls = [];
  dom.window.mixdogComputerControl = async (request) => {
    calls.push(request);
    return { accepted: true };
  };
  dom.window.eval(overlayScript('ko', 'remote'));
  const { document } = dom.window;
  assert.equal(document.getElementById('title').textContent, '원격 조작 중');
  assert.equal(document.getElementById('stop').getAttribute('aria-label'), '중단');
  assert.equal(document.getElementById('mark').querySelector('rect') !== null, true);
  assert.equal(document.getElementById('arcs'), null);
  dom.window.mixdogComputerOverlay({ tooltip: 'Pixel', accent: '#30d158', generation: 0, renderRevision: 1 });
  assert.equal(document.getElementById('pill').title, 'Pixel');
  document.getElementById('stop').onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { action: 'stop', generation: 0 });
  assert.equal(overlayHtml('en', 'remote').includes('Remote control'), true);
});

test('handle.ready waits until the pill is on screen; a second session joining during load waits too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  let firstReady = false;
  let secondReady = false;
  const first = f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  const firstDone = first.ready.then(() => {
    firstReady = true;
  });
  const second = f.host.show({ deviceLabel: 'iPhone', onStop() {} });
  const secondDone = second.ready.then(() => {
    secondReady = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstReady, false);
  assert.equal(secondReady, false);
  f.windows[0].handlers.shown();
  await Promise.all([firstDone, secondDone]);
  assert.equal(firstReady, true);
  assert.equal(secondReady, true);
  // A session joining an already-shown pill resolves at once.
  let thirdReady = false;
  const third = f.host.show({ deviceLabel: 'iPad', onStop() {} });
  await third.ready.then(() => {
    thirdReady = true;
  });
  assert.equal(thirdReady, true);
  first.close();
  second.close();
  third.close();
});

test('handle.ready rejects when the window dies before showing and waits when there are no displays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const stopped = [];
  const first = f.host.show({ deviceLabel: 'Pixel', onStop: () => void stopped.push('stop') });
  const rejected = assert.rejects(first.ready, /closed before showing/);
  f.windows[0].handlers.gone();
  await rejected;
  assert.deepEqual(stopped, ['stop']);
  first.close();

  const g = fixture();
  g.state.displays = [];
  let ready = false;
  const waiting = g.host.show({ deviceLabel: 'Pixel', onStop() {} });
  const waitingDone = waiting.ready.then(() => {
    ready = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ready, false);
  g.changeDisplays(DISPLAYS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ready, false);
  g.windows[0].handlers.shown();
  await waitingDone;
  assert.equal(ready, true);
  waiting.close();
});

test('closing one session while loading settles only its waiter and keeps the window for the next', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const first = f.host.show({ deviceLabel: 'Pixel', onStop() {} });
  const second = f.host.show({ deviceLabel: 'iPhone', onStop() {} });
  let secondReady = false;
  const secondDone = second.ready.then(() => {
    secondReady = true;
  });
  first.close();
  await first.ready;
  assert.equal(f.windows[0].destroyed, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondReady, false);
  f.windows[0].handlers.shown();
  await secondDone;
  assert.equal(secondReady, true);
  second.close();
});

test('MYM-2: a replacement window that stalls after a visible pill dies times out, destroys itself, rejects ready, and calls unseen', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const unseen = [];
  const first = f.host.show({ deviceLabel: 'Pixel', onStop() {}, onUnseen: () => void unseen.push('first') });
  f.windows[0].handlers.shown();
  await first.ready;

  f.windows[0].handlers.gone();
  t.mock.timers.tick(5);
  assert.equal(f.windows.length, 2);

  const second = f.host.show({ deviceLabel: 'iPhone', onStop() {}, onUnseen: () => void unseen.push('second') });
  const rejected = assert.rejects(second.ready, /did not show in time/);
  t.mock.timers.tick(5);
  await rejected;
  assert.equal(f.windows[1].destroyed, true);
  assert.deepEqual(unseen, ['first', 'second']);
  first.close();
  second.close();
});

test('MYM-4: a session joining during retry whose new window dies before showing still rejects ready and calls unseen', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const unseen = [];
  const first = f.host.show({ deviceLabel: 'Pixel', onStop() {}, onUnseen: () => void unseen.push('first') });
  f.windows[0].handlers.shown();
  await first.ready;

  // Visible pill dies: retryTimer is now pending.
  f.windows[0].handlers.gone();
  assert.equal(f.windows.length, 1);

  // Session 2 joins during the pending retry and opens window 2 immediately.
  const second = f.host.show({ deviceLabel: 'iPhone', onStop() {}, onUnseen: () => void unseen.push('second') });
  assert.equal(f.windows.length, 2);
  const rejected = assert.rejects(second.ready, /closed before showing/);

  f.windows[1].handlers.gone();
  await rejected;
  assert.deepEqual(unseen, ['first', 'second']);
  // The cleared retry timer does not double-open before the next retry tick.
  t.mock.timers.tick(4);
  assert.equal(f.windows.length, 2);
  t.mock.timers.tick(1);
  assert.equal(f.windows.length, 3);
  first.close();
  second.close();
});

test('MYM-4: a newcomer whose createWindow throws during retry preserves the retry timer for existing sessions', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const unseen = [];
  const first = f.host.show({ deviceLabel: 'Pixel', onStop() {}, onUnseen: () => void unseen.push('first') });
  f.windows[0].handlers.shown();
  await first.ready;

  // Visible pill dies: retryTimer is pending.
  f.windows[0].handlers.gone();
  assert.equal(f.windows.length, 1);

  // Newcomer's createWindow throws: retryTimer must remain armed for session 1.
  f.state.refuse = true;
  assert.throws(() => f.host.show({ deviceLabel: 'iPhone', onStop() {} }), /no window/);
  f.state.refuse = false;

  t.mock.timers.tick(5);
  assert.equal(f.windows.length, 2, 'existing session still gets its retry window');
  assert.deepEqual(unseen, []);
  f.windows[1].handlers.shown();
  first.close();
});

test('MYM-3: a stalled initial load and a zero-display start both time out and call onUnseen (Ego Lite)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const stalled = fixture();
  let stalledUnseen = 0;
  let stalledStop = 0;
  const s = stalled.host.show({
    deviceLabel: 'Ego Lite',
    onStop: () => {
      stalledStop += 1;
    },
    onUnseen: () => {
      stalledUnseen += 1;
      s.close();
    },
  });
  assert.equal(stalled.windows.length, 1);
  t.mock.timers.tick(5);
  assert.equal(stalled.windows[0].destroyed, true);
  assert.equal(stalledUnseen, 1);
  assert.equal(stalledStop, 0);

  const noDisplays = fixture();
  noDisplays.state.displays = [];
  let noDisplayUnseen = 0;
  let noDisplayStop = 0;
  const d = noDisplays.host.show({
    deviceLabel: 'Ego Lite',
    onStop: () => {
      noDisplayStop += 1;
    },
    onUnseen: () => {
      noDisplayUnseen += 1;
      d.close();
    },
  });
  assert.equal(noDisplays.windows.length, 0);
  t.mock.timers.tick(5);
  assert.equal(noDisplayUnseen, 1);
  assert.equal(noDisplayStop, 0);
});
