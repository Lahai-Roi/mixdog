import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';
import { waitFor } from './test-support/wait-for.mjs';

installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['HTMLElement', 'KeyboardEvent', 'CustomEvent', 'Event', 'navigator', 'location', 'localStorage'],
});

const { egoRemoteAdvertised, egoUrlAllowed, isEgoRemoteTabId, remoteTabsForPage } = await import(
  '../shared/ego-remote.ts'
);
const { phoneDockEgoAction, usePhoneDockSwitchActions } = await import('./phone-dock-switch.ts');
const { closeEgoRemote, egoRemoteOpen } = await import('./ego-remote-request.ts');
const { useRemoteBrowserTabs, watchRemoteBrowserTabs } = await import('./use-remote-browser-tabs.ts');
const { EgoRemoteToggle } = await import('./settings/ego-remote-toggle.tsx');
const { useRemoteWebrtc } = await import('./use-remote-webrtc.ts');

const tab = (id) => ({ id, title: id, url: 'https://a.test/', loading: false });
const MIXED = [tab('main-browser-1'), tab('main-browser-ego-home'), tab('main-browser-ego-abc'), tab('main-browser-2')];

/** Renders `use()` in a component and exposes its newest result. */
async function renderHook(use) {
  const result = { current: null };
  function Probe() {
    result.current = use();
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(Probe)));
  return {
    result,
    unmount: () => act(async () => root.unmount()),
  };
}

function tabsApi(list) {
  const state = { watches: 0, listeners: new Set() };
  return {
    state,
    api: {
      remoteBrowserTabs: async (watch) => {
        if (watch) state.watches += 1;
        return list;
      },
      onRemoteBrowserTabs: (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
    },
  };
}

test('an Ego page lists Ego tabs only and every other page never lists them', () => {
  assert.deepEqual(
    remoteTabsForPage(MIXED, 'main-browser-ego-home').map((entry) => entry.id),
    ['main-browser-ego-home', 'main-browser-ego-abc']
  );
  assert.deepEqual(
    remoteTabsForPage(MIXED, 'main-browser-1').map((entry) => entry.id),
    ['main-browser-1', 'main-browser-2']
  );
  assert.equal(isEgoRemoteTabId('main-browser-ego-x'), true);
  assert.equal(isEgoRemoteTabId('main-browser-1'), false);
  assert.equal(isEgoRemoteTabId(undefined), false);
  assert.equal(egoRemoteAdvertised(MIXED), true);
  assert.equal(egoRemoteAdvertised(MIXED.filter((entry) => entry.id !== 'main-browser-ego-home')), false);
  assert.equal(egoUrlAllowed('https://a.test/'), true);
  assert.equal(egoUrlAllowed('about:blank'), true);
  assert.equal(egoUrlAllowed('chrome://settings'), false);
  assert.equal(egoUrlAllowed('file:///C:/x'), false);
});

test('the tab hook of an Ego page gets Ego tabs; a normal main page gets none of them', async () => {
  const run = async (sessionId) => {
    const { api } = tabsApi(MIXED);
    const hook = await renderHook(() =>
      useRemoteBrowserTabs({
        api,
        active: true,
        sessionId,
        streamId: sessionId,
        setStreamId() {},
        setActionFailure() {},
      })
    );
    await waitFor(() => hook.result.current.tabs.length > 0);
    const ids = hook.result.current.tabs.map((entry) => entry.id);
    await hook.unmount();
    return ids;
  };
  assert.deepEqual(await run('main-browser-ego-home'), ['main-browser-ego-home', 'main-browser-ego-abc']);
  assert.deepEqual(await run('main-browser-1'), ['main-browser-1', 'main-browser-2']);
});

test('the ⋯ menu offers Ego Lite only when the host lists its lobby, and the item opens it', async () => {
  assert.equal(phoneDockEgoAction(false, true), null);
  const action = phoneDockEgoAction(true, true);
  assert.equal(action.id, 'switch-ego-lite');
  assert.equal(action.label, 'Ego Lite');
  assert.equal(action.separatorBefore, true);
  const offered = async (list) => {
    window.mixdogDesktop = tabsApi(list).api;
    const hook = await renderHook(() => usePhoneDockSwitchActions(true, true));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    const ids = hook.result.current.map((entry) => entry.id);
    await hook.unmount();
    return ids;
  };
  assert.deepEqual(await offered(MIXED), ['switch-ego-lite']);
  assert.deepEqual(await offered([tab('main-browser-1')]), []);
  assert.equal(egoRemoteOpen(), false);
  action.onSelect();
  await waitFor(() => egoRemoteOpen());
  closeEgoRemote();
  assert.equal(egoRemoteOpen(), false);
  delete window.mixdogDesktop;
});

test('a closed ⋯ menu watches no tabs, and panes watching at once share one host watch', async () => {
  const closed = tabsApi(MIXED);
  window.mixdogDesktop = closed.api;
  const hook = await renderHook(() => usePhoneDockSwitchActions(true, false));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  assert.equal(closed.state.watches, 0);
  assert.equal(closed.state.listeners.size, 0);
  assert.deepEqual(hook.result.current, []);
  await hook.unmount();

  const shared = tabsApi(MIXED);
  const stops = [];
  const api = {
    ...shared.api,
    remoteBrowserTabs: async (watch) => {
      if (!watch) stops.push('off');
      return shared.api.remoteBrowserTabs(watch);
    },
  };
  const lists = [[], []];
  const offFirst = watchRemoteBrowserTabs(api, (list) => lists[0].push(list));
  const offSecond = watchRemoteBrowserTabs(api, (list) => lists[1].push(list));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  assert.equal(shared.state.watches, 1, 'one host watch for both');
  assert.equal(lists[0].length > 0 && lists[1].length > 0, true, 'both are told the list');
  offFirst();
  assert.deepEqual(stops, []);
  offSecond();
  assert.deepEqual(stops, ['off'], 'the last one out stops the watch');
  delete window.mixdogDesktop;
});

/** The toggle with a host whose writes settle when the test says so. */
function toggleHost(initial) {
  const state = { enabled: initial, writes: [], push: null };
  window.mixdogDesktop = {
    getEgoRemoteEnabled: async () => state.enabled,
    onEgoRemoteEnabledChanged: (listener) => {
      state.push = listener;
      return () => {
        state.push = null;
      };
    },
    setEgoRemoteEnabled: (next) =>
      new Promise((resolve) => {
        state.writes.push({ next, settle: () => resolve(next) });
      }),
  };
  return state;
}

const switchOf = () => document.querySelector('[role="switch"], input[type="checkbox"]');
const isOn = () => {
  const control = switchOf();
  return control.getAttribute('aria-checked') === 'true' || control.checked === true;
};

async function mountToggle() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(EgoRemoteToggle)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

test('the Settings toggle follows a Stop made on the PC pill', async () => {
  const state = toggleHost(true);
  const toggle = await mountToggle();
  assert.equal(isOn(), true);
  await act(async () => state.push(false));
  assert.equal(isOn(), false);
  await toggle.unmount();
  assert.equal(state.push, null, 'the subscription ends with the view');
  delete window.mixdogDesktop;
});

test('an older toggle write that settles late cannot overwrite a newer choice', async () => {
  const state = toggleHost(false);
  const toggle = await mountToggle();
  await act(async () => switchOf().click());
  assert.equal(isOn(), true);
  await act(async () => switchOf().click());
  assert.equal(isOn(), false);
  assert.deepEqual(
    state.writes.map((write) => write.next),
    [true, false]
  );
  // The first write answers after the second was chosen: it lands nowhere.
  await act(async () => state.writes[0].settle());
  assert.equal(isOn(), false);
  await act(async () => state.writes[1].settle());
  assert.equal(isOn(), false);
  await toggle.unmount();
  delete window.mixdogDesktop;
});

test('an Ego page makes no WebRTC offer: its JPEG frames and relay input stay the only path', async () => {
  globalThis.RTCPeerConnection = class {};
  const listens = [];
  const api = {
    remoteBrowserWebrtc: 1,
    remoteBrowserWebrtcSignal: async () => {},
    onRemoteBrowserWebrtc: (listener) => {
      listens.push(listener);
      return () => {};
    },
    remoteBrowserControlOrdered: async () => {},
  };
  const render = (sessionId) =>
    renderHook(() =>
      useRemoteWebrtc({
        api,
        active: true,
        sessionId,
        queue: { enqueue: async () => {}, fence: async (work) => work() },
        frameRef: { current: null },
        dropInput() {},
        failure() {},
        statsIntervalMs: 1000,
      })
    );
  const normal = await render('main-browser-1');
  assert.equal(normal.result.current.geometryLocked, true);
  assert.equal(listens.length, 1, 'a normal page listens for the host signals');
  await normal.unmount();
  const ego = await render('main-browser-ego-home');
  assert.equal(ego.result.current.geometryLocked, false);
  assert.equal(ego.result.current.showsVideo, false);
  assert.equal(listens.length, 1, 'an Ego page starts no viewer');
  await ego.unmount();
  delete globalThis.RTCPeerConnection;
});

test('stale Ego tab falls back to lobby once non-empty Ego tab list arrives without it', async () => {
  const { api, state } = tabsApi([tab('main-browser-ego-home'), tab('main-browser-ego-live')]);
  const streams = [];
  const hook = await renderHook(() =>
    useRemoteBrowserTabs({
      api,
      active: true,
      sessionId: 'main-browser-ego-stale',
      streamId: 'main-browser-ego-stale',
      setStreamId: (next) => streams.push(next),
      setActionFailure() {},
    })
  );
  await waitFor(() => streams.includes('main-browser-ego-home'));
  assert.deepEqual(streams, ['main-browser-ego-home']);
  await hook.unmount();

  // An empty list (e.g. Ego disabled) does not fall back to the lobby.
  const emptyApi = tabsApi([tab('main-browser-1')]).api;
  const emptyStreams = [];
  const emptyHook = await renderHook(() =>
    useRemoteBrowserTabs({
      api: emptyApi,
      active: true,
      sessionId: 'main-browser-ego-stale',
      streamId: 'main-browser-ego-stale',
      setStreamId: (next) => emptyStreams.push(next),
      setActionFailure() {},
    })
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.deepEqual(emptyStreams, []);
  await emptyHook.unmount();
  void state;
});

test('closeTab ignores lobby and openTab rejects disallowed Ego URLs without creating about:blank', async () => {
  const closed = [];
  const controls = [];
  const failures = [];
  const { api } = tabsApi([tab('main-browser-ego-home'), tab('main-browser-ego-abc')]);
  const fullApi = {
    ...api,
    remoteBrowserCloseTab: async (id) => closed.push(id),
    remoteBrowserControl: async (sessionId, control) => {
      controls.push([sessionId, control]);
      if (control.type === 'navigate') throw new Error('This address is not allowed.');
      return {};
    },
  };
  const hook = await renderHook(() =>
    useRemoteBrowserTabs({
      api: fullApi,
      active: true,
      sessionId: 'main-browser-ego-home',
      streamId: 'main-browser-ego-home',
      setStreamId() {},
      setActionFailure: (msg) => failures.push(msg),
    })
  );
  await waitFor(() => hook.result.current.tabs.length === 2);
  await act(async () => hook.result.current.closeTab('main-browser-ego-home'));
  assert.deepEqual(closed, []);
  assert.deepEqual(
    hook.result.current.tabs.map((entry) => entry.id),
    ['main-browser-ego-home', 'main-browser-ego-abc']
  );

  await act(async () => hook.result.current.openTab('https://blocked.test/'));
  assert.deepEqual(controls, [['main-browser-ego-home', { type: 'navigate', url: 'https://blocked.test/' }]]);
  assert.match(failures.at(-1), /not allowed/);
  await hook.unmount();
});
