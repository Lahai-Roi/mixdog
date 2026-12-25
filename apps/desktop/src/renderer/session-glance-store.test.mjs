import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S10: publishSessionGlances updates maps in place and useSessionTitle ignores working/preview churn', async (t) => {
  const { document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node'],
  });
  const { publishSessionGlances, useSessionGlance, useSessionTitle } = await import('./session-glance-store.ts');

  const sessions = Array.from({ length: 100 }, (_, i) => ({
    id: `gl-${i}`,
    title: `Title ${i}`,
    preview: `Preview ${i}`,
    working: false,
    compactCount: 0,
  }));
  publishSessionGlances(sessions);

  let titleRenders = 0;
  let glanceRenders = 0;
  function TitleProbe() {
    titleRenders += 1;
    return React.createElement('span', null, useSessionTitle('gl-0', 'Untitled'));
  }
  function GlanceProbe() {
    glanceRenders += 1;
    const glance = useSessionGlance('gl-1');
    return React.createElement('span', null, glance?.title ?? '');
  }

  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });
  await act(async () =>
    root.render(React.createElement(React.Fragment, null, React.createElement(TitleProbe), React.createElement(GlanceProbe)))
  );
  titleRenders = 0;
  glanceRenders = 0;

  // 1) Count Map.prototype.set writes during a 1-session update out of 100 sessions.
  let mapSets = 0;
  const origSet = Map.prototype.set;
  Map.prototype.set = function countedSet(k, v) {
    mapSets += 1;
    return origSet.call(this, k, v);
  };
  try {
    const updated = sessions.map((s, idx) => (idx === 50 ? { ...s, preview: 'Changed 50' } : s));
    await act(async () => publishSessionGlances(updated));
  } finally {
    Map.prototype.set = origSet;
  }
  // Before fix: copies both glances (100) and compactEpochs (100) = 200 Map.set calls.
  // After fix: updates only the 1 changed entry in place (<= 5 Map.set calls).
  assert.ok(mapSets <= 5, `expected in-place update (<=5 Map.set calls for 1/100 changed), got ${mapSets}`);
  assert.equal(titleRenders, 0);
  assert.equal(glanceRenders, 0);

  // 2) Toggling working/preview on gl-0 without changing title must not re-render useSessionTitle('gl-0').
  for (let i = 1; i <= 5; i += 1) {
    const next = sessions.map((s, idx) =>
      idx === 0 ? { ...s, working: i % 2 === 1, preview: `Stream ${i}` } : s
    );
    await act(async () => publishSessionGlances(next));
  }
  assert.equal(titleRenders, 0, `useSessionTitle re-rendered ${titleRenders} times when only working/preview changed`);

  // 3) Changing gl-0's title DOES update useSessionTitle('gl-0').
  await act(async () =>
    publishSessionGlances(sessions.map((s, idx) => (idx === 0 ? { ...s, title: 'Renamed 0' } : s)))
  );
  assert.equal(titleRenders, 1);
  assert.match(document.getElementById('root').textContent, /Renamed 0/);
});

test('S10: TurnChangesCard and useSessionDiffTurn do not re-render on non-items streaming frames when needsCounts is true', async (t) => {
  const { document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'MutationObserver'],
  });
  const scheduled = new Map();
  let nextFrame = 1;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrame++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    scheduled.delete(id);
  };
  const flushFrames = async () => {
    const batch = [...scheduled.values()];
    scheduled.clear();
    await act(async () => {
      for (const cb of batch) cb(performance.now());
    });
  };

  const sessionId = 'diff-turn-s10';
  window.mixdogDesktop = {
    invokeCapability: async ({ capability }) => {
      if (capability === 'getTurnChanges') {
        return {
          ok: true,
          value: {
            status: 'ready',
            checkpointId: 'cp-1',
            root: '/repo',
            files: [{ path: '/outside/a.txt', status: 'modified', additions: 0, deletions: 0, unmeasured: true }],
          },
        };
      }
      return { ok: true, value: null };
    },
  };

  const { defaultSessionLaneStore: store } = await import('./session-lane-store.ts');
  const { useSessionDiffTurn } = await import('./use-session-diff-turn.ts');
  const { TurnChangesCard, TurnChangesContext } = await import('./TurnChangesCard.tsx');
  store.setShownSessionIds([sessionId]);
  const stableItems = [{ id: 't-1', kind: 'tool', tool: 'edit', path: '/outside/a.txt' }];
  store.apply({
    sessionId,
    contentRevision: 1,
    frameSource: 'live',
    snapshot: {
      sessionId,
      items: stableItems,
      streamingTail: { id: 'm-1', text: 'chunk-0', streaming: true },
    },
  });

  let renders = 0;
  let cardRenders = 0;
  let lastRowsCount = 0;
  function Probe() {
    renders += 1;
    const turn = useSessionDiffTurn({
      sessionId,
      checkpointId: 'cp-1',
      boundary: 'b-1',
      visualized: undefined,
      want: null,
    });
    lastRowsCount = turn.rows.length;
    return null;
  }
  const surface = { sessionId, busy: false, turnRunning: false };
  const turnChanges = { checkpointId: 'cp-1', boundary: 'b-1' };

  const host = document.getElementById('root');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    store.setShownSessionIds([]);
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    restore();
  });

  await act(async () =>
    root.render(
      React.createElement(
        TurnChangesContext.Provider,
        { value: surface },
        React.createElement(Probe),
        React.createElement(
          React.Profiler,
          {
            id: 'turn-changes-card',
            onRender: () => {
              cardRenders += 1;
            },
          },
          React.createElement(TurnChangesCard, { turnChanges })
        )
      )
    )
  );
  for (let attempt = 0; attempt < 5 && (lastRowsCount === 0 || !host.textContent.includes('a.txt')); attempt += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  assert.equal(lastRowsCount, 1, 'turnChanges loaded with unmeasured file');
  assert.match(host.textContent, /a\.txt/, 'TurnChangesCard mounted and rendered the unmeasured file');
  renders = 0;
  cardRenders = 0;

  // 5 streamingTail updates that keep `items` identical must not re-render TurnChangesCard or useSessionDiffTurn.
  for (let i = 1; i <= 5; i += 1) {
    await act(async () =>
      store.apply({
        sessionId,
        contentRevision: i + 1,
        frameSource: 'live',
        snapshot: {
          sessionId,
          items: stableItems,
          streamingTail: { id: 'm-1', text: `chunk-${i}`, streaming: true },
        },
      })
    );
    await flushFrames();
  }
  assert.equal(renders, 0, `useSessionDiffTurn re-rendered ${renders} times across 5 streamingTail-only frames`);
  assert.equal(cardRenders, 0, `TurnChangesCard re-rendered ${cardRenders} times across 5 streamingTail-only frames`);

  // When `items` actually changes, both TurnChangesCard and useSessionDiffTurn must still update.
  await act(async () =>
    store.apply({
      sessionId,
      contentRevision: 7,
      frameSource: 'live',
      snapshot: {
        sessionId,
        items: [...stableItems, { id: 't-2', kind: 'tool', tool: 'edit', path: '/outside/a.txt' }],
        streamingTail: { id: 'm-1', text: 'chunk-6', streaming: true },
      },
    })
  );
  await flushFrames();
  assert.ok(renders >= 1, 'useSessionDiffTurn updates when items change');
  assert.ok(cardRenders >= 1, 'TurnChangesCard updates when items change');
});
