// Settings → Harness configuration → Freedog presets, driven from the core's
// instructions contract (group `harness`) with fixture answers.
import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { installTestDom } from '../test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
  expose: ['HTMLElement', 'Event', 'MouseEvent'],
});
globalThis.React = React;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.mixdogDesktop = { setTitleBarDimmed() {}, rendererDiagnostic() {} };

const { createRoot } = await import('react-dom/client');
const { CategoryPanel } = await import('./capability-panels.tsx');
const { SETTINGS_CATEGORIES, isHarnessCategory, settingsCategoriesForSurface } = await import('./settings-items.ts');
const { resetSidebarReferenceCache, updateSidebarReference } = await import('../sidebar-reference-cache.ts');

const LIST = [
  { group: 'delegation', id: 'none', label: 'Solo', body: 'Solo.', defaultBody: 'Solo.', revision: 'd-1' },
  { group: 'harness', id: 'active', presetId: 'my-lite', revision: 'act-1' },
  {
    group: 'harness',
    id: 'mixdog',
    label: 'Mixdog default',
    shipped: true,
    readOnly: true,
    mode: 'none',
    revision: 'm-1',
    contentRevision: 'mc-1',
  },
  {
    group: 'harness',
    id: 'freedog',
    label: 'Freedog',
    shipped: true,
    readOnly: true,
    mode: 'replace',
    revision: 'f-1',
    contentRevision: 'fc-1',
  },
  {
    group: 'harness',
    id: 'my-lite',
    label: 'My Lite',
    base: 'freedog',
    mode: 'replace',
    disabled: ['shared/25-plan'],
    revision: 'ml-1',
    contentRevision: 'mlc-1',
  },
];

function fixtureRun(calls, overrides = {}) {
  return async (capability, args) => {
    calls.push([capability, args]);
    if (overrides[capability]) return overrides[capability](args);
    return undefined;
  };
}

const SESSION_STATE = {
  workflow: { name: 'default' },
  sessionProvider: 'anthropic',
  sessionModel: 'claude-opus-5-5',
  orchestrationMode: 'balanced',
  harnessPresetId: 'my-lite',
  harnessAppliedRevision: 'mlc-0',
};
function fixtureApi(invokes, state = SESSION_STATE, withSnapshot = true) {
  return {
    listSessions: async () => [
      { id: 'sess_a', title: 'Older chat', updatedAt: 1, activityAt: 1 },
      { id: 'sess_b', title: 'Newest chat', updatedAt: 5, activityAt: 5 },
      { id: 'sess_bot', title: 'Bot home', updatedAt: 9, agentHome: 'mixy' },
      { id: 'sess_old', title: 'Archived', updatedAt: 9, archived: true },
    ],
    invokeCapability: async (request) => {
      invokes.push(request);
      if (request.capability === 'toolsStatus') {
        return {
          value: {
            tools: [],
            ...(withSnapshot && {
              requestSnapshot: { system: ['LIVE SYSTEM TEXT'], tools: [{ name: 'read', description: 'Read a file' }] },
            }),
          },
          snapshot: state,
        };
      }
      return { value: { current: { id: 'simple', label: 'Simple' } }, snapshot: state };
    },
  };
}

async function mount({ run, api = {}, confirm = () => {}, notice = () => {}, list = LIST }) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  let current = list;
  let shown = true;
  const contextFor = (instructionFiles) => ({
    api,
    data: { instructionFiles, __loadedSections: ['instructionFiles'] },
    pending: '',
    run,
    confirm,
    notice,
    active: shown,
  });
  const render = (instructionFiles) =>
    act(async () =>
      root.render(React.createElement(CategoryPanel, { category: 'harness', context: contextFor(instructionFiles) }))
    );
  await render(list);
  await act(async () => {});
  return {
    host,
    click: (node) => act(async () => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))),
    setList: async (next) => {
      current = next;
      await render(next);
      await act(async () => {});
    },
    setShown: async (value) => {
      shown = value;
      await render(current);
      await act(async () => {});
    },
    unmount: () => act(async () => root.unmount()),
  };
}
const button = (host, text) => [...host.querySelectorAll('button')].find((node) => node.textContent === text);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const conflict = () =>
  Object.assign(new Error('INSTRUCTION_FILE_CONFLICT: changed since it was loaded'), {
    code: 'INSTRUCTION_FILE_CONFLICT',
  });

test('the page is Freedog presets under Harness configuration on every surface, refreshed like the other harness pages', () => {
  const category = SETTINGS_CATEGORIES.find((entry) => entry.value === 'harness');
  assert.equal(category.label, 'Freedog presets');
  assert.equal(category.group, 'Harness configuration');
  assert.equal(isHarnessCategory('harness'), true);
  for (const remote of [false, true]) {
    assert.ok(settingsCategoriesForSurface(remote, false).some((entry) => entry.value === 'harness'));
  }
});

test('an older core that lists no harness items gets an explanation, not a crash', async () => {
  const calls = [];
  const { host, unmount } = await mount({ run: fixtureRun(calls), list: LIST.slice(0, 1) });
  assert.match(host.textContent, /does not report harness presets yet/);
  assert.equal(host.querySelector('.harness-panel'), null);
  assert.deepEqual(calls, []);
  await unmount();
});

test('a core without role overrides switches the preset whole; the page reads no instruction file and edits none', async () => {
  const calls = [];
  const { host, unmount } = await mount({ run: fixtureRun(calls) });
  assert.deepEqual(calls, [], 'no preset or rule body is read: the instructions are edited on the other pages');
  assert.match(host.querySelector('.harness-preset-select').textContent, /My Lite \(in use\)/);
  assert.match(host.querySelector('.harness-badge').textContent, /Switching presets applies from new conversations/);
  assert.equal(host.querySelector('.harness-assign'), null, 'an older core has no role assignment');
  assert.equal(button(host, 'In use').disabled, true);
  for (const gone of ['Clone', 'Rename', 'Save', 'Reset to default', 'Draft preview']) {
    assert.equal(button(host, gone), undefined, `${gone} belongs to the retired block editor`);
  }
  assert.equal(host.querySelector('textarea'), null);
  assert.equal(host.querySelector('.harness-tree'), null);
  await unmount();
});

test('Activate names the active revision; a core invariant refusal is shown as a notice, not a generic error', async () => {
  const calls = [];
  const elsewhere = LIST.map((item) => (item.id === 'active' ? { ...item, presetId: 'gone' } : item));
  const first = await mount({ run: fixtureRun(calls), list: elsewhere });
  assert.equal(button(first.host, 'In use'), undefined);
  await first.click(button(first.host, 'Activate'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [{ group: 'harness', id: 'active', presetId: 'mixdog', expectedRevision: 'act-1' }],
  ]);
  await first.unmount();

  const notices = [];
  const run = fixtureRun([], {
    saveInstructionFile: () => {
      throw new Error('HARNESS_INVARIANT: unknown preset');
    },
  });
  const second = await mount({ run, list: elsewhere, notice: (message, tone) => notices.push([message, tone]) });
  await second.click(button(second.host, 'Activate'));
  assert.deepEqual(notices, [['The core refused this change: unknown preset', 'warn']]);
  await second.unmount();
});

test('the conversation context is read-only and the live request comes from toolsStatus with the snapshot flag', async () => {
  const invokes = [];
  const { host, unmount } = await mount({ run: fixtureRun([]), api: fixtureApi(invokes) });
  assert.match(host.querySelector('.harness-session-select').textContent, /Newest chat/);
  const fields = Object.fromEntries(
    [...host.querySelectorAll('.harness-context-fields > div')].map((node) => [
      node.querySelector('dt').textContent,
      node.querySelector('dd').textContent,
    ])
  );
  assert.deepEqual(fields, {
    Workflow: 'default',
    Role: 'lead',
    Provider: 'anthropic',
    Model: 'claude-opus-5-5',
    'Delegation mode': 'balanced',
    'Output style': 'Simple',
    Preset: 'my-lite',
  });
  const live = invokes.find((request) => request.capability === 'toolsStatus');
  assert.deepEqual(live, { capability: 'toolsStatus', args: ['', true], sessionId: 'sess_b' });
  assert.match(host.querySelector('.harness-strip--live').textContent, /Live · the next request of this conversation/);
  assert.match(host.querySelector('.harness-preview').textContent, /LIVE SYSTEM TEXT/);
  assert.ok(host.querySelector('.harness-drift--behind'));
  assert.match(host.querySelector('.harness-revisions').textContent, /Applied mlc-0 · current mlc-1/);
  await unmount();
});

test('on a remote surface the live request is off with an explanation and no agent session is read', async () => {
  window.mixdogRemoteServer = {};
  try {
    const invokes = [];
    const { host, unmount } = await mount({
      run: fixtureRun([]),
      api: {
        ...fixtureApi(invokes),
        listAgentPool: async () => {
          invokes.push({ capability: 'listAgentPool' });
          return [];
        },
      },
    });
    assert.match(host.querySelector('.harness-preview').textContent, /read from the core on this PC only/);
    assert.deepEqual(
      invokes.filter((request) => ['toolsStatus', 'listAgentPool'].includes(request.capability)),
      [],
      'no live request and no agent sessions off the PC'
    );
    await unmount();
  } finally {
    delete window.mixdogRemoteServer;
  }
});

test('an activation refused as stale re-reads the settings and the retry names the latest revision', async () => {
  const calls = [];
  const notices = [];
  const elsewhere = LIST.map((item) => (item.id === 'active' ? { ...item, presetId: 'gone' } : item));
  let refused = false;
  const run = async (capability, args, _key, refresh) => {
    calls.push([capability, args, refresh]);
    if (capability === 'saveInstructionFile' && !refused) {
      refused = true;
      throw conflict();
    }
    if (capability !== 'getInstructionFile') return undefined;
    if (args[1] === 'active') return { group: 'harness', id: 'active', presetId: 'gone', revision: 'act-2' };
    return elsewhere.find((item) => item.id === args[1]);
  };
  const { host, click, unmount } = await mount({ run, list: elsewhere, notice: (message) => notices.push(message) });
  await click(button(host, 'Activate'));
  assert.deepEqual(
    calls.at(-1),
    ['getInstructionFile', ['harness', 'active'], true],
    'reloaded with a settings re-read'
  );
  assert.equal(notices.length, 1);
  await click(button(host, 'Activate'));
  assert.deepEqual(calls.at(-1).slice(0, 2), [
    'saveInstructionFile',
    [{ group: 'harness', id: 'active', presetId: 'mixdog', expectedRevision: 'act-2' }],
  ]);
  await unmount();
});

const withActive = (presetId, revision) =>
  LIST.map((item) => (item.id === 'active' ? { ...item, presetId, revision } : item));
const activeAnswer = () =>
  fixtureRun([], {
    saveInstructionFile: ([input]) => ({ group: 'harness', id: 'active', presetId: input.presetId, revision: 'act-B' }),
  });
async function presetLabels(host) {
  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  const labels = [...document.querySelectorAll('[role="option"]')].map((node) => node.textContent.trim());
  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  return labels;
}
async function choosePreset(host, label) {
  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  const option = [...document.querySelectorAll('[role="option"]')].find((node) =>
    node.textContent.trim().startsWith(label)
  );
  await act(async () => option.click());
  await act(async () => {});
}

test('the activation answer stands in only until the listing catches up once, so a later return to A is not shown as B', async () => {
  const { host, click, setList, unmount } = await mount({ run: activeAnswer(), list: withActive('my-lite', 'act-A') });
  assert.ok((await presetLabels(host)).includes('My Lite (in use)'));

  await choosePreset(host, 'Freedog');
  await click(button(host, 'Activate'));
  assert.ok(
    (await presetLabels(host)).includes('Freedog (in use)'),
    'the write answer shows before the listing refreshes'
  );
  assert.equal(button(host, 'In use').disabled, true);

  await setList(withActive('freedog', 'act-B'));
  assert.ok((await presetLabels(host)).includes('Freedog (in use)'));

  await setList(withActive('my-lite', 'act-A'));
  const after = await presetLabels(host);
  assert.ok(after.includes('My Lite (in use)'), 'another device activated A again');
  assert.ok(!after.includes('Freedog (in use)'), 'the old answer is not applied again');
  assert.equal(button(host, 'Activate').disabled, false);
  await unmount();
});

test('a second activation waits until the listing has caught up with the first', async () => {
  const { host, click, setList, unmount } = await mount({ run: activeAnswer(), list: withActive('my-lite', 'act-A') });
  await choosePreset(host, 'Freedog');
  await click(button(host, 'Activate'));
  await choosePreset(host, 'Mixdog default');
  assert.equal(
    button(host, 'Activate').disabled,
    true,
    'no activation on a revision the listing has not caught up with'
  );

  await setList(withActive('freedog', 'act-B'));
  assert.equal(button(host, 'Activate').disabled, false);
  await unmount();
});

test('a re-read that returns the old active revision still replaces the activation answer', async () => {
  const { host, click, setList, unmount } = await mount({ run: activeAnswer(), list: withActive('my-lite', 'act-A') });
  await choosePreset(host, 'Freedog');
  await click(button(host, 'Activate'));
  assert.equal(button(host, 'In use').disabled, true);

  await setList(withActive('my-lite', 'act-A'));
  assert.equal(button(host, 'Activate').disabled, false, 'another device reactivated A before the re-read arrived');
  const labels = await presetLabels(host);
  assert.ok(labels.includes('My Lite (in use)') && !labels.includes('Freedog (in use)'));
  await unmount();
});

test("the live drift compares the conversation's own pinned preset; no pin is mixdog; only a missing snapshot is unknown", async () => {
  const pinnedFreedog = { ...SESSION_STATE, harnessPresetId: 'freedog', harnessAppliedRevision: 'fc-1' };
  const first = await mount({ run: fixtureRun([]), api: fixtureApi([], pinnedFreedog) });
  const drift = first.host.querySelector('.harness-drift');
  assert.match(drift.textContent, /This conversation uses the Freedog preset\./);
  assert.ok(first.host.querySelector('.harness-drift--current'));
  assert.equal(first.host.querySelector('.harness-revisions').textContent, 'Applied fc-1 · current fc-1');
  await first.unmount();

  // The core writes no pin fields for an unpinned or `mixdog` conversation (D1).
  const { harnessPresetId, harnessAppliedRevision, ...unpinned } = SESSION_STATE;
  const second = await mount({ run: fixtureRun([]), api: fixtureApi([], unpinned) });
  const mixdog = second.host.querySelector('.harness-drift');
  assert.match(mixdog.textContent, /^Mixdog default · not pinned/);
  assert.doesNotMatch(mixdog.textContent, /does not report|unavailable|Up to date|earlier version/);
  assert.ok(second.host.querySelector('.harness-drift--none'));
  assert.equal(second.host.querySelector('.harness-revisions'), null, 'no revision applies');
  await second.unmount();

  const third = await mount({ run: fixtureRun([]), api: fixtureApi([], unpinned, false) });
  assert.match(third.host.querySelector('.harness-drift').textContent, /does not report which preset/);
  assert.ok(third.host.querySelector('.harness-drift--unknown'));
  assert.equal(third.host.querySelector('.harness-revisions').textContent, 'Revision unavailable.');
  assert.match(third.host.textContent, /The core answered without a request snapshot\./);
  await third.unmount();
});

// A core with role overrides: Freedog takes the Lead and any role given it explicitly, My Lite lists the Lead and Worker.
const ROLE_LIST = LIST.map((item) => {
  if (item.id === 'active') {
    return { ...item, presetId: 'freedog', roleOverrides: { reviewer: 'my-lite', 'old-role': 'gone' } };
  }
  if (item.id === 'freedog') return { ...item, appliesTo: { roles: ['lead', '@assigned'], models: ['*'] } };
  if (item.id === 'my-lite') return { ...item, appliesTo: { roles: ['lead', 'worker'], models: ['*'] } };
  return item;
});
const ROSTER = [
  { id: 'lead', label: 'Lead' },
  { id: 'worker', label: 'Worker' },
  { id: 'reviewer', label: 'Reviewer' },
  { id: 'explore', label: 'Explore' },
  { id: 'maintainer', label: 'Maintainer' },
  { id: 'github-watcher', label: 'GitHub Watcher', custom: true, kind: 'bot' },
];
function withRoster(t, agents = ROSTER) {
  resetSidebarReferenceCache();
  updateSidebarReference('agents', agents);
  t.after(() => resetSidebarReferenceCache());
}
const select = (host, label) => host.querySelector(`[aria-label="${label}"]`);
async function optionsOf(host, label) {
  await act(async () => select(host, label).click());
  const labels = [...document.querySelectorAll('[role="option"]')].map((node) => node.textContent.trim());
  await act(async () => select(host, label).click());
  return labels;
}
async function choose(host, label, text) {
  await act(async () => select(host, label).click());
  const option = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent.trim() === text);
  await act(async () => option.click());
  await act(async () => {});
}
const roleNames = (host) =>
  [...host.querySelectorAll('.harness-assign-row .harness-assign-role')].map((node) => node.textContent);

test('role assignment lists the Lead, the workflow roles and saved unknown roles, offering only presets that apply', async (t) => {
  withRoster(t);
  const { host, unmount } = await mount({ run: fixtureRun([]), list: ROLE_LIST });
  assert.deepEqual(roleNames(host), [
    'Default preset',
    'Lead',
    'Worker',
    'Reviewer',
    'old-roleNot in the current roster',
  ]);
  assert.deepEqual(await optionsOf(host, 'Default preset'), ['Mixdog default', 'Freedog', 'My Lite']);
  assert.deepEqual(await optionsOf(host, 'Preset for Lead'), [
    'Inherit default (Freedog)',
    'Mixdog default',
    'Freedog',
    'My Lite',
  ]);
  assert.deepEqual(await optionsOf(host, 'Preset for Worker'), [
    'Inherit default (Mixdog default)',
    'Mixdog default',
    'Freedog',
    'My Lite',
  ]);
  assert.deepEqual(await optionsOf(host, 'Preset for Reviewer'), [
    'Inherit default (Mixdog default)',
    'Mixdog default',
    'Freedog',
    'My Lite (does not apply)',
  ]);
  const warnings = [...host.querySelectorAll('.harness-assign-warn')].map((node) => node.textContent);
  assert.deepEqual(warnings, [
    'My Lite does not list this role; it runs on Mixdog default.',
    'gone is not installed; this role runs on Mixdog default.',
  ]);
  assert.match(host.textContent, /A preset steers only the roles and models it lists/);
  assert.equal(host.querySelector('.harness-preset-select'), null, 'the default is chosen in Role assignment');
  assert.equal(button(host, 'Activate'), undefined);
  assert.equal(button(host, 'In use'), undefined);
  assert.equal(button(host, 'Save assignment').disabled, true);
  await unmount();
});

test('one Save writes the default and the explicit overrides with the active revision; Inherit drops a role', async (t) => {
  withRoster(t);
  const calls = [];
  const run = fixtureRun(calls, {
    saveInstructionFile: ([input]) => ({ ...input, revision: 'act-2', expectedRevision: undefined }),
  });
  const { host, click, setList, unmount } = await mount({ run, list: ROLE_LIST });
  await choose(host, 'Preset for Worker', 'My Lite');
  await choose(host, 'Preset for Reviewer', 'Inherit default (Mixdog default)');
  await choose(host, 'Default preset', 'My Lite');
  assert.equal(button(host, 'Save assignment').disabled, false);
  await click(button(host, 'Save assignment'));
  assert.deepEqual(calls.filter(([capability]) => capability === 'saveInstructionFile').at(-1), [
    'saveInstructionFile',
    [
      {
        group: 'harness',
        id: 'active',
        presetId: 'my-lite',
        roleOverrides: { 'old-role': 'gone', worker: 'my-lite' },
        expectedRevision: 'act-1',
      },
    ],
  ]);
  assert.equal(button(host, 'Save assignment').disabled, true, 'the saved answer is shown, nothing left to save');
  assert.match(select(host, 'Preset for Worker').textContent, /My Lite/);
  assert.ok(roleNames(host).includes('old-roleNot in the current roster'), 'an unlisted saved role is kept');

  await click(button(host, 'Clear role overrides'));
  assert.match(select(host, 'Preset for Worker').textContent, /Inherit default/);
  assert.equal(button(host, 'Save assignment').disabled, true, 'waits until the listing has caught up');
  await click(button(host, 'Revert'));
  assert.match(select(host, 'Preset for Worker').textContent, /My Lite/);

  await setList(
    ROLE_LIST.map((item) =>
      item.id === 'active'
        ? { ...item, presetId: 'my-lite', roleOverrides: { 'old-role': 'gone', worker: 'my-lite' }, revision: 'act-2' }
        : item
    )
  );
  await click(button(host, 'Clear role overrides'));
  assert.equal(button(host, 'Save assignment').disabled, false, 'the caught-up listing frees the next save at once');
  await unmount();
});

test("an assignment refused as stale rebases onto the latest: another device's roles stay, a role changed on both shows the latest", async (t) => {
  withRoster(t);
  const calls = [];
  const notices = [];
  let refused = false;
  const run = fixtureRun(calls, {
    saveInstructionFile: ([input]) => {
      if (input.id === 'active' && !refused) {
        refused = true;
        throw conflict();
      }
      return { ...input, revision: 'act-3' };
    },
    getInstructionFile: (args) => {
      if (args[1] === 'active') {
        return {
          group: 'harness',
          id: 'active',
          presetId: 'freedog',
          roleOverrides: { lead: 'my-lite' },
          revision: 'act-2',
        };
      }
      return ROLE_LIST.find((item) => item.id === args[1]);
    },
  });
  const { host, click, unmount } = await mount({ run, list: ROLE_LIST, notice: (text) => notices.push(text) });
  await choose(host, 'Preset for Worker', 'Freedog');
  await choose(host, 'Preset for Lead', 'Freedog');
  await click(button(host, 'Save assignment'));
  assert.deepEqual(calls.at(-1), ['getInstructionFile', ['harness', 'active']], 'the latest is re-read');
  assert.deepEqual(notices, [
    'The role assignment was changed elsewhere, also for Lead; those now show the latest. Your other changes are kept: save again to apply them.',
  ]);
  assert.match(select(host, 'Preset for Worker').textContent, /Freedog/, 'the untouched pick is kept');
  assert.match(select(host, 'Preset for Lead').textContent, /My Lite/, 'a role changed on both shows the latest');
  await click(button(host, 'Save assignment'));
  assert.deepEqual(calls.filter(([capability]) => capability === 'saveInstructionFile').at(-1), [
    'saveInstructionFile',
    [
      {
        group: 'harness',
        id: 'active',
        presetId: 'freedog',
        roleOverrides: { lead: 'my-lite', worker: 'freedog' },
        expectedRevision: 'act-2',
      },
    ],
  ]);
  await unmount();
});

test('a conflict with no overlapping field keeps every pick and says so; a draft matching the latest clears itself', async (t) => {
  withRoster(t);
  const notices = [];
  let refused = false;
  const run = fixtureRun([], {
    saveInstructionFile: () => {
      refused = true;
      throw conflict();
    },
    getInstructionFile: (args) => {
      if (args[1] === 'active') {
        return {
          group: 'harness',
          id: 'active',
          presetId: 'freedog',
          roleOverrides: { lead: 'my-lite' },
          revision: 'act-2',
        };
      }
      return ROLE_LIST.find((item) => item.id === args[1]);
    },
  });
  const { host, click, setList, unmount } = await mount({ run, list: ROLE_LIST, notice: (text) => notices.push(text) });
  await choose(host, 'Preset for Worker', 'Freedog');
  await click(button(host, 'Save assignment'));
  assert.ok(refused);
  assert.deepEqual(notices, [
    'The role assignment was changed elsewhere. Your changes are kept on top of the latest: save again to apply them.',
  ]);
  assert.equal(button(host, 'Save assignment').disabled, false);
  const matching = ROLE_LIST.map((item) =>
    item.id === 'active' ? { ...item, roleOverrides: { worker: 'freedog' }, revision: 'act-9' } : item
  );
  await setList(matching);
  assert.equal(button(host, 'Revert').disabled, true, 'a save elsewhere that matches the draft leaves nothing to save');
  assert.equal(button(host, 'Save assignment').disabled, true);
  await unmount();
});

test('a preset with any problem is never offered; a saved one stays shown with why it falls back', async (t) => {
  withRoster(t);
  const list = [
    ...ROLE_LIST.filter((item) => item.id !== 'active'),
    {
      group: 'harness',
      id: 'broken',
      label: 'Broken',
      problem: 'invalid',
      appliesTo: { roles: ['lead', '@assigned'], models: ['*'] },
      revision: 'b-1',
      contentRevision: 'bc-1',
    },
    { group: 'harness', id: 'active', presetId: 'broken', roleOverrides: { worker: 'broken' }, revision: 'act-1' },
  ];
  const { host, unmount } = await mount({ run: fixtureRun([]), list });
  assert.deepEqual(await optionsOf(host, 'Default preset'), [
    'Mixdog default',
    'Freedog',
    'My Lite',
    'Broken (does not apply)',
  ]);
  assert.deepEqual(await optionsOf(host, 'Preset for Lead'), [
    'Inherit default (Mixdog default)',
    'Mixdog default',
    'Freedog',
    'My Lite',
  ]);
  assert.deepEqual(await optionsOf(host, 'Preset for Worker'), [
    'Inherit default (Mixdog default)',
    'Mixdog default',
    'Freedog',
    'My Lite',
    'Broken (does not apply)',
  ]);
  assert.deepEqual(
    [...host.querySelectorAll('.harness-assign-warn')].map((node) => node.textContent),
    [
      'Broken cannot be used as saved; new conversations run on Mixdog default until it is fixed.',
      'Broken cannot be used as saved; this role runs on Mixdog default until it is fixed.',
    ]
  );
  assert.match(host.textContent, /This preset could not be used as saved: invalid/);
  await unmount();
});

test('agent sessions are chosen with no Lead conversation open; a late Lead list keeps the choice; showing the page reads again', async (t) => {
  withRoster(t);
  const invokes = [];
  const late = deferred();
  let poolReads = 0;
  const api = {
    ...fixtureApi(invokes),
    listSessions: () => late.promise,
    listAgentPool: async () => {
      poolReads += 1;
      return [{ tag: 'w1', agent: 'worker', sessionId: 'sess_w', title: 'Fix the tests' }];
    },
  };
  const { host, setShown, unmount } = await mount({ run: fixtureRun([]), api });
  assert.match(select(host, 'Conversation').textContent, /Fix the tests · Worker/);
  assert.equal(invokes.filter((request) => request.capability === 'toolsStatus').at(-1)?.sessionId, 'sess_w');
  await act(async () => late.resolve([{ id: 'sess_b', title: 'Newest chat', updatedAt: 5, activityAt: 5 }]));
  assert.match(select(host, 'Conversation').textContent, /Fix the tests · Worker/, 'the late list keeps the choice');
  assert.deepEqual(await optionsOf(host, 'Conversation'), ['Newest chat', 'Fix the tests · Worker']);
  await setShown(false);
  await setShown(true);
  assert.equal(poolReads, 2, 'the agent sessions are read again when the page shows');
  await unmount();
});

test('on this PC a loaded agent session can be read for its live request; its role shows in the context', async (t) => {
  withRoster(t);
  const invokes = [];
  const api = {
    ...fixtureApi(invokes),
    listAgentPool: async () => [
      { tag: 'lead:sess_b', agent: 'lead', sessionId: 'sess_b' },
      { tag: 'w1', agent: 'worker', sessionId: 'sess_w', title: 'Fix the tests', provider: 'openai', model: 'gpt-6' },
      { tag: 'w1-again', agent: 'worker', sessionId: 'sess_w' },
    ],
  };
  const { host, unmount } = await mount({ run: fixtureRun([]), api });
  assert.deepEqual(await optionsOf(host, 'Conversation'), ['Newest chat', 'Older chat', 'Fix the tests · Worker']);
  await choose(host, 'Conversation', 'Fix the tests · Worker');
  assert.deepEqual(invokes.filter((request) => request.capability === 'toolsStatus').at(-1), {
    capability: 'toolsStatus',
    args: ['', true],
    sessionId: 'sess_w',
  });
  const role = [...host.querySelectorAll('.harness-context-fields > div')].find(
    (node) => node.querySelector('dt').textContent === 'Role'
  );
  assert.equal(role.querySelector('dd').textContent, 'worker');
  await unmount();
});
