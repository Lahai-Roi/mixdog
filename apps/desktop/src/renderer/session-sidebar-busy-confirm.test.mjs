import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const row = (id, extra = {}) => ({
  id,
  title: `Title ${id}`,
  preview: '',
  updatedAt: 1,
  activityAt: id.length,
  messageCount: 1,
  cwd: '',
  classification: 'task',
  projectPath: null,
  working: false,
  ...extra,
});

async function mount(t, props = {}) {
  const { root, document } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement', 'CustomEvent'] });
  const { SessionSidebar } = await import('./session-sidebar.tsx');
  const calls = [];
  await act(async () =>
    root.render(
      React.createElement(SessionSidebar, {
        open: true,
        sessions: [row('busy'), row('idle-session'), row('archived-busy', { archived: true })],
        sessionsReady: true,
        selection: { kind: 'new' },
        workingSessionIds: new Set(['busy', 'archived-busy']),
        onNewTask() {},
        onResumeSession() {},
        async onRenameSession() {},
        async onFavoriteSession() {},
        async onArchiveSession(id, archived) {
          calls.push(`archive:${id}:${archived}`);
        },
        async onDeleteSession(id) {
          calls.push(`delete:${id}`);
        },
        async onDeleteArchivedSessions(ids) {
          calls.push(`delete-archived:${ids}`);
        },
        ...props,
      })
    )
  );
  return { document, calls };
}

const sessionRow = (document, id) => document.querySelector(`.session-row[data-session-id="${id}"]`);
const dialog = (document) => document.querySelector('[role="alertdialog"]');
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
const button = (scope, text) => [...scope.querySelectorAll('button')].find((el) => el.textContent === text);

async function contextMenuItem(document, id, label) {
  await act(async () =>
    sessionRow(document, id).dispatchEvent(
      new document.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })
    )
  );
  const item = [...document.querySelectorAll('[role^="menuitem"]')].find((el) => el.textContent === label);
  assert.ok(item, `${label} menu item`);
  await act(async () => item.click());
  await flush();
}

test('a busy session asks before archive by the row button and the context menu; cancel keeps it', async (t) => {
  const { document, calls } = await mount(t);
  await act(async () => sessionRow(document, 'busy').querySelector('.session-row-archive').click());
  assert.ok(dialog(document));
  assert.match(dialog(document).textContent, /work in progress/i);
  await act(async () => button(dialog(document), 'Cancel').click());
  assert.equal(dialog(document), null);
  assert.deepEqual(calls, []);

  await contextMenuItem(document, 'busy', 'Archive');
  assert.ok(dialog(document));
  assert.deepEqual(calls, []);
  await act(async () => button(dialog(document), 'Archive').click());
  assert.deepEqual(calls, ['archive:busy:true']);
});

test('a busy session asks before delete by the context menu and the archived row button', async (t) => {
  const { document, calls } = await mount(t);
  await contextMenuItem(document, 'busy', 'Delete');
  assert.ok(dialog(document));
  assert.equal(sessionRow(document, 'busy').classList.contains('confirming-delete'), false);
  await act(async () => button(dialog(document), 'Cancel').click());
  assert.deepEqual(calls, []);
  assert.ok(sessionRow(document, 'busy'));

  await contextMenuItem(document, 'busy', 'Delete');
  await act(async () => button(dialog(document), 'Delete').click());
  assert.deepEqual(calls, ['delete:busy']);

  await act(async () => document.querySelector('.sidebar-archived-toggle').click());
  await act(async () => sessionRow(document, 'archived-busy').querySelector('.session-row-delete').click());
  assert.ok(dialog(document));
  assert.deepEqual(calls, ['delete:busy']);
  await act(async () => button(dialog(document), 'Cancel').click());
  assert.deepEqual(calls, ['delete:busy']);
});

test('Delete all asks nothing about work in progress: a conversation at work is kept', async (t) => {
  const { document, calls } = await mount(t);
  for (const target of [
    '.sidebar-archived .row-overflow-trigger',
    '[data-action-id="delete-all-archived"]',
    '[data-action-id="confirm-delete-all-archived"]',
  ])
    await act(async () => document.querySelector(target).click());
  await flush();
  assert.equal(dialog(document), null);
  assert.deepEqual(calls, ['delete-archived:archived-busy']);
});

test('a delete that ends leaves the confirmation another row is showing', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement', 'CustomEvent'] });
  const { SessionSidebar } = await import('./session-sidebar.tsx');
  const gate = Promise.withResolvers();
  await act(async () =>
    root.render(
      React.createElement(SessionSidebar, {
        open: true,
        sessions: [row('first'), row('second')],
        sessionsReady: true,
        selection: { kind: 'new' },
        onNewTask() {},
        onResumeSession() {},
        async onRenameSession() {},
        async onFavoriteSession() {},
        async onArchiveSession() {},
        onDeleteSession: () => gate.promise,
      })
    )
  );
  await contextMenuItem(document, 'first', 'Delete');
  await act(async () => sessionRow(document, 'first').querySelector('.session-row-delete-confirm').click());
  await contextMenuItem(document, 'second', 'Delete');
  await act(async () => gate.resolve());
  assert.ok(sessionRow(document, 'second').querySelector('.session-row-delete-confirm'), 'still asking');
  assert.equal(sessionRow(document, 'first').querySelector('.session-row-delete-confirm'), null);
});

test('an untouched rename field renames nothing when the title changed under it', async (t) => {
  const { root, document, window } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement', 'CustomEvent'] });
  const { SessionSidebar } = await import('./session-sidebar.tsx');
  const renames = [];
  const render = (title) =>
    act(async () =>
      root.render(
        React.createElement(SessionSidebar, {
          open: true,
          sessions: [row('one', { title })],
          sessionsReady: true,
          selection: { kind: 'new' },
          onNewTask() {},
          onResumeSession() {},
          onRenameSession: async (...args) => renames.push(args),
          async onFavoriteSession() {},
          async onArchiveSession() {},
          async onDeleteSession() {},
        })
      )
    );
  const enter = () =>
    act(async () =>
      document
        .querySelector('.session-row.editing .session-title-input')
        .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    );
  await render('Old title');
  await contextMenuItem(document, 'one', 'Rename');
  await render('Title the model chose');
  await enter();
  assert.equal(document.querySelector('.session-row.editing'), null);
  assert.deepEqual(renames, []);
});

test('archiving or deleting waits for the save question of the session, after its own confirmation', async (t) => {
  const held = [];
  const { document, calls } = await mount(t, { onCloseSessions: (ids, run) => held.push([ids, run]) });
  await act(async () => sessionRow(document, 'idle-session').querySelector('.session-row-archive').click());
  await contextMenuItem(document, 'busy', 'Delete');
  assert.equal(held.length, 1, 'the busy session is confirmed first');
  await act(async () => button(dialog(document), 'Delete').click());
  await contextMenuItem(document, 'idle-session', 'Delete');
  await act(async () => document.querySelector('.session-row-delete-confirm').click());
  assert.deepEqual(
    held.map(([ids]) => ids),
    [['idle-session'], ['busy'], ['idle-session']]
  );
  assert.deepEqual(calls, [], 'cancelled: nothing is archived or deleted');
  for (const [, run] of held) await act(async () => run());
  assert.deepEqual(calls, ['archive:idle-session:true', 'delete:busy', 'delete:idle-session']);
});
