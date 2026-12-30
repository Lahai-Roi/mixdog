import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

// Transitive component imports load react-dom before mount() runs. Give its
// one-time event-support detection a DOM; each test still owns a fresh window.
const { restore: restoreBootstrapDom } = installTestDom(null);
after(restoreBootstrapDom);
const [{ ComposerDock }, { clearBranchSegmentCache }, { defaultSessionLaneStore }, { t: translate }] =
  await Promise.all([
    import('./ComposerDock.tsx'),
    import('./WorktreeIslandSegment.tsx'),
    import('./session-lane-store.ts'),
    import('./i18n.ts'),
  ]);

function mount(t) {
  const { dom, root } = installTestDom(t, {
    expose: ['HTMLElement', 'Element', 'Node', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'getComputedStyle'],
    globals: {
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
    },
    rootId: 'root',
  });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.requestAnimationFrame = (callback) => dom.window.setTimeout(() => callback(Date.now()), 16);
  dom.window.cancelAnimationFrame = (id) => dom.window.clearTimeout(id);
  // The island lists agents from the same pool feed as the Agents window: the core's `agentPool` section.
  const pushes = new Set();
  let poolEntry = { section: 'agentPool', key: null, revision: 1, value: [] };
  dom.window.mixdogDesktop = {
    sections: {
      core: async () => false,
      snapshot: async () => ({ status: 'ready', entries: [poolEntry] }),
      subscribe: (listener) => {
        pushes.add(listener);
        return () => void pushes.delete(listener);
      },
    },
  };
  // The branch segment remembers each session's last workspace and menu.
  clearBranchSegmentCache();
  t.after(() => defaultSessionLaneStore.clear());
  const publishPool = (rows) =>
    act(async () => {
      poolEntry = { section: 'agentPool', key: null, revision: poolEntry.revision + 1, value: rows };
      for (const push of [...pushes])
        push({ kind: 'sections', changes: [{ section: 'agentPool', key: null, entry: poolEntry }] });
    });
  return { root, document: dom.window.document, window: dom.window, publishPool };
}

const poolAgent = (tag, overrides = {}) => ({
  tag,
  agent: 'worker',
  ownerSessionId: 'island-session',
  stage: 'running',
  status: 'running',
  startedAt: Date.now() - 5_000,
  ...overrides,
});

const dockProps = (overrides = {}) => ({
  sessionId: 'island-session',
  goalSubmissionId: '',
  showProjectSelector: false,
  reviewItems: [],
  reviewActive: true,
  reviewBusy: false,
  reviewSessionId: '',
  reviewCwd: '',
  children: React.createElement('form', { className: 'composer' }),
  ...overrides,
});

const publish = (snapshot) =>
  act(async () => {
    defaultSessionLaneStore.apply({
      sessionId: 'island-session',
      snapshot: { sessionId: 'island-session', ...snapshot },
    });
  });

test('the pill counts working agents; finished agents follow them and the Lead is not listed', async (t) => {
  const { root, document, publishPool } = mount(t);
  await act(async () => root.render(React.createElement(ComposerDock, dockProps())));
  const segment = () => document.querySelector('.composer-island-seg-agents');
  await publishPool([
    poolAgent('island-session', { agent: 'lead', sessionId: 'island-session', ownerSessionId: 'island-session' }),
    poolAgent('idle-a', { sessionId: 's-idle', stage: 'idle', status: 'idle' }),
    poolAgent('done-b', { sessionId: 's-done', stage: 'done', status: 'done' }),
    poolAgent('stop-c', { sessionId: 's-stop', stage: 'cancelled', status: 'cancelled' }),
    poolAgent('parent-d', { sessionId: 's-parent', stage: 'idle', status: 'idle' }),
    poolAgent('child-e', { sessionId: 's-child', parentSessionId: 's-parent' }),
  ]);
  // Those still at work only: the parent waiting on its child, and the child.
  assert.equal(segment().textContent, '2 agents');
  assert.ok(segment().querySelector('svg.composer-island-seg-icon'));
  assert.ok(segment().querySelector('.composer-island-pulse'));
  await act(async () => segment().click());
  const rows = [...document.querySelectorAll('.agent-pool-row')];
  assert.deepEqual(
    rows.map((row) => row.dataset.agentTag),
    ['parent-d', 'child-e', 'idle-a', 'done-b', 'stop-c']
  );
  assert.equal(rows[1].dataset.agentDepth, String(Number(rows[0].dataset.agentDepth) + 1));
  assert.equal(rows[0].querySelector('.agent-activity-elapsed').dataset.state, 'waiting');
  assert.equal(rows[4].querySelector('.agent-activity-elapsed').dataset.state, 'cancelled');
  assert.ok(rows[4].querySelector('[data-glyph="dropped"]'));
  // Everything finished: the word without a number, the idle mark, no pulse.
  await publishPool([
    poolAgent('idle-a', { sessionId: 's-idle', stage: 'idle', status: 'idle' }),
    poolAgent('done-b', { sessionId: 's-done', stage: 'done', status: 'done' }),
  ]);
  assert.equal(segment().textContent, translate('Agent'));
  assert.equal(segment().querySelector('.composer-island-seg-num'), null);
  assert.equal(segment().querySelector('.composer-island-pulse'), null);
  assert.ok(segment().querySelector('.composer-island-dot-idle'));
  assert.equal(
    document.querySelector('.composer-island-tab').textContent.includes(translate('Shell {{shell}}', { shell: 0 })),
    false
  );
});

test('a working agent stays listed through a transient idle/done phase and an unprovable lease, until it is idle', async (t) => {
  const { root, document, publishPool } = mount(t);
  await act(async () => root.render(React.createElement(ComposerDock, dockProps())));
  const lead = poolAgent('island-session', {
    agent: 'lead',
    sessionId: 'island-session',
    ownerSessionId: 'island-session',
    stage: 'idle',
    status: 'idle',
  });
  // The progress sweep copies the live runtime phase into the worker row: between
  // turns/steps that phase reads idle/done/error while the worker is still running.
  await publishPool([
    lead,
    poolAgent('between-a', { sessionId: 's-a', status: 'running', stage: 'idle' }),
    poolAgent('between-b', { sessionId: 's-b', status: 'running', stage: 'done' }),
    poolAgent('between-c', { sessionId: 's-c', status: 'running', stage: 'error' }),
    poolAgent('lease-d', { sessionId: 's-d', status: 'unknown', stage: 'unknown' }),
    poolAgent('settled-e', { sessionId: 's-e', status: 'idle', stage: 'idle' }),
  ]);
  assert.equal(document.querySelector('.composer-island-seg-agents').textContent, '4 agents');
  await act(async () => document.querySelector('.composer-island-seg-agents').click());
  assert.deepEqual(
    [...document.querySelectorAll('.agent-pool-row')].map((row) => row.dataset.agentTag),
    ['between-a', 'between-b', 'between-c', 'lease-d', 'settled-e']
  );
  await publishPool([
    lead,
    poolAgent('between-a', { sessionId: 's-a', status: 'idle', stage: 'idle' }),
    poolAgent('between-b', { sessionId: 's-b', status: 'running', stage: 'streaming' }),
  ]);
  assert.deepEqual(
    [...document.querySelectorAll('.agent-pool-row')].map((row) => [
      row.dataset.agentTag,
      row.querySelector('.agent-activity-elapsed').dataset.state,
    ]),
    [
      ['between-b', 'running'],
      ['between-a', 'idle'],
    ]
  );
});

test('a clean exit and a failure awaiting reports stay until cleared together without hiding running shells', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
  const { root, document } = mount(t);
  const now = Date.now();
  const finished = (id, exitCode, status) => ({
    taskId: id,
    command: `run ${id}`,
    status,
    exitCode,
    startedAt: now - 10_000,
    finishedAt: now,
  });
  await act(async () => root.render(React.createElement(ComposerDock, dockProps())));
  await publish({
    shellJobs: {
      count: 1,
      jobs: [{ taskId: 'auto-run', command: 'npm run dev', cwd: '/w/app', startedAt: now - 9_000 }],
      finished: [finished('auto-ok', 0, 'completed'), finished('auto-fail', 2, 'failed')],
    },
  });
  await act(async () => document.querySelector('.composer-island-seg-shell').click());
  const status = () =>
    [...document.querySelectorAll('.composer-island-row')].map((row) => [
      row.querySelector('.composer-island-shell-command').textContent,
      row.querySelector('.agent-activity-elapsed').textContent,
    ]);
  const [running, ...ended] = status();
  // A running row shows its clock in the right column, like an agent row.
  assert.equal(running[0], 'npm run dev');
  assert.match(running[1], /^0:0\d$/);
  assert.deepEqual(ended, [
    ['run auto-ok', translate('Island: Exited')],
    ['run auto-fail', translate('Failed')],
  ]);
  assert.equal(document.querySelector('.composer-island-shell-command').title, 'npm run dev\n/w/app');
  await act(async () => t.mock.timers.tick(5 * 60_000));
  assert.deepEqual(
    status().map(([command]) => command),
    ['npm run dev', 'run auto-ok', 'run auto-fail'],
    'no finished row leaves before its report is delivered'
  );
  assert.equal(document.querySelector('.composer-island-panel-foot'), null);
  const broom = () => document.querySelector('.composer-island-phead [data-kind="clear-finished"]');
  assert.equal(broom().getAttribute('aria-label'), translate('Clear finished'));
  assert.equal(broom().nextElementSibling.className, 'composer-island-close');
  await act(async () => broom().click());
  assert.deepEqual(
    status().map(([command]) => command),
    ['npm run dev']
  );
  assert.equal(broom(), null);
});

const worktreeWorkspace = (overrides = {}) => ({
  projectPath: '/repo',
  repoCommonDir: '/repo/.git',
  cwd: '/data/worktrees/fix-login',
  worktreeId: 'wt-1',
  branch: 'mixdog/fix-login',
  baseCommit: 'abc123',
  mergeTarget: 'main',
  revision: 4,
  transition: { state: 'idle', txId: null },
  ...overrides,
});
const islandBranch = (name, current = false) => ({ name, current, remote: false, upstream: '' });
const worktreeMenu = () => ({
  workspace: worktreeWorkspace(),
  branches: [islandBranch('main', true), islandBranch('mixdog/fix-login')],
  occupancy: [
    { branch: 'main', kind: 'current' },
    { branch: 'mixdog/fix-login', kind: 'session', sessionId: 'island-session' },
  ],
  retainedWorktree: null,
});

test('a yes to named ignored files covers those alone: new ones ask again and new work blocks', async (t) => {
  const { root, document, window } = mount(t);
  const calls = [];
  window.mixdogDesktop.invokeCapability = async (request) => {
    if (request.capability === 'getBranchMenu') return { value: worktreeMenu() };
    if (request.capability === 'getSessionReviewDiff') return { value: null };
    if (request.capability === 'previewWorktreeCleanup') return { value: { hasCandidates: true } };
    calls.push(request.args[0]);
    const refuse = (details) => {
      throw new Error(`WORKTREE_DIRTY: refused\n[worktree-details] ${JSON.stringify(details)}`);
    };
    // A second ignored file appears while the first question is open, then somebody saves work.
    if (calls.length === 1) refuse({ reason: 'ignored', count: 0, ignored: ['.env.local'], found: 'f1' });
    if (calls.length === 2) refuse({ reason: 'ignored', count: 0, ignored: ['.env.local', 'b.local'], found: 'f2' });
    if (calls.length === 3) refuse({ count: 1, found: 'f3' });
    return { value: { removed: { removed: true } } };
  };
  await act(async () => root.render(React.createElement(ComposerDock, dockProps({ workspace: worktreeWorkspace() }))));
  const popup = () => document.querySelector('.mx-dialog-card');
  const yes = () => act(async () => popup().querySelector('.mx-dialog-foot .is-danger').click());
  await act(async () => document.querySelector('.composer-island-seg-worktree').click());
  await act(async () => document.querySelector('.composer-island-branch-panel [data-action-id="remove"]').click());
  await yes();
  assert.match(popup().querySelector('.mx-dialog-text').textContent, /cannot be restored:\n\.env\.local$/);
  assert.deepEqual(calls, [{ expectedRevision: 4 }]);
  await yes();
  assert.deepEqual(calls[1], { expectedRevision: 4, confirmedFound: 'f1' });
  assert.match(popup().querySelector('.mx-dialog-text').textContent, /cannot be restored:\n\.env\.local\nb\.local$/);
  await yes();
  assert.deepEqual(calls[2], { expectedRevision: 4, confirmedFound: 'f2' });
  assert.equal(popup().querySelector('.mx-dialog-text').textContent, 'The worktree has uncommitted changes.');
  assert.equal(popup().querySelector('.mx-dialog-foot .is-danger'), null, 'the new work blocks the removal');
  assert.equal(calls.length, 3);
});
