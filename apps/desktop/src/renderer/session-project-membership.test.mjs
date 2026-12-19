import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const A = { path: 'C:\\Work\\Alpha', name: 'Alpha', alias: null };
const SUB = { path: 'C:\\Work\\Alpha\\packages\\sub', name: 'Sub', alias: null };
const B = { path: 'C:\\Work\\Beta', name: 'Beta', alias: null };

const row = (id, extra = {}) => ({
  id,
  title: `Title ${id}`,
  preview: '',
  updatedAt: 1,
  activityAt: 10,
  messageCount: 1,
  cwd: 'D:\\elsewhere',
  classification: 'task',
  projectPath: null,
  working: false,
  ...extra,
});

const membership = (groups) => Object.fromEntries(groups.map((g) => [g.name, g.rows.map((r) => r.id).sort()]));

test('sessions group by containing folder, worktree project, normalized path and deepest project', async (t) => {
  installTestDom(t);
  const { groupProjectSessions } = await import('./session-sidebar-sections.tsx');
  const groups = groupProjectSessions(
    [A, SUB, B],
    [
      row('exact', { cwd: 'C:\\Work\\Alpha' }),
      row('inside', { cwd: 'C:\\Work\\Alpha\\src\\deep' }),
      row('deepest', { cwd: 'C:\\Work\\Alpha\\packages\\sub\\lib' }),
      row('normalized', { cwd: 'c:/work/ALPHA/' }),
      row('lookalike', { cwd: 'C:\\Work\\AlphaBeta' }),
      row('worktree', {
        cwd: 'D:\\worktrees\\feature',
        projectPath: 'D:\\worktrees\\feature',
        workspace: {
          projectPath: 'C:\\Work\\Beta',
          repoCommonDir: null,
          cwd: 'D:\\worktrees\\feature',
          worktreeId: 'w1',
        },
      }),
      row('unrelated'),
    ]
  );
  assert.deepEqual(membership(groups), {
    Alpha: ['exact', 'inside', 'normalized'],
    Sub: ['deepest'],
    Beta: ['worktree'],
  });
});

test('a legacy stored sidebar assignment is ignored: membership follows the working folder', async (t) => {
  installTestDom(t);
  const { groupProjectSessions } = await import('./session-sidebar-sections.tsx');
  const groups = groupProjectSessions(
    [A, B],
    [
      row('moved', { cwd: 'C:\\Work\\Alpha\\x', projectAssignment: 'c:/work/beta' }),
      row('removed', { cwd: 'C:\\Work\\Alpha\\x', projectAssignment: '' }),
      row('adopted', { projectAssignment: 'C:\\Work\\Alpha' }),
    ]
  );
  assert.deepEqual(membership(groups), { Alpha: ['moved', 'removed'], Beta: [] });
});

async function mount(t, sessions, handlers = {}, prepare = () => {}) {
  const { root, document, window } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement', 'CustomEvent'] });
  prepare(window);
  const { SessionSidebar } = await import('./session-sidebar.tsx');
  const moves = [];
  await act(async () =>
    root.render(
      React.createElement(SessionSidebar, {
        open: true,
        sessions,
        sessionsReady: true,
        projects: [A, B],
        selection: { kind: 'new' },
        onNewTask() {},
        onNewStudio() {},
        onResumeSession() {},
        async onRenameSession() {},
        async onArchiveSession() {},
        async onFavoriteSession() {},
        async onDeleteSession() {},
        async onMoveSessionToProject(id, path) {
          moves.push([id, path]);
        },
        ...handlers,
      })
    )
  );
  return { document, window, moves };
}

const dataTransfer = () => ({ setData() {}, getData: () => '', setDragImage() {}, effectAllowed: '', dropEffect: '' });
const fire = (window, target, type, init = {}) => {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer: dataTransfer(), clientX: 5, clientY: 5, relatedTarget: null, ...init });
  target.dispatchEvent(event);
  return event;
};
const group = (document, name) =>
  [...document.querySelectorAll('.project-group')].find((el) => el.textContent.includes(name));
const noProject = (document) => document.querySelector('section[data-project-key=":no-project"]');
// Sessions outside every project sit in the No project folder beside the projects.
const noProjectRow = (document, id) => noProject(document)?.querySelector(`[data-session-id="${id}"]`);
// Each session lists once: in its project's folder.
const projectRow = (document, id) => document.querySelector(`.project-group [data-session-id="${id}"]`);

test('dragging a session outlines only valid project folders and drops move it', async (t) => {
  const { document, window, moves } = await mount(t, [row('free'), row('inA', { cwd: 'C:\\Work\\Alpha' })]);
  const alpha = group(document, 'Alpha');
  assert.equal(group(document, 'Beta'), undefined, 'a project with no session has no folder');

  // The drag brings the empty project's folder out as a target.
  await act(async () => void fire(window, noProjectRow(document, 'free'), 'dragstart'));
  const beta = group(document, 'Beta');
  await act(async () => void fire(window, alpha, 'dragover'));
  assert.equal(alpha.dataset.sessionDrop, 'true');
  assert.equal(beta.dataset.sessionDrop, undefined);
  await act(async () => void fire(window, alpha, 'dragleave'));
  assert.equal(alpha.dataset.sessionDrop, undefined, 'leaving the folder clears the outline');

  await act(async () => void fire(window, beta, 'dragover'));
  assert.equal(beta.dataset.sessionDrop, 'true');
  await act(async () => void fire(window, beta, 'drop'));
  assert.deepEqual(moves, [['free', B.path]]);
  assert.equal(group(document, 'Beta'), undefined, 'still empty after the drag: the folder is gone again');
  await act(async () => void fire(window, noProjectRow(document, 'free'), 'dragend'));

  // A session already inside a folder gets no highlight or drop on that folder.
  await act(async () => void fire(window, projectRow(document, 'inA'), 'dragstart'));
  await act(async () => void fire(window, alpha, 'dragover'));
  assert.equal(alpha.dataset.sessionDrop, undefined);
  await act(async () => void fire(window, alpha, 'drop'));
  assert.equal(moves.length, 1);
});

test('reordering folders shows the insertion state, never the session outline', async (t) => {
  const { document, window } = await mount(t, [
    row('inA', { cwd: 'C:\\Work\\Alpha' }),
    row('inB', { cwd: 'C:\\Work\\Beta' }),
  ]);
  const alpha = group(document, 'Alpha');
  const beta = group(document, 'Beta');
  await act(async () => void fire(window, beta.querySelector('.project-folder'), 'dragstart'));
  assert.equal(beta.dataset.reordering, 'true');
  const header = alpha.querySelector('.project-folder');
  header.getBoundingClientRect = () => ({ top: 0, height: 20, bottom: 20, left: 0, right: 10, width: 10 });
  await act(async () => void fire(window, alpha, 'dragover', { clientY: 2 }));
  assert.equal(alpha.dataset.dropPosition, 'before');
  assert.equal(alpha.dataset.sessionDrop, undefined);
});

// The host's stored list, as the desktop bridge serves it (getBotOrder / setBotOrder).
const hostOrder = (window, stored) => {
  const writes = [];
  window.mixdogDesktop = {
    async invokeCapability({ capability, args }) {
      if (capability === 'setBotOrder') writes.push(args[0]);
      return { value: { order: writes.at(-1) ?? stored } };
    },
  };
  return writes;
};
// Beside the folders Recent's rows sit in No project, so Favorites is the section dragged around them.
const favoritesSection = (document) => document.querySelector('.sidebar-favorites');
const follows = (window, later, earlier) =>
  Boolean(earlier.compareDocumentPosition(later) & window.Node.DOCUMENT_POSITION_FOLLOWING);
const starInA = () => row('star', { cwd: 'C:\\Work\\Alpha', favorite: true });
const projectEntry = (project) => `sidebar-project:${project.path.toLowerCase().replaceAll('\\', '/')}`;

test('a section heading drops after the projects, which have no heading of their own, and the order goes to the host (issue 426)', async (t) => {
  let writes;
  const { document, window } = await mount(
    t,
    [starInA(), row('inA', { cwd: 'C:\\Work\\Alpha' })],
    {},
    (win) => (writes = hostOrder(win, []))
  );
  const { resetBotOrder } = await import('./bot-order-store.ts');
  t.after(resetBotOrder);
  const alpha = group(document, 'Alpha');
  assert.ok(follows(window, alpha, favoritesSection(document)), 'Favorites stands above the projects by default');

  await act(
    async () => void fire(window, favoritesSection(document).querySelector('.sidebar-category-header'), 'dragstart')
  );
  alpha.querySelector('.project-folder').getBoundingClientRect = () => ({ top: 0, height: 20, bottom: 20 });
  await act(async () => void fire(window, alpha, 'dragover', { clientY: 30 }));
  assert.equal(alpha.dataset.dropPosition, 'after', 'the line shows below the last folder');
  await act(async () => void fire(window, alpha, 'drop'));

  assert.ok(
    follows(window, favoritesSection(document), group(document, 'Alpha')),
    'Favorites moved below the projects'
  );
  const sections = writes.at(-1).filter((entry) => entry.startsWith('sidebar-section:'));
  assert.ok(sections.includes('sidebar-section:projects'), `${sections}`);
  assert.ok(
    sections.indexOf('sidebar-section:projects') < sections.indexOf('sidebar-section:favorites'),
    `${sections}`
  );
});

test("the sidebar shows the order the host holds, whatever this device kept (a phone follows the desktop's order)", async (t) => {
  const { document, window } = await mount(
    t,
    [starInA(), row('free'), row('inA', { cwd: 'C:\\Work\\Alpha' }), row('inB', { cwd: 'C:\\Work\\Beta' })],
    {},
    (win) =>
      hostOrder(win, [
        'sidebar-section:projects',
        'sidebar-section:favorites',
        'sidebar-project::no-project',
        projectEntry(B),
        projectEntry(A),
      ])
  );
  const { resetBotOrder } = await import('./bot-order-store.ts');
  t.after(resetBotOrder);
  await act(async () => {});
  assert.ok(
    follows(window, favoritesSection(document), group(document, 'Alpha')),
    'the projects stand above Favorites'
  );
  assert.ok(follows(window, group(document, 'Alpha'), group(document, 'Beta')), 'Beta stands above Alpha');
  assert.ok(follows(window, group(document, 'Beta'), noProject(document)), 'No project stands above Beta');
});

test('dragging No project among the project folders stores its place and shares it with the host', async (t) => {
  let writes;
  const { document, window } = await mount(
    t,
    [row('free'), row('inA', { cwd: 'C:\\Work\\Alpha' }), row('inB', { cwd: 'C:\\Work\\Beta' })],
    {},
    (win) => (writes = hostOrder(win, []))
  );
  const { resetBotOrder } = await import('./bot-order-store.ts');
  t.after(resetBotOrder);
  await act(async () => {});
  const folders = () => [...document.querySelectorAll('.project-group')].map((el) => el.getAttribute('aria-label'));
  assert.deepEqual(folders(), ['Alpha', 'Beta', 'No project'], 'No project starts after the folders');

  await act(async () => void fire(window, noProject(document).querySelector('.project-folder'), 'dragstart'));
  assert.equal(noProject(document).dataset.reordering, 'true');
  const beta = group(document, 'Beta');
  beta.querySelector('.project-folder').getBoundingClientRect = () => ({ top: 0, height: 20, bottom: 20 });
  await act(async () => void fire(window, beta, 'dragover', { clientY: 2 }));
  assert.equal(beta.dataset.dropPosition, 'before');
  assert.equal(beta.dataset.sessionDrop, undefined, 'a folder drag is no session move');
  await act(async () => void fire(window, beta, 'drop'));

  assert.deepEqual(folders(), ['Alpha', 'No project', 'Beta']);
  assert.deepEqual(JSON.parse(window.localStorage.getItem('mixdog:session-sidebar-project-order')), [
    'c:/work/alpha',
    ':no-project',
    'c:/work/beta',
  ]);
  assert.deepEqual(
    writes.at(-1).filter((entry) => entry.startsWith('sidebar-project:')),
    [projectEntry(A), 'sidebar-project::no-project', projectEntry(B)]
  );
});

test("a drop made before the host's list is read keeps the bot order that list holds", async (t) => {
  const writes = [];
  let answer;
  const { document, window } = await mount(t, [starInA(), row('inA', { cwd: 'C:\\Work\\Alpha' })], {}, (win) => {
    win.mixdogDesktop = {
      invokeCapability({ capability, args }) {
        if (capability === 'setBotOrder') return Promise.resolve(void writes.push(args[0]));
        return new Promise((resolve) => (answer = () => resolve({ value: { order: ['bot-a', 'bot-b'] } })));
      },
    };
  });
  const { resetBotOrder } = await import('./bot-order-store.ts');
  t.after(resetBotOrder);
  const alpha = group(document, 'Alpha');
  await act(
    async () => void fire(window, favoritesSection(document).querySelector('.sidebar-category-header'), 'dragstart')
  );
  alpha.querySelector('.project-folder').getBoundingClientRect = () => ({ top: 0, height: 20, bottom: 20 });
  await act(async () => void fire(window, alpha, 'dragover', { clientY: 30 }));
  await act(async () => void fire(window, alpha, 'drop'));
  assert.deepEqual(writes, [], 'nothing is written over a list not yet read');
  await act(async () => answer());

  assert.deepEqual(writes.at(-1).slice(0, 2), ['bot-a', 'bot-b']);
  assert.ok(
    follows(window, favoritesSection(document), group(document, 'Alpha')),
    'Favorites moved below the projects'
  );
});

test('the order a desktop kept for itself reaches the host that holds none, so its phones follow it', async (t) => {
  let writes;
  const { document, window } = await mount(t, [starInA(), row('inA', { cwd: 'C:\\Work\\Alpha' })], {}, (win) => {
    win.localStorage.setItem('mixdog:session-sidebar-section-order', JSON.stringify(['projects', 'favorites']));
    writes = hostOrder(win, []);
  });
  const { resetBotOrder } = await import('./bot-order-store.ts');
  t.after(resetBotOrder);
  await act(async () => {});
  assert.ok(follows(window, favoritesSection(document), group(document, 'Alpha')), 'the order this desktop kept');
  const sections = writes.at(-1).filter((entry) => entry.startsWith('sidebar-section:'));
  assert.ok(
    sections.indexOf('sidebar-section:projects') < sections.indexOf('sidebar-section:favorites'),
    `${sections}`
  );
  assert.ok(sections.includes('sidebar-section:projects'), `${sections}`);
});

test('the session menu moves to another project (excluding the current one) and removes from a project', async (t) => {
  const added = [];
  const { document, window, moves } = await mount(t, [row('inA', { cwd: 'C:\\Work\\Alpha' })], {
    onAddProject(onAdded) {
      added.push(onAdded);
    },
  });
  const openMenu = async () => {
    await act(async () => void fire(window, projectRow(document, 'inA'), 'contextmenu'));
  };
  const action = (id) => document.querySelector(`.dock-scm-context-menu [data-action-id="${id}"]`);
  await openMenu();
  assert.ok(action('remove-from-project'));
  await act(async () => action('move-to-project').click());
  assert.equal(action('move-to-c:/work/alpha'), null, 'the current project is not a destination');
  assert.ok(action('move-to-c:/work/beta'));
  await act(async () => action('move-to-new-project').click());
  assert.equal(added.length, 1);
  added[0]('C:\\Work\\New');
  assert.deepEqual(moves, [['inA', 'C:\\Work\\New']]);

  await openMenu();
  await act(async () => action('remove-from-project').click());
  assert.deepEqual(moves.at(-1), ['inA', '']);
});

test('a No project session moves into a project from its menu; No project is never a destination or a project to copy', async (t) => {
  const { document, window, moves } = await mount(t, [row('free'), row('inA', { cwd: 'C:\\Work\\Alpha' })]);
  const action = (id) => document.querySelector(`.dock-scm-context-menu [data-action-id="${id}"]`);
  await act(async () => void fire(window, noProjectRow(document, 'free'), 'contextmenu'));
  assert.equal(action('remove-from-project'), null, 'a session in No project is in no project to leave');
  await act(async () => action('move-to-project').click());
  assert.equal(action('move-to-:no-project'), null);
  assert.ok(action('move-to-c:/work/beta'));
  await act(async () => action('move-to-c:/work/alpha').click());
  assert.deepEqual(moves, [['free', A.path]]);
  await act(async () => void fire(window, noProjectRow(document, 'free'), 'contextmenu'));
  await act(async () => action('copy').click());
  assert.ok(action('copy-session-id'));
  assert.equal(action('copy-project-name'), null, 'No project is no project name');
  // A project session's menu lists the other projects only, never No project.
  await act(async () => void fire(window, projectRow(document, 'inA'), 'contextmenu'));
  await act(async () => action('move-to-project').click());
  assert.equal(action('move-to-:no-project'), null);
  assert.ok(action('remove-from-project'));
});

test('the No project folder menu offers New task, fold and Archive all; no path, rename or settings', async (t) => {
  const calls = [];
  const { document, window } = await mount(t, [row('free'), row('free2'), row('inA', { cwd: 'C:\\Work\\Alpha' })], {
    onNewProjectTask: (path) => calls.push(['new-task', path]),
    onRevealProject: (path) => calls.push(['reveal', path]),
    onRenameProject: (path, alias) => calls.push(['rename', path, alias]),
    onOpenProjectSettings: (path) => calls.push(['settings', path]),
    async onArchiveSession(id, archived) {
      calls.push(['archive', id, archived]);
    },
  });
  const menuIds = () =>
    [...document.querySelectorAll('.dock-scm-context-menu [data-action-id]')].map((item) => item.dataset.actionId);
  const action = (id) => document.querySelector(`.dock-scm-context-menu [data-action-id="${id}"]`);
  const folder = () => noProject(document).querySelector('.project-folder');
  await act(async () => void fire(window, folder(), 'contextmenu'));
  assert.deepEqual(menuIds(), ['new-task', 'toggle', 'archive-all']);
  assert.equal(action('toggle').textContent, 'Collapse No project');
  await act(async () => action('new-task').click());
  assert.deepEqual(calls, [['new-task', '']], 'an explicit No project task');
  await act(async () => void fire(window, folder(), 'contextmenu'));
  await act(async () => {
    action('archive-all').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(calls.slice(1).sort(), [
    ['archive', 'free', true],
    ['archive', 'free2', true],
  ]);
  assert.equal(folder().querySelector('.project-folder-rename'), null);
  // A project's own folder keeps its path, rename and settings.
  await act(async () => void fire(window, group(document, 'Alpha').querySelector('.project-folder'), 'contextmenu'));
  assert.deepEqual(menuIds(), ['new-task', 'toggle', 'reveal', 'copy-path', 'rename', 'settings']);
});

const showSectionChecks = async (document) => {
  const items = () => [...document.querySelectorAll('[role^="menuitem"]')];
  await act(async () => document.querySelector('button[aria-label="Session order"]').click());
  await act(async () =>
    items()
      .find((item) => item.textContent === 'Show sections')
      .click()
  );
  const submenu = [...document.querySelectorAll('.row-overflow-menu')].at(-1);
  return [...submenu.querySelectorAll('[role^="menuitem"]')]
    .filter((item) => item.hasAttribute('aria-checked'))
    .map((item) => [item.textContent, item.getAttribute('aria-checked')]);
};
// The session sections (the Bots section lists the representative bot here).
const sectionLabels = (document) =>
  [...document.querySelectorAll('.session-sidebar-scroll > section:not(.sidebar-agents)')].map((section) =>
    section.getAttribute('aria-label')
  );

test('hiding Recent (named No project in Show sections beside the folders) hides the No project folder only', async (t) => {
  const { document } = await mount(t, [row('free'), row('inA', { cwd: 'C:\\Work\\Alpha' })], {}, (win) =>
    win.localStorage.setItem('mixdog:session-sidebar-hidden-sections', '["recent"]')
  );
  assert.deepEqual(sectionLabels(document), ['Alpha']);
  assert.equal(document.querySelector('[data-session-id="free"]'), null);
  const checks = await showSectionChecks(document);
  assert.deepEqual(checks.at(-2), ['No project', 'false']);
  assert.deepEqual(checks.at(-3), ['Projects', 'true']);
});

test('with Projects hidden, Recent lists every session as before and its toggle is Recent again', async (t) => {
  const { document } = await mount(t, [row('free'), row('inA', { cwd: 'C:\\Work\\Alpha' })], {}, (win) =>
    win.localStorage.setItem('mixdog:session-sidebar-hidden-sections', '["projects"]')
  );
  assert.deepEqual(sectionLabels(document), ['Recent sessions']);
  assert.deepEqual(
    [...document.querySelectorAll('#recent-session-list .session-row[data-session-id]')]
      .map((el) => el.dataset.sessionId)
      .sort(),
    ['free', 'inA']
  );
  assert.equal(noProject(document), null);
  assert.deepEqual((await showSectionChecks(document)).at(-2), ['Recent', 'true']);
});

test('with no projects, Recent lists every session as before', async (t) => {
  const { document } = await mount(t, [row('free'), row('other')], { projects: [] });
  assert.deepEqual(sectionLabels(document), ['Recent sessions']);
  assert.equal(document.querySelectorAll('#recent-session-list .session-row[data-session-id]').length, 2);
  assert.equal(noProject(document), null);
});

test('beside projects, a list with no session shows Recent’s empty state', async (t) => {
  const { document } = await mount(t, []);
  assert.deepEqual(sectionLabels(document), ['Recent sessions']);
  assert.equal(document.querySelector('#recent-session-list .sidebar-section-empty').textContent, 'No sessions.');
  assert.equal(noProject(document), null);
});
