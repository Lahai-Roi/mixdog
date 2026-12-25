import assert from 'node:assert/strict';
import test from 'node:test';
import React, { useLayoutEffect, useState } from 'react';
import { bootedGate, brandFade, harness, pushedSections, stubFades } from './initial-surfaces-fixtures.mjs';

test('the boot brand fade leaves the gate once it finishes, so a later watermark starts at its final opacity', async (t) => {
  const { view, boot } = await bootedGate(t);
  const finished = Promise.withResolvers();
  stubFades(t, () => [brandFade(document.querySelector('.welcome-logo'), finished.promise)]);
  const gate = await boot(React.createElement('div', { className: 'welcome-logo' }));
  // The fade is still running: the attribute that drives it stays.
  assert.equal(gate.dataset.brandHandoff, 'desktop', 'the first boot fade still plays');
  await view.settle(() => finished.resolve());
  assert.equal(gate.dataset.brandHandoff, undefined);
});

test('an interrupted or removed boot fade (animationcancel) also settles the gate', async (t) => {
  const { view, boot } = await bootedGate(t);
  const finished = Promise.withResolvers();
  stubFades(t, () => [brandFade(document.querySelector('.welcome-logo'), finished.promise)]);
  const gate = await boot(React.createElement('div', { className: 'welcome-logo' }));
  assert.equal(gate.dataset.brandHandoff, 'desktop');
  await view.settle(() => finished.reject(new DOMException('cancelled', 'AbortError')));
  assert.equal(gate.dataset.brandHandoff, undefined);
});

test('a cold slot keeps its box at once and shows its shapes only after a short beat', async () => {
  const { JSDOM } = await import('jsdom');
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('./initial-surface.css', import.meta.url), 'utf8');
  const dom = new JSDOM(`<!doctype html><html><head><style>${css}</style></head><body>
    <div class="initial-surface initial-surface--list" id="slot"><span class="initial-surface-shapes" id="shapes"></span></div>
  </body></html>`);
  const style = (id) => dom.window.getComputedStyle(dom.window.document.getElementById(id));
  assert.equal(style('slot').minHeight, '112px', 'the reserved box is not delayed');
  assert.notEqual(style('slot').opacity, '0');
  assert.equal(style('shapes').opacity, '0');
  assert.match(style('shapes').animation || style('shapes').animationDelay, /200ms/);
  dom.window.close();
});

test('the boot-only hide rule keys on a class the gate drops at the hand-off', async (t) => {
  const { JSDOM } = await import('jsdom');
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('./desktop/19-studio.css', import.meta.url), 'utf8');
  const markup = (className) =>
    // A descendant that sets its own visibility (the reason for the `*`).
    new JSDOM(`<!doctype html><html><head><style>p span { visibility: visible }</style><style>${css}</style></head><body>
      <div class="${className}" data-ready="false"><div class="desktop-boot-gate-content"><p><span id="leaf">x</span></p></div></div>
    </body></html>`);
  const booting = markup('desktop-boot-gate is-booting');
  assert.equal(
    booting.window.getComputedStyle(booting.window.document.getElementById('leaf')).visibility,
    'hidden',
    'every descendant stays hidden under the cover'
  );
  booting.window.close();
  // Without the boot class the rule never applies, whatever data-ready says.
  const settled = markup('desktop-boot-gate');
  assert.equal(settled.window.getComputedStyle(settled.window.document.getElementById('leaf')).visibility, 'visible');
  settled.window.close();

  const view = harness(t);
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  await view.render(React.createElement(DesktopBootGate, { ready: false }, React.createElement('div')));
  assert.equal(view.host.querySelector('.desktop-boot-gate').classList.contains('is-booting'), true);
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement('div')));
  await view.advance(120);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'true');
  assert.equal(gate.classList.contains('is-booting'), false);
});

test('a hidden logo or no logo plays no fade, so nothing is left to wait for', async (t) => {
  const { boot } = await bootedGate(t);
  stubFades(t, () => []); // display:none / reduced motion / no watermark: no running animation
  const gate = await boot(React.createElement('div', { className: 'welcome-logo' }));
  assert.equal(gate.dataset.brandHandoff, undefined);
});

test('only the watermark fade holds the gate: other animations and other targets are ignored', async (t) => {
  const { boot } = await bootedGate(t);
  const never = new Promise(() => {});
  stubFades(t, () => [
    brandFade(document.querySelector('.welcome-logo'), never, 'some-other-animation'),
    brandFade(document.querySelector('.not-the-logo'), never),
  ]);
  const gate = await boot(
    React.createElement(
      React.Fragment,
      null,
      React.createElement('div', { className: 'welcome-logo' }),
      React.createElement('div', { className: 'not-the-logo' })
    )
  );
  // Neither pending animation qualifies, so neither holds the attribute.
  assert.equal(gate.dataset.brandHandoff, undefined);
});

test('native boot keeps the mounted content inert until its ready frame, with bounded recovery', async (t) => {
  const view = harness(t);
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  _resetBootMetricsForTest();
  // biome-ignore lint/a11y/useButtonType: DOM fixture element, never submitted.
  const content = React.createElement('button', null, 'Restored task');
  await view.render(React.createElement(DesktopBootGate, { ready: false }, content));
  const original = view.host.querySelector('button');
  assert.ok(original.closest('[inert]'), 'a browser must not expose the unfinished task');
  await view.render(React.createElement(DesktopBootGate, { ready: true }, content));
  await view.advance(120);
  assert.equal(view.host.querySelector('button'), original, 'reveal does not remount the task');
  assert.equal(original.closest('[inert]'), null);
  await view.render(null);
  _resetBootMetricsForTest();
  await view.render(React.createElement(DesktopBootGate, { ready: false }, content));
  await view.advance(1_200);
  await view.advance(4_000);
  await view.advance(120);
  assert.equal(
    view.host.querySelector('button').closest('[inert]'),
    null,
    'a failed optional read must not leave an endless splash'
  );
});

test('remote boot cannot bypass connection or hydration and renders no connection card', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  _resetBootMetricsForTest();
  // biome-ignore lint/a11y/useButtonType: DOM fixture element, never submitted.
  const content = React.createElement('button', { id: 'task' }, 'Restored task');
  // Even disabling the native cover cannot bypass the remote connection gate.
  await view.render(React.createElement(DesktopBootGate, { ready: true, enabled: false }, content));
  const original = view.host.querySelector('#task');
  assert.ok(original.closest('[inert]'), 'missing approval is not a ready connection');
  await view.settle(() => setRemoteConnectionState('connecting'));
  await view.advance(1_200);
  await view.advance(30_000);
  assert.ok(original.closest('[inert]'), 'elapsed time cannot reveal an offline workspace');
  assert.equal(view.host.querySelector('.desktop-boot-cover .composer-connection-line'), null);
  assert.equal(view.host.querySelector('.desktop-boot-cover .remote-boot-line'), null);
  await view.settle(() => setRemoteConnectionState('syncing'));
  await view.advance(30_000);
  assert.ok(original.closest('[inert]'), 'an open socket is not completed synchronization');
  await view.render(React.createElement(DesktopBootGate, { ready: false }, content));
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.advance(30_000);
  assert.ok(original.closest('[inert]'), 'connection alone cannot replace initial data');
  await view.render(React.createElement(DesktopBootGate, { ready: true }, content));
  // Losing the connection during the fade must cancel the pending handoff.
  await view.settle(() => setRemoteConnectionState('reconnecting'));
  await view.advance(120);
  assert.ok(original.closest('[inert]'));
  assert.notEqual(view.host.querySelector('.desktop-boot-cover').dataset.leaving, 'true');
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.advance(120);
  assert.equal(view.host.querySelector('#task'), original);
  assert.equal(original.closest('[inert]'), null);
  assert.equal(view.host.querySelector('.desktop-boot-cover'), null);
});

test('failed remote snapshot stays unhydrated and recovers on connection without remounting', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { useDesktopState } = await import('./app-desktop-state.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  let calls = 0;
  const recovered = Promise.withResolvers();
  window.mixdogDesktop.getSnapshot = () => {
    calls++;
    return calls === 1 ? Promise.reject(new Error('Host offline')) : recovered.promise;
  };
  window.mixdogDesktop.subscribeState = () => () => {};
  function Probe() {
    const { hydrated, error } = useDesktopState();
    return React.createElement('output', { 'data-hydrated': String(hydrated) }, error);
  }
  await view.settle(() => setRemoteConnectionState('connecting'));
  await view.render(React.createElement(Probe));
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'false');
  assert.equal(view.host.textContent, 'Host offline');
  await view.settle(() => setRemoteConnectionState('connected'));
  assert.equal(calls, 2);
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'false');
  await view.settle(() => recovered.resolve({ sessionId: '' }));
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
  assert.equal(view.host.textContent, '');
  await view.settle(() => setRemoteConnectionState('reconnecting'));
  await view.settle(() => setRemoteConnectionState('connected'));
  assert.equal(calls, 2, 'a repaired initial read does not need another recovery read');
});

test('a snapshot read cut off by a dropped connection is read again once connected', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { useDesktopState } = await import('./app-desktop-state.ts');
  const { remoteConnectionInterruptedError, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  let calls = 0;
  window.mixdogDesktop.getSnapshot = () => {
    calls++;
    return calls === 1 ? Promise.reject(remoteConnectionInterruptedError()) : Promise.resolve({ sessionId: '' });
  };
  window.mixdogDesktop.subscribeState = () => () => {};
  function Probe() {
    const { hydrated } = useDesktopState();
    return React.createElement('output', { 'data-hydrated': String(hydrated) });
  }
  await view.settle(() => setRemoteConnectionState('connecting'));
  await view.render(React.createElement(Probe));
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'false');
  await view.settle(() => setRemoteConnectionState('connected'));
  assert.equal(calls, 2);
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
});

test('start screen preference opens a projectless new conversation over both startup restore paths, otherwise the restored one', async (t) => {
  const view = harness(t);
  const { useAppStartupRestore } = await import('./use-app-startup-restore.ts');
  const restoredSession = { kind: 'session', id: 's-restored' };
  async function launch({ startFresh, restoredFromStorage }) {
    window.localStorage.setItem('test-session', 's-last');
    window.localStorage.setItem('test-project', '/work/a');
    const calls = [];
    const props = {
      restoredFromStorage,
      startupFocusedPaneSelection: restoredFromStorage ? restoredSession : null,
      startupNavigationSelection: restoredFromStorage ? restoredSession : null,
      startFresh,
      startProjectlessTask: () => calls.push('projectless'),
      projectCatalogReady: true,
      snapshot: {},
      snapshotReady: true,
      sessions: [{ id: 's-last' }],
      selectionRef: { current: { kind: 'new' } },
      viewedSessionRef: { current: '' },
      unreadViewedSessionRef: { current: '' },
      setSelection: (selection) => calls.push(`select:${selection.id}`),
      setStartupSettled() {},
      activateSelection: (selection) => calls.push(`activate:${selection.kind}`),
      openSessionRef: { current: async (id) => calls.push(`resume:${id}`) },
      lastNewTaskPrefs: { current: null },
      effectiveDraftProjectPath: (path) => path,
      preferredDraftProjectPath: '',
      setNewTaskDeferred() {},
      resetNewTaskDraft: (path) => calls.push(`draft:${path}`),
      lastSessionStorageKey: 'test-session',
      lastProjectStorageKey: 'test-project',
    };
    function Probe() {
      useAppStartupRestore(props);
      return null;
    }
    await view.render(React.createElement(Probe));
    return calls;
  }
  assert.deepEqual(await launch({ startFresh: true, restoredFromStorage: true }), ['projectless']);
  assert.deepEqual(await launch({ startFresh: true, restoredFromStorage: false }), ['projectless']);
  assert.deepEqual(await launch({ startFresh: false, restoredFromStorage: true }), ['select:s-restored']);
  assert.deepEqual(await launch({ startFresh: false, restoredFromStorage: false }), ['resume:s-last']);
});

test('start screen preference defaults to a projectless draft on desktop and to the last conversation elsewhere', async (t) => {
  harness(t);
  const { setStartupView } = await import('./startup-view-preference.ts');
  window.sessionStorage.clear();
  window.localStorage.removeItem('mixdog.desktop.startup-view.v1');
  const { startsOnProjectlessDraft: phoneLaunch } = await import('./startup-view-preference.ts?phone');
  assert.equal(phoneLaunch(), false, 'the phone and web clients keep reopening their last conversation');
  const previousDesktop = window.mixdogDesktop;
  window.mixdogDesktop = { ...previousDesktop, bootContext: { bootId: 'boot-test' } };
  try {
    window.sessionStorage.clear();
    const { startsOnProjectlessDraft: firstLaunch } = await import('./startup-view-preference.ts?default');
    assert.equal(firstLaunch(), true, 'the default start screen opens a projectless new conversation');
    window.sessionStorage.clear();
    assert.ok(setStartupView('last'));
    const { startsOnProjectlessDraft: relaunch } = await import('./startup-view-preference.ts?launch');
    assert.equal(relaunch(), false, 'a launch set to the last working position resumes it');
  } finally {
    window.mixdogDesktop = previousDesktop;
  }
});

test('startup restore waits for the first session listing before dropping the stored session (phone has no catalog cache)', async (t) => {
  const view = harness(t);
  const { useAppStartupRestore } = await import('./use-app-startup-restore.ts');
  window.localStorage.setItem('test-session', 's-last');
  window.localStorage.removeItem('test-project');
  const calls = [];
  const base = {
    restoredFromStorage: false,
    startupFocusedPaneSelection: null,
    startupNavigationSelection: null,
    projectCatalogReady: true,
    snapshot: {},
    snapshotReady: true,
    selectionRef: { current: { kind: 'new' } },
    viewedSessionRef: { current: '' },
    unreadViewedSessionRef: { current: '' },
    setSelection() {},
    setStartupSettled() {},
    activateSelection: (selection) => calls.push(`activate:${selection.kind}`),
    openSessionRef: { current: async (id) => calls.push(`resume:${id}`) },
    lastNewTaskPrefs: { current: null },
    effectiveDraftProjectPath: (path) => path,
    preferredDraftProjectPath: '',
    setNewTaskDeferred() {},
    resetNewTaskDraft() {},
    lastSessionStorageKey: 'test-session',
    lastProjectStorageKey: 'test-project',
  };
  function Probe({ sessions, sessionCatalogReady }) {
    useAppStartupRestore({ ...base, sessions, sessionCatalogReady });
    return null;
  }
  await view.render(React.createElement(Probe, { sessions: [], sessionCatalogReady: false }));
  assert.deepEqual(calls, [], 'no blank task while the relay has not listed sessions');
  assert.equal(window.localStorage.getItem('test-session'), 's-last', 'the stored session survives the wait');
  await view.render(React.createElement(Probe, { sessions: [{ id: 's-last' }], sessionCatalogReady: true }));
  assert.deepEqual(calls, ['resume:s-last']);
});

async function startWithList(t, listSessions, tapped = '') {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { useAppStartupRestore } = await import('./use-app-startup-restore.ts');
  const { useAppSessionActivity, useSessionListState } = await import('./app-root/use-app-session-activity.ts');
  const { useSessionCatalog } = await import('./app-session-catalog.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  window.localStorage.clear();
  window.localStorage.setItem('test-session', 's-last');
  let reads = 0;
  window.mixdogDesktop.listSessions = () => {
    reads += 1;
    return listSessions(reads);
  };
  let push;
  window.mixdogDesktop.subscribeSessions = (listener) => {
    push = listener;
    return () => {};
  };
  if (tapped) window.history.replaceState(null, '', `/?session=${tapped}`);
  const { useAppFrameEntryIntake } = await import('./app-root/app-frame-entry-intake.ts');
  const calls = [];
  const base = {
    restoredFromStorage: false,
    projectCatalogReady: true,
    snapshot: {},
    snapshotReady: true,
    selectionRef: { current: { kind: 'new' } },
    viewedSessionRef: { current: '' },
    unreadViewedSessionRef: { current: '' },
    setSelection() {},
    activateSelection: (selection) => calls.push(`activate:${selection.kind}`),
    openSessionRef: { current: async (id) => calls.push(`resume:${id}`) },
    lastNewTaskPrefs: { current: null },
    effectiveDraftProjectPath: (path) => path,
    preferredDraftProjectPath: '',
    setNewTaskDeferred() {},
    resetNewTaskDraft() {},
    lastSessionStorageKey: 'test-session',
    lastProjectStorageKey: 'test-project',
    activatePaneSurfaceRef: { current() {} },
    navigationEpoch: { current: 0 },
    paneWorkspace: { layout: { type: 'leaf', id: 'leaf', tabs: [], activeKey: '' }, activateTab() {} },
  };
  const noop = () => {};
  function Probe() {
    const { sessionCatalogReady, setSessionCatalogReady, sessionListFailed, setSessionListFailed, onListed } =
      useSessionListState();
    const { sessions, refreshSessions } = useSessionCatalog(noop, undefined, undefined, onListed);
    const [startupSettled, setStartupSettled] = useState(false);
    // The app's order: the entry points first, then the list read and the restore.
    useAppFrameEntryIntake({
      startupSettled,
      sessionCatalogReady,
      sessionListFailed,
      sessions,
      refreshSessions,
      openSessionRef: base.openSessionRef,
      activatePaneSurfaceRef: base.activatePaneSurfaceRef,
      navigationEpoch: base.navigationEpoch,
      setRequestedSessionId: noop,
      paneWorkspace: base.paneWorkspace,
    });
    useAppSessionActivity({
      sessions,
      setTabs: noop,
      refreshSessions,
      setSessionCatalogReady,
      setSessionListFailed,
      closePaneTab: noop,
    });
    useAppStartupRestore({
      ...base,
      sessions,
      sessionCatalogReady,
      sessionListFailed,
      setStartupSettled: (settled) => {
        calls.push(`settled:${settled}`);
        setStartupSettled(settled);
      },
    });
    return React.createElement('output', null, String(sessionCatalogReady));
  }
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.render(React.createElement(Probe));
  return {
    view,
    calls,
    push: (rows) => push(rows),
    reads: () => reads,
    setRemoteConnectionState,
    ready: () => view.host.textContent,
    stored: () => window.localStorage.getItem('test-session'),
  };
}

test('a session list cut off by a lost connection opens nothing and is read again once connected', async (t) => {
  const { remoteConnectionInterruptedError, setRemoteConnectionState, REMOTE_CONNECTION_READY_EVENT } = await import(
    './remote-connection-state.ts'
  );
  const start = await startWithList(t, (read) => {
    if (read > 1) return Promise.resolve([{ id: 's-last' }]);
    setRemoteConnectionState('reconnecting');
    return Promise.reject(remoteConnectionInterruptedError());
  });
  assert.deepEqual(start.calls, [], 'no New Task on a list that was never read');
  assert.equal(start.stored(), 's-last');
  await start.view.settle(() => {
    setRemoteConnectionState('connected');
    window.dispatchEvent(new window.Event(REMOTE_CONNECTION_READY_EVENT));
  });
  assert.deepEqual(start.calls, ['resume:s-last', 'settled:true']);
  assert.equal(start.ready(), 'true');
});

test('a session list cut off by a lost link is read again on a resumed session, which sends no ready event', async (t) => {
  const { remoteConnectionInterruptedError, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const start = await startWithList(t, (read) => {
    if (read > 1) return Promise.resolve([{ id: 's-last' }]);
    setRemoteConnectionState('connecting');
    return Promise.reject(remoteConnectionInterruptedError());
  });
  await start.view.settle(() => setRemoteConnectionState('connected'));
  assert.deepEqual([start.reads(), start.calls], [2, ['resume:s-last', 'settled:true']]);
});

test('a later whole list makes a failed first one good: a link to a deleted conversation says it is gone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { remoteCallTimeoutError } = await import('./remote-call-deadline.ts');
  const { OPEN_SESSION_LINK_EVENT } = await import('./session-link-events.ts');
  const { DESKTOP_TOAST_EVENT } = await import('./desktop-toasts.tsx');
  const start = await startWithList(t, (read) =>
    read === 1 ? Promise.reject(remoteCallTimeoutError()) : Promise.resolve([{ id: 's-last' }])
  );
  const toasts = [];
  window.addEventListener(DESKTOP_TOAST_EVENT, (event) => toasts.push(event.detail.text));
  await start.view.settle(() => window.dispatchEvent(new window.Event('mixdog:sessions-refresh')));
  assert.equal(start.ready(), 'true', 'the list is whole, whoever read it');
  await start.view.settle(() =>
    window.dispatchEvent(new window.CustomEvent(OPEN_SESSION_LINK_EVENT, { detail: { sessionId: 'deleted' } }))
  );
  assert.deepEqual(start.calls, ['resume:s-last', 'settled:true']);
  assert.deepEqual(toasts, ['Session not found on this PC.']);
});

test('a whole list that came during or before a read makes that read\'s failure no failure', async (t) => {
  const { remoteCallTimeoutError } = await import('./remote-call-deadline.ts');
  const { OPEN_SESSION_LINK_EVENT } = await import('./session-link-events.ts');
  const { DESKTOP_TOAST_EVENT } = await import('./desktop-toasts.tsx');
  for (const when of ['during', 'before']) {
    await t.test(when, async (sub) => {
      sub.mock.timers.enable({ apis: ['setTimeout'] });
      const pending = [];
      const start = await startWithList(sub, () => new Promise((_, reject) => pending.push(reject)));
      const fail = (index) => start.view.settle(() => pending[index](remoteCallTimeoutError()));
      const list = () => start.view.settle(() => start.push([{ id: 's-last' }]));
      const toasts = [];
      window.addEventListener(DESKTOP_TOAST_EVENT, (event) => toasts.push(event.detail.text));
      if (when === 'before') {
        await fail(0);
        await list();
        await start.view.settle(() => sub.mock.timers.tick(1_000));
        await fail(1);
      } else {
        await list();
        await fail(0);
      }
      assert.equal(start.ready(), 'true');
      const reads = pending.length;
      await start.view.settle(() =>
        window.dispatchEvent(new window.CustomEvent(OPEN_SESSION_LINK_EVENT, { detail: { sessionId: 'deleted' } }))
      );
      assert.equal(pending.length, reads + 1, 'the list is read once more for it');
      await list();
      await fail(reads);
      assert.deepEqual(start.calls, ['resume:s-last', 'settled:true']);
      assert.deepEqual(toasts, ['Session not found on this PC.']);
    });
  }
});

test('a start whose session list keeps timing out opens the stored conversation unlisted and keeps reading the list', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { remoteCallTimeoutError } = await import('./remote-call-deadline.ts');
  const start = await startWithList(t, (read) =>
    read < 3 ? Promise.reject(remoteCallTimeoutError()) : Promise.resolve([{ id: 's-last' }])
  );
  assert.deepEqual(start.calls, ['resume:s-last', 'settled:true'], 'the start ends on the stored conversation');
  assert.equal(start.stored(), 's-last');
  assert.equal(start.ready(), 'false', 'no list yet');
  await start.view.settle(() => t.mock.timers.tick(1_000));
  await start.view.settle(() => t.mock.timers.tick(2_000));
  assert.equal(start.reads(), 3);
  assert.equal(start.ready(), 'true');
  assert.deepEqual(start.calls, ['resume:s-last', 'settled:true'], 'the late list moves nothing');
});

test('a session list the host refuses neither forgets the stored conversation nor opens New Task; a whole list without it does', async (t) => {
  await t.test('refused', async (sub) => {
    const start = await startWithList(sub, () => Promise.reject(new Error('catalog unavailable')));
    assert.deepEqual(start.calls, ['resume:s-last', 'settled:true']);
    assert.equal(start.stored(), 's-last');
  });
  await t.test('whole list', async (sub) => {
    const start = await startWithList(sub, () => Promise.resolve([{ id: 's-other' }]));
    assert.deepEqual(start.calls, ['activate:new', 'settled:true']);
    assert.equal(start.stored(), null);
  });
});

test('a tapped notification that launched the app ends on its conversation, whatever the list does', async (t) => {
  const { remoteCallTimeoutError } = await import('./remote-call-deadline.ts');
  for (const [name, list] of [
    ['the list keeps timing out', () => Promise.reject(remoteCallTimeoutError())],
    ['the list is whole', () => Promise.resolve([{ id: 's-last' }, { id: 's-tapped' }])],
  ]) {
    await t.test(name, async (sub) => {
      sub.mock.timers.enable({ apis: ['setTimeout'] });
      const start = await startWithList(sub, list, 's-tapped');
      for (let i = 0; i < 50 && start.calls.at(-1) !== 'resume:s-tapped'; i += 1)
        await start.view.settle(() => {});
      assert.deepEqual(start.calls, ['resume:s-last', 'settled:true', 'resume:s-tapped']);
    });
  }
});

test('a phone start without a cached catalog waits for the model list only for the bounded connected time', async (t) => {
  const view = harness(t, { globalTimers: true });
  window.mixdogRemoteServer = 'https://mixdog.test';
  window.localStorage.clear();
  document.documentElement.dataset.mixdogMobileTabs = '';
  window.mixdogDesktop.listProviderModels = () => new Promise(() => {});
  window.mixdogDesktop.invokeCapability = async () => ({ value: { api: [] }, snapshot: null });
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  const { ModelSelector } = await import('./model-controls.tsx');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  t.after(() => {
    invalidateSharedModelCatalogRequest();
    _resetBootMetricsForTest();
  });
  await view.settle(() => setRemoteConnectionState('connecting'));
  const composer = React.createElement(ModelSelector, {
    provider: 'openai',
    model: 'gpt-unlisted',
    effort: '',
    fast: false,
    fastCapable: false,
    modelDisabled: false,
    tuningDisabled: false,
    invokeResult: (work) => work(),
    applySnapshot() {},
    onOpenSettings() {},
  });
  await view.render(React.createElement(DesktopBootGate, { ready: true }, composer));
  await view.advance(10_000);
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.advance(3_900);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'time without a connection does not count');
  await view.advance(100);
  await view.advance(32);
  await view.advance(120);
  assert.equal(gate.dataset.ready, 'true', 'the control goes on loading in the open app');
});

test('remote start unmounting WorkflowSelect before app/snapshot settles releases workflow-controls and opens the cover', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  window.localStorage.clear();
  const sections = pushedSections();
  Object.defineProperty(window.mixdogDesktop, 'sections', { value: sections.source, configurable: true });
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { resetSidebarReferenceCache } = await import('./sidebar-reference-cache.ts');
  const { invalidateWorkflowOptions } = await import('./workflow-options-cache.ts');
  const { WorkflowSelect } = await import('./model-controls.tsx');
  _resetBootMetricsForTest();
  resetSidebarReferenceCache();
  invalidateWorkflowOptions();
  t.after(() => {
    resetSidebarReferenceCache();
    invalidateWorkflowOptions();
    _resetBootMetricsForTest();
  });
  await view.settle(() => setRemoteConnectionState('connected'));
  const props = { disabled: false, invokeResult: (work) => work(), applySnapshot() {} };
  await view.render(
    React.createElement(
      DesktopBootGate,
      { ready: false },
      React.createElement('div', { id: 'composer' }, React.createElement(WorkflowSelect, props))
    )
  );
  await view.render(
    React.createElement(
      DesktopBootGate,
      { ready: true },
      React.createElement('div', { id: 'composer' }, React.createElement(WorkflowSelect, props))
    )
  );
  await view.advance(200);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'cover must stay closed while WorkflowSelect is still mounted and waiting');
  assert.equal(gate.dataset.pending, '1');
  // Restored session replaces New Task and unmounts WorkflowSelect before app/snapshot delivers workflows.
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement('div', { id: 'restored' })));
  await view.advance(120);
  assert.equal(gate.dataset.ready, 'true', 'unmounting WorkflowSelect before app/snapshot must release the cover');
  assert.equal(view.host.querySelector('.desktop-boot-cover'), null);
});

test('workflow-controls settles on an empty app/snapshot replace without discarding the cold read', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  window.localStorage.clear();
  let listener = () => {};
  const source = {
    core: async () => true,
    snapshot: async () => ({ status: 'ready', entries: [] }),
    subscribe: (next) => {
      listener = next;
      return () => {};
    },
  };
  Object.defineProperty(window.mixdogDesktop, 'sections', { value: source, configurable: true });
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { resetSidebarReferenceCache } = await import('./sidebar-reference-cache.ts');
  const { invalidateWorkflowOptions, subscribeWorkflowOptions } = await import('./workflow-options-cache.ts');
  const { WorkflowSelect } = await import('./model-controls.tsx');
  _resetBootMetricsForTest();
  resetSidebarReferenceCache();
  invalidateWorkflowOptions();
  let invalidations = 0;
  const stopWatching = subscribeWorkflowOptions(() => {
    invalidations += 1;
  });
  t.after(() => {
    stopWatching();
    resetSidebarReferenceCache();
    invalidateWorkflowOptions();
    _resetBootMetricsForTest();
  });
  await view.settle(() => setRemoteConnectionState('connected'));
  const props = { disabled: false, invokeResult: (work) => work(), applySnapshot() {} };
  // Even when prerequisites are already ready on mount, the cover must not open early over a pending surface.
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(WorkflowSelect, props)));
  await view.advance(200);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'cover must wait while workflows section has not arrived');
  // Phone app/snapshot arrives as a replace commit carrying an empty workflows list.
  await view.settle(() => {
    listener({ kind: 'replace', stage: 'begin' });
    listener({
      kind: 'replace',
      stage: 'chunk',
      entries: [{ section: 'workflows', key: null, revision: 1, value: [] }],
    });
    listener({ kind: 'replace', stage: 'commit', epoch: 'e1' });
  });
  await view.advance(32);
  await view.advance(120);
  assert.equal(invalidations, 0, 'first app/snapshot must not spuriously invalidate the cold read waiting for it');
  assert.equal(gate.dataset.ready, 'true', 'empty workflows answer must still settle workflow-controls');
  assert.equal(view.host.querySelector('.desktop-boot-cover'), null);
});

test('workflow-controls settles when a workflows section read is invalidated mid-flight and then fails', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  window.localStorage.clear();
  let listener = () => {};
  const source = {
    core: async () => true,
    snapshot: async () => ({ status: 'ready', entries: [] }),
    subscribe: (next) => {
      listener = next;
      return () => {};
    },
  };
  Object.defineProperty(window.mixdogDesktop, 'sections', { value: source, configurable: true });
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { loadSidebarReferences, resetSidebarReferenceCache } = await import('./sidebar-reference-cache.ts');
  const { invalidateWorkflowOptions } = await import('./workflow-options-cache.ts');
  const { WorkflowSelect } = await import('./model-controls.tsx');
  _resetBootMetricsForTest();
  resetSidebarReferenceCache();
  invalidateWorkflowOptions();
  t.after(() => {
    resetSidebarReferenceCache();
    invalidateWorkflowOptions();
    _resetBootMetricsForTest();
  });
  await view.settle(() => setRemoteConnectionState('connected'));
  const props = { disabled: false, invokeResult: (work) => work(), applySnapshot() {} };
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(WorkflowSelect, props)));
  await view.advance(200);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'cover waits while initial workflows read is pending');
  // Invalidate mid-flight so the first effect cancels and restarts its read against the same section store.
  await view.settle(() => invalidateWorkflowOptions());
  await view.advance(60);
  assert.equal(gate.dataset.ready, 'false', 'cover still waits after mid-flight invalidation until the read settles');
  // The section store closes before workflows ever arrives so awaitEntry rejects.
  await view.settle(() => listener({ kind: 'status', status: 'closed' }));
  await view.advance(32);
  await view.advance(120);
  const outcome = await loadSidebarReferences(window.mixdogDesktop, ['workflows']);
  assert.match(outcome.error, /closed/i, 'the workflows section read genuinely failed');
  assert.equal(gate.dataset.ready, 'true', 'a failed workflows read must still settle workflow-controls');
});

test('remote snapshot read retries when an interruption or timeout rejects while already connected', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { useDesktopState } = await import('./app-desktop-state.ts');
  const { remoteConnectionInterruptedError, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { remoteCallTimeoutError } = await import('./remote-call-deadline.ts');
  let calls = 0;
  window.mixdogDesktop.getSnapshot = () => {
    calls += 1;
    if (calls === 1) return Promise.reject(remoteConnectionInterruptedError());
    if (calls === 2) return Promise.reject(remoteCallTimeoutError());
    return Promise.resolve({ sessionId: 's-ok' });
  };
  window.mixdogDesktop.subscribeState = () => () => {};
  function Probe() {
    const { hydrated, error } = useDesktopState();
    return React.createElement('output', { 'data-hydrated': String(hydrated) }, error);
  }
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.render(React.createElement(Probe));
  assert.equal(calls, 3);
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
  assert.equal(view.host.textContent, '');
});

test('remote snapshot read retries when connected arrives while the initial read is still pending', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { useDesktopState } = await import('./app-desktop-state.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const firstRead = Promise.withResolvers();
  let calls = 0;
  window.mixdogDesktop.getSnapshot = () => {
    calls += 1;
    return calls === 1 ? firstRead.promise : Promise.resolve({ sessionId: 's-after' });
  };
  window.mixdogDesktop.subscribeState = () => () => {};
  function Probe() {
    const { hydrated } = useDesktopState();
    return React.createElement('output', { 'data-hydrated': String(hydrated) });
  }
  await view.settle(() => setRemoteConnectionState('connecting'));
  await view.render(React.createElement(Probe));
  assert.equal(calls, 1);
  // Connection finishes syncing while the initial getSnapshot() is still in flight.
  await view.settle(() => setRemoteConnectionState('connected'));
  assert.equal(calls, 1);
  await view.settle(() => firstRead.reject(new Error('Host offline')));
  assert.equal(calls, 2);
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
});

test('remote snapshot read failing for another reason while connected retries on connection-ready or state-gap', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { useDesktopState } = await import('./app-desktop-state.ts');
  const { REMOTE_CONNECTION_READY_EVENT, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  let calls = 0;
  window.mixdogDesktop.getSnapshot = () => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error('phone: the protocol client is not up')) : Promise.resolve({});
  };
  window.mixdogDesktop.subscribeState = () => () => {};
  function Probe() {
    const { hydrated } = useDesktopState();
    return React.createElement('output', { 'data-hydrated': String(hydrated) });
  }
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.render(React.createElement(Probe));
  assert.equal(calls, 1);
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'false');
  await view.settle(() => window.dispatchEvent(new window.Event(REMOTE_CONNECTION_READY_EVENT)));
  assert.equal(calls, 2);
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
});

test('ModelSelector key change before passive effect releases the superseded key without opening early', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  window.localStorage.clear();
  const listPending = Promise.withResolvers();
  const route = {
    provider: 'openai',
    model: 'gpt-live',
    display: 'Live',
    effortOptions: [],
    fastCapable: false,
    fastEfforts: [],
    fastPreferred: false,
    modelParameterOptions: [],
    parameterVariants: [],
    defaultModelParameters: {},
    savedModelParameters: {},
  };
  window.mixdogDesktop.listProviderModels = () => listPending.promise;
  window.mixdogDesktop.invokeCapability = async () => ({ value: { api: [] }, snapshot: null });
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  const { ModelSelector } = await import('./model-controls.tsx');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  t.after(() => {
    invalidateSharedModelCatalogRequest();
    _resetBootMetricsForTest();
  });
  await view.settle(() => setRemoteConnectionState('connected'));
  // A layout-effect state flip swaps none:none -> openai:gpt-live before passive useEffect ever runs for none:none.
  function FlippingComposer() {
    const [picked, setPicked] = useState(false);
    useLayoutEffect(() => {
      if (!picked) setPicked(true);
    }, [picked]);
    return React.createElement(ModelSelector, {
      key: picked ? 'live' : 'none',
      provider: picked ? route.provider : '',
      model: picked ? route.model : '',
      effort: '',
      fast: false,
      fastCapable: false,
      modelDisabled: false,
      tuningDisabled: false,
      invokeResult: (work) => work(),
      applySnapshot() {},
      onOpenSettings() {},
    });
  }
  await view.render(React.createElement(DesktopBootGate, { ready: false }, React.createElement(FlippingComposer)));
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(FlippingComposer)));
  await view.advance(200);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'cover must still wait for the live route catalog');
  await view.settle(() => listPending.resolve([route]));
  await view.advance(32);
  await view.advance(120);
  assert.equal(gate.dataset.ready, 'true', 'superseded none:none key must not keep the cover closed');
});

test('PaneGoalIsland unmounted synchronously in layout effect before passive effect releases goal-island', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { defaultSessionLaneStore } = await import('./session-lane-store.ts');
  const { PaneGoalIsland } = await import('./app-snapshot-views.tsx');
  _resetBootMetricsForTest();
  defaultSessionLaneStore.apply({
    sessionId: 'goal-s1',
    snapshot: { sessionId: 'goal-s1', goal: { title: 'Ship' } },
  });
  t.after(() => {
    defaultSessionLaneStore.clear();
    _resetBootMetricsForTest();
  });
  await view.settle(() => setRemoteConnectionState('connected'));
  function FlippingGoal() {
    const [shown, setShown] = useState(true);
    useLayoutEffect(() => {
      if (shown) setShown(false);
    }, [shown]);
    return shown ? React.createElement(PaneGoalIsland, { sessionId: 'goal-s1', hidden: false }) : null;
  }
  await view.render(React.createElement(DesktopBootGate, { ready: false }, React.createElement(FlippingGoal)));
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(FlippingGoal)));
  await view.advance(120);
  assert.equal(view.host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
});

test('AgentActivityPane deactivating before catalog loads releases agent-activity', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const sections = pushedSections();
  Object.defineProperty(window.mixdogDesktop, 'sections', { value: sections.source, configurable: true });
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { AgentActivityPane } = await import('./AgentActivityPane.tsx');
  _resetBootMetricsForTest();
  t.after(() => _resetBootMetricsForTest());
  await view.settle(() => setRemoteConnectionState('connected'));
  await view.render(
    React.createElement(
      DesktopBootGate,
      { ready: false },
      React.createElement(AgentActivityPane, { active: true, sessions: [], sessionsReady: false })
    )
  );
  await view.render(
    React.createElement(
      DesktopBootGate,
      { ready: true },
      React.createElement(AgentActivityPane, { active: true, sessions: [], sessionsReady: false })
    )
  );
  await view.advance(200);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'active loading AgentActivityPane holds the cover');
  await view.render(
    React.createElement(
      DesktopBootGate,
      { ready: true },
      React.createElement(AgentActivityPane, { active: false, sessions: [], sessionsReady: false })
    )
  );
  await view.advance(200);
  assert.equal(gate.dataset.ready, 'true', 'deactivating AgentActivityPane releases its boot surface');
});

test('ReadyTerminalPane unmounting before passive effect releases terminal boot surface', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { ReadyTerminalPane } = await import('./app-shell-components.tsx');
  _resetBootMetricsForTest();
  t.after(() => _resetBootMetricsForTest());
  await view.settle(() => setRemoteConnectionState('connected'));
  function TransientTerminal() {
    const [shown, setShown] = useState(true);
    useLayoutEffect(() => {
      if (shown) setShown(false);
    }, [shown]);
    return shown ? React.createElement(ReadyTerminalPane, { terminalId: 'term-transient', active: true }) : null;
  }
  await view.render(React.createElement(DesktopBootGate, { ready: false }, React.createElement(TransientTerminal)));
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(TransientTerminal)));
  await view.advance(120);
  assert.equal(view.host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
});

test('ReadyStudioPane and inactive GitDiffPane do not leave studio or diff pending on unmount or inactive mount', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { ReadyStudioPane } = await import('./app-shell-components.tsx');
  const { GitDiffPane } = await import('./GitDiffPane.tsx');
  _resetBootMetricsForTest();
  t.after(() => _resetBootMetricsForTest());
  await view.settle(() => setRemoteConnectionState('connected'));
  function TransientStudioAndHiddenDiff() {
    const [shown, setShown] = useState(true);
    useLayoutEffect(() => {
      if (shown) setShown(false);
    }, [shown]);
    return React.createElement(
      React.Fragment,
      null,
      shown ? React.createElement(ReadyStudioPane, { active: true }) : null,
      React.createElement(GitDiffPane, {
        active: false,
        selection: { kind: 'diff', cwd: '/repo', path: 'a.ts', staged: false, source: 'scm' },
      })
    );
  }
  await view.render(
    React.createElement(DesktopBootGate, { ready: false }, React.createElement(TransientStudioAndHiddenDiff))
  );
  await view.render(
    React.createElement(DesktopBootGate, { ready: true }, React.createElement(TransientStudioAndHiddenDiff))
  );
  await view.advance(120);
  assert.equal(view.host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
});

test('conversation boot surface releases a superseded session key before it paints', async (t) => {
  const { installPhonePaneDom } = await import('./test-support/phone-pane-dom.mjs');
  const pane = await installPhonePaneDom(t, { mobile: true });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => new Promise(() => {}),
    resyncSessionState: () => {},
    invokeCapability: () => new Promise(() => {}),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  _resetBootMetricsForTest();
  setRemoteConnectionState('connected');
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  await act(async () =>
    pane.root.render(
      React.createElement(DesktopBootGate, { ready: true }, React.createElement(pane.PaneConversation, pane.props('s-old')))
    )
  );
  await act(async () => Promise.resolve());
  assert.ok(
    barrier.getSnapshot().pendingKeys.some((key) => key.startsWith('conversation:')),
    'unpainted conversation holds the boot barrier'
  );
  const oldKey = barrier.getSnapshot().pendingKeys.find((key) => key.startsWith('conversation:'));
  // Switching away or unmounting before s-old ever paints must release s-old.
  await act(async () => pane.root.render(React.createElement(DesktopBootGate, { ready: true }, null)));
  assert.equal(
    barrier.getSnapshot().pendingKeys.includes(oldKey),
    false,
    'unmounting an unpainted conversation must release its boot key'
  );
});

test('a restored conversation whose read fails exposes its Retry notice instead of trapping it under the remote cover', async (t) => {
  const { installPhonePaneDom } = await import('./test-support/phone-pane-dom.mjs');
  const { waitFor } = await import('./test-support/wait-for.mjs');
  const pane = await installPhonePaneDom(t, { mobile: true });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  const pendingRead = Promise.withResolvers();
  let reads = 0;
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => {
      reads += 1;
      return reads === 1 ? pendingRead.promise : Promise.reject(new Error('transcript unavailable'));
    },
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  t.after(() => {
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 6; round += 1) {
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(performance.now());
        }
      });
    }
  };
  await act(async () =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready: true },
        React.createElement(pane.PaneConversation, { ...pane.props('s-unavailable'), reconcileOnMount: true })
      )
    )
  );
  await flushFrames();
  const gate = pane.dom.window.document.querySelector('.desktop-boot-gate');
  assert.equal(pane.dom.window.document.querySelector('.session-unavailable'), null);
  assert.equal(gate.dataset.ready, 'false', 'a read that is merely pending must still hold the cover closed');
  // The read exhausts its attempts so PaneConversation commits SessionUnavailableCover with Retry.
  await act(async () => pendingRead.reject(new Error('transcript unavailable')));
  await waitFor(() => Boolean(pane.dom.window.document.querySelector('.session-unavailable button')));
  await flushFrames();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
  const retryButton = pane.dom.window.document.querySelector('.session-unavailable button');
  assert.ok(retryButton, 'the unavailable notice rendered with Retry');
  assert.equal(gate.dataset.ready, 'true', 'the committed unavailable notice must open the boot cover');
  assert.equal(retryButton.closest('[inert]'), null, 'Retry must be interactive once the notice commits');
});

test('a stale initial getSnapshot failure after a pushed state hydrated sets no error', async (t) => {
  const view = harness(t);
  const { useDesktopState } = await import('./app-desktop-state.ts');
  const firstRead = Promise.withResolvers();
  let pushState = () => {};
  window.mixdogDesktop.getSnapshot = () => firstRead.promise;
  window.mixdogDesktop.subscribeState = (listener) => {
    pushState = listener;
    return () => {};
  };
  function Probe() {
    const { hydrated, error } = useDesktopState();
    return React.createElement('output', { 'data-hydrated': String(hydrated) }, error);
  }
  await view.render(React.createElement(Probe));
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'false');
  await view.settle(() => pushState({ sessionId: 's-pushed' }));
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
  assert.equal(view.host.textContent, '');
  await view.settle(() => firstRead.reject(new Error('stale initial read failed')));
  assert.equal(view.host.querySelector('output').dataset.hydrated, 'true');
  assert.equal(view.host.textContent, '', 'a failed first read after hydration must not leave a stale error');
});

test('DesktopBootGate does not reveal early when startup settles in the same update that mounts a portal conversation', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate, PersistentPanePortal } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest, holdBootSurface, reportBootSurfaceReady } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  _resetBootMetricsForTest();
  t.after(() => _resetBootMetricsForTest());
  await view.settle(() => setRemoteConnectionState('connected'));
  function NewTask() {
    useLayoutEffect(() => holdBootSurface('conversation', 'new-task'), []);
    React.useEffect(() => reportBootSurfaceReady('conversation', 'new-task'), []);
    return React.createElement('div', { id: 'new-task' }, 'New Task');
  }
  function RestoredSession() {
    useLayoutEffect(() => holdBootSurface('conversation', 's-restored'), []);
    return React.createElement('div', { id: 'restored-session' }, 'Restored');
  }
  let openAndSettle;
  function Shell() {
    const [state, setState] = useState({ ready: false, session: '' });
    openAndSettle = () => setState({ ready: true, session: 's-restored' });
    return React.createElement(
      DesktopBootGate,
      { ready: state.ready },
      React.createElement('div', { id: 'slot-L1' }),
      // An unattached utility portal whose slot is not mounted must not block the boot cover.
      React.createElement(
        PersistentPanePortal,
        { key: 'orphan-utility', targetId: 'slot-missing', owner: 'orphan-utility' },
        React.createElement('div', null, 'Unmounted slot')
      ),
      state.session
        ? React.createElement(
            PersistentPanePortal,
            { key: `session:${state.session}`, targetId: 'slot-L1', owner: `session:${state.session}` },
            React.createElement(RestoredSession)
          )
        : React.createElement(
            PersistentPanePortal,
            { key: 'new', targetId: 'slot-L1', owner: 'new' },
            React.createElement(NewTask)
          )
    );
  }
  await view.render(React.createElement(Shell));
  await view.advance(64);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false');
  assert.equal(gate.dataset.pending, '0');
  // Startup settles in the same batch that mounts the new session's portal.
  await view.settle(() => openAndSettle());
  await view.advance(200);
  assert.equal(gate.dataset.ready, 'false', 'cover must wait for the portal-mounted session to paint');
  assert.equal(gate.dataset.pending, '1');
  assert.equal(
    (window.__mixdogBootMetrics ?? []).some((entry) => entry.surface && entry.surface !== 'conversation'),
    false,
    'portal attach hold must not log synthetic boot-metric surfaces'
  );
  await view.settle(() => reportBootSurfaceReady('conversation', 's-restored'));
  await view.advance(32);
  await view.advance(120);
  assert.equal(gate.dataset.ready, 'true', 'cover opens once the portal-mounted session paints');
});

test('DesktopBootGate still reveals when a portal mounted on settle renders no boot surface', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate, PersistentPanePortal } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { setRemoteConnectionState } = await import('./remote-connection-state.ts');
  _resetBootMetricsForTest();
  t.after(() => _resetBootMetricsForTest());
  await view.settle(() => setRemoteConnectionState('connected'));
  let openAndSettle;
  function Shell() {
    const [ready, setReady] = useState(false);
    openAndSettle = () => setReady(true);
    return React.createElement(
      DesktopBootGate,
      { ready },
      React.createElement('div', { id: 'slot-plain' }),
      ready
        ? React.createElement(
            PersistentPanePortal,
            { key: 'plain', targetId: 'slot-plain', owner: 'plain' },
            React.createElement('div', { id: 'plain-child' }, 'Plain')
          )
        : null
    );
  }
  await view.render(React.createElement(Shell));
  await view.advance(64);
  await view.settle(() => openAndSettle());
  await view.advance(160);
  assert.equal(view.host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
  assert.ok(view.host.querySelector('#plain-child'));
});

test('DesktopBootGate stays closed while connected with a lost relay leg and opens when the leg returns', async (t) => {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, markRemoteLegLost, setRemoteConnectionState } = await import(
    './remote-connection-state.ts'
  );
  _resetBootMetricsForTest();
  t.after(() => {
    clearRemoteConnectionState();
    _resetBootMetricsForTest();
  });
  await view.settle(() => {
    setRemoteConnectionState('connected');
    markRemoteLegLost(true);
  });
  await view.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement('div', null, 'Ready')));
  await view.advance(200);
  const gate = view.host.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'a lost relay leg must hold the cover closed even when state is connected');
  await view.settle(() => markRemoteLegLost(false));
  await view.advance(160);
  assert.equal(gate.dataset.ready, 'true', 'cover opens once the relay leg returns');
});

test('a split workspace in single-pane mode holds the remote boot cover only for the on-screen conversation', async (t) => {
  const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
  const pane = await installPhonePaneDom(t, { mobile: false });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  Object.defineProperty(pane.dom.window, 'innerWidth', { configurable: true, value: 900 });
  pane.dom.window.matchMedia = (query) => ({
    matches: /max-width|prefers-reduced-motion/.test(String(query)),
    addEventListener() {},
    removeEventListener() {},
  });
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => new Promise(() => {}),
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { PaneWorkspace } = await import('./PaneWorkspace.tsx');
  const { createPaneLeaf } = await import('./pane-layout.ts');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 8; round += 1) {
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(performance.now());
        }
      });
    }
  };
  const sessionA = { kind: 'session', id: 's-split-a', title: 'A' };
  const sessionB = { kind: 'session', id: 's-split-b', title: 'B' };
  const leafA = createPaneLeaf(sessionA, 'leaf-a');
  const leafB = createPaneLeaf(sessionB, 'leaf-b');
  const layout = { type: 'split', direction: 'row', ratio: 0.5, first: leafA, second: leafB };
  const noop = () => {};
  const renderSplit = (focusedLeafId, ready = true) =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready },
        React.createElement(PaneWorkspace, {
          workspace: {
            layout,
            leaves: [leafA, leafB],
            restoredFromStorage: true,
            focusedLeaf: focusedLeafId === 'leaf-a' ? leafA : leafB,
            focusedLeafId,
            focusLeaf: noop,
            activateTab: noop,
            setRatio: noop,
          },
          renderActive: () => null,
          renderConversation: (selection, focused) =>
            React.createElement(pane.PaneConversation, {
              ...pane.props(selection.id),
              focused,
              hidden: false,
            }),
          onFocusSelection: noop,
        })
      )
    );
  // Start with neither lane delivered and leaf-a focused: only leaf-a (on-screen) may hold the barrier.
  await act(async () => renderSplit('leaf-a', true));
  await flushFrames();
  assert.ok(pane.dom.window.document.querySelector('.pane-carousel'), 'split collapsed to single-pane carousel');
  const gate = pane.dom.window.document.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'focused on-screen conversation holds the cover');
  const keysOnA = barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:'));
  assert.equal(keysOnA.length, 1, 'off-screen pane in single-pane mode must not take a conversation hold');
  // Switch focus to leaf-b before reveal: leaf-a releases its hold and leaf-b takes it.
  await act(async () => renderSplit('leaf-b', true));
  await flushFrames();
  const keysOnB = barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:'));
  assert.equal(keysOnB.length, 1, 'switching focus moves the hold to the newly on-screen pane');
  assert.notEqual(keysOnB[0], keysOnA[0], 'the off-screen pane released its hold and the incoming pane took one');
  assert.equal(gate.dataset.ready, 'false', 'cover stays closed until the newly on-screen conversation paints');
  // Deliver both lanes: leaf-b paints on screen while leaf-a stays off screen (its reveal never runs).
  await act(async () => {
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-split-a'), frameSource: 'live' });
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-split-b'), frameSource: 'live' });
  });
  await flushFrames();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  assert.equal(gate.dataset.ready, 'true', 'cover opens once the on-screen pane paints without waiting on the off-screen pane');
});

test('a usable notice followed by lane arrival before reveal re-takes the hold until transcript data paints', async (t) => {
  const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
  const { waitFor } = await import('./test-support/wait-for.mjs');
  const pane = await installPhonePaneDom(t, { mobile: true });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => Promise.reject(new Error('transcript unavailable')),
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const stepFrame = async () => {
    await act(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      for (const [id, callback] of [...pane.frames]) {
        pane.frames.delete(id);
        callback(performance.now());
      }
    });
  };
  const renderGate = (ready) =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready },
        React.createElement(pane.PaneConversation, { ...pane.props('s-late-lane'), reconcileOnMount: true })
      )
    );
  // Keep ready=false while the usable notice commits so the gate stays unrevealed.
  await act(async () => renderGate(false));
  await waitFor(() => Boolean(pane.dom.window.document.querySelector('.session-unavailable button')));
  await stepFrame();
  assert.equal(
    barrier.getSnapshot().pendingKeys.some((key) => key.startsWith('conversation:')),
    false,
    'a usable notice releases the conversation hold without recording paint'
  );
  // Lane arrives before reveal: notice leaves while phone listHeld keeps surfaceReady false, so the hold re-engages.
  await act(async () => {
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-late-lane'), frameSource: 'live' });
  });
  await act(async () => renderGate(true));
  const gate = pane.dom.window.document.querySelector('.desktop-boot-gate');
  assert.equal(pane.dom.window.document.querySelector('.session-unavailable'), null, 'unavailable notice is gone');
  assert.equal(gate.dataset.ready, 'false', 'cover must stay closed once the lane replaces the notice before reveal');
  for (let round = 0; round < 6; round += 1) await stepFrame();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  assert.equal(gate.dataset.ready, 'true', 'cover opens once the arrived transcript finishes painting');
  const stages = (pane.dom.window.__mixdogBootMetrics ?? [])
    .filter((entry) => entry.surface === 'conversation')
    .map((entry) => entry.stage);
  assert.ok(
    stages.includes('data') && stages.indexOf('data') < stages.indexOf('paint'),
    'conversation paint must come from the arrived transcript data, never from the notice'
  );
});

test('a slow remote connect past the 15 s read watch keeps the notice unproven until connected, asks again, and settles within the fresh watch', async (t) => {
  const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
  const { createRendererClock } = await import('../../scripts/test-renderer-clock.mjs');
  const { TRANSCRIPT_READ_TIMEOUT_MS } = await import('../shared/transcript-read-policy.ts');
  const pane = await installPhonePaneDom(t, { mobile: true });
  const clock = createRendererClock();
  const prevSetTimeout = pane.dom.window.setTimeout;
  const prevClearTimeout = pane.dom.window.clearTimeout;
  pane.dom.window.setTimeout = clock.win.setTimeout;
  pane.dom.window.clearTimeout = clock.win.clearTimeout;
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  let reads = 0;
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => {
      reads += 1;
      return new Promise(() => {});
    },
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connecting');
  t.after(() => {
    clock.timers.clear();
    pane.dom.window.setTimeout = prevSetTimeout;
    pane.dom.window.clearTimeout = prevClearTimeout;
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 6; round += 1) {
      await act(async () => {
        await clock.settle();
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(clock.now);
        }
      });
    }
  };
  await act(async () =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready: true },
        React.createElement(pane.PaneConversation, { ...pane.props('s-slow-connect'), reconcileOnMount: true })
      )
    )
  );
  // Connecting takes longer than the 15 s transcript read timeout: v158 notice shows, but cover stays closed and never paints.
  await act(async () => clock.advance(TRANSCRIPT_READ_TIMEOUT_MS + 1_000));
  await flushFrames();
  const gate = pane.dom.window.document.querySelector('.desktop-boot-gate');
  assert.ok(
    pane.dom.window.document.querySelector('.session-unavailable button'),
    'v158 read watch still shows the notice on expiry'
  );
  assert.equal(gate.dataset.ready, 'false', 'unproven pre-connect notice must not open the cover');
  assert.equal(
    (pane.dom.window.__mixdogBootMetrics ?? []).some(
      (entry) => entry.surface === 'conversation' && entry.stage === 'paint'
    ),
    false,
    'offline notice must not mark the conversation surface painted'
  );
  // Link connects: proof is open, so the start hook asks again, clears the stale notice, and keeps the cover closed.
  const readsBeforeConnect = reads;
  await act(async () => {
    setRemoteConnectionState('connected');
    await clock.settle();
  });
  await flushFrames();
  assert.equal(gate.dataset.ready, 'false', 'cover must not open on a stale pre-connect notice');
  assert.equal(pane.dom.window.document.querySelector('.session-unavailable'), null, 'the ask cleared the stale notice');
  assert.ok(reads > readsBeforeConnect, 'the ask issued a fresh read on the ready link');
  // Once the transcript arrives and paints, the cover opens cleanly.
  await act(async () => {
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-slow-connect'), frameSource: 'live' });
    await clock.settle();
  });
  await flushFrames();
  await act(async () => clock.advance(120));
  assert.equal(gate.dataset.ready, 'true', 'cover opens once the transcript paints after connecting');
});

test('retaining or parking a conversation during start drops its pending hold in the same commit', async (t) => {
  const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
  const pane = await installPhonePaneDom(t, { mobile: false });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  Object.defineProperty(pane.dom.window, 'innerWidth', { configurable: true, value: 1280 });
  pane.dom.window.matchMedia = (query) => ({
    matches: /prefers-reduced-motion/.test(String(query)),
    addEventListener() {},
    removeEventListener() {},
  });
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => new Promise(() => {}),
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { PaneWorkspace } = await import('./PaneWorkspace.tsx');
  const { createPaneLeaf } = await import('./pane-layout.ts');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 8; round += 1) {
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(performance.now());
        }
      });
    }
  };
  const sessionA = { kind: 'session', id: 's-retain-a', title: 'A' };
  const sessionB = { kind: 'session', id: 's-retain-b', title: 'B' };
  const fileTab = { kind: 'file', cwd: '/repo', path: '/repo/a.ts', rel: 'a.ts' };
  const noop = () => {};
  const renderLeaf = (tabs, activeIndex, ready = false) => {
    const leaf = { ...createPaneLeaf(tabs[activeIndex], 'leaf-main'), tabs, activeIndex };
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready },
        React.createElement(PaneWorkspace, {
          workspace: {
            layout: leaf,
            leaves: [leaf],
            restoredFromStorage: true,
            focusedLeaf: leaf,
            focusedLeafId: leaf.id,
            focusLeaf: noop,
            activateTab: noop,
            setRatio: noop,
          },
          renderActive: () => React.createElement('div', { id: 'file-view' }, 'File'),
          renderConversation: (selection, focused) =>
            React.createElement(pane.PaneConversation, {
              ...pane.props(selection.id),
              focused,
              hidden: false,
            }),
          onFocusSelection: noop,
        })
      )
    );
  };
  // Restored A starts loading during boot.
  await act(async () => renderLeaf([sessionA], 0, false));
  await flushFrames();
  const keysA = barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:'));
  assert.equal(keysA.length, 1, 'restored A holds the boot cover');
  // A notification opens B in the same pane before A finishes; once B hands over, A becomes retained inside RetainedConversation.
  await act(async () => renderLeaf([sessionA, sessionB], 1, false));
  const keysAfterSwitch = barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:'));
  assert.equal(keysAfterSwitch.includes(keysA[0]), false, 'leaving A drops A from pending in the same commit');
  assert.equal(keysAfterSwitch.length, 1, 'only incoming B holds the cover');
  // Let B hand over so A is actually retained (frozen inside RetainedConversation) while B is still loading.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
  await flushFrames();
  assert.ok(
    pane.dom.window.document.querySelector('.persistent-pane-surface[data-retained]'),
    'A is mounted as retained inside RetainedConversation'
  );
  const keysWhileARetained = barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:'));
  assert.equal(keysWhileARetained.includes(keysA[0]), false, 'retained A never re-takes or keeps a hold');
  // Switch to a file tab (parking B): once the file tab takes the pane, parked B drops conversation pending to 0.
  await act(async () => renderLeaf([sessionA, sessionB, fileTab], 2, true));
  await flushFrames();
  assert.ok(
    pane.dom.window.document.querySelector('.pane-conversation-slot[data-conversation-parked="true"]'),
    'conversation slot is parked behind the file tab'
  );
  const keysAfterPark = barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:'));
  assert.equal(keysAfterPark.length, 0, 'parking the conversation drops conversation pending to 0');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  assert.equal(
    pane.dom.window.document.querySelector('.desktop-boot-gate').dataset.ready,
    'true',
    'cover opens without waiting on retained/parked A or B'
  );
  // Sanity: even with lane A delivered later, nothing leaked.
  await act(async () => {
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-retain-a'), frameSource: 'live' });
  });
});

test('usable notice releases hold, then link drop before reveal re-takes hold and link return asks again instead of opening', async (t) => {
  const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
  const { waitFor } = await import('./test-support/wait-for.mjs');
  const pane = await installPhonePaneDom(t, { mobile: true });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  let reads = 0;
  let holdSecondAttempt = false;
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => {
      reads += 1;
      return holdSecondAttempt ? new Promise(() => {}) : Promise.reject(new Error('transcript unavailable'));
    },
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, markRemoteLegLost, setRemoteConnectionState } = await import(
    './remote-connection-state.ts'
  );
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 6; round += 1) {
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(performance.now());
        }
      });
    }
  };
  const renderGate = (ready) =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready },
        React.createElement(pane.PaneConversation, { ...pane.props('s-drop-return'), reconcileOnMount: true })
      )
    );
  await act(async () => renderGate(false));
  await waitFor(() => Boolean(pane.dom.window.document.querySelector('.session-unavailable button')));
  await flushFrames();
  assert.equal(barrier.getSnapshot().pending, 0, 'usable notice released the hold');
  // Link drops before reveal: hold is taken again (pending === 1).
  await act(async () => markRemoteLegLost(true));
  assert.equal(barrier.getSnapshot().pending, 1, 'link drop before reveal re-takes the conversation hold');
  // Link returns and prerequisites are ready: proof is now open, so the stale notice must NOT open the cover.
  holdSecondAttempt = true;
  const readsBeforeReturn = reads;
  await act(async () => {
    markRemoteLegLost(false);
    renderGate(true);
  });
  await flushFrames();
  const gate = pane.dom.window.document.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'stale pre-outage notice must not open the cover after link return');
  assert.equal(pane.dom.window.document.querySelector('.session-unavailable'), null, 'ask cleared the stale notice');
  assert.ok(reads > readsBeforeReturn, 'link return triggered a fresh read');
  // Delivering the lane opens the cover cleanly.
  await act(async () => {
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-drop-return'), frameSource: 'live' });
  });
  await flushFrames();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  assert.equal(gate.dataset.ready, 'true');
});

test('data arriving after a start that ended on a notice still fires onFirstConversationPaint', async (t) => {
  const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
  const { waitFor } = await import('./test-support/wait-for.mjs');
  const pane = await installPhonePaneDom(t, { mobile: true });
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => Promise.reject(new Error('transcript unavailable')),
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest, onFirstConversationPaint } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  let firstPaintFired = 0;
  const stopPaint = onFirstConversationPaint(() => {
    firstPaintFired += 1;
  });
  t.after(() => {
    stopPaint();
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 6; round += 1) {
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(performance.now());
        }
      });
    }
  };
  await act(async () =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready: true },
        React.createElement(pane.PaneConversation, { ...pane.props('s-notice-then-data'), reconcileOnMount: true })
      )
    )
  );
  await waitFor(() => Boolean(pane.dom.window.document.querySelector('.session-unavailable button')));
  await flushFrames();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  assert.equal(pane.dom.window.document.querySelector('.desktop-boot-gate').dataset.ready, 'true');
  assert.equal(firstPaintFired, 0, 'opening on a notice does not fire onFirstConversationPaint');
  // Data arrives later after the start ended on the notice.
  await act(async () => {
    pane.defaultSessionLaneStore.apply({ ...laneSnapshot('s-notice-then-data'), frameSource: 'live' });
  });
  await flushFrames();
  assert.equal(firstPaintFired, 1, 'data arriving after a notice-ended start still fires onFirstConversationPaint');
});

test('a read across a short link loss keeps its old 15 s deadline; its notice does not open the cover and asks again', async (t) => {
  const { installPhonePaneDom } = await import('./test-support/phone-pane-dom.mjs');
  const { createRendererClock } = await import('../../scripts/test-renderer-clock.mjs');
  const { TRANSCRIPT_READ_TIMEOUT_MS } = await import('../shared/transcript-read-policy.ts');
  const pane = await installPhonePaneDom(t, { mobile: true });
  const clock = createRendererClock();
  const prevSetTimeout = pane.dom.window.setTimeout;
  const prevClearTimeout = pane.dom.window.clearTimeout;
  pane.dom.window.setTimeout = clock.win.setTimeout;
  pane.dom.window.clearTimeout = clock.win.clearTimeout;
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  let reads = 0;
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => {
      reads += 1;
      return new Promise(() => {});
    },
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, markRemoteLegLost, setRemoteConnectionState } = await import(
    './remote-connection-state.ts'
  );
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  t.after(() => {
    clock.timers.clear();
    pane.dom.window.setTimeout = prevSetTimeout;
    pane.dom.window.clearTimeout = prevClearTimeout;
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 6; round += 1) {
      await act(async () => {
        await clock.settle();
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(clock.now);
        }
      });
    }
  };
  await act(async () =>
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready: true },
        React.createElement(pane.PaneConversation, { ...pane.props('s-short-loss'), reconcileOnMount: true })
      )
    )
  );
  await flushFrames();
  // Short outage at 5 s -> 6 s while the initial 15 s watch keeps running.
  await act(async () => clock.advance(5_000));
  await act(async () => markRemoteLegLost(true));
  await act(async () => clock.advance(1_000));
  await act(async () => markRemoteLegLost(false));
  const readsBeforeOldDeadline = reads;
  // Old 15 s deadline expires at t = 15 s (only 9 s after return): must NOT open cover; must ask again.
  await act(async () => clock.advance(TRANSCRIPT_READ_TIMEOUT_MS - 6_000 + 50));
  await flushFrames();
  const gate = pane.dom.window.document.querySelector('.desktop-boot-gate');
  assert.equal(gate.dataset.ready, 'false', 'notice from a read spanning an outage must not open the cover');
  assert.equal(pane.dom.window.document.querySelector('.session-unavailable'), null, 'ask cleared the unproven notice');
  assert.ok(reads > readsBeforeOldDeadline, 'ask started a fresh read on the sound link');
  // Fresh 15 s watch expires on the uninterrupted ready link: proven notice now opens the cover onto Retry.
  await act(async () => clock.advance(TRANSCRIPT_READ_TIMEOUT_MS + 50));
  await flushFrames();
  await act(async () => clock.advance(120));
  assert.equal(gate.dataset.ready, 'true', 'proven notice after a full watch on a sound link opens the cover');
  assert.ok(pane.dom.window.document.querySelector('.session-unavailable button'), 'Retry is visible and interactive');
});

test('opening a cold conversation on phone while syncing keeps v158 15 s watch and Retry, and never auto-asks after reveal', async (t) => {
  const { installPhonePaneDom } = await import('./test-support/phone-pane-dom.mjs');
  const { createRendererClock } = await import('../../scripts/test-renderer-clock.mjs');
  const { TRANSCRIPT_READ_TIMEOUT_MS } = await import('../shared/transcript-read-policy.ts');
  const pane = await installPhonePaneDom(t, { mobile: true });
  const clock = createRendererClock();
  const prevSetTimeout = pane.dom.window.setTimeout;
  const prevClearTimeout = pane.dom.window.clearTimeout;
  pane.dom.window.setTimeout = clock.win.setTimeout;
  pane.dom.window.clearTimeout = clock.win.clearTimeout;
  pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
  pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  let reads = 0;
  pane.dom.window.mixdogDesktop = {
    previewSession: async () => null,
    prefetchSession: () => {
      reads += 1;
      return new Promise(() => {});
    },
    resyncSessionState: () => {},
    listProviderModels: async () => [],
    invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
  };
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest, bootBarrierOpen } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
  _resetBootMetricsForTest();
  invalidateSharedModelCatalogRequest();
  setRemoteConnectionState('connected');
  t.after(() => {
    clock.timers.clear();
    pane.dom.window.setTimeout = prevSetTimeout;
    pane.dom.window.clearTimeout = prevClearTimeout;
    invalidateSharedModelCatalogRequest();
    clearRemoteConnectionState();
    delete pane.dom.window.mixdogRemoteServer;
    delete pane.dom.window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  const { act } = await import('react');
  const flushFrames = async () => {
    for (let round = 0; round < 6; round += 1) {
      await act(async () => {
        await clock.settle();
        for (const [id, callback] of [...pane.frames]) {
          pane.frames.delete(id);
          callback(clock.now);
        }
      });
    }
  };
  // Boot finishes on New Task so the gate reveals and seals.
  await act(async () =>
    pane.root.render(
      React.createElement(DesktopBootGate, { ready: true }, React.createElement(pane.PaneConversation, pane.props('')))
    )
  );
  await flushFrames();
  await act(async () => clock.advance(120));
  assert.equal(pane.dom.window.document.querySelector('.desktop-boot-gate').dataset.ready, 'true');
  assert.equal(bootBarrierOpen(), false, 'barrier is sealed after reveal');
  // Everyday phone navigation opens a cold session while view sync sets state='syncing'.
  await act(async () => {
    setRemoteConnectionState('syncing');
    pane.root.render(
      React.createElement(
        DesktopBootGate,
        { ready: true },
        React.createElement(pane.PaneConversation, { ...pane.props('s-cold-syncing'), reconcileOnMount: true })
      )
    );
  });
  // v158 watch still runs during syncing and shows Retry after 15 s.
  await act(async () => clock.advance(TRANSCRIPT_READ_TIMEOUT_MS + 50));
  await flushFrames();
  assert.ok(
    pane.dom.window.document.querySelector('.session-unavailable button'),
    'v158 15 s watch shows Retry while syncing'
  );
  // When connected returns after reveal, boot start hook must NOT auto-ask.
  const readsAtRetry = reads;
  await act(async () => {
    setRemoteConnectionState('connected');
    await clock.settle();
  });
  await flushFrames();
  assert.equal(reads, readsAtRetry, 'start hook never auto-asks after reveal');
  assert.ok(
    pane.dom.window.document.querySelector('.session-unavailable button'),
    'Retry stays up for the user after reveal'
  );
});

for (const [notice, { lane, stuckScroll, reads }] of Object.entries({
  'a read that brought no lane': { lane: null, stuckScroll: false, reads: 1 },
  'an entry that never showed its rows': { lane: {}, stuckScroll: true, reads: 1 },
  'a restore that never came over an entry that never showed its rows': {
    lane: { restoreOwed: true },
    stuckScroll: true,
    reads: 2,
  },
})) {
  test(`an automatic ask over the notice of ${notice}: the first commit after its last retry read shows no notice, nor does any later one before a timer or frame`, async (t) => {
    const { installPhonePaneDom, laneSnapshot } = await import('./test-support/phone-pane-dom.mjs');
    const { createRendererClock } = await import('../../scripts/test-renderer-clock.mjs');
    const { TRANSCRIPT_READ_TIMEOUT_MS } = await import('../shared/transcript-read-policy.ts');
    const pane = await installPhonePaneDom(t, { mobile: false });
    const { document } = pane.dom.window;
    if (stuckScroll) {
      Object.defineProperty(pane.dom.window.HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get: () => 0,
        set() {},
      });
    }
    // The read's watch runs on the window's timers, the entry's on the bare globals.
    const clock = createRendererClock();
    const timers = [pane.dom.window, globalThis].map((owner) => [owner, owner.setTimeout, owner.clearTimeout]);
    for (const [owner] of timers) {
      owner.setTimeout = clock.win.setTimeout;
      owner.clearTimeout = clock.win.clearTimeout;
    }
    pane.dom.window.mixdogRemoteServer = 'https://mixdog.test';
    pane.dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
    const seen = [];
    pane.dom.window.mixdogDesktop = {
      previewSession: async () => null,
      prefetchSession: (_id, _limit, _trace, options) => {
        if (options?.retry) seen.push('retry read');
        return new Promise(() => {});
      },
      resyncSessionState: () => {},
      listProviderModels: async () => [],
      invokeCapability: async () => ({ value: { api: [], oauth: [] }, snapshot: null }),
    };
    const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
    const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
    const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
    const { invalidateSharedModelCatalogRequest } = await import('./model-catalog-cache.ts');
    _resetBootMetricsForTest();
    invalidateSharedModelCatalogRequest();
    setRemoteConnectionState('connecting');
    t.after(() => {
      clock.timers.clear();
      for (const [owner, setTimer, clearTimer] of timers) {
        owner.setTimeout = setTimer;
        owner.clearTimeout = clearTimer;
      }
      invalidateSharedModelCatalogRequest();
      clearRemoteConnectionState();
      delete pane.dom.window.mixdogRemoteServer;
      delete pane.dom.window.mixdogDesktop;
      _resetBootMetricsForTest();
    });
    const { act } = await import('react');
    const flushFrames = async () => {
      for (let round = 0; round < 6; round += 1) {
        await act(async () => {
          await clock.settle();
          for (const [id, callback] of [...pane.frames]) {
            pane.frames.delete(id);
            callback(clock.now);
          }
        });
      }
    };
    const noticeUp = () => document.querySelector('.session-unavailable button') !== null;
    const session = 's-asked';
    if (lane) {
      const { snapshot } = laneSnapshot(session);
      const update = { sessionId: session, frameSource: 'live', snapshot: { ...snapshot, ...lane } };
      await act(async () => pane.defaultSessionLaneStore.apply(update));
    }
    await act(async () =>
      pane.root.render(
        React.createElement(
          DesktopBootGate,
          { ready: true },
          React.createElement(
            React.Profiler,
            { id: 'pane', onRender: () => seen.push(noticeUp() ? 'notice' : 'no notice') },
            React.createElement(pane.PaneConversation, { ...pane.props(session), reconcileOnMount: true })
          )
        )
      )
    );
    await flushFrames();
    await act(async () => clock.advance(TRANSCRIPT_READ_TIMEOUT_MS + 100));
    await flushFrames();
    assert.ok(noticeUp(), 'the notice is up before the link is');
    assert.equal(document.querySelector('.desktop-boot-gate').dataset.ready, 'false');
    seen.length = 0;
    // No timer and no frame runs from here on: only what the ask itself commits.
    await act(async () => {
      setRemoteConnectionState('connected');
      await clock.settle();
    });
    assert.equal(seen.filter((entry) => entry === 'retry read').length, reads, 'one read for each notice that was up');
    const after = seen.slice(seen.lastIndexOf('retry read') + 1);
    assert.deepEqual([...new Set(after)], ['no notice'], seen.join(', '));
    assert.equal(document.querySelector('.desktop-boot-gate').dataset.ready, 'false', 'the cover stays closed');
  });
}
