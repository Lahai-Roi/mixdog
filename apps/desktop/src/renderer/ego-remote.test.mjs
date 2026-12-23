import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const { egoEntryTab, egoRemoteAdvertised, egoStartPage, egoUrlAllowed, isEgoRemoteTabId, remoteTabsForPage } =
  await import('../shared/ego-remote.ts');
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

test('a refresh the host does not answer keeps the listed tabs and is told to whoever asks, late joiners too', async () => {
  let answer = async () => MIXED;
  const api = { remoteBrowserTabs: () => answer(), onRemoteBrowserTabs: () => () => {} };
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  const lists = [];
  let told = 0;
  const offPane = watchRemoteBrowserTabs(api, (list) => lists.push(list));
  await settle();
  answer = async () => {
    throw new Error('refused');
  };
  window.dispatchEvent(new window.Event('mixdog:remote-connection-ready'));
  await settle();
  assert.deepEqual(lists, [MIXED], 'an open strip keeps its tabs');
  const offLate = watchRemoteBrowserTabs(
    api,
    () => {},
    () => {
      told += 1;
    }
  );
  assert.equal(told, 1);
  offLate();
  offPane();
});

test('the Ego Lite sheet brings the browser pane styles itself: no Browser Use panel need have been open', async () => {
  const own = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.match(own('./EgoRemoteHost.tsx'), /import\('\.\/RemoteBrowserPane'\)/u);
  assert.ok(own('./RemoteBrowserPane.tsx').includes("import './desktop/32-browser-pane.css';"));
  assert.ok(own('./BrowserPagePrompts.tsx').includes("import './desktop/browser-isolated-view.css';"));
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

test('an Ego tab that left the list gives way to one that is listed', async () => {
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
  await waitFor(() => streams.length > 0);
  assert.deepEqual([...new Set(streams)], ['main-browser-ego-live']);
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

const HOME = 'main-browser-ego-home';
const agentTab = (id, owner, front) => ({ ...tab(id), owner, ...(front ? { front: true } : {}) });

test('an Ego pane opens on the tab the last listed agent has in front, else the last own tab, never on the lobby', () => {
  const home = tab(HOME);
  assert.equal(egoEntryTab([home]), undefined);
  assert.equal(egoEntryTab([home, tab('own-1'), tab('own-2')]).id, 'own-2');
  const agents = [agentTab('a1', 'first', true), agentTab('b1', 'second', true), agentTab('b2', 'second', false)];
  assert.equal(egoEntryTab([home, tab('own-1'), ...agents]).id, 'b1');
  assert.equal(egoEntryTab([home, agentTab('c1', 'third', false)]).id, 'c1');
  assert.equal(egoEntryTab([{ ...home, loading: true }, ...agents]), undefined, 'the list may be an old one');
  assert.equal(egoStartPage('chrome://newtab/'), true);
  assert.equal(egoStartPage('chrome://new-tab-page/'), true);
  assert.equal(egoStartPage('chrome://newtabs/'), false);
  assert.equal(egoStartPage('https://newtab/'), false);
});

/** The Ego pane's tab hook with its own page state, over a host list the test pushes. */
async function egoPane(list, calls = {}) {
  const { api, state } = tabsApi(list);
  const view = { typing: false, rerender() {} };
  const hook = await renderHook(() => {
    const [streamId, setStreamId] = React.useState(HOME);
    const [, rerender] = React.useState(0);
    view.rerender = () => rerender((count) => count + 1);
    const hostApi = React.useMemo(() => ({ ...api, ...calls }), []);
    const tabs = useRemoteBrowserTabs({
      api: hostApi,
      active: true,
      sessionId: HOME,
      streamId,
      setStreamId,
      setActionFailure() {},
      typing: view.typing,
    });
    return { ...tabs, streamId };
  });
  const push = (next) =>
    act(async () => {
      for (const listener of state.listeners) listener(next);
    });
  const setTyping = (typing) =>
    act(async () => {
      view.typing = typing;
      view.rerender();
    });
  const strip = () => hook.result.current.stripTabs.map((entry) => entry.id);
  return { hook, push, setTyping, strip, shown: () => hook.result.current.streamId };
}

test('the lobby is never a tab: the strip is empty until there is a tab, and that tab is shown at once', async () => {
  const pane = await egoPane([tab(HOME)]);
  assert.deepEqual(pane.strip(), []);
  assert.equal(pane.shown(), HOME);
  await pane.push([tab(HOME), agentTab('main-browser-ego-a', 'copyedit', true)]);
  assert.deepEqual(pane.strip(), ['main-browser-ego-a']);
  assert.equal(pane.shown(), 'main-browser-ego-a');
  // The agent opens another tab: the one being watched stays.
  await pane.push([
    tab(HOME),
    agentTab('main-browser-ego-a', 'copyedit', false),
    agentTab('main-browser-ego-b', 'copyedit', true),
  ]);
  assert.equal(pane.shown(), 'main-browser-ego-a');
  // Its work is over: the lobby's message, and still no tab for it.
  await pane.push([tab(HOME)]);
  assert.deepEqual(pane.strip(), []);
  assert.equal(pane.shown(), HOME);
  await pane.hook.unmount();
});

test('an address being typed on the lobby is not taken away by an agent’s tab that turns up', async () => {
  const pane = await egoPane([tab(HOME)]);
  await pane.setTyping(true);
  await pane.push([tab(HOME), agentTab('main-browser-ego-a', 'copyedit', true)]);
  assert.equal(pane.shown(), HOME);
  await pane.setTyping(false);
  assert.equal(pane.shown(), 'main-browser-ego-a');
  await pane.hook.unmount();
});

test('an address submitted on the lobby shows its own tab, not an agent’s listed meanwhile', async () => {
  let answer = () => {};
  const pane = await egoPane([tab(HOME)], {
    remoteBrowserControl: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  });
  await act(async () => void pane.hook.result.current.navigateLobby('https://own.test/'));
  await pane.push([tab(HOME), agentTab('main-browser-ego-a', 'copyedit', true)]);
  assert.equal(pane.shown(), HOME);
  await act(async () => answer({ tabId: 'main-browser-ego-own' }));
  assert.equal(pane.shown(), 'main-browser-ego-own');
  // The tab watched while the next address is on its way closes: nothing else is shown in between.
  await act(async () => void pane.hook.result.current.openTab('https://next.test/'));
  await pane.push([tab(HOME), agentTab('main-browser-ego-a', 'copyedit', true)]);
  assert.equal(pane.shown(), 'main-browser-ego-own');
  await act(async () => answer({ tabId: 'main-browser-ego-next' }));
  assert.equal(pane.shown(), 'main-browser-ego-next');
  await pane.hook.unmount();
});

test('a reopened pane waits for the refreshed list before it picks a tab', async () => {
  const own = tab('main-browser-ego-own');
  const pane = await egoPane([{ ...tab(HOME), loading: true }, own]);
  assert.equal(pane.shown(), HOME);
  await pane.push([tab(HOME), own, agentTab('main-browser-ego-a', 'copyedit', true)]);
  assert.equal(pane.shown(), 'main-browser-ego-a');
  // Its work ends while an address is being typed: the tab still open is shown, not the lobby.
  await pane.setTyping(true);
  await pane.push([tab(HOME), own]);
  assert.equal(pane.shown(), 'main-browser-ego-own');
  await pane.hook.unmount();
});

test('a tab that could not be closed is listed again', async () => {
  const pane = await egoPane([tab(HOME), tab('main-browser-ego-own')], {
    remoteBrowserCloseTab: async () => {
      throw new Error('No such luck.');
    },
  });
  await waitFor(() => pane.shown() === 'main-browser-ego-own');
  await act(async () => pane.hook.result.current.closeTab('main-browser-ego-own'));
  assert.deepEqual(pane.strip(), ['main-browser-ego-own']);
  await pane.hook.unmount();
});

test('closing the only tab leaves it closed while the host still lists it', async () => {
  let closed = () => {};
  const pane = await egoPane([tab(HOME), tab('main-browser-ego-own')], {
    remoteBrowserCloseTab: () =>
      new Promise((resolve) => {
        closed = resolve;
      }),
  });
  await waitFor(() => pane.shown() === 'main-browser-ego-own');
  await act(async () => void pane.hook.result.current.closeTab('main-browser-ego-own'));
  await pane.push([tab(HOME), tab('main-browser-ego-own')]);
  assert.deepEqual(pane.strip(), []);
  assert.equal(pane.shown(), HOME);
  await act(async () => closed());
  // Sent before the close, received after its answer.
  await pane.push([tab(HOME), tab('main-browser-ego-own')]);
  assert.deepEqual(pane.strip(), []);
  assert.equal(pane.shown(), HOME);
  await pane.hook.unmount();
});
