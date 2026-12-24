import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

let blocked = true;
registerHooks({
  resolve(specifier, context, next) {
    if (blocked && specifier.includes('SessionGoalIsland')) throw new Error('chunk not found');
    return next(specifier, context);
  },
});

const { root, document } = installTestDom(null, { rootId: 'root', expose: ['Node', 'HTMLElement'] });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
const { PaneGoalIsland } = await import('./app-snapshot-views.tsx');
const { createBootSurfaceBarrier } = await import('./boot-metrics.ts');
const { defaultSessionLaneStore } = await import('./session-lane-store.ts');

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
const show = (sessionId) =>
  act(async () => root.render(sessionId ? React.createElement(PaneGoalIsland, { sessionId, hidden: false }) : null));
const plan = {
  phases: [{ name: 'Plan', tasks: [{ content: 'step', status: 'completed' }] }],
  completed: 1,
  total: 1,
};

test('a goal chunk that fails to load leaves the 0/0 segment, blocks no boot, and is asked for again on a press', async (t) => {
  const barrier = createBootSurfaceBarrier();
  t.after(async () => {
    await act(async () => root.unmount());
    barrier.dispose();
    defaultSessionLaneStore.clear();
  });
  await show('empty');
  assert.equal(document.querySelector('.session-goal-progress')?.textContent, '0/0');
  assert.ok(
    window.__mixdogBootMetrics.some((entry) => entry.surface === 'goal-island'),
    'the segment drawn at 0/0 is tracked'
  );
  await settle();
  assert.equal(document.querySelector('.session-goal-progress')?.textContent, '0/0');
  assert.deepEqual(barrier.getSnapshot().pendingKeys, []);

  await act(async () =>
    defaultSessionLaneStore.apply({ sessionId: 'planned', snapshot: { sessionId: 'planned', todo: plan } })
  );
  await show('planned');
  await settle();
  assert.equal(document.querySelector('.session-goal-progress')?.textContent, '1/1');
  assert.deepEqual(barrier.getSnapshot().pendingKeys, [], 'a failed load holds no boot reveal');

  blocked = false;
  await act(async () => document.querySelector('.session-goal-trigger').click());
  for (let round = 0; round < 100 && !document.querySelector('.session-goal-drawer'); round += 1) await settle();
  assert.ok(document.querySelector('.session-goal-drawer'), 'the island itself');
});
