import assert from 'node:assert/strict';
import test from 'node:test';
import v8 from 'node:v8';
import React, { act } from 'react';

import { installTestDom } from './test-support/test-dom.mjs';
import { defaultSessionLaneStore } from './session-lane-store.ts';
import { useSessionJobs } from './session-jobs.ts';
import { dismissShellJobs, resetDismissedShellJobsCache } from './background-jobs-dismissed-store.ts';
import { sectionStoreFor } from './section-store.ts';

v8.setFlagsFromString('--expose-gc');
const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 30));
function installJobsHost(t) {
  const dom = installTestDom(t, { rootId: 'root', globals: { React } });
  const storage = new Map();
  const priorStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  resetDismissedShellJobsCache();
  window.mixdogDesktop = {
    sections: {
      snapshot: async () => ({
        status: 'ready',
        entries: [{ section: 'agentPool', key: null, revision: 1, value: [] }],
      }),
      subscribe: () => () => {},
    },
  };
  t.after(() => {
    defaultSessionLaneStore.clear();
    resetDismissedShellJobsCache();
    globalThis.localStorage = priorStorage;
  });
  return {
    ...dom,
    ready: () => sectionStoreFor(window.mixdogDesktop).ready(),
  };
}

test('S2: agent changes and dismissals in session B do not re-render session A jobs hook, while session A own agents update live', async (t) => {
  const { root } = installJobsHost(t);
  let listener = () => {};
  let rev = 1;
  const entry = (rows) => ({ section: 'agentPool', key: null, revision: ++rev, value: rows });
  const leadA = { sessionId: 'sess-a', ownerSessionId: 'sess-a', agent: 'lead', status: 'idle', createdAt: 10 };
  const leadB = { sessionId: 'sess-b', ownerSessionId: 'sess-b', agent: 'lead', status: 'idle', createdAt: 10 };
  const workerA = {
    sessionId: 'sub-a1',
    ownerSessionId: 'sess-a',
    parentSessionId: 'sess-a',
    tag: 'w-a1',
    agent: 'worker',
    status: 'running',
    stage: 'running',
    createdAt: 100,
    startedAt: 100,
  };
  const workerB = (patch = {}) => ({
    sessionId: 'sub-b1',
    ownerSessionId: 'sess-b',
    parentSessionId: 'sess-b',
    tag: 'w-b1',
    agent: 'worker',
    status: 'running',
    stage: 'running',
    createdAt: 200,
    startedAt: 200,
    ...patch,
  });

  window.mixdogDesktop = {
    sections: {
      snapshot: async () => ({
        status: 'ready',
        entries: [entry([leadA, workerA, leadB])],
      }),
      subscribe: (next) => {
        listener = next;
        return () => {};
      },
    },
  };
  await sectionStoreFor(window.mixdogDesktop).ready();

  const pushPool = async (rows) => {
    await act(async () => {
      listener({ kind: 'sections', changes: [{ section: 'agentPool', key: null, entry: entry(rows) }] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  let rendersA = 0;
  let observedA = null;
  function ProbeA({ usageShown }) {
    rendersA += 1;
    const jobs = useSessionJobs('sess-a', usageShown);
    observedA = {
      count: jobs.agentRows.length,
      running: jobs.agentRows.filter((row) => !row.finished).length,
      rows: jobs.agentRows,
    };
    return React.createElement('div', null, `${observedA.count}:${observedA.running}`);
  }

  await act(async () => root.render(React.createElement(ProbeA, { usageShown: true })));
  assert.equal(observedA.count, 1);
  assert.equal(observedA.running, 1);
  const initialRowsRef = observedA.rows;
  rendersA = 0;

  // 5 updates exclusively in session B (spawn, title change, finish, ledgerToken change, second worker).
  await pushPool([leadA, workerA, leadB, workerB()]);
  await pushPool([leadA, workerA, leadB, workerB({ title: 'Step 1' })]);
  await pushPool([leadA, workerA, leadB, workerB({ title: 'Step 2', ledgerToken: 'tok-b2' })]);
  await pushPool([leadA, workerA, leadB, workerB({ status: 'completed', stage: 'completed', settledAt: 500 })]);
  await pushPool([
    leadA,
    workerA,
    leadB,
    workerB({ status: 'completed', stage: 'completed', settledAt: 500 }),
    workerB({ sessionId: 'sub-b2', tag: 'w-b2', createdAt: 600 }),
  ]);

  assert.equal(rendersA, 0, `session A re-rendered ${rendersA} times for 5 unrelated session B updates`);
  assert.equal(observedA.rows, initialRowsRef, 'session A agentRows keeps identity across unrelated updates');

  // Dismissing a finished agent in session B also leaves session A untouched.
  await act(async () => dismissShellJobs('sess-b', ['agent:sub-b1@500']));
  assert.equal(rendersA, 0, 'dismissing in session B does not re-render session A');

  // Session A's own agent change updates live counts immediately.
  await pushPool([
    leadA,
    { ...workerA, status: 'completed', stage: 'completed', settledAt: 700 },
    leadB,
    workerB({ status: 'completed', stage: 'completed', settledAt: 500 }),
  ]);
  assert.equal(rendersA, 1, 'session A renders once for its own agent settling');
  assert.equal(observedA.count, 1);
  assert.equal(observedA.running, 0);
});

test('S2 item 5: /clear re-orders session agents immediately without stale ISLAND_ROWS cache', async (t) => {
  const { root, ready } = installJobsHost(t);
  let publishSection = null;
  let revision = 1;
  window.mixdogDesktop = {
    sections: {
      snapshot: async () => ({
        status: 'ready',
        entries: [{ section: 'agentPool', key: null, revision, value: [] }],
      }),
      subscribe: (listener) => {
        publishSection = listener;
        return () => {
          publishSection = null;
        };
      },
    },
  };
  await ready();
  const pushPool = async (rows) => {
    revision += 1;
    await act(async () => {
      publishSection?.({
        kind: 'sections',
        changes: [
          { section: 'agentPool', key: null, entry: { section: 'agentPool', key: null, revision, value: rows } },
        ],
      });
    });
  };

  let observedOrder = [];
  function Probe() {
    const jobs = useSessionJobs('sess-clear');
    observedOrder = jobs.agentRows.map((row) => row.node.agent.sessionId);
    return React.createElement('div', null, observedOrder.join(','));
  }

  const lead = { sessionId: 'sess-clear', ownerSessionId: 'sess-clear', agent: 'lead', status: 'running' };
  const wB = {
    sessionId: 'w-b',
    ownerSessionId: 'sess-clear',
    parentSessionId: 'sess-clear',
    tag: 'worker-b',
    agent: 'worker',
    status: 'running',
    createdAt: 200,
    startedAt: 200,
  };
  const wA = {
    sessionId: 'w-a',
    ownerSessionId: 'sess-clear',
    parentSessionId: 'sess-clear',
    tag: 'worker-a',
    agent: 'worker',
    status: 'running',
    createdAt: 100,
    startedAt: 100,
  };

  defaultSessionLaneStore.apply({
    sessionId: 'sess-clear',
    frameSource: 'live',
    snapshot: { sessionId: 'sess-clear', transcriptPositioned: true, transcriptClears: 0, items: [] },
  });
  await act(async () => root.render(React.createElement(Probe)));

  // List wB first, then add wA (earlier createdAt): remembered place order is [w-b, w-a].
  await pushPool([lead, wB]);
  await pushPool([lead, wB, wA]);
  assert.deepEqual(observedOrder, ['w-b', 'w-a'], 'remembered order before /clear');

  // /clear bumps transcriptClears without changing wB or wA row references in the pool.
  await act(async () => {
    defaultSessionLaneStore.apply({
      sessionId: 'sess-clear',
      frameSource: 'live',
      snapshot: { sessionId: 'sess-clear', transcriptPositioned: true, transcriptClears: 1, items: [] },
    });
    await nextFrame();
  });
  assert.deepEqual(observedOrder, ['w-a', 'w-b'], 'after /clear, agents re-order immediately without any pool change');
  // And after an unrelated pool update (wB and wA refs still unchanged), the post-clear order still holds.
  await pushPool([
    lead,
    wB,
    wA,
    { sessionId: 'other-1', ownerSessionId: 'sess-other', agent: 'worker', status: 'running', createdAt: 300 },
  ]);
  assert.deepEqual(observedOrder, ['w-a', 'w-b'], 'after /clear, agents stay re-ordered across unrelated pool updates');
});

test('S2 item 5: mounted session renews its slot in the 64-conversation place LRU across unrelated sessions', async (t) => {
  const { root, ready } = installJobsHost(t);
  let publishSection = null;
  let revision = 1;
  window.mixdogDesktop = {
    sections: {
      snapshot: async () => ({
        status: 'ready',
        entries: [{ section: 'agentPool', key: null, revision, value: [] }],
      }),
      subscribe: (listener) => {
        publishSection = listener;
        return () => {
          publishSection = null;
        };
      },
    },
  };
  await ready();
  const { islandAgentRows } = await import('./agent-activity-model.ts');
  const pushPool = async (rows) => {
    revision += 1;
    await act(async () => {
      publishSection?.({
        kind: 'sections',
        changes: [
          { section: 'agentPool', key: null, entry: { section: 'agentPool', key: null, revision, value: rows } },
        ],
      });
    });
  };

  let renders = 0;
  let observedOrder = [];
  function Probe() {
    renders += 1;
    const jobs = useSessionJobs('sess-lru');
    observedOrder = jobs.agentRows.map((row) => row.node.agent.sessionId);
    return React.createElement('div', null, observedOrder.join(','));
  }

  const lead = { sessionId: 'sess-lru', ownerSessionId: 'sess-lru', agent: 'lead', status: 'running' };
  const wB = {
    sessionId: 'lru-b',
    ownerSessionId: 'sess-lru',
    parentSessionId: 'sess-lru',
    tag: 'worker-b',
    agent: 'worker',
    status: 'running',
    createdAt: 200,
    startedAt: 200,
  };
  const wA = {
    sessionId: 'lru-a',
    ownerSessionId: 'sess-lru',
    parentSessionId: 'sess-lru',
    tag: 'worker-a',
    agent: 'worker',
    status: 'running',
    createdAt: 100,
    startedAt: 100,
  };

  await act(async () => root.render(React.createElement(Probe)));
  await pushPool([lead, wB]);
  await pushPool([lead, wB, wA]);
  assert.deepEqual(observedOrder, ['lru-b', 'lru-a'], 'initial remembered order');

  renders = 0;
  // Cycle 65 other conversations through the pool while sess-lru remains mounted with unchanged agents.
  for (let i = 0; i < 65; i += 1) {
    const otherId = `other-lru-${i}`;
    const otherLead = { sessionId: otherId, ownerSessionId: otherId, agent: 'lead', status: 'running' };
    const otherWorker = {
      sessionId: `other-w-${i}`,
      ownerSessionId: otherId,
      parentSessionId: otherId,
      tag: `w-${i}`,
      agent: 'worker',
      status: 'running',
      createdAt: 300 + i,
      startedAt: 300 + i,
    };
    const nextPool = [lead, wB, wA, otherLead, otherWorker];
    islandAgentRows(nextPool, otherId, true);
    await pushPool(nextPool);
  }
  assert.equal(renders, 0, 'sess-lru still skips re-renders for unrelated sessions');

  // Now update wB so sess-lru rebuilds its rows: its remembered order must still hold (not evicted).
  await pushPool([lead, { ...wB, status: 'completed', stage: 'completed', settledAt: 900 }, wA]);
  assert.deepEqual(observedOrder, ['lru-b', 'lru-a'], 'mounted session kept its LRU place across 65 other sessions');
});

test('a command that has just moved to the background locks the branch at once and is listed five seconds after it started', async (t) => {
  const { root, ready } = installJobsHost(t);
  await ready();
  const sessionId = 'jobs-listed-session';
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  let jobs = null;
  function Probe() {
    jobs = useSessionJobs(sessionId);
    return null;
  }
  defaultSessionLaneStore.apply({
    sessionId,
    frameSource: 'live',
    snapshot: {
      sessionId,
      shellJobs: {
        count: 2,
        jobs: [
          { taskId: 'new', command: 'rg x', startedAt: 999_000 },
          { taskId: 'long', command: 'npm test', startedAt: 900_000 },
        ],
        finished: [],
      },
      items: [],
    },
  });
  const listed = () => [jobs.jobRows.map((row) => row.taskId), jobs.listedShellCount, jobs.shellCount];
  await act(async () => root.render(React.createElement(Probe)));
  assert.deepEqual(listed(), [['long'], 1, 2]);
  await act(async () => t.mock.timers.tick(3_999));
  assert.deepEqual(listed(), [['long'], 1, 2]);
  await act(async () => t.mock.timers.tick(1));
  assert.deepEqual(listed(), [['new', 'long'], 2, 2]);
});
