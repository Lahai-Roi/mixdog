import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { focusOpenNotificationSession } from './desktop-notification-navigation.ts';
import { NOTIFICATION_JUMP_LATEST_EVENT, usePushNotificationNavigation } from './use-push-notification-navigation.ts';
import { activateTabInPaneLeaf, findPaneLeaf, paneLeaves } from './pane-layout.ts';
import { remotePairingKeys } from './remote-pairing-recovery.ts';
import { installTestDom } from './test-support/test-dom.mjs';
import { DESKTOP_TOAST_EVENT } from './desktop-toasts.tsx';
import { noteDraftPromotion } from './composer-draft.ts';
import {
  markRemoteLegLost,
  remoteConnectionInterruptedError,
  setRemoteConnectionState,
} from './remote-connection-state.ts';
import { useAppFrameEntryIntake } from './app-root/app-frame-entry-intake.ts';
import { useAppFrameNavigationState } from './app-root/app-frame-navigation-state.ts';
import { agentHomeSessionId } from '../shared/core-src/runtime/agent/orchestrator/session/agent-home.mjs';

const session = (id) => ({ kind: 'session', id });
const layout = () => ({
  type: 'split',
  direction: 'row',
  ratio: 0.5,
  first: { type: 'leaf', id: 'left', tabs: [session('a')], activeKey: 'session:a' },
  second: { type: 'leaf', id: 'right', tabs: [session('b'), session('c')], activeKey: 'session:c' },
});

test('a desktop notification selects the existing tab in its own pane without adding a tab', () => {
  const workspace = {
    layout: layout(),
    focusedLeafId: 'left',
    activateTab(leafId, key) {
      this.layout = activateTabInPaneLeaf(this.layout, leafId, key);
      this.focusedLeafId = leafId;
    },
  };
  const beforeTabs = paneLeaves(workspace.layout).flatMap((leaf) => leaf.tabs);
  const surfaced = [];
  assert.equal(
    focusOpenNotificationSession(workspace, 'b', (selection) => surfaced.push(selection)),
    true
  );
  assert.equal(workspace.focusedLeafId, 'right');
  assert.equal(findPaneLeaf(workspace.layout, 'right').activeKey, 'session:b');
  assert.deepEqual(surfaced, [session('b')]);
  assert.deepEqual(
    paneLeaves(workspace.layout).flatMap((leaf) => leaf.tabs),
    beforeTabs
  );
});

test('a closed session leaves both the selected pane and its tabs untouched', () => {
  const original = layout();
  const workspace = {
    layout: original,
    activateTab() {
      assert.fail('A closed session must not select or create a tab');
    },
  };
  assert.equal(
    focusOpenNotificationSession(workspace, 'closed', () => assert.fail('A closed session must not be selected')),
    false
  );
  assert.equal(workspace.layout, original);
});

async function mountSidebarProbe(t) {
  const { window, root } = installTestDom(t, { expose: ['navigator'], rootId: 'root' });
  Object.defineProperty(window.navigator, 'serviceWorker', { configurable: true, value: new window.EventTarget() });
  let click;
  window.mixdogDesktop = {
    onNotificationOpenSession(listener) {
      click = listener;
      return () => {
        click = undefined;
      };
    },
  };
  const bot = agentHomeSessionId('helper');
  const other = agentHomeSessionId('other');
  const workspace = {
    layout: {
      type: 'split',
      direction: 'row',
      ratio: 0.5,
      first: { type: 'leaf', id: 'left', tabs: [session('a'), session('b')], activeKey: 'session:a' },
      second: { type: 'leaf', id: 'right', tabs: [session(bot)], activeKey: `session:${bot}` },
    },
    activateTab(leafId, key) {
      this.layout = activateTabInPaneLeaf(this.layout, leafId, key);
    },
  };
  const opened = [];
  let nav;
  function Probe() {
    nav = useAppFrameNavigationState(session('a'));
    nav.openSessionRef.current = async (id) => {
      opened.push(id);
    };
    nav.activatePaneSurfaceRef.current = (selection) => nav.setSelection(selection);
    useAppFrameEntryIntake({
      sessionCatalogReady: true,
      sessions: [{ id: 'a' }, { id: 'b' }, { id: bot }, { id: 'closed' }, { id: other }],
      openSessionRef: nav.openSessionRef,
      activatePaneSurfaceRef: nav.activatePaneSurfaceRef,
      navigationEpoch: nav.navigationEpoch,
      setRequestedSessionId: nav.setRequestedSessionId,
      paneWorkspace: workspace,
    });
    return null;
  }
  await act(async () => root.render(React.createElement(Probe)));
  return {
    bot,
    other,
    workspace,
    opened,
    nav: () => nav,
    click: (id) => act(async () => click(id)),
  };
}

test('a desktop notification click moves the sidebar selection to the revealed session', async (t) => {
  const probe = await mountSidebarProbe(t);
  assert.equal(probe.nav().sidebarSelection.id, 'a');
  await act(async () => probe.nav().setRequestedSessionId('cold'));
  assert.equal(probe.nav().sidebarSelection.id, 'cold');
  const epoch = probe.nav().navigationEpoch.current;
  await probe.click('b');
  assert.equal(findPaneLeaf(probe.workspace.layout, 'left').activeKey, 'session:b');
  assert.deepEqual(probe.nav().sidebarSelection, session('b'));
  assert.ok(probe.nav().navigationEpoch.current > epoch, 'the loading open can no longer settle over the reveal');
});

test('a desktop notification click moves the sidebar selection to the revealed bot chat', async (t) => {
  const probe = await mountSidebarProbe(t);
  await probe.click(probe.bot);
  assert.deepEqual(probe.nav().sidebarSelection, session(probe.bot));
});

test('a desktop notification for a conversation with no open tab opens it through the sidebar path', async (t) => {
  const probe = await mountSidebarProbe(t);
  assert.deepEqual(probe.opened, []);
  await probe.click('closed');
  assert.deepEqual(probe.opened, ['closed']);
  await probe.click(probe.other);
  assert.deepEqual(probe.opened, ['closed', probe.other]);
});

test('a desktop notification for a deleted session opens no tab and keeps the selection', async (t) => {
  const probe = await mountSidebarProbe(t);
  await probe.click(probe.bot);
  await probe.click('deleted');
  assert.deepEqual(probe.opened, []);
  assert.deepEqual(probe.nav().sidebarSelection, session(probe.bot));
});
async function harness(t, { url, page, ...initial } = {}) {
  const { window, root } = installTestDom(t, { expose: ['navigator'], rootId: 'root' });
  if (url) window.history.replaceState(null, '', url);
  page?.(window);
  const serviceWorker = new window.EventTarget();
  Object.defineProperty(window.navigator, 'serviceWorker', { configurable: true, value: serviceWorker });
  let click;
  let subscriptions = 0;
  const opened = [];
  const selected = [];
  window.mixdogDesktop = {
    onNotificationOpenSession(listener) {
      click = listener;
      subscriptions++;
      return () => {
        click = undefined;
      };
    },
  };
  let props = {
    ready: true,
    openSession: (id) => opened.push(id),
    focusDesktopSession: (id) =>
      focusOpenNotificationSession(
        {
          layout: layout(),
          activateTab: (leafId, key) => selected.push([leafId, key]),
        },
        id,
        () => {}
      ),
    ...initial,
  };
  function Probe(input) {
    usePushNotificationNavigation(input);
    return null;
  }
  const render = async (patch = {}) => {
    props = { ...props, ...patch };
    await act(async () => root.render(React.createElement(Probe, props)));
  };
  await render();
  return {
    window,
    opened,
    selected,
    render,
    subscriptions: () => subscriptions,
    click: async (id) => {
      await act(async () => click(id));
    },
    push: async (id, hostId) => {
      await act(async () =>
        serviceWorker.dispatchEvent(
          new window.MessageEvent('message', {
            data: { type: 'mixdog:open-session', sessionId: id, ...(hostId ? { hostId } : {}) },
          })
        )
      );
    },
  };
}

test('desktop IPC focuses an open session and opens a closed one once the catalog exists', async (t) => {
  const h = await harness(t, { ready: false });
  await h.click('b');
  await h.click('closed');
  assert.deepEqual(h.selected, [['right', 'session:b']]);
  assert.deepEqual(h.opened, [], 'a session that is not open waits for the catalog');
  await h.render({ ready: true });
  assert.deepEqual(h.opened, ['closed']);
  await h.click('another-closed');
  assert.deepEqual(h.opened, ['closed', 'another-closed']);
  assert.deepEqual(h.selected, [['right', 'session:b']]);
});

test('a newer click on an open tab cancels an older closed session still waiting for the catalog', async (t) => {
  const h = await harness(t, { ready: false });
  await h.click('closed');
  await h.click('b');
  assert.deepEqual(h.selected, [['right', 'session:b']]);
  await h.render({ ready: true });
  assert.deepEqual(h.opened, [], 'the older click no longer opens over the newer one');
});

test('a notification for a session the catalog no longer has opens nothing, before or after it loads', async (t) => {
  const h = await harness(t, { ready: false, hasSession: (id) => id !== 'deleted' });
  await h.click('deleted');
  await h.render({ ready: true });
  assert.deepEqual(h.opened, []);
  await h.click('deleted');
  assert.deepEqual(h.opened, []);
  await h.click('kept');
  assert.deepEqual(h.opened, ['kept']);
});

const GONE = 'Session not found on this PC.';

/** A phone whose list lacks `missing` until it is read again; `answer` ends each read. */
async function staleList(t, { url, answer }) {
  const known = new Set(['kept']);
  const toasts = [];
  let reads = 0;
  const h = await harness(t, {
    url,
    ready: false,
    hasSession: (id) => known.has(id),
    refreshSessions: async () => {
      reads += 1;
      await answer(known, reads);
    },
  });
  h.window.addEventListener(DESKTOP_TOAST_EVENT, (event) => toasts.push(event.detail.text));
  return { ...h, toasts, reads: () => reads };
}

test('a push for a conversation made while the phone was away opens it once the list is read again, once', async (t) => {
  let release;
  const h = await staleList(t, {
    answer: async (known) => {
      await new Promise((resolve) => (release = resolve));
      known.add('made-away');
    },
  });
  await h.render({ ready: true });
  await h.push('made-away');
  assert.deepEqual([h.opened, h.toasts], [[], []], 'nothing is decided on the old list');
  await act(async () => release());
  assert.deepEqual([h.opened, h.toasts, h.reads()], [['made-away'], [], 1]);
  await h.render();
  assert.deepEqual(h.opened, ['made-away']);
});

test('a push for a conversation the fresh list lacks says it is gone; a known one reads nothing', async (t) => {
  const h = await staleList(t, { answer: async () => {} });
  await h.push('deleted');
  await h.render({ ready: true });
  assert.deepEqual([h.opened, h.toasts, h.reads()], [[], [GONE], 1]);
  await h.push('kept');
  assert.deepEqual([h.opened, h.toasts, h.reads()], [['kept'], [GONE], 1]);
});

test('a newer tap replaces one still waiting for the list', async (t) => {
  let release;
  const h = await staleList(t, {
    answer: async (known) => {
      await new Promise((resolve) => (release = resolve));
      known.add('made-away');
    },
  });
  await h.render({ ready: true });
  await h.push('made-away');
  await h.push('kept');
  await act(async () => release());
  assert.deepEqual([h.opened, h.toasts], [['kept'], []]);
});

test('a list read cut off by a lost connection is made again on the next one, then the tap is decided', async (t) => {
  const h = await staleList(t, {
    answer: async (known, read) => {
      if (read === 1) throw new Error('Remote connection interrupted.');
      known.add('made-away');
    },
  });
  setRemoteConnectionState('reconnecting');
  t.after(() => setRemoteConnectionState('connected'));
  await h.render({ ready: true });
  await h.push('made-away');
  assert.deepEqual([h.opened, h.toasts], [[], []], 'the tap is kept, not called gone');
  // A resumed session is connected again without a ready event.
  await act(async () => setRemoteConnectionState('connected'));
  assert.deepEqual([h.opened, h.toasts, h.reads()], [['made-away'], [], 2]);
});

test('a tap never waits for a list that failed: the conversation opens unlisted, a deleted one is called gone', async (t) => {
  const h = await staleList(t, { answer: async () => assert.fail('a list that failed is not asked again') });
  await h.push('unlisted');
  await h.render({ ready: true, listFailed: true });
  assert.deepEqual([h.opened, h.toasts], [['unlisted'], []]);
  await h.push('kept');
  assert.deepEqual(h.opened, ['unlisted', 'kept']);
});

test('a tap whose own list read fails on a live link opens its conversation', async (t) => {
  const h = await staleList(t, {
    answer: async () => {
      throw new Error('mixdog remote call timed out.');
    },
  });
  setRemoteConnectionState('connected');
  await h.render({ ready: true });
  await h.push('unlisted');
  assert.deepEqual([h.opened, h.toasts, h.reads()], [['unlisted'], [], 1]);
});

test('a tap for a conversation known to be deleted says so, also without a list', async (t) => {
  const { useSessionCatalog } = await import('./app-session-catalog.ts');
  const h = await staleList(t, { answer: async () => {} });
  let removed;
  window.mixdogDesktop.subscribeSessionDeleted = (listener) => {
    removed = listener;
    return () => {};
  };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.createElement('div'));
  const noop = () => {};
  function Catalog() {
    useSessionCatalog(noop);
    return null;
  }
  await act(async () => root.render(React.createElement(Catalog)));
  await act(async () => removed('deleted-tap'));
  await act(async () => root.unmount());
  await h.render({ ready: true, listFailed: true });
  await h.push('deleted-tap');
  assert.deepEqual([h.opened, h.toasts], [[], [GONE]]);
});

test('a moved tab uses the latest focus callback without reinstalling the IPC listener', async (t) => {
  const h = await harness(t);
  const focused = [];
  await h.render({ focusDesktopSession: (id) => focused.push(id) });
  await h.click('b');
  assert.deepEqual(focused, ['b']);
  assert.deepEqual(h.selected, []);
  assert.equal(h.subscriptions(), 1);
});

test('phone push still opens its session, including a click received before catalog readiness', async (t) => {
  const h = await harness(t, { ready: false });
  await h.push('phone-session');
  assert.deepEqual(h.opened, []);
  await h.render({ ready: true });
  assert.deepEqual(h.opened, ['phone-session']);
  await h.push('another-phone-session');
  assert.deepEqual(h.opened, ['phone-session', 'another-phone-session']);
  assert.deepEqual(h.selected, []);
});

test('a tapped notification asks the pane for its latest row, after opening or focusing it', async (t) => {
  const h = await harness(t, { ready: false });
  const jumps = [];
  const onJump = (event) => jumps.push(event.detail);
  h.window.addEventListener(NOTIFICATION_JUMP_LATEST_EVENT, onJump);
  t.after(() => h.window.removeEventListener(NOTIFICATION_JUMP_LATEST_EVENT, onJump));
  // A phone tap before the catalog exists jumps only once it really opens.
  await h.push('phone-session');
  assert.deepEqual(jumps, []);
  await h.render({ ready: true });
  assert.deepEqual(jumps, ['phone-session']);
  // A desktop click on an already open tab jumps too.
  await h.click('b');
  assert.deepEqual(jumps, ['phone-session', 'b']);
});

const PC_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const PC_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

/** Pairing material for `pcs` only; the PC this page drives may lack it. */
function hostEnvironment(pcs) {
  const origin = 'https://relay.mixdog.test';
  const stored = new Map();
  for (const deviceId of pcs) {
    const keys = remotePairingKeys(origin, deviceId);
    stored.set(keys.token, deviceId[0].repeat(64));
    stored.set(keys.e2eePublicKey, 'p'.repeat(87));
    stored.set(keys.e2eeSecret, 's'.repeat(43));
  }
  return {
    origin,
    currentHostId: PC_A,
    hostIds: [PC_B],
    storage: { getItem: (key) => stored.get(key) ?? null, setItem() {} },
  };
}

test('a tap from another paired PC switches to that PC; an unknown PC opens nothing here', async (t) => {
  const switched = [];
  const h = await harness(t, {
    ready: false,
    switchHost: (url) => switched.push(url),
    hostEnvironment: hostEnvironment([PC_A, PC_B]),
  });
  const toasts = [];
  h.window.addEventListener(DESKTOP_TOAST_EVENT, (event) => toasts.push(event.detail.text));
  // Arrives while this PC is still booting: another PC's tap does not wait for it.
  await h.push('b-session', PC_B);
  assert.deepEqual(switched, [`/d/${PC_B}/?session=b-session&host=${PC_B}`]);
  // This PC's own tap waits for its catalog.
  await h.push('a-session', PC_A);
  assert.deepEqual(h.opened, []);
  await h.render({ ready: true });
  assert.deepEqual(h.opened, ['a-session'], 'never opened B on the PC this page drives');
  await h.push('ghost-session', 'dddddddd-4444-4444-8444-dddddddddddd');
  assert.deepEqual(h.opened, ['a-session']);
  assert.deepEqual(toasts, [GONE], 'the tap is answered, not swallowed');
  assert.equal(switched.length, 1);
});

test('a launch for another PC switches even when this PC never becomes ready', async (t) => {
  const switched = [];
  // PC A lost its pairing material: its catalog waits forever for a credential.
  const h = await harness(t, {
    url: `/d/${PC_A}/?session=b-session&host=${PC_B}`,
    ready: false,
    switchHost: (url) => switched.push(url),
    hostEnvironment: hostEnvironment([PC_B]),
  });
  assert.deepEqual(switched, [`/d/${PC_B}/?session=b-session&host=${PC_B}`]);
  assert.deepEqual(h.opened, []);
});

/** The real intake over a focused view the test moves; the list lacks the tapped conversation until `answer`. */
async function mountTapped(t, { settled = true, listed = true, page = () => {} } = {}) {
  const { window, root } = installTestDom(t, { expose: ['navigator'], rootId: 'root' });
  const serviceWorker = new window.EventTarget();
  Object.defineProperty(window.navigator, 'serviceWorker', { configurable: true, value: serviceWorker });
  window.mixdogDesktop = {};
  page(window);
  const opened = [];
  const reads = [];
  let props = { startupSettled: settled, sessionCatalogReady: listed, viewedKey: 'session:a', sessions: [{ id: 'a' }] };
  function Probe(input) {
    useAppFrameEntryIntake({
      ...input,
      refreshSessions: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
      openSessionRef: { current: async (id) => opened.push(id) },
      activatePaneSurfaceRef: { current() {} },
      navigationEpoch: { current: 0 },
      setRequestedSessionId() {},
      paneWorkspace: { layout: layout(), activateTab() {} },
    });
    return null;
  }
  const render = async (patch = {}) => {
    props = { ...props, ...patch };
    await act(async () => root.render(React.createElement(Probe, props)));
  };
  await render();
  return {
    opened,
    reads,
    render,
    tap: (id) =>
      act(async () => {
        serviceWorker.dispatchEvent(
          new window.MessageEvent('message', { data: { type: 'mixdog:open-session', sessionId: id } })
        );
        await import('./push-notification-bridge.ts');
      }),
    answer: async () => {
      await act(async () => {
        props = { ...props, sessions: [{ id: 'a' }, { id: 'tapped' }] };
        root.render(React.createElement(Probe, props));
        reads.at(-1).resolve();
      });
    },
  };
}

test('a conversation the user opens after a tap keeps the screen when the list arrives', async (t) => {
  const app = await mountTapped(t);
  await app.tap('tapped');
  assert.equal(app.reads.length, 1);
  await app.render({ viewedKey: 'session:b' });
  // Back on the first one: still the user's own choice.
  await app.render({ viewedKey: 'session:a' });
  await app.answer();
  assert.deepEqual(app.opened, []);
  await app.tap('tapped');
  assert.deepEqual(app.opened, ['tapped'], 'the next tap opens');
});

test('a tap owed over a lost leg gives way to the conversation opened meanwhile, and opens without one', async (t) => {
  for (const moves of [true, false]) {
    await t.test(moves ? 'moved' : 'stayed', async (sub) => {
      const app = await mountTapped(sub);
      window.mixdogRemoteServer = 'https://mixdog.test';
      setRemoteConnectionState('connected');
      markRemoteLegLost(true);
      sub.after(() => markRemoteLegLost(false));
      await app.tap('tapped');
      await act(async () => app.reads[0].reject(new Error('Remote connection interrupted.')));
      if (moves) await app.render({ viewedKey: 'session:b' });
      await act(async () => markRemoteLegLost(false));
      assert.equal(app.reads.length, 2, 'read again on the resumed session');
      await app.answer();
      assert.deepEqual(app.opened, moves ? [] : ['tapped']);
    });
  }
});

test("the start's own view and a draft that becomes its conversation do not cancel a tap", async (t) => {
  await t.test('start', async (sub) => {
    const app = await mountTapped(sub, { settled: false, listed: false });
    await app.tap('tapped');
    await app.render({ startupSettled: true, viewedKey: 'session:b' });
    await app.render({ sessionCatalogReady: true, sessions: [{ id: 'tapped' }] });
    assert.deepEqual(app.opened, ['tapped']);
  });
  await t.test('start, then the user', async (sub) => {
    const app = await mountTapped(sub, { settled: false, listed: false });
    await app.tap('tapped');
    await app.render({ startupSettled: true, viewedKey: 'session:b' });
    await app.render({ viewedKey: 'session:a' });
    await app.render({ sessionCatalogReady: true, sessions: [{ id: 'tapped' }] });
    assert.deepEqual(app.opened, []);
  });
  await t.test('draft', async (sub) => {
    const app = await mountTapped(sub);
    await app.render({ viewedKey: 'new:d-tap' });
    await app.tap('tapped');
    noteDraftPromotion('d-tap', 'made');
    await app.render({ viewedKey: 'session:made' });
    await app.answer();
    assert.deepEqual(app.opened, ['tapped']);
  });
});

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test('a parked tap that comes back after the user chose another conversation does not take its place', async (t) => {
  for (const choice of ['after the tap', 'before the tap', 'none']) {
    await t.test(choice, async (sub) => {
      let claim;
      const caches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
      let parked;
      const match = () => (parked ??= new Promise((resolve) => (claim = resolve)));
      const cache = { match, delete: async () => true };
      Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
      sub.after(() =>
        caches ? Object.defineProperty(globalThis, 'caches', caches) : Reflect.deleteProperty(globalThis, 'caches')
      );
      const app = await mountTapped(sub, {
        page: (window) => {
          window.mixdogRemoteServer = 'https://mixdog.test';
        },
      });
      for (let i = 0; i < 200 && !claim; i += 1) await act(async () => pause());
      let createdAt = Date.now();
      if (choice !== 'none') {
        await pause();
        await app.render({ viewedKey: 'session:b' });
        await pause();
      }
      if (choice === 'before the tap') createdAt = Date.now();
      await act(async () => {
        claim({ json: async () => ({ sessionId: 'a', hostId: '', createdAt }) });
        await pause();
      });
      assert.deepEqual(app.opened, choice === 'after the tap' ? [] : ['a']);
    });
  }
});

test("a tap the phone's shell hands over late does not take the place of a later choice either", async (t) => {
  const { drainNativeNotificationActions } = await import('./native-push-bridge.ts');
  const native = { platform: 'android', call: async () => null };
  const app = await mountTapped(t, {
    page: (window) => {
      window.mixdogNative = native;
    },
  });
  const hand = (id, createdAt) =>
    act(async () => {
      const call = async (method) =>
        method === 'peekPendingActions' ? [{ id, action: 'open', sessionId: 'a', createdAt: String(createdAt) }] : null;
      await drainNativeNotificationActions({ native: { ...native, call }, pushHosts: { hostIds: [] } });
      await pause();
    });
  await act(async () => pause(50));
  const early = Date.now();
  await pause();
  await app.render({ viewedKey: 'session:b' });
  await pause();
  await hand('late-1', early);
  assert.deepEqual(app.opened, []);
  await hand('late-2', Date.now());
  assert.deepEqual(app.opened, ['a']);
});

test('a list that fails while a live link synchronizes opens the tap; one cut off is read again once synchronized', async (t) => {
  for (const cut of [false, true]) {
    await t.test(cut ? 'cut off' : 'failed', async (sub) => {
      const app = await mountTapped(sub);
      window.mixdogRemoteServer = 'https://mixdog.test';
      setRemoteConnectionState('connected');
      await act(async () => setRemoteConnectionState('syncing'));
      await app.tap('tapped');
      await act(async () =>
        app.reads[0].reject(cut ? remoteConnectionInterruptedError() : new Error('mixdog remote call timed out.'))
      );
      assert.deepEqual(app.opened, cut ? [] : ['tapped']);
      await act(async () => setRemoteConnectionState('connected'));
      if (cut) {
        assert.equal(app.reads.length, 2);
        await app.answer();
      }
      assert.deepEqual(app.opened, ['tapped']);
    });
  }
});

test('a cold-launch parked tap from before the page existed opens when the user never moved', async (t) => {
  let claim;
  const caches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  let parked;
  const match = () => (parked ??= new Promise((resolve) => (claim = resolve)));
  const cache = { match, delete: async () => true };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
  t.after(() =>
    caches ? Object.defineProperty(globalThis, 'caches', caches) : Reflect.deleteProperty(globalThis, 'caches')
  );
  const app = await mountTapped(t, {
    page: (window) => {
      window.mixdogRemoteServer = 'https://mixdog.test';
    },
  });
  for (let i = 0; i < 200 && !claim; i += 1) await act(async () => pause());
  const beforePage = Date.now() - Math.ceil(performance.now()) - 10_000;
  await act(async () => {
    claim({ json: async () => ({ sessionId: 'a', hostId: '', createdAt: beforePage }) });
    await pause();
  });
  assert.deepEqual(app.opened, ['a']);
});

test('a stale parked tap for another paired PC does not switch PCs after the user chose another conversation', async (t) => {
  let claim;
  const caches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  let parked;
  const match = () => (parked ??= new Promise((resolve) => (claim = resolve)));
  const cache = { match, delete: async () => true };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
  t.after(() =>
    caches ? Object.defineProperty(globalThis, 'caches', caches) : Reflect.deleteProperty(globalThis, 'caches')
  );
  const switched = [];
  let moved = 0;
  const h = await harness(t, {
    page: (window) => {
      window.mixdogRemoteServer = 'https://mixdog.test';
    },
    switchHost: (url) => switched.push(url),
    hostEnvironment: hostEnvironment([PC_A, PC_B]),
    movedAt: () => moved,
  });
  for (let i = 0; i < 200 && !claim; i += 1) await act(async () => pause());
  const early = Date.now();
  await pause();
  moved = performance.now();
  await pause();
  await act(async () => {
    claim({ json: async () => ({ sessionId: 'b-session', hostId: PC_B, createdAt: early }) });
    await pause();
  });
  assert.deepEqual(switched, []);
  await h.push('b-session', PC_B);
  assert.deepEqual(switched, [`/d/${PC_B}/?session=b-session&host=${PC_B}`]);
});

test('an iOS native tap whose createdAt is in Unix seconds compares cleanly against a prior navigation', async (t) => {
  const { drainNativeNotificationActions } = await import('./native-push-bridge.ts');
  const native = { platform: 'ios', call: async () => null };
  const app = await mountTapped(t, {
    page: (window) => {
      window.mixdogNative = native;
    },
  });
  const hand = (id, createdAtSeconds) =>
    act(async () => {
      const call = async (method) =>
        method === 'peekPendingActions'
          ? [{ id, action: 'open', sessionId: 'a', createdAt: String(createdAtSeconds) }]
          : null;
      await drainNativeNotificationActions({ native: { ...native, call }, pushHosts: { hostIds: [] } });
      await pause();
    });
  await act(async () => pause(50));
  const earlySeconds = Date.now() / 1000;
  await pause();
  await app.render({ viewedKey: 'session:b' });
  await pause();
  await hand('ios-early', earlySeconds);
  assert.deepEqual(app.opened, []);
  await hand('ios-new', Date.now() / 1000);
  assert.deepEqual(app.opened, ['a']);
});
