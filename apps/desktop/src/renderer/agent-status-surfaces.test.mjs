import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

// react-dom's one-time event-support detection needs a DOM at import time.
const { restore: restoreBootstrapDom } = installTestDom(null);
after(restoreBootstrapDom);
const [
  { desktopAgentActivityState, desktopAgentFailureReason },
  { agentElapsedText },
  { ComposerDock },
  { defaultSessionLaneStore },
  { clearBranchSegmentCache },
  { resetDismissedShellJobsCache },
  { LiveActivity },
  { resetBotOrder, setGroupHidden },
] = await Promise.all([
  import('../shared/agent-activity.ts'),
  import('./agent-row-meta.ts'),
  import('./ComposerDock.tsx'),
  import('./session-lane-store.ts'),
  import('./WorktreeIslandSegment.tsx'),
  import('./background-jobs-dismissed-store.ts'),
  import('./transcript-status.tsx'),
  import('./bot-order-store.ts'),
]);

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

function mount(t, host) {
  // The Agents section is hidden by default; these tests opt in like a user.
  resetBotOrder();
  setGroupHidden('agents', false);
  const { dom, root } = installTestDom(t, {
    jsdom: { url: 'http://localhost/' },
    expose: [
      'HTMLElement',
      'Element',
      'Node',
      'KeyboardEvent',
      'MouseEvent',
      'MutationObserver',
      'navigator',
      'getComputedStyle',
    ],
    globals: {
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    },
    rootId: 'root',
  });
  t.after(resetBotOrder);
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.requestAnimationFrame = (callback) => dom.window.setTimeout(() => callback(Date.now()), 16);
  dom.window.cancelAnimationFrame = (id) => dom.window.clearTimeout(id);
  // Every subscriber of the window's sections hears the pool, as the core's pushes reach each one.
  const poolListeners = new Set();
  let poolRows = [];
  dom.window.mixdogDesktop = {
    listAgentPool: async () => poolRows,
    subscribeAgentPool: (listener) => {
      poolListeners.add(listener);
      return () => poolListeners.delete(listener);
    },
    ...host,
  };
  clearBranchSegmentCache();
  resetDismissedShellJobsCache();
  t.after(() => defaultSessionLaneStore.clear());
  const publishPool = (rows) =>
    act(async () => {
      poolRows = rows;
      for (const listener of [...poolListeners]) listener(rows);
    });
  return { root, document: dom.window.document, window: dom.window, publishPool };
}

const lead = {
  tag: 'lead:lead-a',
  agent: 'lead',
  sessionId: 'lead-a',
  ownerSessionId: 'lead-a',
  status: 'running',
  stage: 'running',
  startedAt: NOW - 60_000,
};
const worker = (tag, overrides = {}) => ({
  tag,
  agent: 'worker',
  sessionId: `s-${tag}`,
  ownerSessionId: 'lead-a',
  parentSessionId: 'lead-a',
  status: 'idle',
  stage: 'idle',
  startedAt: NOW - 50_000,
  idleSince: iso(NOW - 10_000),
  settledAt: iso(NOW - 10_000),
  ...overrides,
});

test('a failed or watchdog-stopped agent is failed with its reason, never a completion or a rest', () => {
  for (const status of ['failed', 'error', 'timeout', 'fail']) {
    assert.equal(desktopAgentActivityState({ status, stage: status }, { unread: true }), 'failed', status);
  }
  // Failure is classified before the generic finished bucket; a cancel still outranks it.
  assert.equal(desktopAgentActivityState({ status: 'cancelled', stage: 'error' }), 'cancelled');
  // The copied runtime phase never fails a worker whose lifecycle still runs.
  assert.equal(desktopAgentActivityState({ status: 'running', stage: 'error' }), 'running');
  assert.equal(desktopAgentFailureReason({ status: 'failed', failureReason: 'process-restart' }), 'process-restart');
  assert.equal(desktopAgentFailureReason({ status: 'failed', failureReason: 'stalled' }), 'stalled');
  assert.equal(desktopAgentFailureReason({ status: 'error' }), 'error');
  assert.equal(desktopAgentFailureReason({ status: 'idle', failureReason: 'stalled' }), '');
  const restarted = { status: 'failed', stage: 'failed', failureReason: 'process-restart' };
  assert.equal(agentElapsedText('failed', restarted, NOW), 'Failed');
  assert.equal(agentElapsedText('failed', { status: 'failed', failureReason: 'stalled' }, NOW), 'Failed');
});

test("the composer island's head reads as its segment, a failure is its row's state, and its foot has no Clean up", async (t) => {
  const { root, document, publishPool } = mount(t);
  await act(async () =>
    root.render(
      React.createElement(
        ComposerDock,
        {
          sessionId: 'lead-a',
          goalSubmissionId: '',
          showProjectSelector: false,
          reviewItems: [],
          reviewActive: true,
          reviewBusy: false,
          reviewSessionId: '',
          reviewCwd: '',
        },
        React.createElement('form', { className: 'composer' })
      )
    )
  );
  await publishPool([
    lead,
    worker('stalled', { status: 'failed', stage: 'failed', failureReason: 'stalled' }),
    worker('rested'),
    worker('busy', { status: 'running', stage: 'running', idleSince: null }),
  ]);
  const segment = () => document.querySelector('.composer-island-seg-agents');
  assert.doesNotMatch(segment().title, /failed/);
  await act(async () => segment().click());
  const row = (tag) => document.querySelector(`.agent-pool-row[data-agent-tag="${tag}"] .agent-activity-elapsed`);
  assert.equal(row('stalled').textContent, 'Just now');
  assert.equal(row('stalled').dataset.state, 'failed');
  const failed = row('stalled').closest('.agent-pool-row');
  assert.match(failed.title, /Failed/);
  assert.ok(failed.querySelector('[data-glyph="failed"]'));
  assert.equal(failed.querySelector('.agent-row-worked')?.textContent, '0:40');
  assert.ok(failed.querySelector('.agent-row-meta-sep'));
  // "Agents 1 ●": the name, how many are in progress (the failed and the rested one are not), the mark; no state
  // counts beside it.
  assert.equal(document.querySelector('.composer-island-phead').textContent, 'Agents1');
  assert.ok(document.querySelector('.composer-island-phead .composer-island-head-count + .composer-island-mark-slot'));
  const broom = () => document.querySelector('.composer-island-phead button[aria-label="Clear finished"]');
  assert.equal(broom().nextElementSibling.className, 'composer-island-close');
  assert.equal(broom().title, 'Clear finished');
  assert.equal(broom().textContent, '');
  assert.ok(document.querySelector('.composer-island-panel-foot'));
  assert.equal(document.querySelector('.composer-island-panel-foot button'), null);
  await act(async () => broom().click());
  assert.deepEqual(islandAgentTags(document), ['busy']);
  assert.equal(broom(), null);
});

const islandAgentTags = (document) =>
  [...document.querySelectorAll('.composer-island .agent-pool-row')].map((node) => node.dataset.agentTag);

test('the live status line shows the published quiet state and escalates with Stop', async (t) => {
  const aborted = [];
  const { root, document } = mount(t, {
    abortSession: async (sessionId) => {
      aborted.push(sessionId);
    },
  });
  const snapshot = (quiet) => ({
    sessionId: 'lead-a',
    busy: true,
    spinner: { active: true, mode: 'requesting', startedAt: Date.now() - 700_000, outputTokens: 12_400, quiet },
  });
  await act(async () => root.render(React.createElement(LiveActivity, { snapshot: snapshot(null) })));
  assert.equal(document.querySelector('.live-activity-quiet'), null);
  assert.ok(document.querySelector('.live-activity-tokens'), 'tokens show while progress counts');
  const since = Date.now() - 150_000;
  await act(async () =>
    root.render(React.createElement(LiveActivity, { snapshot: snapshot({ since, wait: 'provider', warnMs: 600_000 }) }))
  );
  const quiet = document.querySelector('.live-activity-quiet');
  assert.match(quiet.textContent, /waiting on provider/);
  assert.equal(quiet.querySelector('.quiet-cue-stop'), null);
  assert.ok(document.querySelector('.live-activity-tokens'), 'the token count stays beside the cue');
  await act(async () =>
    root.render(
      React.createElement(LiveActivity, {
        snapshot: snapshot({ since: Date.now() - 650_000, wait: 'provider', warnMs: 600_000 }),
      })
    )
  );
  assert.equal(document.querySelector('.live-activity-quiet').dataset.escalated, 'true');
  await act(async () => document.querySelector('.live-activity-quiet .quiet-cue-stop').click());
  assert.deepEqual(aborted, ['lead-a']);
});

test('AgentsPanel does not subscribe to the 1s clock when no agent is running and only ticks running leaves', async (t) => {
  const { AgentsPanel } = await import('./island-agent-list.tsx');
  const { islandAgentRows } = await import('./agent-activity-model.ts');
  const { root, document, window } = mount(t);
  const intervals = new Set();
  const origSetInterval = window.setInterval;
  const origClearInterval = window.clearInterval;
  window.setInterval = (fn, ms) => {
    const id = origSetInterval(fn, ms);
    intervals.add(id);
    return id;
  };
  window.clearInterval = (id) => {
    intervals.delete(id);
    return origClearInterval(id);
  };
  const emptyUsage = {
    agentTokens: null,
    cacheHitRate: null,
    costUsd: null,
    costFloor: false,
    agentsFloor: false,
    agentRowTokens: new Map(),
    agentRowFloors: new Set(),
  };
  const settledPool = [lead, worker('rested')];
  await act(async () =>
    root.render(
      React.createElement(AgentsPanel, {
        sessionId: 'lead-a',
        agents: islandAgentRows(settledPool, 'lead-a'),
        shellKeys: null,
        usage: emptyUsage,
        onClose() {},
      })
    )
  );
  assert.equal(intervals.size, 0, 'no running agent rows -> no 1s clock interval registered');

  const runningPool = [
    lead,
    worker('busy', { status: 'running', stage: 'running', idleSince: null, turnStartedAt: NOW - 5_000 }),
  ];
  await act(async () =>
    root.render(
      React.createElement(AgentsPanel, {
        sessionId: 'lead-a',
        agents: islandAgentRows(runningPool, 'lead-a'),
        shellKeys: null,
        usage: emptyUsage,
        onClose() {},
      })
    )
  );
  assert.ok(intervals.size > 0, 'running leaf subscribes to 1s clock');
  assert.match(document.querySelector('.agent-activity-elapsed')?.textContent ?? '', /\d+:\d+/);
});

test('AgentsPanel shows model · steps · elapsed while active and model · worked · relative age when finished (keeping h:mm:ss past 1h)', async (t) => {
  const { AgentsPanel } = await import('./island-agent-list.tsx');
  const { islandAgentRows } = await import('./agent-activity-model.ts');
  const { root, document } = mount(t);
  const baseNow = Date.now();
  const emptyUsage = {
    agentTokens: null,
    cacheHitRate: null,
    costUsd: null,
    costFloor: false,
    agentsFloor: false,
    agentRowTokens: new Map(),
    agentRowFloors: new Set(),
  };
  const pool = [
    lead,
    worker('active-long', {
      status: 'running',
      stage: 'running',
      idleSince: null,
      settledAt: null,
      provider: 'anthropic',
      model: 'claude-opus',
      turnStartedAt: baseNow - (3_600_000 + 309_000),
      todo: { total: 5, completed: 2, current: 'Check layout' },
    }),
    worker('done-long', {
      status: 'idle',
      stage: 'idle',
      provider: 'anthropic',
      model: 'claude-fable',
      turnStartedAt: baseNow - (3_600_000 + 309_000 + 300_000),
      settledAt: iso(baseNow - 300_000),
      idleSince: iso(baseNow - 300_000),
    }),
  ];
  await act(async () =>
    root.render(
      React.createElement(AgentsPanel, {
        sessionId: 'lead-a',
        agents: islandAgentRows(pool, 'lead-a'),
        shellKeys: null,
        usage: emptyUsage,
        onClose() {},
      })
    )
  );
  const readMeta = (tag) => {
    const status = document.querySelector(`.agent-pool-row[data-agent-tag="${tag}"] .agent-activity-status`);
    return {
      model: status.querySelector('.agent-row-model')?.textContent ?? '',
      steps: status.querySelector('.agent-row-steps')?.textContent ?? '',
      worked: status.querySelector('.agent-row-worked')?.textContent ?? '',
      elapsed: status.querySelector('.agent-activity-elapsed')?.textContent ?? '',
      seps: status.querySelectorAll('.agent-row-meta-sep').length,
    };
  };
  const active = readMeta('active-long');
  assert.match(active.model, /opus/i);
  assert.equal(active.steps, '2/5');
  assert.equal(active.worked, '');
  assert.match(active.elapsed, /^1:05:0\d$/);
  assert.equal(active.seps, 2);

  const done = readMeta('done-long');
  assert.match(done.model, /fable/i);
  assert.equal(done.steps, '');
  assert.equal(done.worked, '1:05:09');
  assert.equal(done.elapsed, '5m ago');
  assert.equal(done.seps, 2);
});

test("a finished agent's worked time reads the pool's kept lastTurnStartedAt before startedAt, and it never marks the row active", async (t) => {
  const { AgentsPanel } = await import('./island-agent-list.tsx');
  const { islandAgentRows } = await import('./agent-activity-model.ts');
  const { root, document } = mount(t);
  const baseNow = Date.now();
  const emptyUsage = {
    agentTokens: null,
    cacheHitRate: null,
    costUsd: null,
    costFloor: false,
    agentsFloor: false,
    agentRowTokens: new Map(),
    agentRowFloors: new Set(),
  };
  const pool = [
    lead,
    worker('kept-turn', {
      startedAt: baseNow - 900_000,
      turnStartedAt: null,
      lastTurnStartedAt: iso(baseNow - 130_000),
      settledAt: iso(baseNow - 10_000),
      idleSince: iso(baseNow - 10_000),
    }),
  ];
  await act(async () =>
    root.render(
      React.createElement(AgentsPanel, {
        sessionId: 'lead-a',
        agents: islandAgentRows(pool, 'lead-a'),
        shellKeys: null,
        usage: emptyUsage,
        onClose() {},
      })
    )
  );
  const status = document.querySelector('.agent-pool-row[data-agent-tag="kept-turn"] .agent-activity-status');
  assert.equal(status.querySelector('.agent-row-worked')?.textContent, '2:00');
  assert.notEqual(status.querySelector('.agent-activity-elapsed')?.dataset.state, 'running');

  // A reused agent whose turn ended in the millisecond it began worked for no time, not since its spawn.
  const instant = iso(baseNow - 10_000);
  const instantPool = [
    lead,
    worker('instant-turn', {
      startedAt: baseNow - 900_000,
      turnStartedAt: null,
      lastTurnStartedAt: instant,
      settledAt: instant,
      idleSince: instant,
    }),
  ];
  await act(async () =>
    root.render(
      React.createElement(AgentsPanel, {
        sessionId: 'lead-a',
        agents: islandAgentRows(instantPool, 'lead-a'),
        shellKeys: null,
        usage: emptyUsage,
        onClose() {},
      })
    )
  );
  const instantRow = document.querySelector('.agent-pool-row[data-agent-tag="instant-turn"]');
  assert.ok(instantRow);
  assert.equal(instantRow.querySelector('.agent-row-worked'), null);
  assert.doesNotMatch(instantRow.textContent, /14:5\d/);
});

test('an agent row draws a worked time only for a turn whose start is known, and no separator before nothing', async (t) => {
  const { AgentsPanel } = await import('./island-agent-list.tsx');
  const { islandAgentRows } = await import('./agent-activity-model.ts');
  const { root, document } = mount(t);
  const baseNow = Date.now();
  const usage = {
    agentTokens: null,
    cacheHitRate: null,
    costUsd: null,
    costFloor: false,
    agentsFloor: false,
    agentRowTokens: new Map(),
    agentRowFloors: new Set(),
  };
  const show = (workers) =>
    act(async () =>
      root.render(
        React.createElement(AgentsPanel, {
          sessionId: 'lead-a',
          agents: islandAgentRows([lead, ...workers], 'lead-a'),
          shellKeys: null,
          usage,
          onClose() {},
        })
      )
    );
  const row = (tag) => document.querySelector(`.agent-pool-row[data-agent-tag="${tag}"]`);
  const working = (tag, turnStartedAt) =>
    worker(tag, {
      status: 'running',
      stage: 'running',
      idleSince: null,
      settledAt: null,
      provider: 'anthropic',
      model: 'claude-opus',
      startedAt: baseNow - 900_000,
      turnStartedAt,
    });
  const finished = (tag, extra) =>
    worker(tag, {
      startedAt: baseNow - 900_000,
      turnStartedAt: null,
      settledAt: iso(baseNow - 10_000),
      idleSince: iso(baseNow - 10_000),
      ...extra,
    });

  await show([
    working('told-unknown', baseNow - 130_000),
    working('older-core', baseNow - 130_000),
    working('no-start', null),
  ]);
  assert.ok(row('told-unknown').querySelector('.agent-row-meta-sep'), 'before a clock');
  assert.equal(row('no-start').querySelector('.agent-activity-elapsed').textContent, '');
  assert.equal(row('no-start').querySelector('.agent-row-meta-sep'), null);

  await show([
    finished('told-unknown', { lastTurnStartedAt: null }),
    finished('older-core', {}),
    finished('older-core-unseen', {}),
  ]);
  assert.equal(row('told-unknown').querySelector('.agent-row-worked'), null);
  assert.equal(row('older-core').querySelector('.agent-row-worked').textContent, '2:00', 'the remembered start');
  assert.equal(row('older-core-unseen').querySelector('.agent-row-worked').textContent, '14:50', 'the spawn time');
});
