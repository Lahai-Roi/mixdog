import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BROWSER_DIALOG_BLOCKING, BROWSER_INPUT_FOCUS_MOVED } from '../../shared/browser-input-policy.ts';
import { EGO_VIEW_ONLY_MESSAGE } from '../../shared/ego-remote.ts';
import { FOCUS_COMMANDS } from '../browser/remote-field.ts';
import {
  createEgoRemote,
  EGO_BLOCKED_MESSAGE,
  EGO_DISABLED_MESSAGE,
  EGO_NOT_RUNNING_MESSAGE,
  EGO_STALE_DOCUMENT_MESSAGE,
  EGO_UNAVAILABLE_MESSAGE,
  egoKeyEvents,
} from './remote.ts';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A minimal JPEG whose frame header names a 120×240 picture. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 240, 0, 120, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
const JPEG_BASE64 = JPEG.toString('base64');

function fixture({
  enabled = true,
  running = true,
  cdpFails = {},
  idleMs = 40,
  pollMs = 1_000_000,
  leaseMs = 1_000_000,
  gated = false,
  frameTreeGate = null,
  stopScreencastGate = null,
  setDeviceMetricsGate = null,
  startScreencastGate = null,
  mouseGate = null,
  releaseFails = false,
  keyGate = null,
  urlGate = null,
  historyGate = null,
  textGate = null,
  tabsGate = () => null,
  createGate = null,
  focusGate = () => null,
  urlFails = (raw) => raw.startsWith('chrome:'),
} = {}) {
  const state = { enabled, running, tabsFails: false, tabs: [{ targetId: 'T1', title: 'One', url: 'https://one.test/' }] };
  const log = {
    /** Every command but the focused field's reads, which `focus` keeps. */
    cdp: [],
    focus: [],
    requests: [],
    /** The same, each with the number of the launch it went to. */
    launches: [],
    frames: [],
    tabsChanged: 0,
    lists: [],
    started: 0,
    disposed: 0,
    indicator: [],
    disabled: 0,
  };
  let openGate = () => {};
  const gate = new Promise((resolve) => {
    openGate = resolve;
  });
  let eventListener = () => {};
  const bridge = {
    request: async (op, body = {}) => {
      log.requests.push([op, body]);
      if (op === 'status') return { spaceId: 7 };
      if (op === 'tabs') {
        const tabs = state.tabs.map((tab) => ({ ...tab }));
        await tabsGate();
        if (state.tabsFails) throw new Error(typeof state.tabsFails === 'string' ? state.tabsFails : 'ego_unavailable');
        return { tabs, unanswered: state.unanswered ?? [] };
      }
      if (op === 'createTab') {
        if (createGate) await createGate;
        if (state.reused) return { targetId: state.reused };
        state.tabs.push({ targetId: `T${state.tabs.length + 1}`, title: '', url: body.url });
        return { targetId: state.tabs.at(-1).targetId };
      }
      if (op === 'closeTab') {
        state.tabs = state.tabs.filter((tab) => tab.targetId !== body.targetId);
        return {};
      }
      if (op === 'detach') return {};
      if (op === 'cdp') {
        if (Object.hasOwn(FOCUS_COMMANDS, body.method)) {
          log.focus.push([body.targetId, body.method]);
          if (body.method === 'Page.createIsolatedWorld') return { result: { executionContextId: 1 } };
          await focusGate();
          if (state.focusFails) throw new Error('cdp_timeout');
          return { result: { result: { value: state.focused ?? '' } } };
        }
        log.cdp.push([body.targetId, body.method, body.params]);
        if (body.method === 'Input.insertText' && textGate) await textGate;
        if (body.method === 'Input.dispatchMouseEvent' && body.params.type === 'mousePressed' && mouseGate) await mouseGate;
        if (body.params.type === 'mouseReleased' && releaseFails) throw new Error('no_session');
        if (body.params.type === 'rawKeyDown' && keyGate) await keyGate;
        if (cdpFails[body.method]) throw new Error('refused');
        if (body.method === 'Page.getNavigationHistory') {
          if (historyGate) await historyGate;
          return { result: { currentIndex: 1, entries: [{ id: 10 }, { id: 11 }, { id: 12 }] } };
        }
        if (body.method === 'Page.getFrameTree') {
          if (frameTreeGate) await frameTreeGate;
          return { result: { frameTree: { frame: { id: 'main' } } } };
        }
        if (body.method === 'Emulation.setDeviceMetricsOverride' && setDeviceMetricsGate) await setDeviceMetricsGate;
        if (body.method === 'Page.startScreencast' && startScreencastGate) await startScreencastGate;
        if (body.method === 'Page.stopScreencast' && stopScreencastGate) await stopScreencastGate;
        return { result: {} };
      }
      throw new Error(`unexpected op ${op}`);
    },
    onEvent: (listener) => {
      eventListener = listener;
      return () => {};
    },
    onExit: () => () => {},
    dispose: async () => void log.disposed++,
  };
  const remote = createEgoRemote({
    enabled: () => state.enabled,
    isEgoRunning: async () => state.running,
    startBridge: async () => {
      log.started++;
      if (gated) await gate;
      const launch = log.started;
      return {
        ...bridge,
        request: (op, body = {}) => {
          log.launches.push([launch, op, body]);
          return bridge.request(op, body);
        },
      };
    },
    normalizeUrl: async (raw) => {
      if (urlGate) await urlGate;
      if (urlFails(raw)) throw new Error('This address is not allowed.');
      return raw;
    },
    publishFrame: async (frame) => void log.frames.push(frame),
    tabsChanged: () => {
      log.tabsChanged++;
      log.lists.push(remote.tabs());
    },
    showIndicator: (onStop, onUnseen) => {
      log.indicator.push('show');
      log.onStop = onStop;
      log.onUnseen = onUnseen;
      return { close: () => log.indicator.push('close') };
    },
    disable: () => void log.disabled++,
    idleMs,
    pollMs,
    leaseMs,
  });
  const spaceOf = (targetId) => state.tabs.find((tab) => tab.targetId === targetId)?.agent?.spaceId;
  const emit = (targetId, method, params, space = spaceOf(targetId)) =>
    eventListener({ targetId, ...(space === undefined ? {} : { space }), method, params });
  const tabIds = () =>
    remote
      .tabs()
      .filter((tab) => tab.id !== 'main-browser-ego-home')
      .map((tab) => tab.id);
  /** Ego Lite opens the next tab in the start page it has, which still reports its old address. */
  const reuseStartPage = () => {
    state.reused = state.tabs[0].targetId;
  };
  return { remote, state, log, emit, tabIds, openGate, reuseStartPage };
}

const OPTIONS = { maxWidth: 800, maxHeight: 600 };
const FIT = { width: 390, height: 700, deviceScaleFactor: 3 };

async function openTab(f, options = OPTIONS) {
  await f.remote.stream('main-browser-ego-home', options);
  const [id] = f.tabIds();
  await f.remote.stream(id, options);
  return id;
}

test('nothing is offered or started while the PC has not opted in', async () => {
  const f = fixture({ enabled: false });
  assert.deepEqual(f.remote.tabs(), []);
  await assert.rejects(
    f.remote.control('main-browser-ego-home', { type: 'new-tab' }),
    new RegExp(EGO_DISABLED_MESSAGE)
  );
  await assert.rejects(f.remote.release('main-browser-ego-x'), new RegExp(EGO_DISABLED_MESSAGE));
  await f.remote.stream('main-browser-ego-home', OPTIONS);
  assert.equal(f.log.started, 0);
  assert.equal(f.log.frames.at(-1).title, EGO_DISABLED_MESSAGE);
});

test('the lobby is listed once opted in, and tabs get opaque ids that do not carry the target id', async () => {
  const f = fixture();
  assert.deepEqual(
    f.remote.tabs().map((tab) => tab.id),
    ['main-browser-ego-home']
  );
  await f.remote.stream('main-browser-ego-home', OPTIONS);
  const [id] = f.tabIds();
  assert.match(id, /^main-browser-ego-[A-Za-z0-9_-]{12}$/u);
  assert.ok(!id.includes('T1'));
  const tab = f.remote.tabs().find((entry) => entry.id === id);
  assert.deepEqual([tab.title, tab.url], ['One', 'https://one.test/']);
  assert.ok(f.log.tabsChanged > 0);
});

test('with Ego Lite not running the phone gets a facts-only status frame and no worker is started', async () => {
  const f = fixture({ running: false });
  await f.remote.stream('main-browser-ego-home', OPTIONS);
  assert.equal(f.log.started, 0);
  const frame = f.log.frames.at(-1);
  assert.equal(frame.title, EGO_NOT_RUNNING_MESSAGE);
  assert.equal(frame.image, undefined);
  assert.equal(frame.sessionId, 'main-browser-ego-home');
  // A phone renews every couple of seconds: Ego Lite is not asked about again each time.
  const asked = f.log.frames.length;
  await f.remote.stream('main-browser-ego-home', OPTIONS);
  assert.equal(f.log.started, 0);
  assert.equal(f.log.frames.length, asked + 1);
});

test('a fitted view applies the phone viewport and every frame says so, with full geometry', async () => {
  const f = fixture();
  const id = await openTab(f, { ...OPTIONS, fit: FIT });
  assert.deepEqual(
    f.log.cdp.find(([, method]) => method === 'Emulation.setDeviceMetricsOverride'),
    ['T1', 'Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 3, mobile: false }]
  );
  const start = f.log.cdp.find(([, method]) => method === 'Page.startScreencast');
  assert.deepEqual(start[2], { format: 'jpeg', quality: 72, maxWidth: 800, maxHeight: 600, everyNthFrame: 1 });
  f.emit('T1', 'Page.screencastFrame', {
    data: JPEG_BASE64,
    sessionId: 5,
    metadata: { deviceWidth: 390, deviceHeight: 700 },
  });
  const frame = f.log.frames.at(-1);
  assert.equal(frame.sessionId, id);
  assert.equal(frame.fitSettled, true);
  assert.equal(frame.fitFailed, undefined);
  assert.deepEqual([frame.width, frame.height], [120, 240]);
  assert.deepEqual([frame.viewportWidth, frame.viewportHeight], [390, 700]);
  assert.equal(frame.documentId, 'p1:1');
  assert.equal(frame.image.mimeType, 'image/jpeg');
  await flush();
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Page.screencastFrameAck', { sessionId: 5 }]);
  const starts = f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length;
  await f.remote.stream(id, { ...OPTIONS, fit: { ...FIT } });
  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, starts);
});

for (const [release, options] of [['omitted', OPTIONS], ['null', { ...OPTIONS, fit: null }]]) {
  test(`a renewal with ${release} fit restores the desktop viewport`, async () => {
    const f = fixture();
    const id = await openTab(f, { ...OPTIONS, fit: FIT });
    await f.remote.stream(id, options);
    assert.equal(f.log.cdp.filter(([, method]) => method === 'Emulation.clearDeviceMetricsOverride').length, 1);
    f.emit('T1', 'Page.screencastFrame', {
      data: JPEG_BASE64,
      sessionId: 1,
      metadata: { deviceWidth: 800, deviceHeight: 600 },
    });
    const frame = f.log.frames.at(-1);
    assert.equal(frame.image.mimeType, 'image/jpeg');
    assert.equal(frame.fitSettled, undefined);
  });
}

test('a fit the page refuses is reported as failed, and the frames say so', async () => {
  const f = fixture({ cdpFails: { 'Emulation.setDeviceMetricsOverride': true } });
  await openTab(f, { ...OPTIONS, fit: FIT });
  assert.equal(f.log.frames.at(-1).fitFailed, true, 'a waiting phone is told at once');
  assert.equal(f.log.frames.at(-1).image, undefined);
  f.emit('T1', 'Page.screencastFrame', {
    data: JPEG_BASE64,
    sessionId: 1,
    metadata: { deviceWidth: 800, deviceHeight: 600 },
  });
  const frame = f.log.frames.at(-1);
  assert.equal(frame.fitFailed, true);
  assert.equal(frame.fitSettled, undefined);
});

test('a watching view takes no fit and flags neither field', async () => {
  const f = fixture();
  const id = await openTab(f);
  await f.remote.stream(id, OPTIONS);
  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, 1);
  assert.ok(!f.log.cdp.some(([, method]) => method === 'Emulation.clearDeviceMetricsOverride'));
  assert.ok(!f.log.cdp.some(([, method]) => method === 'Emulation.setDeviceMetricsOverride'));
  f.emit('T1', 'Page.screencastFrame', {
    data: JPEG_BASE64,
    sessionId: 1,
    metadata: { deviceWidth: 800, deviceHeight: 600 },
  });
  const frame = f.log.frames.at(-1);
  assert.equal(frame.fitSettled, undefined);
  assert.equal(frame.fitFailed, undefined);
});

test('the document id advances on each main-frame navigation and a stale one is refused', async () => {
  const f = fixture();
  const id = await openTab(f);
  const pointer = (documentId) => ({
    type: 'pointer',
    documentId,
    phase: 'mousePressed',
    x: 12,
    y: 34,
    button: 'left',
    buttons: 1,
    modifiers: 0,
    clickCount: 1,
  });
  await f.remote.control(id, pointer('p1:1'));
  assert.deepEqual(f.log.cdp.at(-1), [
    'T1',
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x: 12, y: 34, button: 'left', buttons: 1, modifiers: 0, clickCount: 1 },
  ]);
  // A frame inside the page is not a new document.
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'child', parentId: 'main', url: 'https://ad.test/' } });
  await flush();
  await f.remote.control(id, pointer('p1:1'));
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://two.test/' } });
  await flush();
  await assert.rejects(f.remote.control(id, pointer('p1:1')), new RegExp(EGO_STALE_DOCUMENT_MESSAGE));
  const sent = f.log.cdp.length;
  await f.remote.control(id, pointer('p1:2'));
  assert.equal(f.log.cdp.length, sent + 1);
  f.emit('T1', 'Page.screencastFrame', {
    data: JPEG_BASE64,
    sessionId: 2,
    metadata: { deviceWidth: 800, deviceHeight: 600 },
  });
  assert.equal(f.log.frames.at(-1).documentId, 'p1:2');
  assert.equal(f.log.frames.at(-1).url, 'https://two.test/');
});

test('a page that is not http(s) is facts only and takes no page input until it is left', async () => {
  const f = fixture();
  const id = await openTab(f);
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'chrome://settings/passwords' } });
  await flush();
  await flush();
  const blocked = f.log.frames.at(-1);
  assert.equal(blocked.image, undefined);
  assert.equal(blocked.title, EGO_BLOCKED_MESSAGE);
  assert.ok(f.log.cdp.some(([, method]) => method === 'Page.stopScreencast'));
  // Frames that were already on the way are acknowledged and dropped, never published.
  const published = f.log.frames.length;
  f.emit('T1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 9, metadata: {} });
  assert.equal(f.log.frames.length, published);
  const documentId = `p1:${blocked.documentId.split(':')[1]}`;
  await assert.rejects(
    f.remote.control(id, { type: 'text', documentId, text: 'secret' }),
    new RegExp(EGO_BLOCKED_MESSAGE)
  );
  await assert.rejects(
    f.remote.control(id, {
      type: 'pointer',
      documentId,
      phase: 'mousePressed',
      x: 1,
      y: 1,
      button: 'left',
      buttons: 1,
      modifiers: 0,
      clickCount: 1,
    }),
    new RegExp(EGO_BLOCKED_MESSAGE)
  );
  // Leaving it is still possible: back, and an address, are chrome rather than page input.
  await f.remote.control(id, { type: 'back' });
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://one.test/' } });
  await flush();
  await flush();
  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, 2, 'the picture resumes');
});

test('an address the URL policy refuses, or that is not http(s), is never sent to the page', async () => {
  const f = fixture();
  const id = await openTab(f);
  await assert.rejects(f.remote.control(id, { type: 'navigate', url: 'chrome://settings' }), /not allowed/);
  const normalizedElsewhere = fixture({ urlFails: () => false });
  const other = await openTab(normalizedElsewhere);
  await assert.rejects(
    normalizedElsewhere.remote.control(other, { type: 'navigate', url: 'file:///C:/secrets.txt' }),
    /Only http and https/
  );
  assert.ok(!f.log.cdp.some(([, method]) => method === 'Page.navigate'));
  assert.ok(!normalizedElsewhere.log.cdp.some(([, method]) => method === 'Page.navigate'));
  await f.remote.control(id, { type: 'navigate', url: 'https://two.test/' });
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Page.navigate', { url: 'https://two.test/' }]);
});

test('back, forward, reload and stop reach the page; text, keys and IME become input events', async () => {
  const f = fixture();
  const id = await openTab(f);
  await f.remote.control(id, { type: 'back' });
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Page.navigateToHistoryEntry', { entryId: 10 }]);
  await f.remote.control(id, { type: 'forward' });
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Page.navigateToHistoryEntry', { entryId: 12 }]);
  await f.remote.control(id, { type: 'reload' });
  assert.equal(f.log.cdp.at(-1)[1], 'Page.reload');
  await f.remote.control(id, { type: 'stop' });
  assert.equal(f.log.cdp.at(-1)[1], 'Page.stopLoading');
  const base = { documentId: 'p1:1' };
  await f.remote.control(id, { ...base, type: 'text', text: '안녕' });
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Input.insertText', { text: '안녕' }]);
  await f.remote.control(id, { ...base, type: 'composition', text: '한', selectionStart: 1, selectionEnd: 1 });
  assert.equal(f.log.cdp.at(-1)[1], 'Input.imeSetComposition');
  await f.remote.control(id, { ...base, type: 'composition-end', text: '한' });
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Input.insertText', { text: '한' }]);
  await f.remote.control(id, { ...base, type: 'wheel', x: 5, y: 6, deltaX: 0, deltaY: 120 });
  assert.deepEqual(f.log.cdp.at(-1), [
    'T1',
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: 5, y: 6, deltaX: 0, deltaY: 120 },
  ]);
  const before = f.log.cdp.length;
  await f.remote.control(id, { ...base, type: 'key', key: 'Enter' });
  assert.deepEqual(
    f.log.cdp.slice(before).map(([, , params]) => params.type),
    ['rawKeyDown', 'char', 'keyUp']
  );
  assert.deepEqual(
    egoKeyEvents('Control+a').map((event) => event.type),
    ['rawKeyDown', 'keyUp'],
    'a shortcut types nothing'
  );
  assert.throws(() => egoKeyEvents('NoSuchKey'), /unsupported key/);
});

test('new-tab opens a blank tab of the worker space and release closes one', async () => {
  const f = fixture();
  await f.remote.stream('main-browser-ego-home', OPTIONS);
  const created = await f.remote.control('main-browser-ego-home', { type: 'new-tab' });
  assert.equal(created.remainingTabs, 2);
  assert.match(created.tabId, /^main-browser-ego-/u);
  assert.deepEqual(f.log.requests.find(([op]) => op === 'createTab')[1], { url: 'about:blank' });
  await f.remote.release(created.tabId);
  assert.deepEqual(f.log.requests.at(-1), ['closeTab', { targetId: 'T2' }]);
  assert.equal(f.tabIds().length, 1);
  // The lobby is not a page: it cannot be driven or closed.
  await assert.rejects(f.remote.control('main-browser-ego-home', { type: 'back' }), /Open an Ego Lite tab/);
  await f.remote.release('main-browser-ego-home');
  await assert.rejects(f.remote.release('main-browser-ego-nope'), /no longer available/);
});

test('the worker is ended about a minute after the last viewer stops, and a viewer cancels that', async () => {
  const f = fixture({ idleMs: 30 });
  const id = await openTab(f);
  await f.remote.stream('main-browser-ego-home', null);
  await f.remote.stream(id, null);
  await wait(10);
  await f.remote.stream(id, OPTIONS);
  await wait(60);
  assert.equal(f.log.disposed, 0, 'a returning viewer keeps it');
  await f.remote.stream(id, null);
  await wait(80);
  assert.equal(f.log.disposed, 1);
  assert.deepEqual(f.tabIds(), [], 'the launch’s tab ids are forgotten');
});

test('turning the opt-in off ends the worker and the tab list empties', async () => {
  const f = fixture();
  await openTab(f);
  f.state.enabled = false;
  await f.remote.refresh();
  assert.equal(f.log.disposed, 1);
  assert.deepEqual(f.remote.tabs(), []);
});

test('the on-PC indicator shows while a phone views and its Stop turns the opt-in off', async () => {
  const f = fixture();
  const id = await openTab(f);
  assert.deepEqual(f.log.indicator, ['show']);
  f.log.onStop();
  assert.equal(f.log.disabled, 1);
  await f.remote.stream(id, null);
  await f.remote.stream('main-browser-ego-home', null);
  assert.deepEqual(f.log.indicator, ['show', 'close']);
});

test('when the pill cannot be shown, Ego Lite ends viewing without turning the opt-in off', async () => {
  const f = fixture();
  const id = await openTab(f);
  assert.deepEqual(f.log.indicator, ['show']);
  assert.equal(typeof f.log.onUnseen, 'function');
  f.log.onUnseen();
  await flush();
  assert.equal(f.log.disabled, 0);
  assert.deepEqual(f.log.indicator, ['show', 'close']);
  assert.equal(f.log.disposed, 1);
  assert.equal(
    f.log.frames.some((frame) => frame.sessionId === id && frame.title === EGO_UNAVAILABLE_MESSAGE),
    true
  );
});

test('stopping releases the worker without publishing', async () => {
  const f = fixture();
  await openTab(f);
  const frames = f.log.frames.length;
  await f.remote.stop();
  assert.equal(f.log.disposed, 1);
  assert.equal(f.log.frames.length, frames);
});

const HOME = 'main-browser-ego-home';

test('a refused page shows neither its address nor its title, in the tab list or in any frame', async () => {
  const f = fixture();
  const id = await openTab(f);
  const before = f.log.frames.length;
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'data:text/html,<p>secret</p>' } });
  await flush();
  await flush();
  const entry = f.remote.tabs().find((tab) => tab.id === id);
  assert.deepEqual([entry.url, entry.title], ['', EGO_BLOCKED_MESSAGE]);
  const blocked = f.log.frames.slice(before);
  assert.ok(blocked.length > 0);
  for (const frame of blocked) {
    assert.equal(frame.url, '');
    assert.equal(frame.title, EGO_BLOCKED_MESSAGE);
    assert.equal(frame.image, undefined);
  }
  assert.ok(!JSON.stringify([f.remote.tabs(), blocked]).includes('secret'));
});

test('a child frame’s same-document navigation never changes the page’s address or blocks it', async () => {
  const f = fixture();
  const id = await openTab(f);
  const urlOf = () => f.remote.tabs().find((tab) => tab.id === id).url;
  const stopped = () => f.log.cdp.filter(([, method]) => method === 'Page.stopScreencast').length;
  // The top-level frame is learned from the page when no navigation has named it yet.
  f.emit('T1', 'Page.navigatedWithinDocument', { frameId: 'child', url: 'chrome://settings/passwords' });
  await flush();
  await flush();
  assert.ok(f.log.cdp.some(([, method]) => method === 'Page.getFrameTree'));
  assert.equal(urlOf(), 'https://one.test/');
  assert.equal(stopped(), 0, 'the page is not blocked');
  f.emit('T1', 'Page.navigatedWithinDocument', { frameId: 'main', url: 'https://one.test/#top' });
  await flush();
  await flush();
  assert.equal(urlOf(), 'https://one.test/#top');
  // After a navigation names another top-level frame, the old id is a child.
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main2', url: 'https://two.test/' } });
  await flush();
  await flush();
  f.emit('T1', 'Page.navigatedWithinDocument', { frameId: 'main', url: 'chrome://settings' });
  await flush();
  await flush();
  assert.equal(urlOf(), 'https://two.test/');
  assert.equal(stopped(), 0);
});

test('turning the opt-in off while a launch is in flight ends that worker without installing it', async () => {
  const f = fixture({ gated: true });
  const attempt = assert.rejects(f.remote.stream(HOME, OPTIONS), new RegExp(EGO_DISABLED_MESSAGE));
  await flush();
  assert.equal(f.log.started, 1);
  f.state.enabled = false;
  await f.remote.refresh();
  f.openGate();
  await attempt;
  assert.equal(f.log.disposed, 1, 'the late worker is ended');
  assert.ok(!f.log.requests.some(([op]) => op === 'status'), 'it was never used');
  assert.deepEqual(f.remote.tabs(), []);
});

test('a quick disable then enable leaves exactly one worker: the stale launch is ended, the new one kept', async () => {
  const f = fixture({ gated: true });
  const stale = assert.rejects(f.remote.stream(HOME, OPTIONS), new RegExp(EGO_DISABLED_MESSAGE));
  await flush();
  f.state.enabled = false;
  await f.remote.refresh();
  f.state.enabled = true;
  const fresh = f.remote.stream(HOME, OPTIONS);
  await flush();
  assert.equal(f.log.started, 2, 'the new request launches its own worker');
  f.openGate();
  await stale;
  await fresh;
  assert.equal(f.log.disposed, 1, 'only the stale launch was ended');
  assert.equal(f.log.requests.filter(([op]) => op === 'status').length, 1);
  assert.equal(f.tabIds().length, 1);
});

test('closing the last viewed tab on the PC ends the indicator, the polling and then the worker', async () => {
  const f = fixture({ pollMs: 15, idleMs: 30 });
  await openTab(f);
  await f.remote.stream(HOME, null);
  assert.deepEqual(f.log.indicator, ['show']);
  f.state.tabs = [];
  await wait(70);
  assert.deepEqual(f.log.indicator, ['show', 'close']);
  await wait(90);
  assert.equal(f.log.disposed, 1);
});

test('a screencast that fails to start is started again by the next identical renewal', async () => {
  const cdpFails = { 'Page.startScreencast': true };
  const f = fixture({ cdpFails });
  await f.remote.stream(HOME, OPTIONS);
  const [id] = f.tabIds();
  await assert.rejects(f.remote.stream(id, OPTIONS), /refused/);
  delete cdpFails['Page.startScreencast'];
  await f.remote.stream(id, OPTIONS);
  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, 2);
  const before = f.log.frames.length;
  f.emit('T1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 1, metadata: {} });
  assert.equal(f.log.frames.length, before + 1, 'the picture flows');
  assert.equal(f.log.frames.at(-1).image.mimeType, 'image/jpeg');
});

test('a blocked page’s title is never stored or leaked when navigating back to HTTPS', async () => {
  const f = fixture({ pollMs: 15 });
  const id = await openTab(f);
  f.state.tabs = [{ targetId: 'T1', title: 'Secret Local File', url: 'file:///C:/secret.txt' }];
  await wait(40);
  const blockedEntry = f.remote.tabs().find((tab) => tab.id === id);
  assert.deepEqual([blockedEntry.url, blockedEntry.title], ['', EGO_BLOCKED_MESSAGE]);
  const before = f.log.frames.length;
  f.state.tabs = [{ targetId: 'T1', title: '', url: 'https://safe.test/' }];
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://safe.test/' } });
  await flush();
  await flush();
  const safeEntry = f.remote.tabs().find((tab) => tab.id === id);
  assert.equal(safeEntry.url, 'https://safe.test/');
  assert.equal(safeEntry.title, '', 'blocked title must not carry over to the new HTTPS page');
  f.emit('T1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 2, metadata: {} });
  const emitted = f.log.frames.slice(before);
  assert.ok(emitted.length > 0);
  assert.ok(!JSON.stringify([safeEntry, emitted]).includes('Secret Local File'));
});

test('a slow Page.getFrameTree lookup from an earlier navigation never overrides a newer blocked navigation', async () => {
  let resolveTree = () => {};
  const frameTreeGate = new Promise((resolve) => {
    resolveTree = resolve;
  });
  const f = fixture({ frameTreeGate });
  const id = await openTab(f);
  const startsBefore = f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length;
  // mainFrameId is unknown yet: this same-document navigation awaits Page.getFrameTree.
  f.emit('T1', 'Page.navigatedWithinDocument', { frameId: 'main', url: 'https://one.test/#stale' });
  await flush();
  // A newer top-level navigation to a blocked page arrives while Page.getFrameTree is still in flight.
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'chrome://settings' } });
  await flush();
  await flush();
  assert.equal(f.remote.tabs().find((tab) => tab.id === id).url, '');
  // Resolving the stale Page.getFrameTree must not apply https://one.test/#stale or restart screencast.
  resolveTree();
  await flush();
  await flush();
  const entry = f.remote.tabs().find((tab) => tab.id === id);
  assert.deepEqual([entry.url, entry.title], ['', EGO_BLOCKED_MESSAGE]);
  assert.equal(
    f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length,
    startsBefore,
    'stale same-document lookup must not restart screencast'
  );
});

test('consecutive blocked navigations while stopScreencast is in flight still publish a clearing frame', async () => {
  let resolveStop = () => {};
  const stopScreencastGate = new Promise((resolve) => {
    resolveStop = resolve;
  });
  const f = fixture({ stopScreencastGate });
  await openTab(f);
  const before = f.log.frames.length;
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'chrome://settings' } });
  await flush();
  // A second blocked navigation arrives before Page.stopScreencast completes.
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'file:///C:/secret.txt' } });
  await flush();
  resolveStop();
  await flush();
  await flush();
  const cleared = f.log.frames.slice(before);
  assert.ok(cleared.length > 0, 'a clearing frame must still be published');
  assert.deepEqual([cleared.at(-1).url, cleared.at(-1).title, cleared.at(-1).image], ['', EGO_BLOCKED_MESSAGE, undefined]);
});

test('resize followed by stopView during async fit never reinstalls view or restarts screencast', async () => {
  let resolveMetrics = () => {};
  const setDeviceMetricsGate = new Promise((resolve) => {
    resolveMetrics = resolve;
  });
  const f = fixture({ setDeviceMetricsGate, idleMs: 30 });
  await f.remote.stream(HOME, OPTIONS);
  const [id] = f.tabIds();
  await f.remote.stream(id, OPTIONS);
  await f.remote.stream(HOME, null);
  await flush();
  const startsBefore = f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length;
  const framesBefore = f.log.frames.length;

  const resizing = f.remote.stream(id, { ...OPTIONS, fit: FIT });
  await flush();
  await f.remote.stream(id, null);
  resolveMetrics();
  await resizing;
  await flush();

  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, startsBefore);
  assert.equal(f.log.frames.length, framesBefore);
  assert.deepEqual(f.log.indicator, ['show', 'close']);
  await wait(60);
  assert.equal(f.log.disposed, 1);
});

test('startScreencast rejection clears tab.view and arms idle shutdown without leaking indicator', async () => {
  const f = fixture({ cdpFails: { 'Page.startScreencast': true }, idleMs: 30 });
  await f.remote.stream(HOME, OPTIONS);
  const [id] = f.tabIds();
  await f.remote.stream(HOME, null);
  await assert.rejects(f.remote.stream(id, OPTIONS), /refused/);
  assert.deepEqual(f.log.indicator, ['show', 'close', 'show', 'close']);
  await wait(60);
  assert.equal(f.log.disposed, 1);
});

test('startLobby failure does not stick unavailable state across recovery', async () => {
  const f = fixture();
  f.state.tabsFails = 'sync_error';
  await assert.rejects(f.remote.stream(HOME, OPTIONS), /sync_error/);
  assert.deepEqual(f.log.indicator, []);
  f.state.tabsFails = false;
  await f.remote.stream(HOME, OPTIONS);
  assert.equal(f.log.frames.at(-1).title, 'Ego Lite is ready. Open a tab to start.');
  assert.deepEqual(f.log.indicator, ['show']);
});

test('expired/unknown tab ID does not launch a worker, and sync deletion publishes statusFrame', async () => {
  const cold = fixture();
  await assert.rejects(cold.remote.stream('main-browser-ego-stale', OPTIONS), /no longer available/);
  assert.equal(cold.log.started, 0);
  assert.equal(cold.log.frames.filter((frame) => frame.sessionId === 'main-browser-ego-stale').length, 1);
  assert.equal(cold.log.frames.at(-1).title, 'Ego Lite tab is no longer available.');

  const f = fixture({ pollMs: 15 });
  const id = await openTab(f);
  f.state.tabs = [];
  await wait(45);
  assert.equal(
    f.log.frames.some((frame) => frame.sessionId === id && frame.title === 'Ego Lite tab is no longer available.'),
    true
  );
});

test('Ego.sessionInvalidated resets screencast state and restarts stream on recovery', async () => {
  const f = fixture();
  const id = await openTab(f, { ...OPTIONS, fit: FIT });
  const startsBefore = f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length;
  f.emit('T1', 'Ego.sessionInvalidated', {});
  await flush();
  await flush();
  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, startsBefore + 1);
  f.emit('T1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 8, metadata: { deviceWidth: 390, deviceHeight: 700 } });
  assert.equal(f.log.frames.at(-1).sessionId, id);
  assert.equal(f.log.frames.at(-1).image.mimeType, 'image/jpeg');
});

test('iframe loading events are ignored and main-frame loading transitions notify tabsChanged', async () => {
  const f = fixture();
  const id = await openTab(f);
  const loadingOf = () => f.remote.tabs().find((tab) => tab.id === id).loading;
  const before = f.log.tabsChanged;
  f.emit('T1', 'Page.frameStartedLoading', { frameId: 'child' });
  await flush();
  assert.equal(loadingOf(), false);
  assert.equal(f.log.tabsChanged, before);

  f.emit('T1', 'Page.frameStartedLoading', { frameId: 'main' });
  await flush();
  assert.equal(loadingOf(), true);
  assert.equal(f.log.tabsChanged, before + 1);

  f.emit('T1', 'Page.frameStoppedLoading', { frameId: 'child' });
  await flush();
  assert.equal(loadingOf(), true);

  f.emit('T1', 'Page.frameStoppedLoading', { frameId: 'main' });
  await flush();
  assert.equal(loadingOf(), false);
  assert.equal(f.log.tabsChanged, before + 2);
});

test('JS dialog events publish dialog metadata and answer-dialog forwards to Page.handleJavaScriptDialog', async () => {
  const f = fixture();
  const id = await openTab(f);
  f.emit('T1', 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Your name?', defaultPrompt: 'Ada' });
  assert.deepEqual(f.log.frames.at(-1).dialog, {
    id: 'dialog_1',
    type: 'prompt',
    message: 'Your name?',
    defaultPrompt: 'Ada',
  });
  await f.remote.control(id, {
    type: 'answer-dialog',
    documentId: 'p1:1',
    requestId: 'dialog_1',
    accept: true,
    promptText: 'Grace',
  });
  assert.deepEqual(f.log.cdp.at(-1), ['T1', 'Page.handleJavaScriptDialog', { accept: true, promptText: 'Grace' }]);
  assert.equal(f.log.frames.at(-1).dialog, undefined);

  f.emit('T1', 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
  assert.equal(f.log.frames.at(-1).dialog.type, 'alert');
  f.emit('T1', 'Page.javascriptDialogClosed', { result: true, userInput: '' });
  assert.equal(f.log.frames.at(-1).dialog, undefined);
});

test('HiDPI JS dialog frame preserves CSS viewportWidth and viewportHeight', async () => {
  const f = fixture();
  const id = await openTab(f, { ...OPTIONS, fit: FIT });
  f.emit('T1', 'Page.screencastFrame', {
    data: JPEG_BASE64,
    sessionId: 1,
    metadata: { deviceWidth: 390, deviceHeight: 700 },
  });
  f.emit('T1', 'Page.javascriptDialogOpening', { type: 'alert', message: 'HiDPI dialog' });
  const opened = f.log.frames.at(-1);
  assert.equal(opened.dialog.message, 'HiDPI dialog');
  assert.deepEqual([opened.width, opened.height], [120, 240]);
  assert.deepEqual([opened.viewportWidth, opened.viewportHeight], [390, 700]);

  await f.remote.control(id, {
    type: 'answer-dialog',
    documentId: 'p1:1',
    requestId: 'dialog_1',
    accept: true,
  });
  const answered = f.log.frames.at(-1);
  assert.equal(answered.dialog, undefined);
  assert.deepEqual([answered.width, answered.height], [120, 240]);
  assert.deepEqual([answered.viewportWidth, answered.viewportHeight], [390, 700]);
});

test('stopView during await ensureBridge never recreates view or restarts screencast', async () => {
  const f = fixture({ idleMs: 30 });
  await f.remote.stream(HOME, OPTIONS);
  const [id] = f.tabIds();
  await f.remote.stream(HOME, null);
  const startsBefore = f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length;

  const startingView = f.remote.stream(id, { ...OPTIONS, fit: FIT });
  await f.remote.stream(id, null);
  await startingView;

  assert.equal(f.log.cdp.filter(([, method]) => method === 'Page.startScreencast').length, startsBefore);
  assert.deepEqual(f.log.indicator, ['show', 'close']);
  await wait(60);
  assert.equal(f.log.disposed, 1);
});

const AGENT_TAB = {
  targetId: 'A1',
  title: 'AI Studio',
  url: 'https://aistudio.test/',
  agent: { spaceId: 4, name: 'copyedit' },
};
const PHONE = 'a'.repeat(32);
const OTHER_PHONE = 'b'.repeat(32);
const viewport = (egoControl, egoGrant) => ({
  type: 'viewport',
  width: 800,
  height: 600,
  deviceScaleFactor: 1,
  egoControl,
  egoGrant,
});
const TAKE = viewport('take', PHONE);
const KEEP = viewport('keep', PHONE);
const RETURN = viewport('return', PHONE);
/** A control sent by the phone that took the page under this grant. */
const by = (egoGrant, control) => ({ ...control, egoGrant });
const RELOAD = by(PHONE, { type: 'reload' });
const press = (phase, egoGrant = PHONE) => ({
  type: 'pointer',
  documentId: 'p1:1',
  phase,
  x: 5,
  y: 6,
  button: 'left',
  buttons: phase === 'mousePressed' ? 1 : 0,
  modifiers: 0,
  clickCount: 1,
  egoGrant,
});
const viewOnly = new RegExp(EGO_VIEW_ONLY_MESSAGE);
const gate = () => {
  let open = () => {};
  const closed = new Promise((resolve) => {
    open = resolve;
  });
  return { closed, open };
};

/** A phone viewing an agent's tab beside its own. */
async function viewAgentTab(options = {}, stream = OPTIONS) {
  const f = fixture(options);
  f.state.tabs.push({ ...AGENT_TAB });
  await f.remote.stream(HOME, OPTIONS);
  const id = f.remote.tabs().find((tab) => tab.owner).id;
  const started = f.remote.stream(id, stream);
  if (!options.startScreencastGate) await started;
  const sent = () => f.log.cdp.filter(([targetId]) => targetId === 'A1').map(([, method, params]) => [method, params]);
  const emulated = () => sent().filter(([method]) => method.startsWith('Emulation.'));
  const agentFrames = () => f.log.frames.filter((frame) => frame.sessionId === id);
  /** The mouse events that reached the page and the end of our session on it, in order. */
  const page = () =>
    f.log.requests
      .filter(([op, body]) => body.targetId === 'A1' && (op === 'detach' || body.method === 'Input.dispatchMouseEvent'))
      .map(([op, body]) => (op === 'detach' ? op : body.params.type));
  return { ...f, id, started, sent, emulated, agentFrames, page };
}

test('an agent tab is listed under its task name and is view-only: every input is refused and none is sent', async () => {
  const f = await viewAgentTab();
  assert.deepEqual(
    f.remote.tabs().map((tab) => [tab.title, tab.owner]),
    [
      ['Ego Lite', undefined],
      ['One', undefined],
      ['AI Studio', 'copyedit'],
    ]
  );
  assert.deepEqual(f.agentFrames().at(-1).agent, { name: 'copyedit' });
  const before = f.sent().length;
  const base = { documentId: 'p1:1' };
  for (const control of [
    { type: 'navigate', url: 'https://two.test/' },
    { type: 'back' },
    { type: 'forward' },
    { type: 'reload' },
    { type: 'stop' },
    by(undefined, press('mousePressed')),
    { ...base, type: 'wheel', x: 1, y: 1, deltaX: 0, deltaY: 9 },
    { ...base, type: 'text', text: 'x' },
    { ...base, type: 'key', key: 'Enter' },
    { ...base, type: 'composition', text: 'x', selectionStart: 0, selectionEnd: 0 },
    { ...base, type: 'composition-end', text: 'x' },
    { ...base, type: 'answer-dialog', requestId: 'dialog_1', accept: true },
    KEEP,
  ]) {
    await assert.rejects(f.remote.control(f.id, control), viewOnly, control.type);
    await assert.rejects(f.remote.control(f.id, by(PHONE, control)), viewOnly, control.type);
  }
  assert.equal(f.sent().length, before);
  // "+" opens a tab of the phone's own space, whatever tab is shown.
  await f.remote.control(f.id, { type: 'new-tab' });
  assert.equal(f.log.requests.filter(([op]) => op === 'createTab').length, 1);
});

test('control taken holds across renewals, and a return makes the tab view-only again', async () => {
  const f = await viewAgentTab();
  await f.remote.control(f.id, TAKE);
  await f.remote.control(f.id, by(PHONE, { type: 'text', documentId: 'p1:1', text: 'hi' }));
  assert.deepEqual(f.sent().at(-1), ['Input.insertText', { text: 'hi' }]);
  await f.remote.stream(f.id, OPTIONS);
  await f.remote.stream(f.id, { maxWidth: 400, maxHeight: 300 });
  await f.remote.control(f.id, RELOAD);
  assert.equal(f.sent().at(-1)[0], 'Page.reload');
  await f.remote.control(f.id, viewport('return', OTHER_PHONE));
  await f.remote.control(f.id, RELOAD);
  await f.remote.control(f.id, RETURN);
  await assert.rejects(f.remote.control(f.id, RELOAD), viewOnly);
});

test('control belongs to the phone that took it: another one watching the same tab sends nothing', async () => {
  const f = await viewAgentTab();
  await f.remote.control(f.id, TAKE);
  const before = f.sent().length;
  for (const grant of [undefined, OTHER_PHONE]) {
    await assert.rejects(f.remote.control(f.id, by(grant, { type: 'reload' })), viewOnly);
    await assert.rejects(f.remote.control(f.id, by(grant, press('mousePressed'))), viewOnly);
  }
  assert.equal(f.sent().length, before);
});

test('a phone that vanished loses control though another keeps the tab in view; one that keeps it does not', async () => {
  const f = await viewAgentTab({ leaseMs: 60 });
  await f.remote.control(f.id, TAKE);
  await f.remote.control(f.id, press('mousePressed'));
  for (let turn = 0; turn < 4; turn += 1) {
    await wait(25);
    await f.remote.control(f.id, KEEP);
    await f.remote.stream(f.id, OPTIONS);
  }
  await f.remote.control(f.id, RELOAD);
  assert.deepEqual(f.page(), ['mousePressed']);
  await wait(90);
  await f.remote.stream(f.id, OPTIONS);
  await assert.rejects(f.remote.control(f.id, RELOAD), viewOnly);
  await assert.rejects(f.remote.control(f.id, KEEP), viewOnly);
  assert.deepEqual(f.page(), ['mousePressed', 'mouseReleased']);
});

test('control passes on only after what the last holder pressed is released', async () => {
  const mouse = gate();
  const f = await viewAgentTab({ mouseGate: mouse.closed });
  await f.remote.control(f.id, TAKE);
  const pressed = f.remote.control(f.id, press('mousePressed'));
  await flush();
  let taken = false;
  const second = f.remote.control(f.id, viewport('take', OTHER_PHONE)).then(() => {
    taken = true;
  });
  await flush();
  assert.equal(taken, false);
  await assert.rejects(f.remote.control(f.id, RELOAD), viewOnly);
  mouse.open();
  await Promise.all([pressed, second]);
  await f.remote.control(f.id, press('mousePressed', OTHER_PHONE));
  assert.deepEqual(f.page(), ['mousePressed', 'mouseReleased', 'mousePressed']);
});

test('a dialog that holds a press back does not hold up the next control or view', async () => {
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  const f = await viewAgentTab({ mouseGate: new Promise(() => {}), releaseFails: true });
  await f.remote.control(f.id, TAKE);
  void f.remote.control(f.id, press('mousePressed'));
  await flush();
  f.emit('A1', 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
  await f.remote.control(f.id, RETURN);
  await f.remote.control(f.id, TAKE);
  assert.equal(f.agentFrames().at(-1).dialog.message, 'Hi');
  await f.remote.stream(f.id, null);
  await f.remote.stream(f.id, OPTIONS);
  assert.deepEqual(f.page(), ['mousePressed', 'mouseReleased', 'detach']);
  await wait(5);
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
});

test('a key a dialog held down past the end of its control only comes up again', async () => {
  const down = gate();
  const f = await viewAgentTab({ keyGate: down.closed });
  await f.remote.control(f.id, TAKE);
  const typed = f.remote.control(f.id, by(PHONE, { type: 'key', documentId: 'p1:1', key: 'Enter' }));
  await flush();
  f.emit('A1', 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
  await f.remote.control(f.id, viewport('take', OTHER_PHONE));
  await typed;
  down.open();
  await flush();
  const keys = f.sent().filter(([method]) => method === 'Input.dispatchKeyEvent');
  assert.deepEqual(
    keys.map(([, { type }]) => type),
    ['rawKeyDown', 'keyUp']
  );
});

test('control ends with the view: a tab opened again is view-only, and one nobody views cannot be taken', async () => {
  const f = await viewAgentTab();
  await f.remote.control(f.id, TAKE);
  await f.remote.stream(f.id, null);
  await assert.rejects(f.remote.control(f.id, TAKE), /Open the tab/);
  await f.remote.stream(f.id, OPTIONS);
  await assert.rejects(f.remote.control(f.id, by(PHONE, { type: 'back' })), viewOnly);
  const order = f.log.requests.filter(([op, body]) => op === 'detach' || body.method === 'Page.startScreencast');
  assert.deepEqual(
    order.filter(([, body]) => body.targetId === 'A1').map(([op]) => op),
    ['cdp', 'detach', 'cdp'],
    'the session of the old view is gone before the new view starts'
  );
});

test('what a return or the view’s end overtakes on its way is not sent', async () => {
  for (const end of [(f) => f.remote.control(f.id, RETURN), (f) => f.remote.stream(f.id, null)]) {
    const url = gate();
    const history = gate();
    const f = await viewAgentTab({ urlGate: url.closed, historyGate: history.closed });
    await f.remote.control(f.id, TAKE);
    const late = [
      f.remote.control(f.id, by(PHONE, { type: 'navigate', url: 'https://two.test/' })),
      f.remote.control(f.id, by(PHONE, { type: 'back' })),
    ];
    await flush();
    late.push(f.remote.control(f.id, press('mousePressed')));
    const ended = end(f);
    url.open();
    history.open();
    for (const work of late) await assert.rejects(work, viewOnly);
    await ended;
    await flush();
    assert.deepEqual(
      f.sent().filter(([method]) => /navigate|Input/iu.test(method)),
      []
    );
  }
});

test('an agent page is never resized: a fit is answered as failed on start, renewal, release and stop', async () => {
  const f = await viewAgentTab({}, { ...OPTIONS, fit: FIT });
  assert.equal(f.agentFrames().at(-1).fitFailed, true);
  await f.remote.stream(f.id, { ...OPTIONS, fit: FIT });
  f.emit('A1', 'Ego.sessionInvalidated', {});
  await flush();
  await f.remote.stream(f.id, { ...OPTIONS, fit: null });
  f.emit('A1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 1, metadata: {} });
  assert.equal(f.agentFrames().at(-1).fitFailed, undefined, 'watching asks for no fit');
  await f.remote.control(f.id, TAKE);
  await f.remote.stream(f.id, null);
  await flush();
  assert.deepEqual(f.emulated(), []);
});

test('an agent tab is not closed from the phone, and refusing leaves its view and control alone', async () => {
  const f = await viewAgentTab();
  await f.remote.control(f.id, TAKE);
  await assert.rejects(f.remote.release(f.id), /cannot be closed/);
  assert.ok(!f.log.requests.some(([op]) => op === 'closeTab'));
  await f.remote.control(f.id, RELOAD);
  assert.equal(f.sent().at(-1)[0], 'Page.reload');
});

test('a press still held when control ends is released once, after it arrived and before our session ends', async () => {
  for (const [end, rest] of [
    [(f) => f.remote.control(f.id, RETURN), []],
    [(f) => f.remote.stream(f.id, null), ['detach']],
    [(f) => f.remote.control(f.id, RETURN).then(() => f.remote.stream(f.id, null)), ['detach']],
  ]) {
    const mouse = gate();
    const f = await viewAgentTab({ mouseGate: mouse.closed });
    await f.remote.control(f.id, TAKE);
    const pressed = f.remote.control(f.id, press('mousePressed'));
    await flush();
    await end(f);
    await flush();
    assert.deepEqual(f.page(), ['mousePressed'], 'not before the press');
    mouse.open();
    await pressed;
    await flush();
    assert.deepEqual(f.page(), ['mousePressed', 'mouseReleased', ...rest]);
  }
  const f = await viewAgentTab();
  await f.remote.control(f.id, TAKE);
  await f.remote.control(f.id, press('mousePressed'));
  await f.remote.control(f.id, press('mouseReleased'));
  await f.remote.control(f.id, RETURN);
  await flush();
  assert.deepEqual(f.page(), ['mousePressed', 'mouseReleased']);
});

test('control ends as the page becomes one that is not shown, and is not back with the next page', async () => {
  const f = await viewAgentTab();
  await f.remote.control(f.id, TAKE);
  f.emit('A1', 'Page.frameNavigated', { frame: { id: 'main', url: 'chrome://settings/' } });
  await flush();
  assert.equal(f.agentFrames().at(-1).notice, true);
  await assert.rejects(f.remote.control(f.id, by(PHONE, { type: 'navigate', url: 'https://two.test/' })), viewOnly);
  await assert.rejects(f.remote.control(f.id, TAKE), new RegExp(EGO_BLOCKED_MESSAGE));
  f.emit('A1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://aistudio.test/' } });
  await flush();
  await assert.rejects(f.remote.control(f.id, RELOAD), viewOnly);
});

test('a picture that starts only after its view ended is ended again', async () => {
  const start = gate();
  const f = await viewAgentTab({ startScreencastGate: start.closed });
  await flush();
  await f.remote.stream(f.id, null);
  await flush();
  assert.deepEqual(f.page(), ['detach']);
  start.open();
  await f.started;
  await flush();
  assert.deepEqual(f.page(), ['detach', 'detach']);
});

test('an agent page is addressed in the space it was listed in; elsewhere it is another tab, and view-only', async () => {
  const f = await viewAgentTab({ pollMs: 15 });
  await f.remote.control(f.id, TAKE);
  f.state.tabs[1] = { ...AGENT_TAB, agent: { spaceId: 5, name: 'other' } };
  await f.remote.control(f.id, RELOAD);
  assert.equal(f.log.requests.findLast(([, body]) => body.method === 'Page.reload')[1].space, 4);
  await wait(40);
  assert.ok(!f.remote.tabs().some((tab) => tab.id === f.id));
  const moved = f.remote.tabs().find((tab) => tab.owner === 'other').id;
  await f.remote.stream(moved, OPTIONS);
  await assert.rejects(f.remote.control(moved, RELOAD), viewOnly);
  // An event of the session in the old space is not the new tab's.
  const before = f.log.frames.length;
  f.emit('A1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 1, metadata: {} }, 4);
  assert.equal(f.log.frames.length, before);
  await f.remote.stop();
});

test('a renamed task renames its tabs, in the list and in view', async () => {
  const f = await viewAgentTab({ pollMs: 15 });
  f.state.tabs[1] = { ...AGENT_TAB, agent: { spaceId: 4, name: 'final edit' } };
  await wait(40);
  assert.equal(f.remote.tabs().find((tab) => tab.id === f.id).owner, 'final edit');
  assert.equal(f.agentFrames().at(-1).agent.name, 'final edit');
  await f.remote.stop();
});

test('a space that does not answer one poll keeps its tab, view and control; one that ends drops them', async () => {
  const f = await viewAgentTab({ pollMs: 15 });
  await f.remote.control(f.id, TAKE);
  const [own] = f.state.tabs;
  f.state.tabs = [own];
  f.state.unanswered = [4];
  await wait(40);
  assert.ok(f.remote.tabs().some((tab) => tab.id === f.id));
  await f.remote.control(f.id, RELOAD);
  f.state.unanswered = [];
  await wait(40);
  assert.ok(!f.remote.tabs().some((tab) => tab.id === f.id));
  await assert.rejects(f.remote.control(f.id, RELOAD), /no longer available/);
  await assert.rejects(f.remote.control(f.id, TAKE), /no longer available/);
  await f.remote.stop();
});

test('an agent page’s dialog is offered only while a phone drives it', async () => {
  const f = await viewAgentTab();
  f.emit('A1', 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' });
  assert.equal(f.agentFrames().at(-1).dialog, undefined);
  await f.remote.control(f.id, TAKE);
  assert.equal(f.agentFrames().at(-1).dialog.message, 'Leave?');
  await f.remote.control(f.id, RETURN);
  assert.equal(f.agentFrames().at(-1).dialog, undefined);
});

test('a late frame of an agent page nobody views is not acknowledged', async () => {
  const f = await viewAgentTab();
  await f.remote.stream(f.id, null);
  await flush();
  const before = f.sent().length;
  f.emit('A1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 3, metadata: {} });
  await flush();
  assert.equal(f.sent().length, before);
});

test('a start page nobody opened is not listed, an agent’s included, and shows up once it goes somewhere', async () => {
  const f = fixture();
  f.state.tabs = [
    { targetId: 'S1', title: 'New Tab', url: 'chrome://newtab/', active: true },
    { targetId: 'A1', title: 'New Tab', url: 'chrome://new-tab-page/', active: true, agent: { spaceId: 4, name: 'copyedit' } },
  ];
  await f.remote.stream(HOME, OPTIONS);
  assert.deepEqual(f.tabIds(), []);
  f.emit('A1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://work.test/' } });
  await flush();
  const [entry, ...others] = f.remote.tabs().filter((tab) => tab.id !== HOME);
  assert.deepEqual([entry.url, entry.owner, entry.front, others.length], ['https://work.test/', 'copyedit', true, 0]);
});

test('a tab a phone opened stays listed while Ego Lite still reports the start page it was opened in', async () => {
  const f = fixture();
  f.state.tabs = [{ targetId: 'T2', title: 'New Tab', url: 'chrome://newtab/' }];
  await f.remote.stream(HOME, OPTIONS);
  assert.deepEqual(f.tabIds(), []);
  f.reuseStartPage();
  const pushes = f.log.tabsChanged;
  const { tabId } = await f.remote.control(HOME, { type: 'navigate', url: 'https://own.test/' });
  assert.deepEqual(f.tabIds(), [tabId]);
  assert.ok(f.log.tabsChanged > pushes, 'the list is sent with it');
});

test('the lobby is listed as loading while no view keeps the list up to date, and each change is sent', async () => {
  const f = fixture({ idleMs: 1_000_000 });
  const loading = () => f.remote.tabs().find((tab) => tab.id === HOME).loading;
  assert.equal(loading(), true);
  await f.remote.stream(HOME, OPTIONS);
  assert.equal(loading(), false);
  const [id] = f.tabIds();
  await f.remote.stream(id, OPTIONS);
  await f.remote.stream(HOME, null);
  assert.equal(loading(), false, 'the tab is still viewed');
  let pushes = f.log.tabsChanged;
  await f.remote.stream(id, null);
  assert.equal(loading(), true);
  assert.ok(f.log.tabsChanged > pushes);
  // An agent begins while nobody watches: the reopened lobby is ready only with it listed.
  f.state.tabs.push({ ...AGENT_TAB });
  pushes = f.log.tabsChanged;
  await f.remote.stream(HOME, OPTIONS);
  assert.equal(loading(), false);
  assert.ok(f.remote.tabs().some((tab) => tab.owner));
  assert.ok(f.log.tabsChanged > pushes);
  await f.remote.stop();
});

test('the only viewed tab going away sends the list as it is, then the lobby as loading', async () => {
  const f = fixture({ pollMs: 15, idleMs: 1_000_000 });
  f.state.tabs.push({ ...AGENT_TAB });
  await f.remote.stream(HOME, OPTIONS);
  await f.remote.stream(f.remote.tabs().find((tab) => tab.owner).id, OPTIONS);
  await f.remote.stream(HOME, null);
  f.log.lists.length = 0;
  f.state.tabs.pop();
  await wait(40);
  assert.deepEqual(
    f.log.lists.map((list) => [list[0].loading, list.length]),
    [
      [false, 2],
      [true, 2],
    ]
  );
  await f.remote.stop();
});

test('input whose answer a dialog holds back is done as the dialog opens, and an agent tab’s phone can answer it', async () => {
  const held = new Promise(() => {});
  const f = await viewAgentTab({ mouseGate: held, textGate: held, keyGate: held });
  await f.remote.control(f.id, TAKE);
  const inputs = [
    press('mousePressed'),
    by(PHONE, { type: 'text', documentId: 'p1:1', text: 'x' }),
    by(PHONE, { type: 'key', documentId: 'p1:1', key: 'Enter' }),
  ];
  for (const [index, input] of inputs.entries()) {
    let done = false;
    const sent = f.remote.control(f.id, input).then(() => {
      done = true;
    });
    await flush();
    assert.equal(done, false, input.type);
    f.emit('A1', 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
    await sent;
    await f.remote.control(f.id, press('mouseReleased'));
    await f.remote.control(f.id, KEEP);
    const requestId = `dialog_${index + 1}`;
    assert.equal(f.agentFrames().at(-1).dialog.id, requestId);
    await f.remote.control(f.id, by(PHONE, { type: 'answer-dialog', documentId: 'p1:1', requestId, accept: true }));
    assert.deepEqual(f.sent().at(-1), ['Page.handleJavaScriptDialog', { accept: true }]);
  }
});

test('a page’s refusal of an input is told when no dialog opened', async () => {
  const f = fixture({ cdpFails: { 'Input.insertText': true, 'Input.dispatchKeyEvent': true, 'Input.dispatchMouseEvent': true } });
  const id = await openTab(f);
  const page = { documentId: 'p1:1' };
  for (const control of [
    by(undefined, press('mousePressed')),
    { ...page, type: 'wheel', x: 1, y: 1, deltaX: 0, deltaY: 9 },
    { ...page, type: 'text', text: 'x' },
    { ...page, type: 'key', key: 'Enter' },
  ]) {
    await assert.rejects(f.remote.control(id, control), /refused/, control.type);
  }
});

test('a tab list read that began before a shutdown changes nothing after it, nor stands in for the next one', async () => {
  const slow = gate();
  let waits = null;
  const f = fixture({ tabsGate: () => waits });
  await openTab(f);
  waits = slow.closed;
  f.state.tabs.push({ targetId: 'OLD', title: 'Old', url: 'https://old.test/' });
  const late = f.remote.control(HOME, { type: 'new-tab' }).catch((error) => error);
  await flush();
  await f.remote.stop();
  waits = null;
  f.state.tabs = [{ targetId: 'NEW', title: 'New', url: 'https://new.test/' }];
  await f.remote.stream(HOME, OPTIONS);
  const listed = f.remote.tabs().map((tab) => tab.title);
  assert.deepEqual(listed, ['Ego Lite', 'New']);
  const changes = f.log.tabsChanged;
  slow.open();
  await late;
  await flush();
  assert.deepEqual(f.remote.tabs().map((tab) => tab.title), listed);
  assert.equal(f.log.tabsChanged, changes);
  assert.equal(f.log.disposed, 1);
  await f.remote.stop();
});

test('a tab list read refused after a shutdown does not end the worker that came after it', async () => {
  const slow = gate();
  let waits = null;
  const f = fixture({ tabsGate: () => waits });
  await openTab(f);
  waits = slow.closed.then(() => Promise.reject(new Error('ego_unavailable')));
  waits.catch(() => {});
  const late = f.remote.control(HOME, { type: 'new-tab' }).catch((error) => error);
  await flush();
  await f.remote.stop();
  waits = null;
  await f.remote.stream(HOME, OPTIONS);
  slow.open();
  await late;
  assert.equal(f.log.disposed, 1);
  assert.equal(f.tabIds().length > 0, true);
  await f.remote.stop();
});

test('a frame says whether the focused field takes a secret, and one that cannot be read may be one', async () => {
  const f = fixture();
  const id = await openTab(f);
  const field = () => f.log.frames.at(-1).focusedField;
  const renew = async () => {
    await f.remote.stream(id, OPTIONS);
    await flush();
  };
  await renew();
  assert.deepEqual(field(), { id: '', secret: false });
  f.state.focused = '1:password';
  await f.remote.control(id, by(undefined, press('mouseReleased')));
  await flush();
  const password = field();
  assert.equal(password.secret, true);
  assert.match(password.id, /^\d+$/u);
  f.state.focused = '2:';
  await renew();
  assert.equal(field().secret, false);
  assert.notEqual(field().id, password.id);
  f.state.focusFails = true;
  await renew();
  assert.deepEqual(field(), { id: '', secret: true });
  f.state.focusFails = false;
  await renew();
  f.state.focusFails = true;
  f.emit('T1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://two.test/' } });
  f.emit('T1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 1, metadata: {} });
  assert.deepEqual(field(), { id: '', secret: true, pending: true }, 'the new document has not told');
});

test('a secret is typed only into the field it was typed for, and not once control has passed on', async () => {
  let waits = null;
  const f = await viewAgentTab({ focusGate: () => waits });
  assert.deepEqual(f.log.focus, [], 'a page no phone drives is not read');
  f.state.focused = '1:password';
  await f.remote.control(f.id, TAKE);
  await flush();
  const { id } = f.agentFrames().at(-1).focusedField;
  const secret = by(PHONE, { type: 'text', documentId: 'p1:1', text: 'hunter2', secretField: id });
  const typed = () => f.sent().filter(([method]) => method === 'Input.insertText').length;
  await f.remote.control(f.id, secret);
  assert.equal(typed(), 1);
  f.state.focused = '2:';
  await assert.rejects(f.remote.control(f.id, secret), new RegExp(BROWSER_INPUT_FOCUS_MOVED));
  f.state.focused = '1:password';
  const read = gate();
  waits = read.closed;
  const late = f.remote.control(f.id, secret);
  await flush();
  await f.remote.control(f.id, RETURN);
  read.open();
  await assert.rejects(late, viewOnly);
  assert.equal(typed(), 1);

  await f.remote.control(f.id, TAKE);
  waits = new Promise(() => {});
  const blocked = f.remote.control(f.id, secret);
  await flush();
  f.emit('A1', 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
  await assert.rejects(blocked, new RegExp(BROWSER_DIALOG_BLOCKING));
});

const PENDING = { id: '', secret: true, pending: true };
const text = (value, secretField) =>
  by(PHONE, { type: 'text', documentId: 'p1:1', text: value, ...(secretField === undefined ? {} : { secretField }) });
const historyReads = (f) => f.sent().filter(([method]) => method === 'Page.getNavigationHistory').length;

test('once control ends nothing more is asked of the page’s fields, whatever read was under way, and no frame tells of them', async () => {
  const ends = {
    returned: (f) => f.remote.control(f.id, RETURN),
    lapsed: () => wait(60),
    blocked: (f) => {
      f.emit('A1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://aistudio.test/' } });
      f.emit('A1', 'Page.navigatedWithinDocument', { frameId: 'main', url: 'chrome://settings/' });
      return flush();
    },
    moved: async (f) => {
      f.state.tabs[1] = { ...AGENT_TAB, agent: { spaceId: 5, name: 'other' } };
      await f.remote.control(HOME, { type: 'new-tab' });
    },
    unviewed: (f) => f.remote.stream(f.id, null),
    stopped: (f) => f.remote.stop(),
  };
  for (const [name, end] of Object.entries(ends)) {
    for (const focusFails of [false, true]) {
      const read = gate();
      const f = await viewAgentTab({ focusGate: () => read.closed, leaseMs: name === 'lapsed' ? 30 : 1_000_000 });
      f.state.focused = '1:password';
      f.state.focusFails = focusFails;
      await f.remote.control(f.id, TAKE);
      await flush();
      if (name !== 'lapsed') await f.remote.stream(f.id, OPTIONS);
      assert.ok(f.log.focus.length > 0);
      const ended = end(f);
      await flush();
      await ended;
      const asked = f.log.focus.length;
      const frames = f.log.frames.length;
      read.open();
      await flush();
      await flush();
      assert.equal(f.log.focus.length, asked, name);
      assert.equal(f.log.frames.length, frames, name);
      if (f.remote.tabs().some((tab) => tab.id === f.id) && name !== 'blocked' && name !== 'unviewed') {
        f.emit('A1', 'Page.screencastFrame', { data: JPEG_BASE64, sessionId: 1, metadata: {} });
        assert.deepEqual(f.agentFrames().at(-1).focusedField, PENDING, name);
      }
      await f.remote.stop();
    }
  }
});

test('a field known under control is not told once it was returned, and text that arrives later has nothing read after it', async () => {
  const arrives = gate();
  const f = await viewAgentTab({ textGate: arrives.closed });
  f.state.focused = '1:password';
  await f.remote.control(f.id, TAKE);
  await flush();
  const { id } = f.agentFrames().at(-1).focusedField;
  assert.notEqual(id, '');
  const typed = f.remote.control(f.id, text('hunter2', id));
  await flush();
  assert.equal(f.sent().at(-1)[0], 'Input.insertText');
  await f.remote.control(f.id, RETURN);
  assert.deepEqual(f.agentFrames().at(-1).focusedField, PENDING);
  const asked = f.log.focus.length;
  arrives.open();
  await typed;
  await flush();
  assert.equal(f.log.focus.length, asked);
});

test('the history of an agent page is read only under control, whose frames then say whether it goes back', async () => {
  const f = await viewAgentTab();
  const navigate = async () => {
    f.emit('A1', 'Page.frameNavigated', { frame: { id: 'main', url: 'https://aistudio.test/' } });
    f.emit('A1', 'Page.navigatedWithinDocument', { frameId: 'main', url: 'https://aistudio.test/#a' });
    f.emit('A1', 'Page.frameStoppedLoading', { frameId: 'main' });
    await flush();
  };
  await navigate();
  assert.equal(historyReads(f), 0);
  await f.remote.control(f.id, TAKE);
  await flush();
  assert.equal(historyReads(f), 1);
  assert.equal(f.agentFrames().at(-1).canGoBack, true);
  await f.remote.control(f.id, RETURN);
  await navigate();
  assert.equal(historyReads(f), 1);
});

test('control taken again starts masked though the field last known was plain', async () => {
  let waits = null;
  const f = await viewAgentTab({ focusGate: () => waits });
  const field = () => f.agentFrames().at(-1).focusedField;
  f.state.focused = '2:';
  await f.remote.control(f.id, TAKE);
  await flush();
  assert.equal(field().secret, false);
  await f.remote.control(f.id, RETURN);
  f.state.focused = '1:password';
  const read = gate();
  waits = read.closed;
  await f.remote.control(f.id, TAKE);
  await flush();
  assert.deepEqual(field(), PENDING);
  read.open();
  await flush();
  assert.equal(field().secret, true);
  assert.equal(field().pending, undefined);
});

test('a press on a page with a plain field is told as pending before it arrives, until the page answers after it', async () => {
  const mouse = gate();
  const f = await viewAgentTab({ mouseGate: mouse.closed });
  const field = () => f.agentFrames().at(-1).focusedField;
  f.state.focused = '2:';
  await f.remote.control(f.id, TAKE);
  await flush();
  assert.equal(field().secret, false);
  const pressed = f.remote.control(f.id, press('mousePressed'));
  await flush();
  assert.deepEqual(field(), PENDING);
  await f.remote.stream(f.id, OPTIONS);
  await flush();
  assert.deepEqual(field(), PENDING, 'a read from before the press arrived does not tell');
  f.state.focused = '1:password';
  mouse.open();
  await pressed;
  await flush();
  assert.equal(field().secret, true);
  assert.notEqual(field().id, '');
});

test('typing on in a plain field never masks it; a key that can leave it, or a page key, does', async () => {
  const f = await viewAgentTab();
  const key = (name) => by(PHONE, { type: 'key', documentId: 'p1:1', key: name });
  const told = async (control) => {
    const before = f.agentFrames().length;
    await f.remote.control(f.id, control);
    await flush();
    return f.agentFrames().slice(before).map((frame) => frame.focusedField.pending === true);
  };
  f.state.focused = '2:';
  await f.remote.control(f.id, TAKE);
  await flush();
  for (const control of [text('a'), text('b'), key('c'), key('Backspace'), key('Space')]) {
    assert.deepEqual(await told(control), [], control.key ?? control.text);
  }
  for (const name of ['Tab', 'Enter', 'Escape', 'Control+l']) assert.deepEqual(await told(key(name)), [true, false], name);
  f.state.focused = '';
  await f.remote.stream(f.id, OPTIONS);
  await flush();
  assert.deepEqual(await told(key('/')), [true, false], 'no field has the focus: the page may take it as its shortcut');
});

test('text the phone took for plain waits for what the last text did, and a secret field gets none of it', async () => {
  let waits = null;
  const f = await viewAgentTab({ focusGate: () => waits });
  const typed = () => f.sent().filter(([method]) => method === 'Input.insertText').map(([, params]) => params.text);
  f.state.focused = '2:';
  await f.remote.control(f.id, TAKE);
  await flush();
  const read = gate();
  waits = read.closed;
  await f.remote.control(f.id, text('ada'));
  f.state.focused = '1:password';
  const next = f.remote.control(f.id, text('hunter2'));
  await flush();
  assert.deepEqual(typed(), ['ada']);
  read.open();
  await assert.rejects(next, new RegExp(BROWSER_INPUT_FOCUS_MOVED));
  assert.deepEqual(typed(), ['ada']);
  f.state.focused = '2:';
  await f.remote.stream(f.id, OPTIONS);
  await flush();
  await f.remote.control(f.id, text('lovelace'));
  assert.deepEqual(typed(), ['ada', 'lovelace']);
});

test('what began on one worker neither opens, lists, types nor releases through the next one', async () => {
  const create = gate();
  const down = gate();
  const read = gate();
  let waits = null;
  const f = await viewAgentTab({ createGate: create.closed, keyGate: down.closed, focusGate: () => waits });
  await f.remote.control(f.id, TAKE);
  await flush();
  const settled = (work) => work.then(() => 'done', (error) => error.message);
  const opened = settled(f.remote.control(HOME, { type: 'new-tab' }));
  const pressed = settled(f.remote.control(f.id, by(PHONE, { type: 'key', documentId: 'p1:1', key: 'a' })));
  await flush();
  waits = read.closed;
  const typed = settled(f.remote.control(f.id, text('hunter2', '')));
  await flush();
  const stopped = f.remote.stop();
  waits = null;
  await f.remote.stream(HOME, OPTIONS);
  const second = () => f.log.launches.filter(([launch]) => launch === 2).map(([, op]) => op);
  assert.deepEqual(second(), ['status', 'tabs']);
  create.open();
  down.open();
  read.open();
  await stopped;
  assert.notEqual(await opened, 'done');
  assert.notEqual(await typed, 'done');
  await pressed;
  await flush();
  assert.deepEqual(second(), ['status', 'tabs']);
  assert.deepEqual(
    f.log.launches
      .filter(([, , body]) => body.method === 'Input.dispatchKeyEvent')
      .map(([launch, , { params }]) => [launch, params.type]),
    [[1, 'rawKeyDown'], [1, 'keyUp']],
    'a key held down comes up where it went down'
  );
  assert.equal(f.log.started, 2);
  await f.remote.stop();
});

test('an address asked for on one worker is not opened by the next one', async () => {
  const url = gate();
  const f = fixture({ urlGate: url.closed });
  await openTab(f);
  const late = assert.rejects(f.remote.control(HOME, { type: 'navigate', url: 'https://two.test/' }));
  await f.remote.stop();
  await f.remote.stream(HOME, OPTIONS);
  url.open();
  await late;
  assert.ok(!f.log.requests.some(([op]) => op === 'createTab'));
  await f.remote.stop();
});

test('text that moves the focus on to a plain field is followed there by a code, and not by a password', async () => {
  for (const [kind, goesOn] of [['secret', true], ['password', false]]) {
    const arrives = gate();
    const f = await viewAgentTab({ textGate: arrives.closed });
    f.state.focused = `1:${kind}`;
    await f.remote.control(f.id, TAKE);
    await flush();
    const { id, ...told } = f.agentFrames().at(-1).focusedField;
    assert.deepEqual(told, { secret: true });
    const typed = () => f.sent().filter(([method]) => method === 'Input.insertText').length;
    const first = f.remote.control(f.id, text('1', id));
    await flush();
    assert.equal(typed(), 1, kind);
    f.state.focused = '2:';
    arrives.open();
    await first;
    await flush();
    const second = f.remote.control(f.id, text('2', id));
    if (goesOn) await second;
    else await assert.rejects(second, new RegExp(BROWSER_INPUT_FOCUS_MOVED));
    assert.equal(typed(), goesOn ? 2 : 1, kind);
  }
});

test('text typed under an open dialog is refused before the page is asked for its field', async () => {
  const f = await viewAgentTab();
  f.emit('A1', 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
  await f.remote.control(f.id, TAKE);
  await assert.rejects(f.remote.control(f.id, text('x')), new RegExp(BROWSER_DIALOG_BLOCKING));
  await flush();
  assert.deepEqual(f.log.focus, []);
});

test('B6 revert: each key event goes through its own cdp RPC and Insert/F2 leave focus tracking ready for plain typing', async () => {
  const f = fixture();
  f.state.focused = '1:';
  const id = await openTab(f);
  await flush();
  const reqBefore = f.log.requests.length;
  await f.remote.control(id, { type: 'key', documentId: 'p1:1', key: 'Enter' });
  const keyReqs = f.log.requests.slice(reqBefore);
  assert.equal(keyReqs.filter(([op]) => op === 'key' || op === 'cancelKey').length, 0, 'no batched key/cancelKey RPCs');
  assert.deepEqual(
    keyReqs
      .filter(([op, body]) => op === 'cdp' && body.method === 'Input.dispatchKeyEvent')
      .map(([, body]) => body.params.type),
    ['rawKeyDown', 'char', 'keyUp'],
    'each key event is dispatched through its own cdp RPC'
  );
  // Unsupported keys like Insert and F2 reject cleanly without leaving the focus input counter raised.
  await assert.rejects(f.remote.control(id, { type: 'key', documentId: 'p1:1', key: 'Insert' }), /unsupported key/);
  await assert.rejects(f.remote.control(id, { type: 'key', documentId: 'p1:1', key: 'F2' }), /unsupported key/);
  await f.remote.control(id, { type: 'text', documentId: 'p1:1', text: 'ok' });
  assert.ok(
    f.log.cdp.some(([, method, params]) => method === 'Input.insertText' && params.text === 'ok'),
    'plain typing succeeds after Insert and F2'
  );
  await f.remote.stop();
});

test('B12: onEvent routes frames via O(1) address index without scanning tabs.values()', async () => {
  const f = fixture();
  f.state.tabs = Array.from({ length: 50 }, (_, index) => ({
    targetId: `T${index + 1}`,
    title: `Tab ${index + 1}`,
    url: `https://tab${index + 1}.test/`,
    ...(index >= 25 ? { agent: { spaceId: 10 + index, name: `agent-${index}` } } : {}),
  }));
  await f.remote.stream('main-browser-ego-home', OPTIONS);
  const lastId = f.tabIds().at(-1);
  await f.remote.stream(lastId, OPTIONS);
  await flush();
  let valuesCalls = 0;
  const origValues = Map.prototype.values;
  Map.prototype.values = function patched() {
    valuesCalls += 1;
    return origValues.call(this);
  };
  try {
    for (let i = 1; i <= 50; i += 1) {
      f.emit('T50', 'Page.screencastFrame', {
        data: JPEG_BASE64,
        sessionId: i,
        metadata: { deviceWidth: 800, deviceHeight: 600 },
      });
    }
  } finally {
    Map.prototype.values = origValues;
  }
  assert.equal(valuesCalls, 0, '50 screencastFrame events perform 0 Map.values() linear scans');
  await f.remote.stop();
});
