import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import { DESKTOP_WORKSPACE_MIN_WIDTH } from '../shared/window-layout.ts';
import { SESSION_RAIL_GAP, SESSION_RAIL_MIN_WIDTH, sessionRailFit } from './session-rail-layout.ts';
import { islandAgentRows } from './agent-activity-model.ts';
import { requestOpenModelPicker } from './model-picker-event.ts';
import { t } from './i18n.ts';

test('at no pane width does the panel take the conversation below its floor or lie over it', () => {
  for (const pref of [SESSION_RAIL_MIN_WIDTH, 400, 560]) {
    for (let cellWidth = 1; cellWidth <= 3000; cellWidth += 1) {
      const fitted = sessionRailFit({ cellWidth, railPref: pref });
      const label = `${pref}px panel in a ${cellWidth}px pane`;
      if (fitted.width === 0) {
        assert.equal(fitted.reserve, 0, `${label}: nothing given up`);
        continue;
      }
      assert.ok(fitted.width >= SESSION_RAIL_MIN_WIDTH, `${label}: at least its minimum`);
      assert.equal(fitted.reserve, fitted.width + SESSION_RAIL_GAP, `${label}: the conversation gives up its band`);
      assert.ok(
        cellWidth - fitted.reserve >= DESKTOP_WORKSPACE_MIN_WIDTH,
        `${label}: the conversation keeps its floor`
      );
    }
  }
});

async function mount(t, element, host = {}, prepare) {
  const { document, root } = installTestDom(t, {
    rootId: 'root',
    expose: ['Element', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver'],
  });
  window.mixdogDesktop = { invokeCapability: async () => ({ value: null }), ...host };
  prepare?.(window);
  window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  if (!globalThis.getComputedStyle) {
    globalThis.getComputedStyle = window.getComputedStyle.bind(window);
    t.after(() => delete globalThis.getComputedStyle);
  }
  window.requestAnimationFrame ??= globalThis.requestAnimationFrame;
  window.cancelAnimationFrame ??= globalThis.cancelAnimationFrame;
  await act(async () => root.render(element));
  return { document, root };
}

/** Opens every kind the session panel's Agents section shows folded (its default). */
async function openKinds(document) {
  for (const fold of document.querySelectorAll(
    '[data-category="agents"] .composer-island-agent-fold[aria-expanded="false"]'
  )) {
    await act(async () => fold.click());
  }
}

const LEAD = 'lead-rail';
const agent = (id, status, stage = status) => ({
  tag: id,
  sessionId: id,
  ownerSessionId: LEAD,
  parentSessionId: LEAD,
  agent: 'worker',
  status,
  stage,
});
const shell = (key, finished) => ({
  key,
  kind: 'shell',
  label: `npm run ${key}`,
  startedAt: Date.now() - 5_000,
  finished,
  taskId: key,
  cwd: '',
});

test('a category is absent when it has nothing, and its body shows only while it is open', async (t) => {
  const { ShellsSection } = await import('./session-rail-jobs.tsx');
  const element = (shells, open) =>
    React.createElement(ShellsSection, { sessionId: LEAD, shells, shellKeys: null, open, onToggle() {} });
  const { document, root } = await mount(t, element([], true));
  assert.equal(document.querySelector('[data-category="shells"]'), null);
  await act(async () => root.render(element([shell('build', true)], false)));
  const section = document.querySelector('[data-category="shells"]');
  assert.ok(section);
  assert.equal(section.querySelector('.session-rail-bd'), null);
  assert.ok(section.querySelector('.session-rail-tg + button[aria-label="Clear finished"]'));
  assert.equal(section.querySelector('.session-rail-ft'), null);
  // The head's figures stand at its end: the mark, then how many still run; the chevron right after the name.
  const figures = () => [
    ...document.querySelector('[data-category="shells"] .session-rail-ct > .session-rail-todo-figure').children,
  ];
  const read = () => figures().map((part) => [part.className, part.textContent]);
  assert.equal(
    document.querySelector('[data-category="shells"] .session-rail-ct'),
    null,
    'only an ended shell: neither the mark nor a count'
  );
  assert.equal(document.querySelector('[data-category="shells"] .session-rail-sm').textContent, '');
  assert.ok(
    document.querySelector('[data-category="shells"] .session-rail-tt + .session-rail-cv'),
    'the name, then the chevron'
  );
  await act(async () => root.render(element([shell('build', true)], true)));
  assert.equal(document.querySelector('[data-category="shells"] .session-rail-ft'), null);
  assert.ok(
    document.querySelector('[data-category="shells"] .session-rail-bd .composer-island-row'),
    "the island's shell row"
  );
  await act(async () => root.render(element([shell('build', true), shell('dev', false), shell('test', false)], true)));
  assert.deepEqual(
    read(),
    [
      ['composer-island-mark-slot', ''],
      ['', '2'],
    ],
    'two running of three: the mark, then the running count'
  );
  assert.equal(figures()[0].querySelector('.composer-island-dot-idle'), null, 'a running shell: the mark pulses');
});

test('Shells and Agents offer icon-only cleanup beside the fold only for clearable rows', async (t) => {
  const { ShellsSection, AgentsSection } = await import('./session-rail-jobs.tsx');
  const shells = (rows) =>
    React.createElement(ShellsSection, { sessionId: LEAD, shells: rows, shellKeys: null, open: true, onToggle() {} });
  const { document, root } = await mount(t, shells([shell('dev', false)]));
  const tidy = () => document.querySelector('.session-rail-tg + button[aria-label="Clear finished"]');
  assert.equal(tidy(), null);
  const sizerTexts = [...document.querySelectorAll('[data-category="shells"] .composer-island-col-sizer > span')].map(
    (node) => node.textContent
  );
  assert.ok(
    sizerTexts.some((text) => /\d+:\d+/.test(text) || /\d+[mh]/.test(text)),
    'sizer covers shell clocks'
  );
  assert.ok(sizerTexts.includes('Failed'), 'sizer covers terminal shell state words');
  await act(async () => root.render(shells([shell('dev', false), shell('test', true)])));
  assert.equal(tidy().title, 'Clear finished');
  assert.equal(tidy().textContent, '');
  assert.ok(
    tidy().nextElementSibling?.classList.contains('session-rail-ct'),
    'clear button stands left of the running shell count'
  );
  await act(async () =>
    document
      .querySelector('[data-shell-task-id="dev"]')
      .dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  );
  assert.ok(document.querySelector('.composer-island-output-back'));
  await act(async () => tidy().click());
  assert.ok(document.querySelector('.composer-island-output-back'), 'running output stays selected');
  await act(async () => root.render(shells([shell('dev', true)])));
  await act(async () => tidy().click());
  assert.equal(document.querySelector('.composer-island-output-back'), null, 'finished output closes');

  const lead = {
    tag: `lead:${LEAD}`,
    sessionId: LEAD,
    ownerSessionId: LEAD,
    agent: 'lead',
    status: 'idle',
    stage: 'idle',
  };
  let toggled = 0;
  let cleared = 0;
  const agents = (pool, open = true) =>
    React.createElement(AgentsSection, {
      sessionId: LEAD,
      agents: islandAgentRows([lead, ...pool], LEAD),
      poolRows: [lead, ...pool],
      busy: false,
      open,
      onToggle() {
        toggled += 1;
      },
      onClear() {
        cleared += 1;
      },
    });
  const finished = { ...agent('b', 'completed'), settledAt: Date.now() - 1_000 };
  await act(async () => root.render(agents([agent('a', 'running', 'streaming')])));
  assert.equal(tidy(), null);
  await act(async () => root.render(agents([finished], false)));
  assert.equal(tidy().title, 'Clear finished');
  await act(async () => root.render(agents([agent('a', 'running', 'streaming'), finished])));
  assert.equal(tidy().textContent, '');
  assert.ok(
    tidy().nextElementSibling?.classList.contains('session-rail-ct'),
    'clear button stands left of the running agent count'
  );
  await act(async () => tidy().nextElementSibling.click());
  assert.equal(toggled, 1, 'clicking the trailing count still toggles the section');
  await act(async () => tidy().click());
  assert.deepEqual([cleared, toggled], [1, 1], 'the clear button clears and leaves the fold alone');
  const section = document.querySelector('[data-category="agents"]');
  // The island's list, one row an agent, the finished one among them (its kind opened).
  await openKinds(document);
  assert.deepEqual(
    [...section.querySelectorAll('.composer-island-agents.agent-pool-list .agent-pool-name')].map(
      (name) => name.textContent
    ),
    ['a', 'b']
  );
});

test("the Agents section is the island's list: a fold a kind, a line an agent with its step and state, the model in its tooltip; a row opens its session", async (t) => {
  const { AgentsSection } = await import('./session-rail-jobs.tsx');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 10, 19, 39, 0).getTime() });
  // The window's interval timers, run by hand.
  const intervals = [];
  const now = Date.now();
  const opened = [];
  const route = (model) => ({ provider: 'anthropic', model, effort: 'medium', fast: null, effortAuto: null });
  const pool = [
    {
      ...agent('fold-rules', 'running', 'streaming'),
      ...route('claude-opus'),
      startedAt: now - 712_000,
      turnStartedAt: now - 712_000,
      todo: { completed: 2, total: 8, current: 'Rewrite the fold rules' },
    },
    { ...agent('no-step', 'running', 'streaming'), ...route('claude-opus'), turnStartedAt: now - 4_565_000 },
    {
      ...agent('tasks', 'running', 'streaming'),
      ...route('claude-opus'),
      turnStartedAt: now - 30_000,
      awaitingTask: 'wait',
    },
    { ...agent('unconfirmed', 'cancel-unconfirmed'), ...route('claude-opus'), turnStartedAt: now - 30_000 },
    { ...agent('queued', 'running', 'resource_wait'), ...route('claude-opus') },
    {
      ...agent('ask', 'running', 'tool_running'),
      ...route('claude-opus'),
      turnStartedAt: now - 30_000,
      awaitingUser: 'approval',
    },
    {
      ...agent('audit', 'completed'),
      ...route('claude-fable'),
      turnStartedAt: now - 1_000_000,
      settledAt: now - 287_000,
    },
    { ...agent('review', 'completed'), agent: 'reviewer', ...route('claude-opus'), idleSince: now - 36_001_000 },
  ];
  const { document } = await mount(
    t,
    React.createElement(AgentsSection, {
      sessionId: LEAD,
      agents: islandAgentRows(pool, LEAD),
      poolRows: pool,
      busy: false,
      shellKeys: null,
      open: true,
      onToggle() {},
      onOpenSession: (sessionId) => opened.push(sessionId),
    }),
    {},
    (window) => {
      window.setInterval = (run) => intervals.push(run);
      window.clearInterval = () => {};
    }
  );
  const section = document.querySelector('[data-category="agents"]');
  const list = section.querySelector('.session-rail-bd > .composer-island-jobs.composer-island-agents.agent-pool-list');
  assert.equal(list.getAttribute('role'), 'tree');
  assert.equal(section.querySelector('[role="tablist"]'), null, 'no state tabs');
  // The session panel's kinds start folded (the island's start open); the user's own fold wins from then on.
  assert.deepEqual(
    [...list.querySelectorAll('.composer-island-agent-fold')].map((fold) => fold.getAttribute('aria-expanded')),
    ['false', 'false']
  );
  assert.equal(list.querySelectorAll('.agent-pool-row').length, 0, 'no rows under a folded kind');
  await openKinds(document);
  // One fold a kind, in the order its first agent appeared, its agents under it; the state column's holder last.
  const outline = () =>
    [...list.children].map((child) => {
      if (child.matches('.composer-island-agent-group')) {
        return `fold ${child.querySelector('.composer-island-agent-fold-name').textContent}`;
      }
      if (child.matches('.composer-island-agent-item')) {
        return child.querySelector('.agent-pool-name').textContent;
      }
      return 'sizer';
    });
  // A kind on two models is one fold: Worker on Opus and on Fable, then Reviewer.
  assert.deepEqual(outline(), [
    'fold Worker',
    'fold-rules',
    'no-step',
    'tasks',
    'unconfirmed',
    'queued',
    'ask',
    'audit',
    'fold Reviewer',
    'review',
    'sizer',
  ]);
  // A kind's line, as To-do's "Remaining 6": the kind, how many, the chevron; the route its agents share its tooltip.
  const folds = () => [...list.querySelectorAll(':scope > .composer-island-agent-group > .composer-island-agent-fold')];
  const fold = (kind) =>
    folds().find((node) => node.querySelector('.composer-island-agent-fold-name').textContent === kind);
  const parts = (node) =>
    [...node.children].map((part) =>
      part.matches('svg.composer-island-agent-fold-cv')
        ? [
            'svg',
            ['lucide-chevron-down', 'lucide-chevron-right'].filter((name) => part.classList.contains(name)).join(''),
          ]
        : [
            ['composer-island-attention', 'composer-island-mark-slot'].find((name) => part.classList.contains(name)) ??
              part.getAttribute('class').split(' ')[0],
            part.textContent,
          ]
    );
  assert.deepEqual(parts(fold('Worker')), [
    ['composer-island-agent-fold-name', 'Worker'],
    ['svg', 'lucide-chevron-down'],
    // Open, the mark of its agent waiting on the user, in the same place as folded.
    ['composer-island-attention', ''],
    ['composer-island-agent-fold-count', '6'],
  ]);
  assert.equal(fold('Worker').title, '', 'its agents run on two models: no route');
  const review = list.querySelector('[data-agent-tag="review"]');
  // Its one agent finished: nothing in progress, so neither the mark nor a count; the row is still listed.
  assert.deepEqual(parts(fold('Reviewer')), [
    ['composer-island-agent-fold-name', 'Reviewer'],
    ['svg', 'lucide-chevron-down'],
  ]);
  assert.equal(fold('Reviewer').title, review.title.split('\n')[0], "the route is the kind line's tooltip");
  assert.deepEqual(
    folds().map((node) => [
      node.getAttribute('role'),
      node.getAttribute('aria-level'),
      node.getAttribute('aria-expanded'),
    ]),
    Array.from({ length: 2 }, () => ['treeitem', '1', 'true'])
  );
  assert.equal(fold('Worker').getAttribute('aria-label'), 'Worker: 7 agents, 6 not finished');
  // A row, as a to-do row: its ring where a to-do's state circle stands (a step list or none), the dot of a step in
  // hand at its centre while the agent is not finished, the agent's own name, then its step
  // figure and its state (a running clock in the narrow `m:ss` form) in their own columns.
  const rows = [...list.querySelectorAll(':scope > .composer-island-agent-item > [role="treeitem"]')];
  const read = (row) => ({
    name: row.querySelector('.agent-pool-name').textContent,
    ring: Boolean(row.querySelector(':scope > .agent-row-ring > svg')),
    dot: Boolean(row.querySelector(':scope > .agent-row-ring > svg > [data-glyph="active"]')),
    model: Boolean(row.querySelector(':scope > .agent-activity-status > .agent-row-model')?.textContent),
    step: row.querySelector(':scope > .agent-activity-status > .agent-row-steps')?.textContent ?? '',
    worked: row.querySelector(':scope > .agent-activity-status > .agent-row-worked')?.textContent ?? '',
    sep: Boolean(row.querySelector(':scope > .agent-activity-status > .agent-row-meta-sep')),
    time: row.querySelector(':scope > .agent-activity-status > .agent-activity-elapsed').textContent,
    working: row.hasAttribute('data-working'),
  });
  assert.deepEqual(rows.map(read), [
    {
      name: 'fold-rules',
      ring: true,
      dot: true,
      model: true,
      step: '2/8',
      worked: '',
      sep: true,
      time: '11:52',
      working: true,
    },
    {
      name: 'no-step',
      ring: true,
      dot: true,
      model: true,
      step: '',
      worked: '',
      sep: true,
      time: '1:16:05',
      working: true,
    },
    { name: 'tasks', ring: true, dot: true, model: true, step: '', worked: '', sep: true, time: '0:30', working: true },
    {
      name: 'unconfirmed',
      ring: true,
      dot: true,
      model: false,
      step: '',
      worked: '',
      sep: false,
      time: 'Cancel unconfirmed',
      working: false,
    },
    {
      name: 'queued',
      ring: true,
      dot: true,
      model: false,
      step: '',
      worked: '',
      sep: false,
      time: 'Queued',
      working: false,
    },
    {
      name: 'ask',
      ring: true,
      dot: true,
      model: false,
      step: '',
      worked: '',
      sep: false,
      time: 'Waiting for approval',
      working: false,
    },
    {
      name: 'audit',
      ring: true,
      dot: false,
      model: true,
      step: '',
      worked: '11:53',
      sep: true,
      time: '4m ago',
      working: false,
    },
    {
      name: 'review',
      ring: true,
      dot: false,
      model: true,
      step: '',
      worked: '',
      sep: true,
      time: '10h ago',
      working: false,
    },
  ]);
  for (const row of rows) {
    assert.deepEqual(
      [...row.children].filter((part) => !part.hidden).map((part) => part.className),
      ['agent-row-ring', 'schedules-row-copy agent-pool-heading', 'agent-activity-status'],
      'one line: ring, name, and single trailing meta cluster'
    );
  }
  assert.equal(
    rows[0].querySelector('.agent-row-steps').getAttribute('aria-label'),
    'To-do 2 of 8 done: Rewrite the fold rules'
  );
  assert.deepEqual(
    rows.map((row) => [
      row.getAttribute('aria-level'),
      row.getAttribute('aria-posinset'),
      row.getAttribute('aria-setsize'),
    ]),
    [...Array.from({ length: 7 }, (_, index) => ['2', String(index + 1), '7']), ['2', '1', '1']]
  );
  // The model is the row's tooltip and, after its state, its description, with the step in hand and a finished
  // agent's worked time.
  const described = (row) =>
    row
      .getAttribute('aria-describedby')
      .split(' ')
      .map((id) => document.getElementById(id).textContent);
  const [model, step] = rows[0].title.split('\n');
  assert.match(model, /\S/);
  assert.equal(step, 'To-do 2 of 8 done: Rewrite the fold rules');
  const row0Model = rows[0].querySelector('.agent-row-model').textContent;
  const row0Extra = model.slice(row0Model.length).trim();
  assert.deepEqual(described(rows[0]), [`${row0Model}·2/8·11:52`, row0Extra ? `${row0Extra}\n${step}` : step]);
  const [auditModel, worked] = rows[6].title.split('\n');
  assert.notEqual(auditModel, model, 'each its own model');
  assert.equal(worked, 'Worked 11m 53s');
  assert.match(rows[6].title, /\bIdle\b/);
  assert.match(rows[6].querySelector('.agent-row-model').textContent, /fable$/i);

  // A fold folds its kind alone, its chevron and aria-expanded following; open or folded it reads as a section head:
  // kind, count, the island's mark while any is not finished (an agent waiting on the user: the attention mark, named
  // in the head when folded), the chevron last, so a toggle moves nothing on the line.
  const lineParts = () => parts(fold('Worker')).map(([kind]) => kind.split(' ')[0]);
  const openParts = lineParts();
  await act(async () => fold('Worker').click());
  assert.deepEqual(lineParts(), openParts, 'the same parts open and folded');
  assert.deepEqual(outline(), ['fold Worker', 'fold Reviewer', 'review', 'sizer']);
  assert.equal(fold('Worker').getAttribute('aria-expanded'), 'false');
  assert.ok(fold('Worker').querySelector('svg.lucide-chevron-right'));
  assert.equal(fold('Worker').getAttribute('aria-label'), 'Worker: 7 agents, 6 not finished, Needs you 1');
  assert.deepEqual(
    parts(fold('Worker')).map(([kind]) => kind.split(' ')[0]),
    ['composer-island-agent-fold-name', 'svg', 'composer-island-attention', 'composer-island-agent-fold-count'],
    'folded: kind, chevron, then the mark and the count at the end'
  );
  const mark = ':scope > :is(.composer-island-mark-slot, .composer-island-attention)';
  assert.equal(fold('Reviewer').querySelector(mark), null, 'all finished, open: no mark');
  await act(async () => fold('Reviewer').click());
  assert.equal(fold('Reviewer').querySelector(mark), null, 'all finished: no mark');
  await act(async () => fold('Reviewer').click());
  await act(async () => fold('Worker').click());
  assert.equal(outline().length, 11);
  const rowsAgain = [...list.querySelectorAll(':scope > .composer-island-agent-item > [role="treeitem"]')];
  rows.splice(0, rows.length, ...rowsAgain);
  // A row is described by its trailing meta cluster first.
  assert.equal(
    document.getElementById(rows[0].getAttribute('aria-describedby').split(' ')[0]).textContent,
    `${row0Model}·2/8·11:52`
  );

  // A second's tick moves the working rows' clocks; their model lines do not read the catalog again.
  const storage = Object.getPrototypeOf(window.localStorage);
  const getItem = storage.getItem;
  let catalogReads = 0;
  storage.getItem = function (key) {
    if (String(key).includes('model-catalog')) catalogReads += 1;
    return getItem.call(this, key);
  };
  t.after(() => {
    storage.getItem = getItem;
  });
  await act(async () => {
    t.mock.timers.tick(1_000);
    for (const run of intervals) run();
  });
  storage.getItem = getItem;
  assert.equal(read(rows[2]).time, '0:31', 'the clock ticked');
  assert.equal(read(rows[0]).time, '11:53', 'past a minute, still minutes and seconds');
  assert.equal(catalogReads, 0, 'a tick reads the catalog zero times');
  assert.equal(read(rows[6]).time, '4m ago');

  // Any row opens its agent's session.
  await act(async () => rows[0].click());
  await act(async () => rows[6].click());
  assert.deepEqual(opened, ['fold-rules', 'audit']);
});

test('active kinds precede finished kinds, keeping first-listed order within each tier', async (t) => {
  const { AgentsSection } = await import('./session-rail-jobs.tsx');
  const now = Date.now();
  const element = (pool) =>
    React.createElement(AgentsSection, {
      sessionId: LEAD,
      agents: islandAgentRows(pool, LEAD),
      poolRows: pool,
      busy: false,
      shellKeys: null,
      open: true,
      onToggle() {},
    });
  const at = (startedAt, status) =>
    status === 'completed'
      ? { status, stage: status, settledAt: now - 1_000 }
      : { status, stage: 'streaming', startedAt };
  const review = (status) => ({
    ...agent('review', status),
    agent: 'reviewer',
    createdAt: now - 60_000,
    ...at(now - 60_000, status),
  });
  const build = (status) => ({ ...agent('build', status), createdAt: now - 30_000, ...at(now - 30_000, status) });
  const folds = () =>
    [...document.querySelectorAll('[data-category="agents"] .composer-island-agent-fold-name')].map(
      (name) => name.textContent
    );
  const { document, root } = await mount(t, element([review('completed'), build('running')]));
  assert.deepEqual(folds(), ['Worker', 'Reviewer']);
  await act(async () => root.render(element([review('running'), build('completed')])));
  assert.deepEqual(folds(), ['Reviewer', 'Worker']);
  const timeless = (id, kind, working) =>
    working
      ? { ...agent(id, 'running', 'streaming'), agent: kind }
      : { ...agent(id, 'completed'), agent: kind, settledAt: now - 1_000 };
  await act(async () => root.render(element([timeless('w', 'worker', true), timeless('r', 'reviewer', false)])));
  assert.deepEqual(folds(), ['Worker', 'Reviewer']);
  await act(async () => root.render(element([timeless('w', 'worker', false), timeless('r', 'reviewer', true)])));
  assert.deepEqual(folds(), ['Reviewer', 'Worker']);
});

test('active agents precede newest finishes without resetting folds or remembered routes', async (t) => {
  const { AgentsSection } = await import('./session-rail-jobs.tsx');
  const now = Date.now();
  const route = { provider: 'anthropic', model: 'claude-opus' };
  const element = (pool) =>
    React.createElement(AgentsSection, {
      sessionId: LEAD,
      agents: islandAgentRows(pool, LEAD),
      poolRows: pool,
      busy: false,
      shellKeys: null,
      open: true,
      onToggle() {},
    });
  const done = (id, createdAt, extra = {}) => ({
    ...agent(id, 'completed'),
    ...route,
    createdAt,
    settledAt: now - 1_000,
    ...extra,
  });
  // Between turns a restarted row reports no route yet.
  const restarted = (row) => ({
    ...row,
    status: 'running',
    stage: 'streaming',
    provider: null,
    model: null,
    settledAt: null,
  });
  const heavy = done('keep-h', now - 90_000, { agent: 'heavy-worker' });
  const first = done('keep-w1', now - 60_000);
  const second = done('keep-w2', now - 30_000);
  const outline = () =>
    [...document.querySelectorAll('[data-category="agents"] [role="tree"] > *')]
      .map((child) => {
        const fold = child.querySelector('.composer-island-agent-fold');
        if (fold)
          return `${fold.querySelector('.composer-island-agent-fold-name').textContent} ${fold.getAttribute('aria-expanded')}`;
        return child.querySelector('.agent-pool-row')?.dataset.agentTag;
      })
      .filter(Boolean);
  const { document, root } = await mount(t, null);
  await act(async () => root.render(element([heavy, first, second])));
  await openKinds(document);
  const settled = ['Heavy Worker true', 'keep-h', 'Worker true', 'keep-w1', 'keep-w2'];
  assert.deepEqual(outline(), settled);
  await act(async () =>
    root.render(element([heavy, { ...first, provider: null, model: null, settledAt: null }, second]))
  );
  assert.deepEqual(outline(), ['Heavy Worker true', 'keep-h', 'Worker true', 'keep-w2', 'keep-w1']);
  const remembered = document.querySelector('[data-agent-tag="keep-w1"]');
  assert.match(remembered.querySelector('.agent-row-model').textContent, /opus/i);
  assert.equal(remembered.querySelector('.agent-activity-elapsed').textContent, 'Idle');
  await act(async () => root.render(element([heavy, first, { ...second, settledAt: now }])));
  assert.deepEqual(outline(), ['Heavy Worker true', 'keep-h', 'Worker true', 'keep-w2', 'keep-w1']);
  await act(async () => root.render(element([heavy, restarted(first), second])));
  assert.deepEqual(outline(), ['Worker true', 'keep-w1', 'keep-w2', 'Heavy Worker true', 'keep-h']);
  await act(async () =>
    root.render(element([heavy, { ...first, status: 'error', stage: 'error' }, restarted(second)]))
  );
  assert.deepEqual(outline(), ['Worker true', 'keep-w2', 'keep-w1', 'Heavy Worker true', 'keep-h']);
  // The heavy worker closed: its kind leaves; the user folds and opens Worker meanwhile.
  await act(async () => root.render(element([{ ...heavy, released: true }, first, second])));
  const worker = () =>
    [...document.querySelectorAll('.composer-island-agent-fold')].find(
      (fold) => fold.querySelector('.composer-island-agent-fold-name').textContent === 'Worker'
    );
  await act(async () => worker().click());
  await act(async () => worker().click());
  assert.deepEqual(outline(), ['Worker true', 'keep-w1', 'keep-w2']);
  // A new session on the tag, created last and with no route yet, comes back in its place, open as it was left.
  const respawned = restarted({ ...heavy, sessionId: 'keep-h-2', createdAt: now, startedAt: now });
  await act(async () => root.render(element([{ ...heavy, released: true }, first, second, respawned])));
  assert.deepEqual(outline(), settled);
});

test("an agent's ledger total is its row's tooltip and description, a lower bound saying it is one", async (context) => {
  const { AgentsSection } = await import('./session-rail-jobs.tsx');
  const usage = (tokens, unmeasured) => ({
    turns: 2,
    input: tokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens,
    unmeasuredTurns: unmeasured,
    costUsd: 0,
    costKnownTurns: 2,
    costUnpricedTurns: 0,
  });
  const answer = {
    ...usage(1_000, 0),
    agents: usage(1_700, 1),
    sessions: { floored: usage(1_500, 1), exact: usage(200, 0) },
  };
  const pool = [
    { ...agent('floored', 'completed'), settledAt: Date.now() - 1_000 },
    { ...agent('exact', 'completed'), settledAt: Date.now() - 1_000 },
  ];
  const element = React.createElement(AgentsSection, {
    sessionId: LEAD,
    agents: islandAgentRows(pool, LEAD),
    poolRows: pool,
    busy: false,
    shellKeys: null,
    open: true,
    onToggle() {},
  });
  const { document } = await mount(context, element, {
    invokeCapability: async (request) => ({ value: request.capability === 'getSessionUsage' ? answer : null }),
  });
  await act(async () => {});
  await openKinds(document);
  const row = (tag) =>
    [...document.querySelectorAll('[data-category="agents"] [role="treeitem"]')].find(
      (node) => node.dataset.agentTag === tag
    );
  const description = (tag) =>
    row(tag)
      .getAttribute('aria-describedby')
      .split(' ')
      .slice(1)
      .map((id) => document.getElementById(id).textContent)
      .join('');
  // Not on the line: the words of the ledger's total are the row's tooltip and description.
  const worded = (tokens) => t('Total {{tokens}} tokens', { tokens, defaultValue: '{{tokens}} tokens' });
  const floored = `Idle\n${worded('1.5k')}\n${t('Some usage was not reported by its provider or has no known price; this figure is a lower bound.')}`;
  assert.equal(row('floored').querySelector('.composer-island-agent-tokens, .agent-pool-figures'), null);
  assert.equal(row('floored').title, floored);
  assert.equal(description('floored'), floored);
  assert.equal(row('exact').title, `Idle\n${worded('200')}`);
  assert.equal(description('exact'), `Idle\n${worded('200')}`);
  // The Lead's usage is Info's row: the foot holds the agents' own total alone (1.7k, not the Lead's 1k added).
  const foot = document.querySelector('[data-category="agents"] .session-rail-ft');
  assert.deepEqual(
    [...foot.children].map((part) => part.className),
    ['composer-usage-readout composer-island-summary']
  );
  assert.equal(foot.firstElementChild.firstElementChild.textContent.replace(/·$/, ''), worded('1.7k'));
});

test('the island stays drawn beside the session panel: its goal and its work segments, at zero too, with its room held', async (t) => {
  const { ComposerDock } = await import('./ComposerDock.tsx');
  const element = (extra = {}) =>
    React.createElement(
      ComposerDock,
      {
        sessionId: 'dock',
        goalSubmissionId: '',
        goalIsland: React.createElement('span', { className: 'probe-goal' }, 'goal'),
        showProjectSelector: false,
        reviewItems: [],
        reviewActive: true,
        reviewBusy: false,
        reviewSessionId: 'dock',
        reviewCwd: 'C:/work/app',
        // As the conversation's dock draws it by default: work pinned, no Git group.
        pinnedWork: true,
        gitSegments: false,
        ...extra,
      },
      React.createElement('form', { className: 'composer' })
    );
  const { document, root } = await mount(t, element());
  assert.ok(document.querySelector('.probe-goal'), 'the island carries the goal');
  assert.ok(document.querySelector('.composer-island-seg-agents[data-empty="true"]'), 'Agents at 0');
  assert.ok(document.querySelector('.composer-island-seg-shell[data-empty="true"]'), 'Shell at 0');
  assert.ok(document.querySelector('form.composer'));
  assert.equal(document.querySelector('.composer-island-slot')?.getAttribute('data-presence'), 'open');
  const gitGroup = '.composer-island-seg-branch, .composer-island-git, .turn-review-segment, [data-island-pending]';
  assert.equal(document.querySelector(gitGroup), null, 'no Git group, not even its reserve');

  await act(async () =>
    root.render(element({ quotaResume: { model: 'Model', resetAt: Date.now() + 60_000, onCancel: () => {} } }))
  );
  assert.ok(document.querySelector('.composer-island-seg-resume'), 'a waiting quota resume joins it');
  assert.ok(document.querySelector('.probe-goal'));
});

test('a docked card keeps what was typed into it while the session panel takes the island’s place and gives it back', async (t) => {
  const { ComposerDock } = await import('./ComposerDock.tsx');
  let mounts = 0;
  const typing = {};
  function Card() {
    const [code, setCode] = React.useState('');
    typing.type = setCode;
    React.useEffect(() => {
      mounts += 1;
    }, []);
    return React.createElement(
      'div',
      { className: 'approval-prompt' },
      React.createElement('input', { className: 'probe-code', value: code, readOnly: true })
    );
  }
  const element = (panel) =>
    React.createElement(
      ComposerDock,
      {
        sessionId: 'dock',
        goalSubmissionId: '',
        showProjectSelector: false,
        reviewItems: [],
        reviewActive: true,
        reviewBusy: false,
        reviewSessionId: 'dock',
        reviewCwd: 'C:/work/app',
        approval: React.createElement(Card),
        hiddenInPanel: panel ? [] : null,
      },
      React.createElement('form', { className: 'composer' })
    );
  const { document, root } = await mount(t, element(false));
  await act(async () => typing.type('483920'));
  for (const hidden of [true, false, true]) {
    await act(async () => root.render(element(hidden)));
    assert.equal(document.querySelector('.probe-code')?.value, '483920', `panel shown: ${hidden}`);
  }
  assert.equal(mounts, 1, 'the card was never mounted again');
});

const optionNamed = (document, label) =>
  [...document.querySelectorAll('.mx-menu [role="option"]')].find((option) => option.textContent.trim() === label);

test("a session's Project row is the composer's project select: a pick moves the session; a pending move stands in it with Cancel beside it, a failed one under it", async (t) => {
  const { InfoSection } = await import('./session-rail-info.tsx');
  const calls = [];
  const moving = Promise.withResolvers();
  const noop = () => {};
  const element = (workspace) =>
    React.createElement(InfoSection, {
      open: true,
      onToggle: noop,
      sessionId: LEAD,
      workspace,
      projectPath: 'C:/work/app',
      projectLabel: 'app',
      projects: RAIL_PROJECTS,
      locked: false,
      agentMode: true,
      answersModelPickerRequests: false,
      model: {
        provider: 'anthropic',
        model: 'model',
        effort: '',
        fast: false,
        fastCapable: false,
        sessionId: LEAD,
        modelDisabled: false,
        tuningDisabled: false,
        invokeResult: async (action) => action(),
        applySnapshot: noop,
        onOpenSettings: noop,
      },
      sessionChoices: [],
      onFlash: noop,
      onOpenCommandSurface: noop,
      onMoveSessionToProject: async (sessionId, path) => {
        calls.push(['move', sessionId, path]);
        if (path === 'C:/work/other') await moving.promise;
      },
      onAddProject: (onAdded) => {
        calls.push(['add']);
        onAdded?.('C:/work/new');
      },
    });
  const { document, root } = await mount(t, element(null), {}, (window) => {
    window.HTMLElement.prototype.scrollIntoView ??= noop;
  });
  const trigger = () =>
    document.querySelector(
      '[data-category="info"] .session-rail-project > .session-rail-select button.mx-select-trigger'
    );
  assert.equal(trigger().getAttribute('role'), 'combobox');
  assert.equal(trigger().getAttribute('aria-label'), 'Project');
  assert.ok(trigger().querySelector('.mx-select-leading > svg'), 'the folder mark');
  assert.equal(trigger().querySelector('.mx-select-value').textContent, 'app');
  const pick = async (label) => {
    await act(async () => trigger().click());
    await act(async () => optionNamed(document, label).click());
  };
  // The listbox opens in the body: no project, the projects (the current one chosen), then New project… set apart.
  await act(async () => trigger().click());
  const listbox = document.querySelector('.mx-menu[role="listbox"]');
  assert.equal(listbox.parentElement, document.body);
  const options = [...listbox.querySelectorAll('[role="option"]')];
  assert.deepEqual(
    options.map((option) => [option.textContent.trim(), option.getAttribute('aria-selected')]),
    [
      ['No project', 'false'],
      ['app', 'true'],
      ['other', 'false'],
      ['New project…', 'false'],
    ]
  );
  assert.equal(options.at(-1).previousElementSibling?.getAttribute('role'), 'separator');
  assert.equal(document.querySelector('[role="menu"]'), null, 'no move menu');
  await act(async () => optionNamed(document, 'other').click());
  await act(async () => root.render(element({ pendingProjectMove: { projectPath: 'C:/work/other', requestedAt: 1 } })));
  assert.equal(trigger().querySelector('[data-pending]'), null, 'an immediate move is not queued for another turn');
  assert.equal(document.querySelector('[aria-label="Cancel move"]'), null);
  await act(async () => moving.resolve());
  assert.ok(trigger().querySelector('[data-pending]'), 'a move still queued after the call is visible');
  await act(async () => root.render(element(null)));
  await pick('No project');
  await pick('New project…');
  assert.deepEqual(calls.splice(0), [
    ['move', LEAD, 'C:/work/other'],
    ['move', LEAD, ''],
    ['add'],
    ['move', LEAD, 'C:/work/new'],
  ]);

  // A move kept for the end of the turn: its note in the select, Cancel beside it moving the session back.
  await act(async () => root.render(element({ pendingProjectMove: { projectPath: 'C:/work/other', requestedAt: 1 } })));
  assert.equal(
    trigger().querySelector('.mx-select-value + [data-pending]').textContent,
    'Moving to other after this turn'
  );
  const cancel = document.querySelector(
    '.session-rail-project > .session-rail-select + button[aria-label="Cancel move"]'
  );
  await act(async () => cancel.click());
  assert.deepEqual(calls.splice(0), [['move', LEAD, 'C:/work/app']]);
  // One the core could not carry out says why under the row.
  await act(async () =>
    root.render(element({ projectMoveFailed: { projectPath: 'C:/work/other', message: 'Folder is gone', at: 9 } }))
  );
  assert.equal(trigger().querySelector('[data-pending]'), null);
  const note = document.querySelector('.session-rail-project + .session-rail-note[data-tone="warning"]');
  assert.equal(note.textContent, 'Folder is gone');
});

test("Context is a category of its own: the share, a bar and the two actions; absent until the window's size is known", async (t) => {
  const { ContextSection } = await import('./session-rail-info.tsx');
  const opened = [];
  const element = (snapshot) =>
    React.createElement(ContextSection, {
      open: true,
      onToggle() {},
      snapshot,
      onViewDetails: () => opened.push('context'),
    });
  const asked = [];
  const tokens = (count) => ({ tokens: count });
  const { document, root } = await mount(t, element({ sessionId: LEAD }), {
    invokeCapability: async (request) => {
      asked.push(request);
      return {
        value: {
          messages: { semantic: { system: tokens(20000), chat: tokens(50000) } },
          request: { toolSchemaBreakdown: { code: tokens(10000) } },
        },
      };
    },
  });
  assert.equal(document.querySelector('[data-category="context"]'), null);
  assert.deepEqual(asked, [], 'nothing is read before the session has a reading');
  const reading = { currentContextTokens: 80000, currentContextSource: 'last_api_request' };
  await act(async () => root.render(element({ sessionId: LEAD, contextTokens: 200000, stats: reading })));
  const section = document.querySelector('[data-category="context"]');
  // Non-zero kinds ranked descending by tokens; zero-token kinds and free space are omitted from the list.
  assert.deepEqual(asked, [{ capability: 'contextStatus', sessionId: LEAD, args: [{ inspect: true }] }]);
  assert.deepEqual(
    [...section.querySelectorAll('[role="meter"] b')].map((part) => part.dataset.contextKey),
    ['messages', 'system', 'tools']
  );
  assert.deepEqual(
    [...section.querySelectorAll('.session-rail-part')].map((row) => [
      row.dataset.contextKey,
      row.querySelector('.session-rail-share').textContent,
    ]),
    [
      ['messages', '25.0%'],
      ['system', '10.0%'],
      ['tools', '5.0%'],
    ]
  );
  assert.equal(section.querySelectorAll('.session-rail-part[data-zero]').length, 0);
  assert.equal(section.querySelector('.session-rail-part[data-context-key="free"]'), null);
  assert.equal(section.querySelector('.session-rail-sm').textContent, '80k / 200k · 40.0%');
  // 40% is not toned: the percent stands in the text ink.
  assert.equal(section.querySelector('.session-rail-sm .session-rail-context-percent').dataset.tone, undefined);
  assert.equal(section.querySelector('[role="meter"]').getAttribute('aria-valuenow'), '40');
  const buttons = [...section.querySelectorAll('.session-rail-ft button')];
  assert.equal(buttons.length, 2, 'Compact and the details');
  await act(async () => buttons[1].click());
  assert.deepEqual(opened, ['context']);
});

test('Context isolates prefetched replies per generation, keeps compaction fences monotonic, avoids split-pane catch-up stranding, and preserves targeted dispatch timestamps', async (t) => {
  const { ContextSection, contextRouteKey, prefetchContextStatus } = await import('./session-rail-info.tsx');
  const { publishSessionGlances } = await import('./session-glance-store.ts');
  t.after(() => publishSessionGlances([]));
  const asked = [];
  const pending = [];
  const renderSection = (snapshot, key = undefined) =>
    React.createElement(ContextSection, {
      key,
      open: true,
      onToggle() {},
      snapshot: { contextTokens: 200000, ...snapshot },
      onViewDetails() {},
    });
  const { document, root } = await mount(t, null, {
    invokeCapability: (request) => {
      if (request?.capability !== 'contextStatus') return Promise.resolve({ value: null });
      asked.push(request);
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
  });
  const partKeys = (container = document) =>
    [...container.querySelectorAll('[data-category="context"] .session-rail-part')].map((row) =>
      row.getAttribute('data-context-key')
    );

  // 1. Two owners share a route-A prefetch; one pane switches to route B and writes a route-less direct reply.
  // The second route-A pane must adopt its own generation's Messages reply, never route B's System reply.
  const genSid = 'prefetch-generation-isolation';
  const ownerA1 = {};
  const ownerA2 = {};
  const routeA = contextRouteKey('openai', 'gpt-5');
  const releaseA1 = prefetchContextStatus(genSid, 40000, {
    source: 'last_api_request',
    updatedAt: 100,
    routeKey: routeA,
    owner: ownerA1,
  });
  const releaseA2 = prefetchContextStatus(genSid, 40000, {
    source: 'last_api_request',
    updatedAt: 100,
    routeKey: routeA,
    owner: ownerA2,
  });
  t.after(releaseA1);
  t.after(releaseA2);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: genSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 100 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  // Pane 1 mounts on route B and receives a direct reply omitting provider/model (System only).
  await act(async () =>
    root.render(
      renderSection(
        {
          sessionId: genSid,
          provider: 'anthropic',
          model: 'claude-4',
          stats: {
            currentContextTokens: 40000,
            currentContextSource: 'last_api_request',
            currentContextUpdatedAt: 100,
          },
        },
        'pane-b'
      )
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['system']);
  // Pane 2 now mounts on route A and adopts the route-A prefetch without issuing a correcting IPC.
  const askedBeforePaneA = asked.length;
  await act(async () =>
    root.render(
      renderSection(
        {
          sessionId: genSid,
          provider: 'openai',
          model: 'gpt-5',
          stats: {
            currentContextTokens: 40000,
            currentContextSource: 'last_api_request',
            currentContextUpdatedAt: 100,
          },
        },
        'pane-a'
      )
    )
  );
  assert.equal(
    asked.length,
    askedBeforePaneA,
    'second route-A pane consumes its own generation prefetch with 0 extra IPCs'
  );
  assert.deepEqual(partKeys(), ['messages'], 'second route-A pane draws route A Messages, never route B System');

  // 2. Observed status compaction epoch never moves backward while catalog epoch lags behind.
  await act(async () => root.render(null));
  const monoSid = 'monotonic-observed-epoch';
  publishSessionGlances([{ id: monoSid, title: 'M', preview: '', working: false, compactCount: 0 }]);
  await act(async () =>
    root.render(
      renderSection({
        sessionId: monoSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 10 },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: monoSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);
  await act(async () =>
    root.render(
      renderSection({
        sessionId: monoSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
      })
    )
  );
  // Stale epoch-0 reply arrives while catalog is still 0: must be rejected, never replacing epoch-1 proportions.
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: monoSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 0 },
        messages: { semantic: { system: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), [], 'stale epoch-0 reply is rejected after observing epoch 1');
  assert.equal(
    document.querySelector('[data-category="context"] .session-rail-context')?.getAttribute('aria-busy'),
    null
  );

  // 3. Live null -> 40k -> null before the 40k IPC settles never resurrects the first post-compaction estimate.
  await act(async () => root.render(null));
  const doubleCompactSid = 'double-compact-numeric-to-null';
  await act(async () =>
    root.render(
      renderSection({
        sessionId: doubleCompactSid,
        stats: { currentContextTokens: null, currentContextSource: 'pending' },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        usedTokens: 12000,
        usedSource: 'post_compact',
        messages: { semantic: { system: { tokens: 12000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['system']);
  // Turn advances to 40k (IPC stays pending), then compacts again back to null before 40k settles.
  await act(async () =>
    root.render(
      renderSection({
        sessionId: doubleCompactSid,
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  await act(async () =>
    root.render(
      renderSection({
        sessionId: doubleCompactSid,
        stats: { currentContextTokens: null, currentContextSource: 'pending' },
      })
    )
  );
  assert.deepEqual(
    partKeys(),
    [],
    'crossing 40k -> null before 40k settles does not resurrect the first post-compact estimate'
  );
  assert.equal(
    document.querySelector('[data-category="context"] .session-rail-context')?.getAttribute('aria-busy'),
    'true'
  );
  // Drain superseded 40k IPC and settle the second post-compact IPC.
  pending.shift().resolve({
    value: {
      usedTokens: 40000,
      usedSource: 'last_api_request',
      messages: { semantic: { system: { tokens: 40000 } } },
    },
  });
  await act(async () => {
    pending.shift().resolve({
      value: {
        usedTokens: 8000,
        usedSource: 'post_compact',
        messages: { semantic: { chat: { tokens: 8000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);
  assert.equal(
    document.querySelector('[data-category="context"] .session-rail-context')?.getAttribute('aria-busy'),
    null
  );

  // 4. Split-pane catalog catch-up adopts sibling's exact cache entry instead of stranding a provisional read.
  await act(async () => root.render(null));
  const splitCatchupSid = 'split-pane-catchup-adopt';
  publishSessionGlances([{ id: splitCatchupSid, title: 'S', preview: '', working: false, compactCount: 0 }]);
  const releaseSplitPrefetch = prefetchContextStatus(splitCatchupSid, 40000, {
    source: 'last_api_request',
    updatedAt: 1,
    routeKey: routeA,
    owner: {},
  });
  t.after(releaseSplitPrefetch);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: splitCatchupSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 1 },
        compaction: { compactCount: 1 },
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  const splitSnapshot = {
    sessionId: splitCatchupSid,
    provider: 'openai',
    model: 'gpt-5',
    stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 2 },
  };
  await act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement('div', { id: 'split-pane-1' }, renderSection(splitSnapshot, 'sp-1')),
        React.createElement('div', { id: 'split-pane-2' }, renderSection(splitSnapshot, 'sp-2'))
      )
    )
  );
  const pane1El = () => document.getElementById('split-pane-1');
  const pane2El = () => document.getElementById('split-pane-2');
  assert.deepEqual(partKeys(pane1El()), ['system'], 'pane 1 starts with provisional prefetch fallback');
  assert.equal(pane1El().querySelector('.session-rail-context')?.getAttribute('aria-busy'), 'true');
  // Pane 2 settles exact 50k@2 Messages into cache while pane 1's IPC is still pending.
  const pane1Pending = pending.shift();
  const pane2Pending = pending.shift();
  await act(async () => {
    pane2Pending.resolve({
      value: {
        sessionId: splitCatchupSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        measurement: { tokens: 50000, source: 'last_api_request', updatedAt: 2 },
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(pane2El()), ['messages']);
  // Catalog catches up to compactCount 1, then pane 1's detached IPC completes.
  await act(async () => {
    publishSessionGlances([{ id: splitCatchupSid, title: 'S', preview: '', working: false, compactCount: 1 }]);
  });
  await act(async () => {
    pane1Pending.resolve({
      value: {
        sessionId: splitCatchupSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        measurement: { tokens: 50000, source: 'last_api_request', updatedAt: 2 },
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(pane1El()), ['messages'], 'pane 1 adopts sibling exact cache on catalog catch-up');
  assert.equal(
    pane1El().querySelector('.session-rail-context')?.getAttribute('aria-busy'),
    null,
    'pane 1 is not stranded in aria-busy after catch-up'
  );

  // 5. Targeted prefetch preserves dispatch updatedAt/source even when the reply omits measurement metadata.
  await act(async () => root.render(null));
  const dispatchTsSid = 'targeted-prefetch-dispatch-ts';
  const askedBeforeDispatchTs = asked.length;
  const releaseDispatchTs = prefetchContextStatus(dispatchTsSid, 40000, {
    source: 'last_api_request',
    updatedAt: 100,
    routeKey: routeA,
    owner: {},
  });
  t.after(releaseDispatchTs);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: dispatchTsSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  await act(async () =>
    root.render(
      renderSection({
        sessionId: dispatchTsSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 200 },
      })
    )
  );
  assert.equal(
    asked.length,
    askedBeforeDispatchTs + 2,
    'targeted 40k@100 reply omitting updatedAt is not consumed as exact for 40k@200'
  );
  assert.equal(
    document.querySelector('[data-category="context"] .session-rail-context')?.getAttribute('data-refreshing'),
    'true'
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: dispatchTsSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 200 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);
  assert.equal(
    document.querySelector('[data-category="context"] .session-rail-context')?.getAttribute('data-refreshing'),
    null
  );

  // 6. Foreign-session prefetch reply never poisons a session's compaction fence.
  await act(async () => root.render(null));
  const foreignSid = 'foreign-epoch-poison-guard';
  const releaseForeign = prefetchContextStatus(foreignSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: 'different-session-id',
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 99 },
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  releaseForeign();
  await act(async () =>
    root.render(
      renderSection({
        sessionId: foreignSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: foreignSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages'], 'valid epoch-1 reply is accepted after ignoring foreign epoch-99 reply');

  // 7. Observed compaction epoch is reactive across sibling panes and stays pinned under eviction.
  await act(async () => root.render(null));
  const reactiveEpochSid = 'reactive-observed-epoch-split';
  publishSessionGlances([{ id: reactiveEpochSid, title: 'R', preview: '', working: false, compactCount: 0 }]);
  await act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          { id: 'obs-pane-1' },
          renderSection(
            {
              sessionId: reactiveEpochSid,
              provider: 'openai',
              model: 'gpt-5',
              stats: {
                currentContextTokens: 40000,
                currentContextSource: 'last_api_request',
                currentContextUpdatedAt: 1,
              },
            },
            'obs-1'
          )
        ),
        React.createElement(
          'div',
          { id: 'obs-pane-2' },
          renderSection(
            {
              sessionId: reactiveEpochSid,
              provider: 'openai',
              model: 'gpt-5',
              stats: {
                currentContextTokens: 40000,
                currentContextSource: 'last_api_request',
                currentContextUpdatedAt: 1,
              },
            },
            'obs-2'
          )
        )
      )
    )
  );
  const obsPane1 = () => document.getElementById('obs-pane-1');
  const obsPane2 = () => document.getElementById('obs-pane-2');
  const obsReq1 = pending.shift();
  const obsReq2 = pending.shift();
  await act(async () => {
    obsReq1.resolve({
      value: {
        sessionId: reactiveEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 1 },
        compaction: { compactCount: 0 },
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(obsPane1()), ['system']);
  // Sibling pane receives epoch 1 while catalog stays at 0: pane 1 must update reactively and not stay on epoch-0 System.
  await act(async () => {
    obsReq2.resolve({
      value: {
        sessionId: reactiveEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 1 },
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(obsPane2()), ['messages']);
  assert.deepEqual(
    partKeys(obsPane1()),
    ['messages'],
    'sibling pane reactively adopts epoch-1 status without waiting for catalog'
  );
  // Advance 135 other sessions in the catalog to exercise eviction; active session must retain its observed epoch-1 fence.
  const churnGlances = [{ id: reactiveEpochSid, title: 'R', preview: '', working: false, compactCount: 0 }];
  for (let i = 0; i < 135; i += 1) {
    churnGlances.push({ id: `evict-churn-${i}`, title: 'X', preview: '', working: false, compactCount: 1 });
  }
  await act(async () => {
    publishSessionGlances(churnGlances);
  });
  await act(async () =>
    root.render(
      renderSection({
        sessionId: reactiveEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 2 },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: reactiveEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        measurement: { tokens: 50000, source: 'last_api_request', updatedAt: 2 },
        compaction: { compactCount: 0 },
        messages: { semantic: { system: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(
    partKeys(),
    [],
    'active session retains its observed epoch fence even after >128 other sessions advance'
  );

  // 8. Concurrent route-specific prefetch leases settle independently without clobbering each other.
  await act(async () => root.render(null));
  const { hasDrawableContextStatus } = await import('./session-rail-info.tsx');
  const dualRouteSid = 'concurrent-dual-route-prefetch';
  const routeB = contextRouteKey('anthropic', 'claude-4');
  const relRouteA = prefetchContextStatus(dualRouteSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  const relRouteB = prefetchContextStatus(dualRouteSid, 40000, {
    source: 'last_api_request',
    routeKey: routeB,
    owner: {},
  });
  t.after(relRouteA);
  t.after(relRouteB);
  const reqA = pending.shift();
  const reqB = pending.shift();
  await act(async () => {
    reqA.resolve({
      value: {
        sessionId: dualRouteSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(hasDrawableContextStatus(dualRouteSid, 40000, { source: 'last_api_request', routeKey: routeA }), true);
  assert.equal(hasDrawableContextStatus(dualRouteSid, 40000, { source: 'last_api_request', routeKey: routeB }), false);
  await act(async () => {
    reqB.resolve({
      value: {
        sessionId: dualRouteSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(hasDrawableContextStatus(dualRouteSid, 40000, { source: 'last_api_request', routeKey: routeB }), true);

  // 9. Mounted ContextUsageIndicator clears stale remembered total reactively on epoch advance,
  // and replaying an older timestamp does not re-arm the invalidated cache.
  const { ContextUsageIndicator, contextMetrics } = await import('./transcript-status.tsx');
  const indicatorSid = 'indicator-reactive-epoch-and-ts';
  publishSessionGlances([{ id: indicatorSid, title: 'I', preview: '', working: false, compactCount: 0 }]);
  contextMetrics({
    sessionId: indicatorSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
  });
  await act(async () =>
    root.render(
      React.createElement(ContextUsageIndicator, {
        snapshot: {
          sessionId: indicatorSid,
          contextTokens: 200000,
          sessionProvider: 'openai',
          sessionModel: 'gpt-5',
        },
      })
    )
  );
  assert.equal(
    document.querySelector('.session-context-indicator .context-usage-value')?.getAttribute('data-percent'),
    '20',
    'stats-less indicator bridges 40k/200k (20%) before compaction'
  );
  assert.equal(
    document.querySelector('.session-context-indicator > button')?.getAttribute('aria-label'),
    'Context usage · 20%',
    'hover tooltip aria-label includes percentage when available'
  );
  await act(async () => {
    publishSessionGlances([{ id: indicatorSid, title: 'I', preview: '', working: false, compactCount: 1 }]);
  });
  assert.equal(
    document.querySelector('.session-context-indicator .context-usage-value')?.getAttribute('data-percent'),
    '0',
    'mounted stats-less ContextUsageIndicator reactively clears stale percentage on epoch advance'
  );
  assert.equal(
    document.querySelector('.session-context-indicator > button')?.getAttribute('aria-label'),
    'Context usage',
    'hover tooltip aria-label omits percentage when percentage is cleared'
  );
  // Replaying an older timestamp (30k@10 < invalidated 40k@20) must not re-arm remembered header usage,
  // even after an intervening undated pending frame.
  contextMetrics({
    sessionId: indicatorSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: null, currentContextSource: 'pending' },
  });
  contextMetrics({
    sessionId: indicatorSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 30000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 10 },
  });
  const afterOlderReplay = contextMetrics({
    sessionId: indicatorSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
  });
  assert.equal(
    afterOlderReplay.used,
    null,
    'older timestamp replay after an undated pending frame still does not re-arm remembered header usage'
  );
  contextMetrics({
    sessionId: indicatorSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 30 },
  });
  const afterNewerPostCompact = contextMetrics({
    sessionId: indicatorSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
  });
  assert.equal(afterNewerPostCompact.used, 25000, 'newer post-compaction timestamp updates remembered header usage');

  // 10. Zero-token measured status against a pending lane still draws its rows and estimated head,
  // but never exact-matches a positive numeric target reading.
  await act(async () => root.render(null));
  const zeroMeasuredSid = 'zero-measured-pending-lane';
  await act(async () =>
    root.render(
      renderSection({
        sessionId: zeroMeasuredSid,
        stats: { currentContextTokens: null, currentContextSource: 'pending' },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: zeroMeasuredSid,
        usedTokens: 0,
        usedSource: 'last_api_request',
        measurement: { tokens: 0, source: 'last_api_request', updatedAt: 50 },
        messages: { semantic: { system: { tokens: 10000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['system'], 'zero-token measured status draws its rows over a pending lane');
  assert.match(
    document.querySelector('[data-category="context"]')?.textContent ?? '',
    /10k \/ 200k/,
    'zero-token measured status draws estimated head instead of blanking to —'
  );
  await act(async () => root.render(null));
  const zeroExactSid = 'zero-measured-no-positive-exact';
  const askedBeforeZeroExact = asked.length;
  const relZeroExact = prefetchContextStatus(zeroExactSid, 40000, {
    source: 'last_api_request',
    updatedAt: 50,
    owner: {},
  });
  t.after(relZeroExact);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: zeroExactSid,
        usedTokens: 0,
        usedSource: 'last_api_request',
        measurement: { tokens: 0, source: 'last_api_request', updatedAt: 50 },
        messages: { semantic: { system: { tokens: 10000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(zeroExactSid, 40000, { source: 'last_api_request', updatedAt: 50 }),
    false,
    'zero-token measured reply dispatched for 40k does not exact-match 40k'
  );
  await act(async () =>
    root.render(
      renderSection({
        sessionId: zeroExactSid,
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 50 },
      })
    )
  );
  assert.equal(
    asked.length,
    askedBeforeZeroExact + 2,
    'mounting at 40k dispatches a fresh IPC instead of treating 0-token measurement as exact'
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: zeroExactSid,
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 50 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);

  // 11. Prefetch reply carrying a newer compaction epoch never self-evicts its own in-flight entry.
  await act(async () => root.render(null));
  const selfEpochSid = 'prefetch-newer-epoch-no-self-evict';
  publishSessionGlances([{ id: selfEpochSid, title: 'S', preview: '', working: false, compactCount: 0 }]);
  const askedBeforeSelfEpoch = asked.length;
  const relSelfEpoch = prefetchContextStatus(selfEpochSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: selfEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(selfEpochSid, 40000, { source: 'last_api_request', routeKey: routeA }),
    true,
    'newer-epoch reply remains drawable in prefetched cache'
  );
  await act(async () =>
    root.render(
      renderSection({
        sessionId: selfEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  assert.equal(asked.length, askedBeforeSelfEpoch + 1, 'mounting consumes the newer-epoch prefetch with 1 IPC total');
  assert.deepEqual(partKeys(), ['messages']);
  relSelfEpoch();

  // 12. Distinct targeted prefetches never share an untargeted cold request.
  await act(async () => root.render(null));
  const coldIsoSid = 'cold-untargeted-target-isolation';
  const relColdUntargeted = prefetchContextStatus(coldIsoSid, undefined, { owner: {} });
  const relColdTargetA = prefetchContextStatus(coldIsoSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  const relColdTargetB = prefetchContextStatus(coldIsoSid, 50000, {
    source: 'last_api_request',
    routeKey: routeB,
    owner: {},
  });
  t.after(() => {
    relColdUntargeted();
    relColdTargetA();
    relColdTargetB();
  });
  const coldReq0 = pending.shift();
  const coldReqA = pending.shift();
  const coldReqB = pending.shift();
  await act(async () => {
    coldReq0.resolve({
      value: {
        sessionId: coldIsoSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    coldReqA.resolve({
      value: {
        sessionId: coldIsoSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  await act(async () => {
    coldReqB.resolve({
      value: {
        sessionId: coldIsoSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });

  // 13. Another pane mounting on a different target never wipes a sibling pane's leased prefetched entry.
  await act(async () => root.render(null));
  const peerPreserveSid = 'peer-mount-preserves-leased-prefetch';
  const relPeerA = prefetchContextStatus(peerPreserveSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  t.after(relPeerA);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: peerPreserveSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(peerPreserveSid, 40000, { source: 'last_api_request', routeKey: routeA }),
    true
  );
  // Pane B mounts for route B 50k and runs its fallback scan; Pane A's leased route A entry must remain drawable.
  await act(async () =>
    root.render(
      renderSection({
        sessionId: peerPreserveSid,
        provider: 'anthropic',
        model: 'claude-4',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request' },
      })
    )
  );
  assert.equal(
    hasDrawableContextStatus(peerPreserveSid, 40000, { source: 'last_api_request', routeKey: routeA }),
    true,
    'mounting a different-route pane preserves sibling pane leased prefetch'
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: peerPreserveSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });

  // 14. First mount binds an untargeted in-flight prefetch so an incompatible mount never shares it as exact.
  await act(async () => root.render(null));
  const bindAdoptSid = 'untargeted-bind-on-first-adopt';
  const askedBeforeBind = asked.length;
  const relBind = prefetchContextStatus(bindAdoptSid, undefined, { owner: {} });
  t.after(relBind);
  await act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          { id: 'bind-pane-a' },
          renderSection(
            {
              sessionId: bindAdoptSid,
              provider: 'openai',
              model: 'gpt-5',
              stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
            },
            'bind-a'
          )
        ),
        React.createElement(
          'div',
          { id: 'bind-pane-b' },
          renderSection(
            {
              sessionId: bindAdoptSid,
              provider: 'anthropic',
              model: 'claude-4',
              stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request' },
            },
            'bind-b'
          )
        )
      )
    )
  );
  assert.equal(
    asked.length,
    askedBeforeBind + 2,
    'incompatible second mount dispatches its own IPC instead of sharing the first mount bound untargeted request'
  );
  await act(async () => {
    pending.shift().resolve({ value: { messages: { semantic: { system: { tokens: 40000 } } } } });
    pending.shift().resolve({ value: { messages: { semantic: { chat: { tokens: 50000 } } } } });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(document.getElementById('bind-pane-a')), ['system']);
  assert.deepEqual(partKeys(document.getElementById('bind-pane-b')), ['messages']);

  // 15. Header invalidation listens to observed compact epochs and preserves invalidated undated signatures across undated updates.
  await act(async () => root.render(null));
  const obsHeaderSid = 'header-observed-epoch-and-undated-fence';
  publishSessionGlances([{ id: obsHeaderSid, title: 'O', preview: '', working: false, compactCount: 0 }]);
  contextMetrics({
    sessionId: obsHeaderSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
  });
  await act(async () =>
    root.render(
      React.createElement(ContextUsageIndicator, {
        snapshot: {
          sessionId: obsHeaderSid,
          contextTokens: 200000,
          sessionProvider: 'openai',
          sessionModel: 'gpt-5',
        },
      })
    )
  );
  assert.equal(
    document.querySelector('.session-context-indicator .context-usage-value')?.getAttribute('data-percent'),
    '20'
  );
  // A status reply advances observed epoch to 1 while catalog remains at 0: header clears reactively.
  const relObsHeader = prefetchContextStatus(obsHeaderSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  t.after(relObsHeader);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: obsHeaderSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    document.querySelector('.session-context-indicator .context-usage-value')?.getAttribute('data-percent'),
    '0',
    'observed compact epoch from status reply reactively clears stats-less header indicator'
  );
  // Undated 25k is accepted, and replaying the old invalidated undated 40k still stays blocked.
  contextMetrics({
    sessionId: obsHeaderSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request' },
  });
  contextMetrics({
    sessionId: obsHeaderSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
  });
  const afterUndatedReplay = contextMetrics({
    sessionId: obsHeaderSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
  });
  assert.equal(
    afterUndatedReplay.used,
    25000,
    'replaying old undated 40k after an intervening undated 25k does not restore 40k'
  );

  // 16. Fallback selection picks the newest compatible timestamp consistently in render and effect (never reverses to older).
  await act(async () => root.render(null));
  const fallbackOrderSid = 'fallback-newest-ts-order';
  const relNewer = prefetchContextStatus(fallbackOrderSid, 40000, {
    source: 'last_api_request',
    updatedAt: 200,
    routeKey: routeA,
    owner: {},
  });
  const relOlder = prefetchContextStatus(fallbackOrderSid, 30000, {
    source: 'last_api_request',
    updatedAt: 100,
    routeKey: routeA,
    owner: {},
  });
  t.after(() => {
    relNewer();
    relOlder();
  });
  const newerReq = pending.shift();
  const olderReq = pending.shift();
  await act(async () => {
    newerReq.resolve({
      value: {
        sessionId: fallbackOrderSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 200 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    olderReq.resolve({
      value: {
        sessionId: fallbackOrderSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 30000,
        usedSource: 'last_api_request',
        measurement: { tokens: 30000, source: 'last_api_request', updatedAt: 100 },
        messages: { semantic: { system: { tokens: 30000 } } },
      },
    });
    await Promise.resolve();
  });
  await act(async () =>
    root.render(
      renderSection({
        sessionId: fallbackOrderSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 300 },
      })
    )
  );
  assert.deepEqual(
    partKeys(),
    ['messages'],
    'effect fallback keeps newer Messages (@200) instead of reversing to older System (@100)'
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: fallbackOrderSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        measurement: { tokens: 50000, source: 'last_api_request', updatedAt: 300 },
        messages: { semantic: { chat: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });

  // 17. Targeted undated 40k reply (no response timestamp) does not become an exact hit for 40k@200.
  await act(async () => root.render(null));
  const undatedExactSid = 'targeted-undated-not-exact-for-ts';
  const askedBeforeUndatedExact = asked.length;
  const relUndatedExact = prefetchContextStatus(undatedExactSid, 40000, {
    source: 'last_api_request',
    updatedAt: null,
    routeKey: routeA,
    owner: {},
  });
  t.after(relUndatedExact);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: undatedExactSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(undatedExactSid, 40000, {
      source: 'last_api_request',
      updatedAt: 200,
      routeKey: routeA,
    }),
    false,
    'targeted undated 40k prefetch is not an exact hit for 40k@200'
  );
  await act(async () =>
    root.render(
      renderSection({
        sessionId: undatedExactSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 200 },
      })
    )
  );
  assert.equal(
    asked.length,
    askedBeforeUndatedExact + 2,
    'mounting at 40k@200 revalidates instead of consuming undated 40k as exact'
  );
  assert.deepEqual(partKeys(), ['system'], 'undated 40k stays drawn provisionally while revalidating');
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: undatedExactSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 200 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);

  // 18. Capacity eviction over 64 prefetched sessions never cancels live-leased entries.
  const capLeaseReleases = [];
  t.after(() => {
    for (const release of capLeaseReleases) release();
  });
  for (let i = 0; i < 65; i += 1) {
    const sid = `cap-leased-session-${i}`;
    capLeaseReleases.push(
      prefetchContextStatus(sid, 40000, { source: 'last_api_request', routeKey: routeA, owner: {} })
    );
    await act(async () => {
      pending.shift().resolve({
        value: {
          sessionId: sid,
          provider: 'openai',
          model: 'gpt-5',
          usedTokens: 40000,
          usedSource: 'last_api_request',
          messages: { semantic: { chat: { tokens: 40000 } } },
        },
      });
      await Promise.resolve();
    });
  }
  assert.equal(
    hasDrawableContextStatus('cap-leased-session-0', 40000, { source: 'last_api_request', routeKey: routeA }),
    true,
    'first live-leased prefetched session stays drawable even after 65 distinct leased prefetches settle'
  );

  // 19. Per-owner compaction boundary floor blocks pre-boundary reuse across 40k->pending->40k (even with peer lease)
  // and pending->40k->pending (single owner).
  const sharedBounceSid = 'owner-boundary-floor-shared-40k';
  const askedBeforeSharedBounce = asked.length;
  const bounceOwnerA = {};
  const bounceOwnerB = {};
  const relBounceA40 = prefetchContextStatus(sharedBounceSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: bounceOwnerA,
  });
  const relBounceB40 = prefetchContextStatus(sharedBounceSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: bounceOwnerB,
  });
  t.after(() => {
    relBounceA40();
    relBounceB40();
  });
  const relBounceANull = prefetchContextStatus(sharedBounceSid, null, {
    source: 'pending',
    routeKey: routeA,
    owner: bounceOwnerA,
  });
  t.after(relBounceANull);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: sharedBounceSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(sharedBounceSid, 40000, {
      source: 'last_api_request',
      routeKey: routeA,
      owner: bounceOwnerB,
    }),
    true,
    'peer owner that did not cross pending still sees its leased 40k reply'
  );
  assert.equal(
    hasDrawableContextStatus(sharedBounceSid, 40000, {
      source: 'last_api_request',
      routeKey: routeA,
      owner: bounceOwnerA,
    }),
    false,
    'owner that crossed pending does not see pre-boundary 40k reply as drawable'
  );
  const relBounceAPost40 = prefetchContextStatus(sharedBounceSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: bounceOwnerA,
  });
  t.after(relBounceAPost40);
  assert.equal(
    asked.length,
    askedBeforeSharedBounce + 3,
    'ownerA dispatches a fresh post-boundary 40k IPC instead of reusing peer-leased pre-boundary 40k'
  );
  pending.shift().resolve({ value: null });
  pending.shift().resolve({ value: null });

  const pendBounceSid = 'owner-boundary-floor-pending-40k-pending';
  const askedBeforePendBounce = asked.length;
  const pendOwner = {};
  const relPend1 = prefetchContextStatus(pendBounceSid, null, {
    source: 'pending',
    routeKey: routeA,
    owner: pendOwner,
  });
  const relPendUntargeted = prefetchContextStatus(pendBounceSid, undefined, { owner: pendOwner });
  t.after(() => {
    relPend1();
    relPendUntargeted();
  });
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: pendBounceSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 9000,
        usedSource: 'post_compact',
        messages: { semantic: { system: { tokens: 9000 } } },
      },
    });
    await Promise.resolve();
  });
  const relPend40 = prefetchContextStatus(pendBounceSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: pendOwner,
  });
  t.after(relPend40);
  const relPend2 = prefetchContextStatus(pendBounceSid, null, {
    source: 'pending',
    routeKey: routeA,
    owner: pendOwner,
  });
  t.after(relPend2);
  assert.equal(
    asked.length,
    askedBeforePendBounce + 3,
    'pending -> 40k -> pending dispatches a fresh second pending IPC instead of reusing the first pending reply'
  );
  pending.shift().resolve({ value: null });
  pending.shift().resolve({ value: null });

  // 20. Settled untargeted metadata-free prefetch binds on first mount consumption so an incompatible mount cannot share it.
  await act(async () => root.render(null));
  const settledBindSid = 'settled-untargeted-bind-on-first-mount';
  const askedBeforeSettledBind = asked.length;
  const relSettledBind1 = prefetchContextStatus(settledBindSid, undefined, { owner: {} });
  const relSettledBind2 = prefetchContextStatus(settledBindSid, undefined, { owner: {} });
  t.after(() => {
    relSettledBind1();
    relSettledBind2();
  });
  await act(async () => {
    pending.shift().resolve({
      value: { messages: { semantic: { system: { tokens: 40000 } } } },
    });
    await Promise.resolve();
  });
  await act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          { id: 'settled-bind-a' },
          renderSection(
            {
              sessionId: settledBindSid,
              provider: 'openai',
              model: 'gpt-5',
              stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
            },
            'sb-a'
          )
        ),
        React.createElement(
          'div',
          { id: 'settled-bind-b' },
          renderSection(
            {
              sessionId: settledBindSid,
              provider: 'anthropic',
              model: 'claude-4',
              stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request' },
            },
            'sb-b'
          )
        )
      )
    )
  );
  assert.equal(
    asked.length,
    askedBeforeSettledBind + 2,
    'incompatible second mount dispatches a fresh IPC instead of consuming the settled untargeted reply bound to route A'
  );
  assert.deepEqual(partKeys(document.getElementById('settled-bind-a')), ['system']);
  assert.deepEqual(partKeys(document.getElementById('settled-bind-b')), []);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: settledBindSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 50000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 50000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(document.getElementById('settled-bind-b')), ['messages']);

  // 21. Same-session compaction count is recorded even when a direct reply has a mismatched route.
  await act(async () => root.render(null));
  const { effectiveSessionCompactEpoch } = await import('./session-glance-store.ts');
  const routeMismatchEpochSid = 'route-mismatch-still-records-epoch';
  publishSessionGlances([{ id: routeMismatchEpochSid, title: 'M', preview: '', working: false, compactCount: 0 }]);
  await act(async () =>
    root.render(
      renderSection({
        sessionId: routeMismatchEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: routeMismatchEpochSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 2 },
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), [], 'mismatched route B rows are still rejected');
  assert.equal(
    effectiveSessionCompactEpoch(routeMismatchEpochSid),
    2,
    'same-session compactCount 2 is recorded even when the reply route mismatches'
  );
  // Drain the reactive epoch-2 refresh dispatched when observed compactEpoch advanced from 0 to 2.
  while (pending.length > 0) {
    pending.shift().resolve({ value: null });
  }

  // 22. Targeted route A dispatch returning a route B payload does not become an exact hit for route B.
  const routeShiftSid = 'targeted-route-a-reply-route-b';
  const relRouteShift = prefetchContextStatus(routeShiftSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  t.after(relRouteShift);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: routeShiftSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(routeShiftSid, 40000, { source: 'last_api_request', routeKey: routeA }),
    false,
    'route A targeted entry with route B reply is not drawable for route A'
  );
  assert.equal(
    hasDrawableContextStatus(routeShiftSid, 40000, { source: 'last_api_request', routeKey: routeB }),
    false,
    'route A targeted entry with route B reply is not an exact hit for route B'
  );

  // 23. Older fallback reply (@100) settling while refreshing target @300 never replaces newer Messages (@200).
  await act(async () => root.render(null));
  const replyFallbackSid = 'older-fallback-reply-keeps-newer';
  await act(async () =>
    root.render(
      renderSection({
        sessionId: replyFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 200 },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: replyFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 200 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);
  await act(async () =>
    root.render(
      renderSection({
        sessionId: replyFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 300 },
      })
    )
  );
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: replyFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 30000,
        usedSource: 'last_api_request',
        measurement: { tokens: 30000, source: 'last_api_request', updatedAt: 100 },
        messages: { semantic: { system: { tokens: 30000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages'], 'older System @100 fallback reply does not replace newer Messages @200');

  // 24. A dated post-compaction header write never erases the fence against replaying an invalidated undated reading.
  const datedFenceSid = 'header-dated-write-keeps-undated-fence';
  publishSessionGlances([{ id: datedFenceSid, title: 'D', preview: '', working: false, compactCount: 0 }]);
  contextMetrics({
    sessionId: datedFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
  });
  publishSessionGlances([{ id: datedFenceSid, title: 'D', preview: '', working: false, compactCount: 1 }]);
  contextMetrics({
    sessionId: datedFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 100 },
  });
  contextMetrics({
    sessionId: datedFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
  });
  const afterDatedFenceReplay = contextMetrics({
    sessionId: datedFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
  });
  assert.equal(
    afterDatedFenceReplay.used,
    25000,
    'replaying old undated 40k after dated 25k@100 still keeps remembered header usage at 25k'
  );

  // 25. After 40k->pending->40k with a peer lease, fresh post-boundary Messages beats later-settling peer System on mount.
  await act(async () => root.render(null));
  const peerWinSid = 'peer-preboundary-cannot-win-mount';
  const ownerMountA = {};
  const ownerMountB = {};
  const relWinA1 = prefetchContextStatus(peerWinSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: ownerMountA,
  });
  const relWinB1 = prefetchContextStatus(peerWinSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: ownerMountB,
  });
  const relWinANull = prefetchContextStatus(peerWinSid, null, {
    source: 'pending',
    routeKey: routeA,
    owner: ownerMountA,
  });
  const relWinA2 = prefetchContextStatus(peerWinSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: ownerMountA,
  });
  t.after(() => {
    relWinA1();
    relWinB1();
    relWinANull();
    relWinA2();
  });
  const oldPeerReq = pending.shift();
  const nullPeerReq = pending.shift();
  const freshPostReq = pending.shift();
  // Settle fresh post-boundary 40k (Messages) FIRST, then peer-leased old 40k (System) SECOND.
  await act(async () => {
    freshPostReq.resolve({
      value: {
        sessionId: peerWinSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
    oldPeerReq.resolve({
      value: {
        sessionId: peerWinSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    nullPeerReq.resolve({ value: null });
    await Promise.resolve();
  });
  await act(async () =>
    root.render(
      React.createElement(ContextSection, {
        open: true,
        onToggle() {},
        prefetchOwner: ownerMountA,
        snapshot: {
          sessionId: peerWinSid,
          contextTokens: 200000,
          provider: 'openai',
          model: 'gpt-5',
          stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
        },
        onViewDetails() {},
      })
    )
  );
  assert.deepEqual(
    partKeys(),
    ['messages'],
    'mounting after 40k->pending->40k paints fresh post-boundary Messages even when old peer System settled later'
  );

  // 26. A superseded direct reply from an older route still records its same-session compaction count.
  await act(async () => root.render(null));
  const supersededEpochSid = 'superseded-direct-reply-records-epoch';
  publishSessionGlances([{ id: supersededEpochSid, title: 'S', preview: '', working: false, compactCount: 0 }]);
  await act(async () =>
    root.render(
      renderSection({
        sessionId: supersededEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  const oldRouteDirectReq = pending.shift();
  // Switch route before the old request finishes so oldRouteDirectReq is superseded.
  await act(async () =>
    root.render(
      renderSection({
        sessionId: supersededEpochSid,
        provider: 'anthropic',
        model: 'claude-4',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  await act(async () => {
    oldRouteDirectReq.resolve({
      value: {
        sessionId: supersededEpochSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        compaction: { compactCount: 2 },
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    effectiveSessionCompactEpoch(supersededEpochSid),
    2,
    'superseded direct reply still advances same-session effective compact epoch to 2'
  );
  while (pending.length > 0) pending.shift().resolve({ value: null });

  // 27. Two incompatible panes mounting in the same first commit never both paint a settled metadata-free untargeted reply.
  await act(async () => root.render(null));
  const { flushSync } = await import('react-dom');
  const firstCommitBindSid = 'first-commit-untargeted-bind';
  const relFc1 = prefetchContextStatus(firstCommitBindSid, undefined, { owner: {} });
  const relFc2 = prefetchContextStatus(firstCommitBindSid, undefined, { owner: {} });
  t.after(() => {
    relFc1();
    relFc2();
  });
  await act(async () => {
    pending.shift().resolve({ value: { messages: { semantic: { system: { tokens: 40000 } } } } });
    await Promise.resolve();
  });
  let firstCommitA = [];
  let firstCommitB = [];
  await act(async () => {
    flushSync(() => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(
            'div',
            { id: 'fc-pane-a' },
            renderSection(
              {
                sessionId: firstCommitBindSid,
                provider: 'openai',
                model: 'gpt-5',
                stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
              },
              'fc-a'
            )
          ),
          React.createElement(
            'div',
            { id: 'fc-pane-b' },
            renderSection(
              {
                sessionId: firstCommitBindSid,
                provider: 'anthropic',
                model: 'claude-4',
                stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request' },
              },
              'fc-b'
            )
          )
        )
      );
    });
    firstCommitA = partKeys(document.getElementById('fc-pane-a'));
    firstCommitB = partKeys(document.getElementById('fc-pane-b'));
  });
  assert.deepEqual(firstCommitA, ['system'], 'first pane claims untargeted reply on first commit');
  assert.deepEqual(firstCommitB, [], 'incompatible second pane never paints the untargeted reply even on first commit');
  while (pending.length > 0) pending.shift().resolve({ value: null });

  // 28. Wrong-route reply to a targeted prefetch never shows provisionally on route B mount.
  await act(async () => root.render(null));
  const wrongRouteWaiterSid = 'wrong-route-no-settle-no-provisional';
  const relWrongRoute = prefetchContextStatus(wrongRouteWaiterSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: {},
  });
  t.after(relWrongRoute);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: wrongRouteWaiterSid,
        provider: 'anthropic',
        model: 'claude-4',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.equal(
    hasDrawableContextStatus(wrongRouteWaiterSid, 40000, { source: 'last_api_request', routeKey: routeA }),
    false
  );
  assert.equal(
    hasDrawableContextStatus(wrongRouteWaiterSid, 40000, { source: 'last_api_request', routeKey: routeB }),
    false
  );
  await act(async () =>
    root.render(
      renderSection({
        sessionId: wrongRouteWaiterSid,
        provider: 'anthropic',
        model: 'claude-4',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  assert.deepEqual(partKeys(), [], 'route B mount does not provisionally render route A targeted wrong-route entry');
  while (pending.length > 0) pending.shift().resolve({ value: null });

  // 29. Newer prefetched fallback (@200) kept over older reply (@100) survives lease release and warm remount.
  await act(async () => root.render(null));
  const warmFallbackSid = 'newer-fallback-survives-warm-remount';
  const relWarm200 = prefetchContextStatus(warmFallbackSid, 40000, {
    source: 'last_api_request',
    updatedAt: 200,
    routeKey: routeA,
    owner: {},
  });
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: warmFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        measurement: { tokens: 40000, source: 'last_api_request', updatedAt: 200 },
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  await act(async () =>
    root.render(
      renderSection({
        sessionId: warmFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 300 },
      })
    )
  );
  // Server returns older System @100 while target is 50k@300: Messages @200 must win in both state and cache.
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: warmFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 30000,
        usedSource: 'last_api_request',
        measurement: { tokens: 30000, source: 'last_api_request', updatedAt: 100 },
        messages: { semantic: { system: { tokens: 30000 } } },
      },
    });
    await Promise.resolve();
  });
  assert.deepEqual(partKeys(), ['messages']);
  relWarm200();
  await act(async () => root.render(null));
  await act(async () =>
    root.render(
      renderSection({
        sessionId: warmFallbackSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 50000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 300 },
      })
    )
  );
  assert.deepEqual(
    partKeys(),
    ['messages'],
    'warm remount after releasing prefetch lease still draws Messages @200, not System @100'
  );
  while (pending.length > 0) pending.shift().resolve({ value: null });

  // 30. Header multi-compaction fences keep prior undated signatures blocked while never fencing pending frames.
  const multiCompactSid = 'header-multi-compact-undated-and-pending';
  publishSessionGlances([{ id: multiCompactSid, title: 'MC', preview: '', working: false, compactCount: 0 }]);
  contextMetrics({
    sessionId: multiCompactSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
  });
  publishSessionGlances([{ id: multiCompactSid, title: 'MC', preview: '', working: false, compactCount: 1 }]);
  contextMetrics({
    sessionId: multiCompactSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request' },
  });
  publishSessionGlances([{ id: multiCompactSid, title: 'MC', preview: '', working: false, compactCount: 2 }]);
  contextMetrics({
    sessionId: multiCompactSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
  });
  assert.equal(
    contextMetrics({
      sessionId: multiCompactSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    null,
    'second compaction still blocks replaying the first compaction undated 40k reading'
  );

  // Pending before epoch advance #1 must never fence pending during compaction #2.
  const pendingTwiceSid = 'header-pending-never-fenced-across-compactions';
  publishSessionGlances([{ id: pendingTwiceSid, title: 'PT', preview: '', working: false, compactCount: 0 }]);
  contextMetrics({
    sessionId: pendingTwiceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: null, currentContextSource: 'pending' },
  });
  publishSessionGlances([{ id: pendingTwiceSid, title: 'PT', preview: '', working: false, compactCount: 1 }]);
  contextMetrics({
    sessionId: pendingTwiceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 30000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 200 },
  });
  // Compaction #2 publishes pending before epoch 2 arrives: pending must overwrite 30k in remembered header memory.
  contextMetrics({
    sessionId: pendingTwiceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: null, currentContextSource: 'pending' },
  });
  assert.equal(
    contextMetrics({
      sessionId: pendingTwiceSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    null,
    'second compaction pending reading overwrites remembered 30k instead of being fenced by first compaction pending'
  );

  // 31. Peer B consuming its older pre-boundary System lease after Pane A mounted fresh post-boundary Messages
  // must not roll back the shared cache for subsequent warm remounts.
  await act(async () => root.render(null));
  const peerRollbackSid = 'peer-lease-cannot-rollback-shared-cache';
  const peerOwnerA = {};
  const peerOwnerB = {};
  const relRbA1 = prefetchContextStatus(peerRollbackSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: peerOwnerA,
  });
  const relRbB1 = prefetchContextStatus(peerRollbackSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: peerOwnerB,
  });
  const relRbANull = prefetchContextStatus(peerRollbackSid, null, {
    source: 'pending',
    routeKey: routeA,
    owner: peerOwnerA,
  });
  const relRbA2 = prefetchContextStatus(peerRollbackSid, 40000, {
    source: 'last_api_request',
    routeKey: routeA,
    owner: peerOwnerA,
  });
  const rbOldReq = pending.shift();
  const rbNullReq = pending.shift();
  const rbFreshReq = pending.shift();
  await act(async () => {
    rbOldReq.resolve({
      value: {
        sessionId: peerRollbackSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { system: { tokens: 40000 } } },
      },
    });
    rbNullReq.resolve({ value: null });
    rbFreshReq.resolve({
      value: {
        sessionId: peerRollbackSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 40000,
        usedSource: 'last_api_request',
        messages: { semantic: { chat: { tokens: 40000 } } },
      },
    });
    await Promise.resolve();
  });
  // Pane A mounts and consumes fresh post-boundary Messages (gen 3), then Pane B consumes its own pre-boundary System (gen 1).
  await act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          { id: 'rb-pane-a' },
          React.createElement(ContextSection, {
            open: true,
            onToggle() {},
            prefetchOwner: peerOwnerA,
            snapshot: {
              sessionId: peerRollbackSid,
              contextTokens: 200000,
              provider: 'openai',
              model: 'gpt-5',
              stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
            },
            onViewDetails() {},
          })
        ),
        React.createElement(
          'div',
          { id: 'rb-pane-b' },
          React.createElement(ContextSection, {
            open: true,
            onToggle() {},
            prefetchOwner: peerOwnerB,
            snapshot: {
              sessionId: peerRollbackSid,
              contextTokens: 200000,
              provider: 'openai',
              model: 'gpt-5',
              stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
            },
            onViewDetails() {},
          })
        )
      )
    )
  );
  assert.deepEqual(partKeys(document.getElementById('rb-pane-a')), ['messages']);
  relRbA1();
  relRbB1();
  relRbANull();
  relRbA2();
  await act(async () => root.render(null));
  // Warm remount after both leases are released must still draw fresh Messages, never rolled-back System.
  await act(async () =>
    root.render(
      renderSection({
        sessionId: peerRollbackSid,
        provider: 'openai',
        model: 'gpt-5',
        stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
      })
    )
  );
  assert.deepEqual(
    partKeys(),
    ['messages'],
    'warm remount keeps newer post-boundary Messages after older peer consumed System'
  );

  // 32. Header contextMetrics: stale complete replay after a newer post-compaction reading displays the newer reading,
  // route A -> B -> A stats-less never resurrects visit 1 total, and unlisted session baseline observed compactCount
  // does not falsely invalidate stats-less bridging.
  const displayFenceSid = 'header-display-fence-and-route-revisit';
  publishSessionGlances([{ id: displayFenceSid, title: 'DF', preview: '', working: false, compactCount: 0 }]);
  contextMetrics({
    sessionId: displayFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
  });
  publishSessionGlances([{ id: displayFenceSid, title: 'DF', preview: '', working: false, compactCount: 1 }]);
  const strictlyOlderBeforePost = contextMetrics({
    sessionId: displayFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 30000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 10 },
  });
  assert.equal(
    strictlyOlderBeforePost.used,
    null,
    'provably older 30k@10 snapshot after 40k@20 compaction returns pending before post-compaction reading arrives'
  );
  contextMetrics({
    sessionId: displayFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 30 },
  });
  const staleAfterPost = contextMetrics({
    sessionId: displayFenceSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
  });
  assert.equal(
    staleAfterPost.used,
    25000,
    'stale pre-compaction complete replay after 25k@30 displays 25k instead of flickering 40k'
  );
  assert.equal(
    contextMetrics({
      sessionId: displayFenceSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    25000,
    'subsequent stats-less frame stays at 25k'
  );

  // Retained peer re-rendering older route A (40k@20) must not blank live route B (25k@30).
  const peerRouteSid = 'header-peer-retained-route-isolation';
  publishSessionGlances([{ id: peerRouteSid, title: 'PR', preview: '', working: false, compactCount: 0 }]);
  assert.equal(
    contextMetrics({
      sessionId: peerRouteSid,
      contextTokens: 200000,
      sessionProvider: 'anthropic',
      sessionModel: 'claude-4',
      stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 30 },
    }).used,
    25000
  );
  contextMetrics({
    sessionId: peerRouteSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
  });
  assert.equal(
    contextMetrics({
      sessionId: peerRouteSid,
      contextTokens: 200000,
      sessionProvider: 'anthropic',
      sessionModel: 'claude-4',
    }).used,
    25000,
    'older peer route-A snapshot (40k@20) does not blank live route-B (25k@30) stats-less header'
  );

  // Route A (40k) -> Route B (25k) -> Route A (stats-less) must not resurrect visit 1's 40k.
  const routeBounceSid = 'header-route-a-b-a-no-resurrection';
  publishSessionGlances([{ id: routeBounceSid, title: 'RB', preview: '', working: false, compactCount: 0 }]);
  assert.equal(
    contextMetrics({
      sessionId: routeBounceSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
      stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request' },
    }).used,
    40000
  );
  assert.equal(
    contextMetrics({
      sessionId: routeBounceSid,
      contextTokens: 200000,
      sessionProvider: 'anthropic',
      sessionModel: 'claude-4',
      stats: { currentContextTokens: 25000, currentContextSource: 'last_api_request' },
    }).used,
    25000
  );
  assert.equal(
    contextMetrics({
      sessionId: routeBounceSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    null,
    'returning to route A with a stats-less frame after visiting route B does not resurrect visit 1 40k'
  );

  // Unlisted session (absent from catalog): matching baseline observed compactCount: 1 preserves valid 30k,
  // a contradicting post_compact observed reply invalidates stale 40k immediately, and 1 -> 2 invalidates 30k.
  const unlistedSid = 'header-unlisted-session-observed-baseline';
  const { recordObservedSessionCompactEpoch, notifyObservedSessionCompactEpoch } = await import(
    './session-glance-store.ts'
  );
  assert.equal(
    contextMetrics({
      sessionId: unlistedSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
      stats: { currentContextTokens: 30000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 200 },
    }).used,
    30000
  );
  recordObservedSessionCompactEpoch(unlistedSid, 1);
  notifyObservedSessionCompactEpoch(unlistedSid, 1, {
    reading: 30000,
    source: 'last_api_request',
    updatedAt: 200,
  });
  assert.equal(
    contextMetrics({
      sessionId: unlistedSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    30000,
    'matching baseline observed compactCount: 1 for an unlisted session preserves stats-less bridging of its valid 30k reading'
  );
  recordObservedSessionCompactEpoch(unlistedSid, 2);
  notifyObservedSessionCompactEpoch(unlistedSid, 2);
  assert.equal(
    contextMetrics({
      sessionId: unlistedSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    null,
    'subsequent observed advance 1 -> 2 DOES invalidate stats-less bridging of the prior 30k@200 reading'
  );

  // Unlisted session bridging 40k@20 invalidated by a real prefetch returning post_compact (9k, compactCount: 1):
  // BOTH the exact contradicted complete snapshot and a stats-less frame must clear immediately.
  while (pending.length > 0) pending.shift().resolve({ value: null });
  const unlistedContradictedSid = 'header-unlisted-contradicted-by-prefetch';
  const contradictedSnapshot = {
    sessionId: unlistedContradictedSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
  };
  assert.equal(contextMetrics(contradictedSnapshot).used, 40000);
  const relUnlisted = prefetchContextStatus(unlistedContradictedSid, undefined, { owner: {} });
  t.after(relUnlisted);
  assert.equal(pending.length, 1);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: unlistedContradictedSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 9000,
        usedSource: 'post_compact',
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 9000 } } },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(
    contextMetrics(contradictedSnapshot).used,
    null,
    'contradicting post_compact prefetch reply clears the exact contradicted complete snapshot immediately'
  );
  assert.equal(
    contextMetrics({
      sessionId: unlistedContradictedSid,
      contextTokens: 200000,
      sessionProvider: 'openai',
      sessionModel: 'gpt-5',
    }).used,
    null,
    'contradicting post_compact prefetch reply invalidates unlisted session stats-less header bridging immediately'
  );

  // Catalog-first order: catalog establishes epoch 1 alone (preserving the complete reading for lagging-catalog flows),
  // then a contradicting post_compact status reply arrives at epoch 1 and clears the mounted complete indicator immediately.
  const catalogFirstSid = 'header-catalog-first-then-contradicting-reply';
  publishSessionGlances([{ id: catalogFirstSid, title: 'CF', preview: '', working: false, compactCount: 0 }]);
  const catalogFirstSnapshot = {
    sessionId: catalogFirstSid,
    contextTokens: 200000,
    sessionProvider: 'openai',
    sessionModel: 'gpt-5',
    stats: { currentContextTokens: 40000, currentContextSource: 'last_api_request', currentContextUpdatedAt: 20 },
  };
  await act(async () => root.render(React.createElement(ContextUsageIndicator, { snapshot: catalogFirstSnapshot })));
  const indicatorDash = () =>
    document.querySelector('.session-context-indicator .context-usage-value')?.getAttribute('data-percent') ?? '';
  assert.equal(indicatorDash(), '20', 'mounted complete indicator initially shows 20%');
  await act(async () => {
    publishSessionGlances([{ id: catalogFirstSid, title: 'CF', preview: '', working: false, compactCount: 1 }]);
  });
  assert.equal(
    indicatorDash(),
    '20',
    'catalog advancing to epoch 1 alone preserves the complete snapshot reading for lagging-catalog flows'
  );
  while (pending.length > 0) pending.shift().resolve({ value: null });
  const relCatalogFirst = prefetchContextStatus(catalogFirstSid, undefined, { owner: {} });
  t.after(relCatalogFirst);
  assert.equal(pending.length, 1);
  await act(async () => {
    pending.shift().resolve({
      value: {
        sessionId: catalogFirstSid,
        provider: 'openai',
        model: 'gpt-5',
        usedTokens: 9000,
        usedSource: 'post_compact',
        compaction: { compactCount: 1 },
        messages: { semantic: { chat: { tokens: 9000 } } },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(
    indicatorDash(),
    '0',
    'contradicting post_compact status reply at epoch 1 clears the mounted complete indicator immediately without replacing its snapshot prop'
  );
  assert.equal(contextMetrics(catalogFirstSnapshot).used, null);
});

const worktreeProject = 'C:/work/app';
const worktreeWorkspace = (extra = {}) => ({
  cwd: worktreeProject,
  branch: 'main',
  repoCommonDir: `${worktreeProject}/.git`,
  worktreeId: null,
  revision: 3,
  transition: { state: 'idle', txId: null },
  ...extra,
});

test('a session moved out of its repository shows no branch from the old one', async (t) => {
  const { BranchIslandSegment, clearBranchSegmentCache } = await import('./WorktreeIslandSegment.tsx');
  clearBranchSegmentCache();
  const menu = {
    workspace: worktreeWorkspace(),
    branches: [{ name: 'main' }],
    occupancy: [{ branch: 'main', kind: 'current' }],
    retainedWorktree: null,
  };
  const element = (workspace, projectPath) =>
    React.createElement(BranchIslandSegment, { sessionId: LEAD, workspace, projectPath });
  let moved = false;
  const { document, root } = await mount(t, element(worktreeWorkspace(), worktreeProject), {
    invokeCapability: async ({ capability }) =>
      capability === 'getBranchMenu' && !moved ? { value: menu } : { value: null },
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(document.querySelector('.composer-island-seg-branch'));
  moved = true;
  // Outside a repository the workspace holds only the move's own fields.
  await act(async () => root.render(element({ pendingProjectMove: null }, '')));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(document.querySelector('.composer-island-seg-branch'), null);
});

test('a clean branch with commits not pushed keeps Git and its actions', async (context) => {
  const { GitSection } = await import('./session-rail-changes.tsx');
  const cwd = 'C:/work/ahead';
  const status = (ahead) => ({
    repository: true,
    root: cwd,
    branch: 'main',
    detached: false,
    unborn: false,
    upstream: true,
    upstreamName: 'origin/main',
    remote: true,
    ahead,
    behind: 0,
    operation: '',
    files: [],
  });
  const Host = () => {
    const [open, setOpen] = React.useState(false);
    return React.createElement(GitSection, { sessionId: LEAD, cwd, open, onToggle: () => setOpen(!open) });
  };
  const { document } = await mount(context, React.createElement(Host), {
    gitStatus: async () => status(2),
    gitReview: async () => ({ repository: true, root: cwd, base: 'HEAD', files: [] }),
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  const section = document.querySelector('[data-category="git"]');
  assert.ok(section, 'two commits ahead: the category stays');
  // The closed head shows the commits to push, with no file count and without the branch's name (Info's row).
  const head = section.querySelector('.session-rail-tg');
  assert.equal(head.querySelector('.session-rail-sm').textContent, '↑2');
  assert.doesNotMatch(head.textContent, /main/);
  const run = () => section.querySelector('.session-rail-hd > .composer-island-git-run');
  // Folded: the button of the picked action, named by it, stands at the head's end, after the count.
  assert.equal(run().textContent, t('Commit'), 'closed: the picked action is shown');
  // Open: the actions as one choice (Commit until another is picked), and the one Run at the head's end.
  await act(async () => head.click());
  const picks = () =>
    [...section.querySelectorAll('.composer-island-git-row')].map((row) => [
      row.dataset.action,
      row.getAttribute('role'),
      row.getAttribute('aria-checked'),
      Boolean(row.querySelector('.session-rail-git-on')),
    ]);
  assert.deepEqual(picks(), [
    ['pr', 'radio', 'false', false],
    ['commit-push', 'radio', 'false', false],
    ['commit', 'radio', 'true', true],
  ]);
  assert.equal(run().textContent, t('Commit'));
  assert.equal(head.querySelector('.session-rail-sm').textContent, '', 'open: the action stands where the count stood');
  await act(async () => section.querySelector('.composer-island-git-row[data-action="pr"]').click());
  assert.deepEqual(
    picks().map(([action, , checked]) => [action, checked]),
    [
      ['pr', 'true'],
      ['commit-push', 'false'],
      ['commit', 'false'],
    ]
  );
  assert.equal(run().textContent, t('Create PR'));
});

// ── A New Task's panel: panes whose conversations are the real composer dock ──

const RAIL_MODEL = {
  provider: 'openai',
  model: 'gpt-rail-draft',
  display: 'Rail draft model',
  effortOptions: [
    { value: 'high', label: 'High' },
    { value: 'low', label: 'Low' },
  ],
  fastCapable: false,
  fastEfforts: [],
  fastPreferred: false,
  modelParameterOptions: [],
  parameterVariants: [],
  defaultModelParameters: {},
  savedModelParameters: {},
};
const RAIL_PROJECTS = [
  { path: 'C:/work/app', name: 'app' },
  { path: 'C:/work/other', name: 'other' },
];
const railBranch = (name, current = false) => ({ name, current, remote: false, upstream: '' });
const RAIL_PROJECT_MENU = {
  workspace: {
    projectPath: 'C:/work/app',
    repoCommonDir: 'C:/work/app/.git',
    cwd: 'C:/work/app',
    worktreeId: null,
    branch: 'main',
    baseCommit: null,
    mergeTarget: 'main',
    revision: 0,
    transition: { state: 'idle', txId: null },
  },
  branches: [railBranch('main', true), railBranch('dev')],
  occupancy: [
    { branch: 'main', kind: 'current' },
    { branch: 'dev', kind: 'free' },
  ],
  retainedWorktree: null,
};

/** Panes of a cell each: the session panel and the pane's conversation (the composer dock), with a retained one behind
 *  it when asked. `calls` records what the draft's controls staged; `host` adds to the desktop bridge. */
async function railPanes(t, projectMenu = () => RAIL_PROJECT_MENU, host = {}) {
  const { ConversationComposerDock } = await import('./conversation-pane-composer-dock.tsx');
  const { SessionRailCard } = await import('./SessionRailCard.tsx');
  const { SurfaceActiveContext } = await import('./surface-activity.ts');
  const { storeWorkflowOptions } = await import('./workflow-options-cache.ts');
  const { clearBranchMenuCache } = await import('./branch-menu.tsx');
  // The dock loads the panel's body lazily: loaded here, it resolves within a render's settling.
  await import('./SessionRail.tsx');
  const calls = [];
  const noop = () => {};
  const mounted = await mount(
    t,
    null,
    {
      rendererDiagnostic: noop,
      listProviderModels: async () => [RAIL_MODEL],
      sessionStreamPosition: async () => ({ epoch: 'unfed', seq: 1, order: 1 }),
      invokeCapability: async (request) => {
        if (request.capability === 'getProviderSetup')
          return { value: { api: [{ id: 'openai', authenticated: true }] } };
        if (request.capability === 'getProjectBranchMenu') return { value: await projectMenu() };
        return { value: null };
      },
      ...host,
    },
    (window) => {
      window.HTMLElement.prototype.scrollIntoView ??= noop;
      // React's input-event fallback for an engine without `input` events, which jsdom looks like to it.
      window.HTMLElement.prototype.attachEvent ??= noop;
      window.HTMLElement.prototype.detachEvent ??= noop;
      if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = class {
          observe() {}
          unobserve() {}
          disconnect() {}
        };
        t.after(() => delete globalThis.ResizeObserver);
      }
    }
  );
  clearBranchMenuCache();
  storeWorkflowOptions([
    { value: 'default', label: 'Default', active: true },
    { value: 'review', label: 'Review', active: false },
  ]);
  const actionCache = new Map();
  const actions = new Proxy(
    {},
    {
      get: (_, name) => {
        if (!actionCache.has(name))
          actionCache.set(name, name === 'composerInvokeResult' ? (action) => action() : noop);
        return actionCache.get(name);
      },
    }
  );
  const island = {
    wrapSubmit: (submit) => submit,
    approval: null,
    islandFlash: null,
    quotaCard: null,
    quotaResume: null,
  };
  const submission = {
    goalSubmissionId: '',
    reviewItems: [],
    steerItems: [],
    pendingPromptIds: [],
    holdSlashCommand: noop,
    actions,
  };
  const conversation = (selection, leafId) => {
    const draft = selection.kind === 'new';
    const snapshot = draft ? {} : { sessionId: selection.id, ...selection.route };
    return React.createElement(ConversationComposerDock, {
      snapshot,
      routeSnapshot: snapshot,
      sessionAddress: draft ? '' : selection.id,
      promotedDraftId: selection.promotedDraftId,
      transitioning: false,
      composerFocusRequest: 0,
      projects: RAIL_PROJECTS,
      showProjectSelector: draft,
      activeProjectPath: selection.projectPath ?? 'C:/work/app',
      activeProjectLabel: 'app',
      onClearProject: () => calls.push(['clear']),
      onSelectProject: (path) => calls.push(['project', path]),
      draftWorkflow: null,
      onDraftWorkflow: draft ? (workflow) => calls.push(['workflow', workflow]) : undefined,
      draftOrchestrationMode: draft ? 'none' : null,
      onDraftOrchestrationMode: draft ? (mode) => calls.push(['mode', mode]) : undefined,
      draftModelSelection: draft ? { provider: RAIL_MODEL.provider, model: RAIL_MODEL.model, effort: 'high' } : null,
      onDraftModelSelection: draft ? (selected) => calls.push(['model', selected]) : undefined,
      contextIndicator: null,
      usageReadout: null,
      goalIsland: null,
      onAddProject: (onAdded) => {
        calls.push(['add']);
        onAdded?.('C:/work/new');
      },
      onMoveSessionToProject: async (sessionId, path) => {
        calls.push(['move', sessionId, path]);
      },
      paneLeafId: leafId,
      draftMode: draft,
      draftId: draft ? selection.draftId : '',
      agentMode: false,
      reviewActive: true,
      dropTargetRef: { current: null },
      routeProject: snapshot.currentProject ?? 'C:/work/app',
      island,
      submission,
      settledItems: [],
      openFile: noop,
      recoveryScope: `${leafId}:${draft ? selection.draftId : selection.id}`,
      hasConversation: !draft,
    });
  };
  /** One pane: `selection` its shown tab; `retained` a conversation kept behind it; `rail` false for no panel;
   *  `covered` its panel under a dock at the pane's side. */
  const pane = ({ leafId, selection, retained = null, rail = true, covered = false }) =>
    React.createElement(
      'div',
      { key: leafId, className: 'probe-cell', 'data-leaf': leafId },
      rail &&
        React.createElement(SessionRailCard, {
          leafId,
          sessionId: selection.kind === 'session' ? selection.id : '',
          draftId: selection.kind === 'new' ? selection.draftId : '',
          width: 400,
          reserve: 408,
          covered,
        }),
      React.createElement('div', { 'data-conversation': 'shown' }, conversation(selection, leafId)),
      retained &&
        React.createElement(
          'div',
          { 'data-conversation': 'retained' },
          React.createElement(SurfaceActiveContext.Provider, { value: false }, conversation(retained, leafId))
        )
    );
  const settle = () =>
    act(async () => {
      for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const render = async (...panes) => {
    await act(async () => mounted.root.render(React.createElement(React.Fragment, null, ...panes.map(pane))));
    await settle();
  };
  const cell = (leafId) => mounted.document.querySelector(`[data-leaf="${leafId}"]`);
  const body = (leafId) => cell(leafId).querySelector('.session-rail-body');
  return { ...mounted, calls, island, pane, render, settle, cell, body };
}

const menuItemNamed = (document, label) =>
  [...document.querySelectorAll('[role^="menuitem"]')].find((item) => item.textContent.trim() === label);

test("a New Task's panel holds its Info alone, each row the draft's own; its composer keeps its own pickers beside it", async (t) => {
  const { getBranchIntent } = await import('./worktree-branch-model.ts');
  const view = await railPanes(t);
  const { document, calls } = view;
  const draft = { kind: 'new', draftId: 'd-rows' };
  // Without a panel the draft's composer carries its pickers and its model pill.
  await view.render({ leafId: 'bare', selection: draft, rail: false });
  const composer = () => view.cell('bare').querySelector('[data-conversation="shown"]');
  assert.ok(composer().querySelector('.composer-project-context'), 'the context bar, without a panel');
  assert.ok(composer().querySelector('.model-trigger'), 'the model pill, without a panel');

  await view.render({ leafId: 'bare', selection: draft });
  const rail = view.body('bare');
  assert.deepEqual(
    [...rail.querySelectorAll('[data-category]')].map((section) => section.dataset.category),
    ['info'],
    'Info alone: no Context, Goal, To-do, Agents, Shells, Changes or Git'
  );
  const usage = rail.querySelector('.session-rail-usage');
  assert.equal(usage.textContent, 'Usage —', 'nothing was sent yet: there is no usage to come');
  assert.equal(usage.tagName, 'DIV');
  const row = (title) => rail.querySelector(`button.session-rail-row.session-rail-pick[title="${title}"]`);
  for (const title of ['Branch and worktree', 'Workflow', 'Delegation mode']) {
    assert.ok(row(title), `the ${title} row`);
    assert.ok(row(title).querySelector(':scope > svg.session-rail-ic'), `${title}: the 14px mark`);
    assert.ok(row(title).querySelector(':scope > .session-rail-pk'), `${title}: the pick mark`);
  }
  // Project: the composer's project select, its folder mark before the draft's project.
  const project = rail.querySelector(
    '[data-category="info"] > .session-rail-bd > .session-rail-select button.mx-select-trigger'
  );
  assert.equal(project.getAttribute('role'), 'combobox');
  assert.equal(project.getAttribute('aria-label'), 'Project');
  assert.ok(project.querySelector('.mx-select-leading > svg'));
  assert.equal(project.querySelector('.mx-select-value').textContent, 'app');
  assert.equal(row('Workflow').querySelector('.session-rail-cut').textContent, 'Default');
  assert.equal(row('Delegation mode').querySelector('.session-rail-cut').textContent, 'Solo');
  assert.match(
    rail.querySelector('.session-rail-model button').textContent,
    /Rail draft model/,
    "the Model row: the draft's model"
  );
  // The composer keeps its own pickers and model pill beside the panel; a picker request stays the panel's.
  assert.ok(composer().querySelector('.composer-project-context'), 'the context bar, beside the panel too');
  assert.ok(composer().querySelector('.model-trigger'), 'the model pill, beside the panel too');
  assert.ok(composer().querySelector('form.composer'), 'the composer itself');

  // Project: an arrow key opens its listbox in the body; a pick, no project and a new one stage the draft's.
  await act(async () =>
    project.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  );
  assert.equal(project.getAttribute('aria-expanded'), 'true');
  assert.equal(document.querySelector('.mx-menu[role="listbox"]').parentElement, document.body);
  assert.deepEqual(
    [...document.querySelectorAll('.mx-menu [role="option"]')].map((option) => option.textContent.trim()),
    ['No project', 'app', 'other', 'New project…']
  );
  await act(async () => optionNamed(document, 'other').click());
  await act(async () => project.click());
  await act(async () => optionNamed(document, 'No project').click());
  await act(async () => project.click());
  await act(async () => optionNamed(document, 'New project…').click());
  assert.deepEqual(calls.splice(0), [['project', 'C:/work/other'], ['clear'], ['add'], ['project', 'C:/work/new']]);

  // Workflow and delegation: the draft's own.
  await act(async () => row('Workflow').click());
  await act(async () => menuItemNamed(document, 'Review').click());
  await act(async () => row('Delegation mode').click());
  const swarm = [...document.querySelectorAll('[role^="menuitem"]')].find((item) => item.textContent.includes('Swarm'));
  await act(async () => swarm.click());
  assert.deepEqual(calls.splice(0), [
    ['workflow', { id: 'review', name: 'Review' }],
    ['mode', 'swarm'],
  ]);

  // Branch: the New Task branch tab; a pick is the draft's branch.
  await act(async () => row('Branch and worktree').click());
  await act(async () => document.querySelector('.branch-tab-host [data-branch="dev"]').click());
  assert.equal(getBranchIntent('d-rows')?.branch, 'dev');

  // Model: a picker request is the panel's Model row's; a pick stages the draft's route.
  let answered;
  await act(async () => {
    answered = requestOpenModelPicker();
  });
  assert.equal(answered, true);
  const effort = [...document.querySelectorAll('.route-sheet-row')].find((button) =>
    button.textContent.includes('Reasoning effort')
  );
  await act(async () => effort.click());
  await act(async () => menuItemNamed(document, 'Low').click());
  assert.equal(calls.at(-1)[0], 'model');
  assert.equal(calls.at(-1)[1].effort, 'low');
  await act(async () => view.root.render(null));
});

test("a draft's first message keeps its panel: the same element, width and reserve, its Info now the session's", async (t) => {
  const { flushSync } = await import('react-dom');
  const view = await railPanes(t);
  await view.render({ leafId: 'promote', selection: { kind: 'new', draftId: 'd-send' } });
  const aside = view.cell('promote').querySelector('.session-rail');
  const content = aside.querySelector('.session-rail-content');
  const width = aside.style.width;
  const reserve = view.cell('promote').style.getPropertyValue('--session-rail-reserve');
  assert.ok(view.body('promote').querySelector('[data-category="info"] .session-rail-select'), "the draft's Info");
  assert.equal(view.body('promote').querySelector('.session-rail-project'), null);
  let firstFrame;
  await act(async () => {
    flushSync(() =>
      view.root.render(
        view.pane({ leafId: 'promote', selection: { kind: 'session', id: 'sent-session', promotedDraftId: 'd-send' } })
      )
    );
    // What the commit paints: the panel with its Info, never an empty one.
    firstFrame = {
      aside: view.cell('promote').querySelector('.session-rail'),
      info: Boolean(view.body('promote').querySelector('[data-category="info"]')),
    };
  });
  await view.settle();
  assert.equal(firstFrame.aside, aside, 'the panel element is not remounted');
  assert.ok(aside.querySelector('.session-rail-content') === content, 'the section motion host survives promotion');
  assert.equal(firstFrame.info, true, 'no frame without its Info');
  assert.equal(view.cell('promote').querySelector('.session-rail'), aside);
  assert.equal(aside.style.width, width);
  assert.equal(view.cell('promote').style.getPropertyValue('--session-rail-reserve'), reserve);
  assert.ok(view.body('promote').querySelector('.session-rail-project'), "the session's Project row");
  const composer = view.cell('promote').querySelector('[data-conversation="shown"]');
  assert.ok(composer.querySelector('.model-trigger'), 'the model pill stays with the composer beside the panel');
  assert.ok(
    composer.querySelector('.composer-model-line .composer-session-context'),
    "the line under the card leads with the session's project"
  );
  await act(async () => view.root.render(null));
});

test('a docked card keeps what was typed into it while the session panel opens and closes beside the island', async (t) => {
  const view = await railPanes(t);
  let mounts = 0;
  const typing = {};
  function Card() {
    const [code, setCode] = React.useState('');
    typing.type = setCode;
    React.useEffect(() => {
      mounts += 1;
    }, []);
    return React.createElement(
      'div',
      { className: 'approval-prompt' },
      React.createElement('input', { className: 'probe-code', value: code, readOnly: true })
    );
  }
  view.island.approval = React.createElement(Card);
  const show = (rail) => view.render({ leafId: 'typed', selection: { kind: 'session', id: 'typed-session' }, rail });
  await show(false);
  assert.ok(view.cell('typed').querySelector('.approval-prompt'), 'the card is docked');
  await act(async () => typing.type('483920'));
  for (const rail of [true, false, true]) {
    await show(rail);
    assert.equal(view.cell('typed').querySelector('.session-rail') != null, rail, `panel shown: ${rail}`);
    assert.equal(view.cell('typed').querySelector('.probe-code')?.value, '483920', `panel shown: ${rail}`);
  }
  assert.equal(mounts, 1, 'the card was never mounted again');
  await act(async () => view.root.render(null));
});

test("the session line's branch chip keeps the island's branch lock: a running shell or an unfinished agent holds it", async (t) => {
  const { defaultSessionLaneStore } = await import('./session-lane-store.ts');
  const { sectionStoreFor } = await import('./section-store.ts');
  const id = 'branch-lock';
  const shelled = 'branch-lock-shell';
  let listener = () => {};
  let revision = 1;
  const entry = (value) => ({ section: 'agentPool', key: null, revision: ++revision, value });
  const view = await railPanes(t, undefined, {
    invokeCapability: async (request) => ({ value: request.capability === 'getBranchMenu' ? RAIL_PROJECT_MENU : null }),
    sections: {
      snapshot: async () => ({ status: 'ready', entries: [entry([])] }),
      subscribe: (next) => {
        listener = next;
        return () => {};
      },
    },
  });
  await sectionStoreFor(window.mixdogDesktop).ready();
  const push = (rows) =>
    act(async () => listener({ kind: 'sections', changes: [{ section: 'agentPool', key: null, entry: entry(rows) }] }));
  const worker = (status, stage) => ({
    ...agent('lock-worker', status, stage),
    ownerSessionId: id,
    parentSessionId: id,
  });
  const running = { count: 1, jobs: [{ taskId: 'lock-dev', command: 'npm run dev', startedAt: Date.now() - 60_000 }] };
  defaultSessionLaneStore.apply({ sessionId: id, snapshot: { sessionId: id } });
  defaultSessionLaneStore.apply({ sessionId: shelled, snapshot: { sessionId: shelled, shellJobs: running } });
  const show = (session) => view.render({ leafId: 'lock', selection: { kind: 'session', id: session }, rail: false });
  const trigger = () =>
    view.cell('lock').querySelector('.composer-model-line .composer-branch-context .branch-chip-trigger');
  await show(id);
  assert.ok(trigger(), 'the Git group is off: the branch chip sits on the line under the card');
  assert.equal(trigger().disabled, false, 'nothing works: the chip switches');
  await push([worker('running', 'streaming')]);
  assert.equal(trigger().disabled, true, 'an unfinished agent holds it');
  await push([worker('completed', 'done')]);
  assert.equal(trigger().disabled, false, 'a finished one lets it go');
  await show(shelled);
  assert.equal(
    view.cell('lock').querySelector('.composer-island-seg-shell .composer-island-seg-count').textContent,
    '1'
  );
  assert.equal(trigger().disabled, true, 'a running shell holds it');
  await act(async () => view.root.render(null));
});

test("a draft beside a session: each pane's panel draws its own conversation, never a retained or another one", async (t) => {
  const view = await railPanes(t);
  // A draft's Project select stands alone; a session's sits in its move row.
  const draftInfo = (leafId) =>
    Boolean(view.body(leafId).querySelector('.session-rail-select')) &&
    !view.body(leafId).querySelector('.session-rail-project');
  const sessionInfo = (leafId) => Boolean(view.body(leafId).querySelector('.session-rail-project'));
  const infos = (leafId) => view.body(leafId).querySelectorAll('[data-category="info"]').length;
  await view.render(
    { leafId: 'left', selection: { kind: 'new', draftId: 'd-left' } },
    { leafId: 'right', selection: { kind: 'session', id: 's-right' }, retained: { kind: 'new', draftId: 'd-right' } }
  );
  assert.deepEqual([infos('left'), draftInfo('left'), sessionInfo('left')], [1, true, false], 'the draft pane');
  assert.deepEqual(
    [infos('right'), sessionInfo('right')],
    [1, true],
    'the session pane, its retained draft drawing nothing'
  );
  const retainedComposer = view.cell('right').querySelector('[data-conversation="retained"]');
  assert.ok(retainedComposer.querySelector('.model-trigger'), 'the retained draft keeps its own controls');
  // The tabs swap kinds in each pane.
  await view.render(
    { leafId: 'left', selection: { kind: 'session', id: 's-left' } },
    { leafId: 'right', selection: { kind: 'new', draftId: 'd-right' }, retained: { kind: 'session', id: 's-right' } }
  );
  assert.deepEqual([infos('left'), sessionInfo('left')], [1, true]);
  assert.deepEqual([infos('right'), draftInfo('right'), sessionInfo('right')], [1, true, false]);
  await act(async () => view.root.render(null));
});
