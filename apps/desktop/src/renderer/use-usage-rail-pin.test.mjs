// A pin toggle persists exactly once. Persistence used to run inside the state
// updater, which React re-invokes under StrictMode, so one click wrote the
// setting twice.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act, useRef } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const { restore } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['navigator', 'Node', 'HTMLElement', 'Event', 'localStorage'],
});
after(restore);

const { createRoot } = await import('react-dom/client');
const { useUsageRailPin } = await import('./use-usage-rail-pin.ts');

test('a settings read that failed while disconnected is repeated when the remote connection is ready', async (t) => {
  let reads = 0;
  window.mixdogDesktop = {
    async readSettings() {
      reads += 1;
      if (reads === 1) throw new Error('mixdog remote connection interrupted');
      return { usagePinned: false };
    },
    updateSetting: () => Promise.resolve(),
  };
  let state;
  function Probe() {
    const rail = useRef(null);
    const nav = useRef(null);
    const settings = useRef(null);
    state = useUsageRailPin(
      { dashboard: {}, status: 'ready', loading: false, refreshedAt: 1 },
      { rail, nav, settings },
      true
    );
    return React.createElement('aside', { ref: rail });
  }
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    delete window.mixdogDesktop;
  });
  await act(async () => root.render(React.createElement(Probe)));
  assert.equal(state.usagePinned, true, 'the code default stands while the read fails');
  await act(async () => window.dispatchEvent(new window.Event('mixdog:remote-connection-ready')));
  assert.equal(reads, 2);
  assert.equal(state.usagePinned, false);
});

test('one usage pin toggle writes the setting once, even under StrictMode', async (t) => {
  const writes = [];
  window.mixdogDesktop = {
    async readSettings() {
      return { usagePinned: false };
    },
    updateSetting(key, value) {
      writes.push([key, value]);
      return Promise.resolve();
    },
  };
  let state;
  function Probe() {
    const rail = useRef(null);
    const nav = useRef(null);
    const settings = useRef(null);
    state = useUsageRailPin(
      { dashboard: {}, status: 'ready', loading: false, refreshedAt: 1 },
      { rail, nav, settings },
      true
    );
    return React.createElement('aside', { ref: rail });
  }
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    delete window.mixdogDesktop;
  });
  await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Probe))));
  await act(async () => state.toggleUsagePin());

  assert.equal(state.usagePinned, true);
  assert.deepEqual(writes, [['usagePinned', true]]);
  assert.equal(window.localStorage.getItem('mixdog.desktop.usage-rail-pin.v1'), null);
});

test('on a phone layout, never-settling usage settings or provider setup cannot hold the boot cover closed', async (t) => {
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  _resetBootMetricsForTest();
  window.localStorage.clear();
  window.mixdogRemoteServer = 'https://mixdog.test';
  const prevUa = window.navigator.userAgent;
  const prevWidth = window.innerWidth;
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
  });
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  window.matchMedia = (query) => ({
    matches: /max-width|prefers-reduced-motion/.test(String(query)),
    addEventListener() {},
    removeEventListener() {},
  });
  setRemoteConnectionState('connected');
  window.mixdogDesktop = {
    readSettings: () => new Promise(() => {}),
    readCapabilities: () => new Promise(() => {}),
    sections: {
      core: async () => true,
      snapshot: async () => ({ status: 'ready', entries: [] }),
      subscribe: () => () => {},
    },
    updateSetting: () => Promise.resolve(),
  };
  const barrier = createBootSurfaceBarrier();
  function Rail() {
    const rail = useRef(null);
    const nav = useRef(null);
    const settings = useRef(null);
    useUsageRailPin({ dashboard: {}, status: 'idle', loading: false, refreshedAt: 0 }, { rail, nav, settings }, true);
    return React.createElement('aside', { ref: rail });
  }
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    barrier.dispose();
    clearRemoteConnectionState();
    delete window.mixdogRemoteServer;
    delete window.mixdogDesktop;
    Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: prevUa });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    _resetBootMetricsForTest();
  });
  await act(async () => root.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(Rail))));
  await act(async () => Promise.resolve());
  assert.equal(barrier.getSnapshot().pending, 0, 'phone layout hides the rail in a closed drawer');
  assert.equal(host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
});

test('on a wide remote host, usage pin holds the cover instead of flashing a placeholder, bounded by the desktop limit', async (t) => {
  const { createRendererClock } = await import('../../scripts/test-renderer-clock.mjs');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier, DESKTOP_BOOT_COVER_MAX_MS } = await import(
    './boot-metrics.ts'
  );
  const { clearRemoteConnectionState, setRemoteConnectionState } = await import('./remote-connection-state.ts');
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const clock = createRendererClock();
  const prevSetTimeout = window.setTimeout;
  const prevClearTimeout = window.clearTimeout;
  window.setTimeout = clock.win.setTimeout;
  window.clearTimeout = clock.win.clearTimeout;
  _resetBootMetricsForTest();
  window.localStorage.clear();
  window.mixdogRemoteServer = 'https://mixdog.test';
  const prevWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  window.matchMedia = (query) => ({
    matches: /prefers-reduced-motion/.test(String(query)),
    addEventListener() {},
    removeEventListener() {},
  });
  setRemoteConnectionState('connecting');
  window.mixdogDesktop = {
    readSettings: () => new Promise(() => {}),
    readCapabilities: () => new Promise(() => {}),
    sections: {
      core: async () => true,
      snapshot: async () => ({ status: 'ready', entries: [] }),
      subscribe: () => () => {},
    },
    updateSetting: () => Promise.resolve(),
  };
  const barrier = createBootSurfaceBarrier();
  function Rail() {
    const rail = useRef(null);
    const nav = useRef(null);
    const settings = useRef(null);
    useUsageRailPin({ dashboard: {}, status: 'idle', loading: false, refreshedAt: 0 }, { rail, nav, settings }, true);
    return React.createElement('aside', { ref: rail });
  }
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    barrier.dispose();
    clock.timers.clear();
    window.setTimeout = prevSetTimeout;
    window.clearTimeout = prevClearTimeout;
    clearRemoteConnectionState();
    delete window.mixdogRemoteServer;
    delete window.mixdogDesktop;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    _resetBootMetricsForTest();
  });
  await act(async () => root.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(Rail))));
  assert.equal(barrier.getSnapshot().pending, 1, 'wide remote keeps the hold so the rail does not flash a placeholder');
  // Time spent connecting must not consume the connected read bound.
  await act(async () => clock.advance((DESKTOP_BOOT_COVER_MAX_MS ?? 4_000) + 1_000));
  assert.equal(barrier.getSnapshot().pending, 1, 'connecting time does not drop the hold before the link is up');
  await act(async () => {
    setRemoteConnectionState('connected');
    await clock.settle();
  });
  await act(async () => clock.advance((DESKTOP_BOOT_COVER_MAX_MS ?? 4_000) / 2));
  assert.equal(barrier.getSnapshot().pending, 1, 'still waits while within the desktop bound');
  assert.equal(host.querySelector('.desktop-boot-gate').dataset.ready, 'false');
  await act(async () => clock.advance((DESKTOP_BOOT_COVER_MAX_MS ?? 4_000) / 2 + 50));
  assert.equal(barrier.getSnapshot().pending, 0, 'never-settling remote usage read releases at the desktop bound');
  assert.equal(host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
});

test('on a wide remote host, a lost relay leg pauses the 4 s usage-pin bound and connected time counts cumulatively', async (t) => {
  const { createRendererClock } = await import('../../scripts/test-renderer-clock.mjs');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier, DESKTOP_BOOT_COVER_MAX_MS } = await import(
    './boot-metrics.ts'
  );
  const { clearRemoteConnectionState, markRemoteLegLost, setRemoteConnectionState } = await import(
    './remote-connection-state.ts'
  );
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const clock = createRendererClock();
  const prevSetTimeout = window.setTimeout;
  const prevClearTimeout = window.clearTimeout;
  const prevNow = Date.now;
  window.setTimeout = clock.win.setTimeout;
  window.clearTimeout = clock.win.clearTimeout;
  Date.now = () => clock.now;
  _resetBootMetricsForTest();
  window.localStorage.clear();
  window.mixdogRemoteServer = 'https://mixdog.test';
  const prevWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  window.matchMedia = (query) => ({
    matches: /prefers-reduced-motion/.test(String(query)),
    addEventListener() {},
    removeEventListener() {},
  });
  setRemoteConnectionState('connected');
  markRemoteLegLost(true);
  window.mixdogDesktop = {
    readSettings: () => new Promise(() => {}),
    readCapabilities: () => new Promise(() => {}),
    sections: {
      core: async () => true,
      snapshot: async () => ({ status: 'ready', entries: [] }),
      subscribe: () => () => {},
    },
    updateSetting: () => Promise.resolve(),
  };
  const barrier = createBootSurfaceBarrier();
  function Rail() {
    const rail = useRef(null);
    const nav = useRef(null);
    const settings = useRef(null);
    useUsageRailPin({ dashboard: {}, status: 'idle', loading: false, refreshedAt: 0 }, { rail, nav, settings }, true);
    return React.createElement('aside', { ref: rail });
  }
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    barrier.dispose();
    clock.timers.clear();
    window.setTimeout = prevSetTimeout;
    window.clearTimeout = prevClearTimeout;
    Date.now = prevNow;
    clearRemoteConnectionState();
    delete window.mixdogRemoteServer;
    delete window.mixdogDesktop;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    _resetBootMetricsForTest();
  });
  await act(async () => root.render(React.createElement(DesktopBootGate, { ready: true }, React.createElement(Rail))));
  // While the relay leg is lost (even with state === 'connected'), offline time must not consume the 4 s bound.
  await act(async () => clock.advance(DESKTOP_BOOT_COVER_MAX_MS + 1_000));
  assert.equal(barrier.getSnapshot().pending, 1, 'leg loss pauses the usage-pin bound while offline');
  assert.equal(host.querySelector('.desktop-boot-gate').dataset.ready, 'false');
  // 2.5 s of real connected time elapses, then the leg drops for 10 s.
  await act(async () => {
    markRemoteLegLost(false);
    await clock.settle();
  });
  await act(async () => clock.advance(2_500));
  assert.equal(barrier.getSnapshot().pending, 1, 'still waiting after 2.5 s connected');
  await act(async () => {
    markRemoteLegLost(true);
    await clock.settle();
  });
  await act(async () => clock.advance(10_000));
  assert.equal(barrier.getSnapshot().pending, 1, 'second leg loss does not drain the remaining budget');
  assert.equal(host.querySelector('.desktop-boot-gate').dataset.ready, 'false');
  // Once the leg returns, only the remaining 1.5 s is left (not a fresh 4 s).
  await act(async () => {
    markRemoteLegLost(false);
    await clock.settle();
  });
  await act(async () => clock.advance(1_600));
  assert.equal(barrier.getSnapshot().pending, 0, 'cumulative connected time releases the hold at 4 s total');
  assert.equal(host.querySelector('.desktop-boot-gate').dataset.ready, 'true');
});

test('on native desktop, usage pin holds the boot cover while loading and releases it on unmount', async (t) => {
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  _resetBootMetricsForTest();
  window.localStorage.clear();
  delete window.mixdogRemoteServer;
  window.mixdogDesktop = {
    readSettings: () => new Promise(() => {}),
    readCapabilities: () => new Promise(() => {}),
    updateSetting: () => Promise.resolve(),
  };
  const barrier = createBootSurfaceBarrier();
  function Rail() {
    const rail = useRef(null);
    const nav = useRef(null);
    const settings = useRef(null);
    useUsageRailPin({ dashboard: {}, status: 'idle', loading: false, refreshedAt: 0 }, { rail, nav, settings }, true);
    return React.createElement('aside', { ref: rail });
  }
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    barrier.dispose();
    delete window.mixdogDesktop;
    _resetBootMetricsForTest();
  });
  await act(async () => root.render(React.createElement(Rail)));
  await act(async () => Promise.resolve());
  assert.equal(barrier.getSnapshot().pending, 1, 'native desktop still waits for its visible rail');
  await act(async () => root.render(null));
  assert.equal(barrier.getSnapshot().pending, 0, 'unmounting before settings settle releases usage-controls');
});
