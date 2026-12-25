import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S8: useComputerReadiness skips work when inactive or hidden, resumes on the first visible tick without events, and recovers from a hung read', async (t) => {
  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent'],
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });

  let focusListeners = 0;
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  window.addEventListener = (type, listener, options) => {
    if (type === 'focus') focusListeners += 1;
    return origAdd(type, listener, options);
  };
  window.removeEventListener = (type, listener, options) => {
    if (type === 'focus') focusListeners -= 1;
    return origRemove(type, listener, options);
  };

  let visState = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visState,
  });

  const { useComputerReadiness } = await import('./settings/computer-readiness-section.tsx');
  const pendingState = {
    platform: 'darwin',
    screen_capture: 'denied',
    accessibility: 'denied',
    input: 'denied',
  };
  const grantedScreenState = {
    platform: 'darwin',
    screen_capture: 'granted',
    accessibility: 'denied',
    input: 'denied',
  };

  let reads = 0;
  let deferReads = false;
  const deferreds = [];
  const api = {
    computerReadiness: () => {
      reads += 1;
      if (deferReads) {
        return new Promise((resolve, reject) => {
          deferreds.push({ resolve, reject });
        });
      }
      return Promise.resolve(pendingState);
    },
  };

  let latestState = null;
  function Probe({ polling, active }) {
    latestState = useComputerReadiness(api, polling, active);
    return null;
  }

  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  // 1) Inactive (active = false): 0 listeners, 0 reads, 0 poll ticks.
  await act(async () => root.render(React.createElement(Probe, { polling: true, active: false })));
  assert.equal(focusListeners, 0, `inactive useComputerReadiness attached ${focusListeners} focus listeners`);
  assert.equal(reads, 0, `inactive useComputerReadiness called computerReadiness ${reads} times`);
  await act(async () => window.dispatchEvent(new window.Event('focus')));
  for (let i = 0; i < 3; i += 1) await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 0, 'inactive hook does not read on focus or interval');

  // 2) Active + polling + visible: 1 focus listener, 1 mount read, polls every 3s.
  await act(async () => root.render(React.createElement(Probe, { polling: true, active: true })));
  await act(async () => {});
  assert.equal(focusListeners, 1, 'focus listener attached while active');
  assert.equal(reads, 1);
  for (let i = 0; i < 3; i += 1) await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 4, `expected active visible polling (4 reads), got ${reads}`);

  // 3) Hidden (visibilityState = 'hidden'): 0 reads across 9s.
  reads = 0;
  visState = 'hidden';
  for (let i = 0; i < 3; i += 1) await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 0, `hidden window polled computerReadiness ${reads} times`);

  // 4) Visible again with NO event dispatched: reads on the very first 3s tick.
  visState = 'visible';
  await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 1, 'first tick after becoming visible reads without any event');

  // 5) Hanging read does not block later ticks, and a late reply from the old read does not overwrite newer state.
  reads = 0;
  deferReads = true;
  await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 1, 'first deferred poll started');
  await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 2, 'second poll started despite hung first read');
  await act(async () => {
    deferreds[1].resolve(grantedScreenState);
  });
  assert.deepEqual(latestState.readiness, grantedScreenState, 'newer poll reply applied');
  await act(async () => {
    deferreds[0].resolve(pendingState);
  });
  assert.deepEqual(latestState.readiness, grantedScreenState, 'late reply from hung read did not overwrite newer state');

  // 6) Inactive again: focus listener detaches and 0 reads on focus or interval.
  await act(async () => root.render(React.createElement(Probe, { polling: false, active: false })));
  assert.equal(focusListeners, 0);
  reads = 0;
  deferReads = false;
  await act(async () => window.dispatchEvent(new window.Event('focus')));
  for (let i = 0; i < 3; i += 1) await act(async () => t.mock.timers.tick(3_000));
  assert.equal(reads, 0);
});

test('S8: useQuotaRemaining stops ticking in parked tabs and minimised windows, and catches up when shown', async (t) => {
  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event'],
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  let visState = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visState,
  });

  const { SurfaceActiveContext } = await import('./surface-activity.ts');
  const { useQuotaRemaining } = await import('./island-quota-resume.tsx');

  const resetAt = Date.now() + 10 * 60_000;
  let renders = 0;
  function Probe() {
    renders += 1;
    return React.createElement('span', null, useQuotaRemaining(resetAt));
  }

  const host = document.getElementById('root');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  // Parked tab (surfaceActive = false): 0 timer ticks over 3 minutes.
  await act(async () =>
    root.render(
      React.createElement(SurfaceActiveContext.Provider, { value: false }, React.createElement(Probe))
    )
  );
  renders = 0;
  await act(async () => t.mock.timers.tick(180_000));
  assert.equal(renders, 0, `parked tab ticked useQuotaRemaining ${renders} times over 3 minutes`);

  // Active tab, then minimised window: 0 timer ticks over 3 minutes.
  await act(async () =>
    root.render(
      React.createElement(SurfaceActiveContext.Provider, { value: true }, React.createElement(Probe))
    )
  );
  visState = 'hidden';
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  renders = 0;
  await act(async () => t.mock.timers.tick(180_000));
  assert.equal(renders, 0, `minimised window ticked useQuotaRemaining ${renders} times over 3 minutes`);

  // Shown again: catches up immediately to remaining ~4m.
  visState = 'visible';
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  assert.match(host.textContent, /4m|4분/, `expected caught-up label (~4m), got ${host.textContent}`);
});

test('S8: HeldRequestCard pauses its 1s countdown while the window is minimised and catches up when restored', async (t) => {
  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'MutationObserver'],
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  let visState = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visState,
  });

  const { HeldRequestCard } = await import('./ApprovalCard.tsx');
  const { SurfaceActiveContext } = await import('./surface-activity.ts');
  const expiresAt = Date.now() + 120_000;
  const held = {
    id: 'held-1',
    status: 'pending',
    expiresAt,
    tool: 'shell',
    summary: 'Run check',
    run: { name: 'Nightly', kind: 'schedule' },
  };

  let renders = 0;
  function TrackedHeld() {
    return React.createElement(
      React.Profiler,
      {
        id: 'held',
        onRender: () => {
          renders += 1;
        },
      },
      React.createElement(HeldRequestCard, { held, sessionId: 'sess-held' })
    );
  }

  const host = document.getElementById('root');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  await act(async () =>
    root.render(
      React.createElement(SurfaceActiveContext.Provider, { value: true }, React.createElement(TrackedHeld))
    )
  );
  assert.match(host.textContent, /2:00/, `initial countdown expected 2:00, got ${host.textContent}`);
  visState = 'hidden';
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  renders = 0;
  await act(async () => t.mock.timers.tick(5_000));
  assert.equal(renders, 0, `HeldRequestCard rendered ${renders} times over 5s while minimised`);

  // Restoring visibility catches up immediately to 1:55 without waiting for the next tick.
  visState = 'visible';
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  assert.match(host.textContent, /1:55/, `expected caught-up countdown 1:55 on return, got ${host.textContent}`);

  // Advancing past expiresAt expires the card and stops further timer renders.
  await act(async () => t.mock.timers.tick(116_000));
  assert.equal(host.textContent.trim(), '', `expected expired HeldRequestCard to clear, got ${host.textContent}`);
  renders = 0;
  await act(async () => t.mock.timers.tick(5_000));
  assert.equal(renders, 0, `expired HeldRequestCard rendered ${renders} times after expiry`);
});
