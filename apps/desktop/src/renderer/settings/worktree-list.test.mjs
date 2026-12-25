// The worktree list reads the host again only after something may have changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from '../test-support/test-dom.mjs';

installTestDom(null, {
  expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent'],
  globals: {
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  },
});
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const calls = [];
let listFailure;
let listRead;
let deleteFailure;
const row = {
  id: 'fix-login',
  branch: 'fix-login',
  path: '/data/worktrees/fix-login',
  baseCommit: null,
  state: 'ready',
  projectPath: '/p/app',
  ownerSessionId: 's1',
  sharedSessionIds: [],
  retained: true,
  ownerLive: false,
  removable: false,
  dirty: 0,
  unmerged: 0,
  sizeBytes: 1024,
  sizeComplete: true,
  ownerTitle: 'Login fix',
  ownerArchived: false,
  cleanupReason: null,
};
window.mixdogDesktop = {
  invokeCapability: async ({ capability, args }) => {
    calls.push(capability);
    if (capability === 'getWorktreeSettings') {
      return {
        value: {
          newTaskDefault: 'branch',
          branchPrefix: '',
          sizeWarnBytes: 1,
          autoCleanup: true,
          maxWorktrees: 15,
          unusedDays: 30,
          cleanupArchived: true,
          deleteBranch: false,
        },
      };
    }
    if (capability === 'listWorktrees') {
      await listRead;
      if (listFailure) throw listFailure;
      return { value: [row] };
    }
    if (capability === 'deleteWorktree') {
      if (deleteFailure && !args[0].force) throw deleteFailure;
      return { value: { removed: { removed: true }, entryId: args[0].entryId } };
    }
    throw new Error(`unexpected ${capability}`);
  },
};
const { overrideConfirmAction } = await import('../app-confirm.tsx');
const { WorktreeList, worktreeRowState } = await import('./worktree-list.tsx');

const settle = () => act(() => new Promise((resolve) => setImmediate(resolve)));
const lists = () => calls.filter((name) => name === 'listWorktrees').length;
const deleteButton = () =>
  [...document.querySelectorAll('.worktree-actions button')].find((button) => button.textContent === 'Delete');
const cleanupButton = () =>
  [...document.querySelectorAll('.worktree-list button')].find((button) => button.textContent === 'Clean up now');

test('a retained merged worktree is called kept only when the list reports no cleanup selection', () => {
  const settings = { autoCleanup: true, cleanupArchived: true };
  assert.equal(worktreeRowState(row, settings).text, 'Merged · kept');
  assert.equal(worktreeRowState({ ...row, cleanupReason: undefined }, settings).text, 'Merged');
  assert.equal(worktreeRowState({ ...row, cleanupReason: 'age' }, settings).text, 'Merged · cleanup candidate');
  assert.equal(worktreeRowState({ ...row, ownerArchived: true }, settings).text, 'Merged · cleanup candidate');
  assert.equal(
    worktreeRowState({ ...row, retained: false, removable: true }, settings).text,
    'Merged · cleanup candidate'
  );
});

test('a cancelled delete reads nothing again; a confirmed one reloads the list once', async () => {
  const root = createRoot(document.getElementById('root'));
  let answer = false;
  overrideConfirmAction(() => answer);
  try {
    await act(async () => root.render(React.createElement(WorktreeList, { active: true })));
    await settle();
    assert.equal(lists(), 1);
    assert.match(document.querySelector('.worktree-session-link')?.textContent ?? '', /Login fix/);
    await act(async () => deleteButton().click());
    await settle();
    assert.equal(lists(), 1, 'cancelled: no reload (no folder walk)');
    assert.equal(calls.includes('deleteWorktree'), false);
    answer = true;
    await act(async () => deleteButton().click());
    await settle();
    assert.equal(calls.filter((name) => name === 'deleteWorktree').length, 1);
    assert.equal(lists(), 2);
  } finally {
    overrideConfirmAction(null);
    await act(async () => root.unmount());
  }
});

test('an external Git change refreshes the list and a failed read keeps the last known row', async () => {
  const root = createRoot(document.getElementById('root'));
  try {
    await act(async () => root.render(React.createElement(WorktreeList)));
    await settle();
    assert.equal(deleteButton()?.disabled, false);
    const read = Promise.withResolvers();
    listRead = read.promise;
    listFailure = new Error('could not read worktrees');
    await act(async () => window.dispatchEvent(new Event('mixdog:git-changed')));
    assert.equal(deleteButton()?.disabled, true, 'delete is disabled before the read completes');
    assert.equal(cleanupButton()?.disabled, true, 'cleanup is disabled before the read completes');
    await act(async () => read.resolve());
    assert.equal(deleteButton()?.disabled, true, 'a failed read cannot make the list current');
    assert.match(document.querySelector('.worktree-session-link')?.textContent ?? '', /Login fix/);
    // An untyped read failure heads the notice; its own error is behind Show details.
    const status = document.querySelector('.worktree-list [role="status"]');
    assert.match(status.textContent, /Could not refresh the worktree list\./);
    await act(async () => status.querySelector('[aria-expanded]').click());
    assert.match(status.querySelector('.error-notice-details').textContent, /could not read worktrees/);
  } finally {
    listRead = undefined;
    listFailure = undefined;
    await act(async () => root.unmount());
  }
});

test('a state change withdraws either delete confirmation before a stale approval can reach Git', async () => {
  for (const force of [false, true]) {
    const root = createRoot(document.getElementById('root'));
    const answer = Promise.withResolvers();
    const offered = Promise.withResolvers();
    const deletesBefore = calls.filter((name) => name === 'deleteWorktree').length;
    let questions = 0;
    deleteFailure = force ? Object.assign(new Error('dirty'), { code: 'WORKTREE_DIRTY' }) : undefined;
    overrideConfirmAction((_message, { signal }) => {
      if (++questions === 1 && force) return true;
      offered.resolve(signal);
      return answer.promise;
    });
    try {
      await act(async () => root.render(React.createElement(WorktreeList)));
      await settle();
      await act(async () => deleteButton().click());
      const signal = await offered.promise;
      await act(async () => window.dispatchEvent(new Event('mixdog:git-changed')));
      assert.equal(signal.aborted, true);
      await act(async () => answer.resolve(true));
      assert.equal(calls.filter((name) => name === 'deleteWorktree').length - deletesBefore, force ? 1 : 0);
    } finally {
      answer.resolve(false);
      deleteFailure = undefined;
      overrideConfirmAction(null);
      await act(async () => root.unmount());
    }
  }
});

test('the second delete question names the ignored files the folder holds', async () => {
  for (const [details, work] of [
    [{ reason: 'ignored', count: 0 }, false],
    [{ count: 2 }, true],
  ]) {
    const root = createRoot(document.getElementById('root'));
    const asked = [];
    deleteFailure = Object.assign(new Error('refused'), {
      code: 'WORKTREE_DIRTY',
      details: { ...details, ignored: ['.env.local', '메모 [1].txt'] },
    });
    overrideConfirmAction((message) => asked.push(message) === 1);
    try {
      await act(async () => root.render(React.createElement(WorktreeList)));
      await settle();
      await act(async () => deleteButton().click());
      await settle();
      assert.equal(asked.length, 2);
      assert.match(asked[1], /cannot be restored:\n\.env\.local\n메모 \[1\]\.txt$/);
      assert.equal(/uncommitted or unmerged/.test(asked[1]), work);
    } finally {
      deleteFailure = undefined;
      overrideConfirmAction(null);
      await act(async () => root.unmount());
    }
  }
});

test('each yes to a delete covers what its question named and nothing found later', async () => {
  const root = createRoot(document.getElementById('root'));
  const sent = [];
  const asked = [];
  const refusals = [
    { reason: 'ignored', count: 0, ignored: ['a.local'], ignoredCount: 12_000, found: 'f1' },
    { count: 1, ignored: ['a.local', 'b.local'], ignoredCount: 2, found: 'f2' },
    { count: 0, submodules: ['lib/하위'], found: 'f3' },
    { reason: 'ignored', count: 0, unreadable: ['잠긴 폴더'], found: 'f4' },
    { count: 1 },
  ];
  const invoke = window.mixdogDesktop.invokeCapability;
  window.mixdogDesktop.invokeCapability = async (request) => {
    if (request.capability !== 'deleteWorktree') return invoke(request);
    sent.push(request.args[0]);
    const details = refusals[sent.length - 1];
    if (details) throw Object.assign(new Error('refused'), { code: 'WORKTREE_DIRTY', details });
    return invoke(request);
  };
  overrideConfirmAction((message) => Boolean(asked.push(message)));
  try {
    await act(async () => root.render(React.createElement(WorktreeList)));
    await settle();
    await act(async () => deleteButton().click());
    await settle();
    const entryId = sent[0].entryId;
    assert.deepEqual(sent, [
      { entryId },
      { entryId, confirmedFound: 'f1' },
      { entryId, confirmedFound: 'f2' },
      { entryId, confirmedFound: 'f3' },
      { entryId, confirmedFound: 'f4' },
      // An older core names no `found`.
      { entryId, force: true },
    ]);
    assert.deepEqual(
      asked.map((message) => /uncommitted or unmerged/.test(message)),
      [false, false, true, true, false, true]
    );
    assert.match(asked[1], /a\.local\n… \(\+11999\)$/);
    assert.match(asked[3], /commits or stashes that exist only here.*:\nlib\/하위$/);
    assert.match(asked[4], /could not be looked into.*:\n잠긴 폴더$/);
  } finally {
    window.mixdogDesktop.invokeCapability = invoke;
    overrideConfirmAction(null);
    await act(async () => root.unmount());
  }
});

test('the refresh icon button in the list header reads the list again', async () => {
  const root = createRoot(document.getElementById('root'));
  try {
    await act(async () => root.render(React.createElement(WorktreeList, { active: true })));
    await settle();
    const before = lists();
    const refresh = document.querySelector('.worktree-list .settings-group-head button[aria-label="Refresh"]');
    assert.ok(refresh, 'the header has a labelled refresh button');
    assert.equal(refresh.textContent, '', 'the refresh button shows an icon, not text');
    await act(async () => refresh.click());
    await settle();
    assert.equal(lists(), before + 1);
  } finally {
    await act(async () => root.unmount());
  }
});
