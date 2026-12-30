import assert from 'node:assert/strict';
import test from 'node:test';

import { onBrowserPageRevealRequested } from './browser-page-request.ts';
import { _runIdleReclaimForTest } from './idle-reclaim.ts';
import { enforceRendererCacheBudget } from './renderer-cache-budget.ts';
import {
  applyVisualizeEvent,
  onVisualizeRevealRequested,
  openVisualizePageLink,
  resetVisualizePanelMemory,
  reopenVisualizeTargets,
  revealVisualizeTab,
  resyncVisualizeStates,
  suppressVisualizeReveal,
  onVisualizeEmptied,
  visualizeRevealSuppressed,
  visualizeStateFor,
  isVisualizeStateRehydrating,
  useVisualizeAvailable,
  useVisualizeState,
  releaseVisualizeSession,
  EVICTED_SESSION_LRU_MAX,
} from './visualize-store.ts';
import {
  resetVisualizeTweakStore,
  setVisualizeTweakDefs,
  setVisualizeTweakValue,
  visualizePaneTweaks,
  visualizeTweakValues,
} from './visualize-tweaks-store.ts';

const tab = { id: 'v1', label: 'index.html', revision: 0, panes: [] };

test('a chat card press is the user asking: it lifts the closed rule, selects and reveals', async () => {
  const sent = [];
  const revealed = [];
  const previous = globalThis.window;
  globalThis.window = { mixdogDesktop: { visualizeCommand: async (command) => sent.push(command) } };
  const stop = onVisualizeRevealRequested((sessionId) => revealed.push(sessionId));
  try {
    suppressVisualizeReveal('card-1');
    revealVisualizeTab('card-1', 'v2');
    assert.equal(visualizeRevealSuppressed('card-1'), false);
    assert.deepEqual(revealed, ['card-1']);
    suppressVisualizeReveal('card-2');
    await reopenVisualizeTargets('card-2', 'v1', ['site/index.html'], 'Home');
    assert.equal(visualizeRevealSuppressed('card-2'), false, "main's reveal of the reopen is not swallowed");
    assert.deepEqual(sent, [
      { sessionId: 'card-1', tabId: 'v2', action: 'activate' },
      { sessionId: 'card-2', tabId: 'v1', action: 'reopen', targets: ['site/index.html'], label: 'Home' },
    ]);
  } finally {
    stop();
    globalThis.window = previous;
  }
});

test('a remote reconnect replaces every session with the host snapshot and reveals nothing', () => {
  const reveals = [];
  const stop = onVisualizeRevealRequested((sessionId) => reveals.push(sessionId));
  try {
    applyVisualizeEvent({ sessionId: 'g1', state: { sessionId: 'g1', tabs: [tab], active: 'v1' } });
    applyVisualizeEvent({ sessionId: 'g2', state: { sessionId: 'g2', tabs: [tab], active: 'v1' } });
    const reloaded = { ...tab, revision: 4 };
    resyncVisualizeStates([
      { sessionId: 'g2', tabs: [reloaded], active: 'v1' },
      { sessionId: 'g3', tabs: [], active: null },
    ]);
    assert.deepEqual(visualizeStateFor('g1').tabs, [], 'a session closed during the gap is dropped');
    assert.equal(visualizeStateFor('g2').tabs[0].revision, 4, 'a reload missed during the gap remounts');
    assert.deepEqual(visualizeStateFor('g3').tabs, []);
    assert.deepEqual(reveals, [], 'no version moved and no panel was remembered open: nothing is revealed');
  } finally {
    stop();
  }
});

test('a link the user clicks in a pane opens like a chat web link; a script-posted one opens nothing', (t) => {
  const requests = [];
  const external = [];
  const stop = onBrowserPageRevealRequested((request) => requests.push(request));
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousWindow = globalThis.window;
  const activation = { isActive: false };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userActivation: activation } });
  globalThis.window = { mixdogDesktop: { openExternal: async (url) => external.push(url) } };
  t.after(() => {
    stop();
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    globalThis.window = previousWindow;
  });
  openVisualizePageLink('s3', 'https://example.com/');
  assert.deepEqual(requests, [], 'no user activation');
  activation.isActive = true;
  openVisualizePageLink('s3', 'https://example.com/');
  assert.deepEqual(requests, [{ sessionId: 's3', url: 'https://example.com/' }]);
  // Ctrl/Cmd-click, or no browser pane to reveal: the system browser takes it.
  openVisualizePageLink('s3', 'https://example.net/', true);
  stop();
  openVisualizePageLink('s3', 'https://example.org/');
  assert.deepEqual(requests.length, 1);
  assert.deepEqual(external, ['https://example.net/', 'https://example.org/']);
});

test('startup hydration does not resurrect a tab closed by a live event while the initial snapshot is in flight', async (t) => {
  const React = await import('react');
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { dom, root } = installTestDom(t, { rootId: 'root' });
  resyncVisualizeStates([]);
  resetVisualizePanelMemory();
  let pushEvent;
  let resolveStartup;
  dom.window.mixdogDesktop = {
    onVisualizeChanged: (listener) => {
      pushEvent = listener;
      return () => {
        pushEvent = undefined;
      };
    },
    visualizeState: () =>
      new Promise((resolve) => {
        resolveStartup = resolve;
      }),
  };
  let available = null;
  function AvailabilityProbe() {
    available = useVisualizeAvailable();
    return null;
  }
  try {
    await act(async () => root.render(React.createElement(AvailabilityProbe)));
    assert.equal(typeof pushEvent, 'function', 'connect subscribed to live events');
    assert.equal(typeof resolveStartup, 'function', 'startup snapshot read is pending');
    assert.equal(available, false);

    // Live close arrives with no goneOpens while the startup snapshot is still in flight.
    await act(async () => {
      pushEvent({
        sessionId: 'boot-close-race',
        state: { sessionId: 'boot-close-race', tabs: [], active: null },
      });
    });
    assert.deepEqual(
      visualizeStateFor('boot-close-race').tabs.map((item) => item.id),
      []
    );
    assert.equal(available, false);

    // Older startup snapshot resolves carrying the now-closed tab: must not resurrect it.
    await act(async () => {
      resolveStartup([{ sessionId: 'boot-close-race', tabs: [tab], active: 'v1' }]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(
      visualizeStateFor('boot-close-race').tabs.map((item) => item.id),
      [],
      'closed tab is not resurrected by older startup snapshot'
    );
    assert.equal(available, false, 'useVisualizeAvailable stays false');
  } finally {
    await act(async () => root.unmount());
    resyncVisualizeStates([]);
    resetVisualizePanelMemory();
  }
});

test('genuine idle reclaim demotes inactive recent-reader pins while preserving active readers and rehydration past LRU cap', async (t) => {
  const React = await import('react');
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { SurfaceActiveContext } = await import('./surface-activity.ts');
  const { dom, root } = installTestDom(t, { rootId: 'root' });
  const makeState = (sessionId) => ({
    sessionId,
    active: 'v1',
    tabs: [
      {
        id: 'v1',
        label: `${sessionId}.html`,
        revision: 1,
        panes: [
          {
            kind: 'html',
            target: '',
            inline: { kind: 'html', source: `<p>${'d'.repeat(120_000)}</p>`, title: sessionId },
          },
        ],
      },
    ],
  });
  const activeId = 'idle-active';
  const inactiveRecentId = 'idle-recent';
  const overflowIds = Array.from({ length: EVICTED_SESSION_LRU_MAX + 5 }, (_, i) => `evict-cap-${i}`);
  let hostReads = 0;
  dom.window.mixdogDesktop = {
    visualizeState: async () => {
      hostReads += 1;
      return [makeState(overflowIds[0])];
    },
  };
  resyncVisualizeStates([]);
  resetVisualizePanelMemory();
  const emptied = [];
  const stopEmptied = onVisualizeEmptied((sessionId) => emptied.push(sessionId));
  function Reader({ sessionId }) {
    useVisualizeState(sessionId);
    return null;
  }
  try {
    applyVisualizeEvent({ sessionId: activeId, state: makeState(activeId) });
    applyVisualizeEvent({ sessionId: inactiveRecentId, state: makeState(inactiveRecentId) });
    // Visit inactiveRecentId then hide it (puts it in recentReaderSessions).
    await act(async () =>
      root.render(
        React.createElement(
          SurfaceActiveContext.Provider,
          { value: true },
          React.createElement(Reader, { sessionId: inactiveRecentId })
        )
      )
    );
    await act(async () =>
      root.render(
        React.createElement(
          SurfaceActiveContext.Provider,
          { value: false },
          React.createElement(Reader, { sessionId: inactiveRecentId })
        )
      )
    );
    // Keep activeId mounted & active.
    await act(async () =>
      root.render(
        React.createElement(
          SurfaceActiveContext.Provider,
          { value: true },
          React.createElement(Reader, { sessionId: activeId })
        )
      )
    );

    // Ordinary budget trim keeps inactive recent-reader pin for transient switches.
    enforceRendererCacheBudget(0);
    assert.equal(visualizeStateFor(inactiveRecentId).tabs.length, 1, 'ordinary trim keeps transient recent-reader pin');
    assert.equal(visualizeStateFor(activeId).tabs.length, 1);

    // Genuine idle reclaim demotes inactive recent-reader pin while keeping active reader pinned.
    _runIdleReclaimForTest();
    assert.equal(visualizeStateFor(inactiveRecentId).tabs.length, 0, 'idle reclaim demotes inactive recent-reader pin');
    assert.equal(isVisualizeStateRehydrating(inactiveRecentId), true);
    assert.equal(visualizeStateFor(activeId).tabs.length, 1, 'active reader remains pinned on idle reclaim');

    // Reclaiming > EVICTED_SESSION_LRU_MAX sessions compacts oldest metadata without announcing closed tabs
    // and preserves on-demand host rehydration when returning to the oldest session.
    for (const id of overflowIds) applyVisualizeEvent({ sessionId: id, state: makeState(id) });
    enforceRendererCacheBudget(0);
    assert.deepEqual(emptied, [], 'cache eviction must not falsely announce tab closure');
    assert.equal(isVisualizeStateRehydrating(overflowIds[0]), true, 'oldest evicted session stays rehydratable');
    assert.equal(isVisualizeStateRehydrating(overflowIds.at(-1)), true, 'newest evicted entry retained');

    await act(async () =>
      root.render(
        React.createElement(
          SurfaceActiveContext.Provider,
          { value: true },
          React.createElement(Reader, { sessionId: overflowIds[0] })
        )
      )
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(hostReads, 1, 'returning to compacted oldest evicted session fetches host snapshot');
    assert.equal(visualizeStateFor(overflowIds[0]).tabs.length, 1, 'oldest session rehydrates tabs on return');
    assert.equal(isVisualizeStateRehydrating(overflowIds[0]), false);
    assert.deepEqual(emptied, [], 'rehydrated session never emits emptied');
  } finally {
    stopEmptied();
    await act(async () => root.unmount());
    for (const id of [activeId, inactiveRecentId, ...overflowIds]) releaseVisualizeSession(id);
    resyncVisualizeStates([]);
    resetVisualizePanelMemory();
  }
});

test('the values set on a page outlast the compaction of its evicted session; its declared controls do not', () => {
  resetVisualizePanelMemory();
  resyncVisualizeStates([]);
  resetVisualizeTweakStore();
  const ids = Array.from({ length: EVICTED_SESSION_LRU_MAX + 1 }, (_, i) => `compacted-${i}`);
  try {
    for (const sessionId of ids) applyVisualizeEvent({ sessionId, state: { sessionId, active: 'v1', tabs: [tab] } });
    const block = JSON.stringify([
      { id: 'size', type: 'range', var: '--size', min: 10, max: 20, step: 2, default: 14 },
    ]);
    const [size] = setVisualizeTweakDefs(ids[0], 'v1', 0, block).tweaks;
    setVisualizeTweakValue(ids[0], 'v1', 0, 1, size, '18');
    enforceRendererCacheBudget(0);
    assert.deepEqual(visualizePaneTweaks(ids[0], 'v1', 0), [], 'it was compacted');
    assert.deepEqual(visualizeTweakValues(ids[0], 'v1', 0, 1), { size: '18' });
  } finally {
    for (const sessionId of ids) releaseVisualizeSession(sessionId);
    resetVisualizePanelMemory();
    resetVisualizeTweakStore();
  }
});
