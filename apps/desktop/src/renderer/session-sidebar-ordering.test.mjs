import assert from 'node:assert/strict';
import test from 'node:test';

import { projectSessionOrdering, rowsOfIds } from './session-sidebar-ordering.ts';

const session = (index, extra = {}) => ({
  id: `s${String(index).padStart(5, '0')}`,
  title: `title ${index}`,
  classification: 'task',
  updatedAt: 1000 + index,
  ...extra,
});
const catalog = (count) => Array.from({ length: count }, (_, index) => session(index));
const project = (sessions, previous) => projectSessionOrdering(sessions, true, true, null, previous);
const idsOf = (projection) => projection.allIds;

test('a title-only change keeps the ordering projection and shows the new title', () => {
  const sessions = catalog(2000);
  const first = project(sessions);
  const changed = sessions.slice();
  changed[5] = { ...sessions[5], title: 'renamed' };
  const second = project(changed, first);
  assert.equal(second, first);
  assert.equal(second.allIds, first.allIds);
  assert.equal(second.activityIds, first.activityIds);
  assert.equal(second.favoriteIds, first.favoriteIds);
  const byId = new Map(changed.map((row) => [row.id, row]));
  assert.equal(rowsOfIds(second.allIds, byId).find((row) => row.id === sessions[5].id).title, 'renamed');
});

test('title-only timing (informational)', () => {
  const sessions = catalog(2000);
  const first = project(sessions);
  const changed = sessions.slice();
  changed[5] = { ...sessions[5], title: 'renamed' };
  const time = (run) => {
    const start = performance.now();
    for (let i = 0; i < 50; i += 1) run();
    return (performance.now() - start) / 50;
  };
  const full = time(() => project(changed));
  const kept = time(() => project(changed, first));
  assert.ok(kept < full, `title-only 2000 rows: full rebuild ${full.toFixed(3)}ms, kept ${kept.toFixed(3)}ms`);
});

test('ordering-relevant changes reorder', () => {
  const sessions = catalog(5);
  const first = project(sessions);
  assert.deepEqual(idsOf(first), ['s00004', 's00003', 's00002', 's00001', 's00000']);
  const next = (index, patch) => {
    const changed = sessions.slice();
    changed[index] = { ...sessions[index], ...patch };
    return project(changed, first);
  };
  const activity = next(0, { activityAt: 99999 });
  assert.notEqual(activity, first);
  assert.equal(idsOf(activity)[0], 's00000');
  const archived = next(4, { archived: true });
  assert.ok(!archived.activityIds.includes('s00004'));
  const pinned = next(2, { favorite: true });
  assert.deepEqual(pinned.favoriteIds, ['s00002']);
  assert.ok(!pinned.activityIds.includes('s00002'));
  const reclassified = next(3, { classification: 'chat' });
  assert.ok(!reclassified.allIds.includes('s00003'));
  const automation = next(1, { sourceType: 'schedule' });
  assert.ok(automation.activityIds.includes('s00001'));
  const agent = next(1, { agentSession: true });
  assert.ok(agent.allIds.includes('s00001'));
  assert.ok(!projectSessionOrdering(agent.source, true, false, null).allIds.includes('s00001'));
});

test('useCustomOrderSync memoizes list derivations and skips redundant syncs', async (t) => {
  const React = await import('react');
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { useCustomOrderSync } = await import('./session-sidebar-state.ts');
  const { root } = installTestDom(t, { rootId: 'root' });

  const updateCalls = [];
  const updateCustomOrders = (fn) => updateCalls.push(fn({}));
  const favs = [session(1, { favorite: true })];
  const live = [session(2), session(3)];
  const p1Rows = [session(4)];
  const p2Rows = [session(5)];
  let props = {
    sessionsReady: true,
    orderPrefs: { favorites: 'custom', sessions: 'recent' },
    activityFavoriteRows: favs,
    liveRows: live,
    activityProjectGroups: [
      { key: 'p1', rows: p1Rows },
      { key: 'p2', rows: p2Rows },
    ],
    updateCustomOrders,
  };
  function Harness(p) {
    useCustomOrderSync(p);
    return null;
  }
  await act(async () => root.render(React.createElement(Harness, props)));
  assert.equal(updateCalls.length, 1);

  // Re-render with identical inputs and a fresh orderPrefs object with the same field values.
  props = { ...props, orderPrefs: { favorites: 'custom', sessions: 'recent' } };
  await act(async () => root.render(React.createElement(Harness, props)));
  assert.equal(updateCalls.length, 1, 'same values do not re-sync');

  // Changing liveRows/activityProjectGroups while orderPrefs.sessions === 'recent' skips re-sync.
  props = {
    ...props,
    liveRows: [session(2), session(3), session(6)],
    activityProjectGroups: [{ key: 'p1', rows: p1Rows }],
  };
  await act(async () => root.render(React.createElement(Harness, props)));
  assert.equal(updateCalls.length, 1, 'inactive custom session lists do not re-sync');

  // Enabling custom sessions syncs liveRows and project lists.
  props = { ...props, orderPrefs: { favorites: 'custom', sessions: 'custom' } };
  await act(async () => root.render(React.createElement(Harness, props)));
  assert.equal(updateCalls.length, 2);
  assert.deepEqual(Object.keys(updateCalls[1]).sort(), ['favorites', 'project:p1', 'recent']);
});

test('useSessionRowReorder memoizes orderLists and visibleOrderIds on stable inputs', async (t) => {
  const React = await import('react');
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { useSessionRowReorder } = await import('./session-sidebar-state.ts');
  const { root } = installTestDom(t, { rootId: 'root' });

  const favoriteRows = [session(1, { favorite: true })];
  const recentRows = [session(2), session(3, { inheritedFromSessionId: 's00002' })];
  const p1Rows = [session(4)];
  const p2Rows = [session(5)];
  const projectOrders = new Map([
    ['p1', p1Rows],
    ['p2', p2Rows],
  ]);
  const projectRowLimits = new Map();
  const projectOpen = {};
  const results = [];
  const props = {
    favoriteRows,
    recentRows,
    recentOrder: recentRows,
    visibleRecentRowCount: 2,
    projectGroups: [
      { key: 'p1', rows: p1Rows },
      { key: 'p2', rows: p2Rows },
    ],
    projectOrders,
    projectRowLimits,
    projectOpen,
    orderPrefs: { favorites: 'custom', sessions: 'recent' },
    updateOrderPrefs() {},
    updateCustomOrders() {},
  };
  function Harness(p) {
    results.push(useSessionRowReorder(p).orderedIds);
    return null;
  }
  await act(async () => root.render(React.createElement(Harness, props)));
  await act(async () =>
    root.render(React.createElement(Harness, { ...props, orderPrefs: { favorites: 'custom', sessions: 'custom' } }))
  );
  assert.equal(results.length, 2);
  assert.equal(results[0], results[1], 'unrelated prop change preserves orderedIds reference');
  assert.deepEqual(results[0], ['favorites\ns00001', 'recent\ns00002', 'project:p1\ns00004', 'project:p2\ns00005']);

  // Collapsing one project updates visibleOrderIds and drops removed projects cleanly.
  await act(async () =>
    root.render(
      React.createElement(Harness, {
        ...props,
        projectOpen: { p2: false },
        projectGroups: [
          { key: 'p1', rows: p1Rows },
          { key: 'p2', rows: p2Rows },
        ],
      })
    )
  );
  assert.deepEqual(results[2], ['favorites\ns00001', 'recent\ns00002', 'project:p1\ns00004']);

  // Replacement rows after a project move and fork change invalidate only affected caches.
  const movedP1Rows = [];
  const movedP2Rows = [session(5), session(4)];
  const unlinkedRecentRows = [session(2), session(3)];
  await act(async () =>
    root.render(
      React.createElement(Harness, {
        ...props,
        recentRows: unlinkedRecentRows,
        recentOrder: unlinkedRecentRows,
        projectGroups: [
          { key: 'p1', rows: movedP1Rows },
          { key: 'p2', rows: movedP2Rows },
        ],
        projectOrders: new Map([
          ['p1', movedP1Rows],
          ['p2', movedP2Rows],
        ]),
      })
    )
  );
  assert.deepEqual(results[3], [
    'favorites\ns00001',
    'recent\ns00002',
    'recent\ns00003',
    'project:p2\ns00005',
    'project:p2\ns00004',
  ]);
});
