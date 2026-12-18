// Settings → Core instructions & harness presets, driven from the core's
// instructions contract (groups `harness` and `rule`) with fixture answers.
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
const { SETTINGS_CATEGORIES, settingsCategoriesForSurface } = await import('./settings-items.ts');
const { resetSidebarReferenceCache, updateSidebarReference } = await import('../sidebar-reference-cache.ts');

const LEAD_BODY = '# Lead\n\n- You are Mixdog, a coding agent.\n- Lead well.\n<!-- tools: agent -->\n- Delegate.';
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
    inertKeys: ['tools', 'meter'],
    revision: 'ml-1',
    contentRevision: 'mlc-1',
  },
];
const BLOCKS = [
  {
    id: 'shared/00-core',
    dir: 'shared',
    source: 'preset',
    modified: true,
    userOverride: true,
    bytes: 2419,
    tools: ['explore', 'apply_patch'],
  },
  { id: 'shared/10-boundaries', dir: 'shared', source: 'preset', locked: true, bytes: 2115, tools: [] },
  { id: 'shared/25-plan', dir: 'shared', source: 'base', disabled: true, bytes: 900, tools: ['todo'] },
  { id: 'lead/LEAD', dir: 'lead', source: 'preset', locked: true, bytes: 2251, tools: ['agent'] },
];
const RULES = {
  'my-lite/shared/00-core': {
    body: 'Core saved.\n<!-- tools: explore -->',
    defaultBody: 'Core default.\n<!-- tools: explore -->',
    userOverride: true,
    modified: true,
  },
  'my-lite/shared/10-boundaries': { body: 'Boundaries.', defaultBody: 'Boundaries.' },
  'my-lite/shared/25-plan': { body: 'Plan.', defaultBody: 'Plan.' },
  'my-lite/lead/LEAD': { body: LEAD_BODY, defaultBody: LEAD_BODY },
};
const ruleAnswer = (id, extra = {}) => ({
  group: 'rule',
  id,
  presetId: id.split('/')[0],
  blockId: id.split('/').slice(1).join('/'),
  userOverride: false,
  modified: false,
  disabled: false,
  readOnly: false,
  revision: `${id}@1`,
  ...RULES[id],
  ...extra,
});
const presetAnswer = (id) => ({ ...LIST.find((item) => item.id === id), blocks: BLOCKS });

function fixtureRun(calls, overrides = {}) {
  return async (capability, args) => {
    calls.push([capability, args]);
    if (overrides[capability]) return overrides[capability](args);
    if (capability === 'getInstructionFile') return args[0] === 'harness' ? presetAnswer(args[1]) : ruleAnswer(args[1]);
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
    type: (node, value) =>
      act(async () => {
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(node, value);
        node.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      }),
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
const treeItem = (host, name) =>
  [...host.querySelectorAll('.harness-tree-item')].find(
    (node) => node.querySelector('.harness-tree-name').textContent === name
  );

test('the page is registered under AI behavior on every surface', () => {
  const category = SETTINGS_CATEGORIES.find((entry) => entry.value === 'harness');
  assert.equal(category.label, 'Core instructions & harness presets');
  assert.equal(category.group, 'AI behavior');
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

test('the active preset opens with its badge, block tree marks and the first block in the editor', async () => {
  const calls = [];
  const { host, unmount } = await mount({ run: fixtureRun(calls) });
  assert.deepEqual(calls.slice(0, 2), [
    ['getInstructionFile', ['harness', 'my-lite']],
    ['getInstructionFile', ['rule', 'my-lite/shared/00-core']],
  ]);
  assert.match(host.querySelector('.harness-preset-select').textContent, /My Lite \(in use\)/);
  assert.match(host.querySelector('.harness-badge').textContent, /Switching presets applies from new conversations/);
  assert.equal(host.querySelector('.harness-assign'), null, 'an older core has no role assignment');
  assert.match(host.textContent, /tools, meter are kept but not applied yet/);
  assert.equal(button(host, 'In use').disabled, true);
  assert.equal(button(host, 'Rename').disabled, false);
  const core = treeItem(host, '00-core');
  assert.ok(core.querySelector('.harness-mark--modified'));
  assert.match(core.textContent, /Tools: 2/);
  assert.match(core.textContent, /2\.4 KB/);
  assert.ok(treeItem(host, '25-plan').classList.contains('is-disabled'));
  assert.match(treeItem(host, '25-plan').textContent, /Off/);
  assert.equal(host.querySelector('.harness-block-path').textContent, 'shared/00-core');
  assert.equal(host.querySelector('.harness-draft textarea').value, 'Core saved.\n<!-- tools: explore -->');
  assert.ok(host.querySelector('.harness-toggle input'), 'an unlocked block can be switched off');
  await unmount();
});

test('a locked block hides its switch; LEAD without the identity line cannot be saved', async () => {
  const calls = [];
  const { host, click, type, unmount } = await mount({ run: fixtureRun(calls) });
  await click(treeItem(host, 'LEAD'));
  assert.equal(host.querySelector('.harness-block-path').textContent, 'lead/LEAD');
  assert.equal(host.querySelector('.harness-toggle'), null);
  assert.match(host.querySelector('.harness-editor-head').textContent, /Always on/);
  const textarea = host.querySelector('.harness-draft textarea');
  await type(textarea, LEAD_BODY.replace('- You are Mixdog, a coding agent.\n', ''));
  assert.match(
    host.querySelector('[role="alert"]').textContent,
    /LEAD\.md must keep the line "- You are Mixdog, a coding agent\."/
  );
  assert.equal(button(host, 'Save').disabled, true);
  await type(textarea, LEAD_BODY.replace('<!-- tools: agent -->', '<!-- tools: agent'));
  assert.match(host.querySelector('[role="alert"]').textContent, /Line 5: a tool marker/);
  assert.match(host.textContent, /drops the default tool markers for agent/);
  assert.equal(button(host, 'Save').disabled, true);
  await type(textarea, `${LEAD_BODY}\n- More.`);
  assert.equal(host.querySelector('[role="alert"]'), null);
  assert.equal(button(host, 'Save').disabled, false);
  await click(button(host, 'Save'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [
      {
        group: 'rule',
        id: 'my-lite/lead/LEAD',
        body: `${LEAD_BODY}\n- More.`,
        expectedRevision: 'my-lite/lead/LEAD@1',
      },
    ],
  ]);
  await unmount();
});

test('a save refused as stale reloads the latest rule and says so', async () => {
  const calls = [];
  const notices = [];
  let reloaded = false;
  const run = fixtureRun(calls, {
    saveInstructionFile: () => {
      throw Object.assign(new Error('INSTRUCTION_FILE_CONFLICT: changed'), { code: 'INSTRUCTION_FILE_CONFLICT' });
    },
    getInstructionFile: (args) => {
      if (args[0] === 'harness') return presetAnswer(args[1]);
      if (calls.some(([capability]) => capability === 'saveInstructionFile')) {
        reloaded = true;
        return ruleAnswer(args[1], { body: 'Phone text.', revision: 'my-lite/shared/00-core@2' });
      }
      return ruleAnswer(args[1]);
    },
  });
  const { host, type, click, unmount } = await mount({ run, notice: (message) => notices.push(message) });
  await type(host.querySelector('.harness-draft textarea'), 'My draft.\n<!-- tools: explore -->');
  await click(button(host, 'Save'));
  assert.ok(reloaded);
  assert.equal(host.querySelector('.harness-draft textarea').value, 'Phone text.');
  assert.match(notices[0], /changed elsewhere/);
  await unmount();
});

test('a core invariant refusal is shown as a notice, not a generic error', async () => {
  const calls = [];
  const notices = [];
  const run = fixtureRun(calls, {
    saveInstructionFile: () => {
      throw new Error('HARNESS_INVARIANT: unknown tool name');
    },
  });
  const { host, type, click, unmount } = await mount({ run, notice: (message, tone) => notices.push([message, tone]) });
  await type(host.querySelector('.harness-draft textarea'), 'Changed.\n<!-- tools: explore -->');
  await click(button(host, 'Save'));
  assert.deepEqual(notices, [['The core refused this change: unknown tool name', 'warn']]);
  await unmount();
});

test('switching a block off, activating, cloning and renaming write through the instruction calls with revisions', async () => {
  const calls = [];
  const confirms = [];
  const { host, click, unmount } = await mount({
    run: fixtureRun(calls),
    confirm: (options) => confirms.push(options),
  });
  await click(host.querySelector('.harness-toggle input'));
  assert.deepEqual(calls.slice(-2), [
    [
      'saveInstructionFile',
      [
        {
          group: 'harness',
          id: 'my-lite',
          preset: { rules: { disabled: ['shared/25-plan', 'shared/00-core'] } },
          expectedRevision: 'ml-1',
        },
      ],
    ],
    ['getInstructionFile', ['rule', 'my-lite/shared/00-core']],
  ]);
  await click(button(host, 'Clone'));
  assert.equal(confirms.at(-1).input.value, 'My Lite copy');
  await act(async () => confirms.at(-1).onConfirm('My Lite'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [{ group: 'harness', id: 'my-lite-2', cloneFrom: 'my-lite', label: 'My Lite' }],
  ]);
  await click(button(host, 'Rename'));
  await act(async () => confirms.at(-1).onConfirm('Lighter'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [{ group: 'harness', id: 'my-lite', preset: { label: 'Lighter' }, expectedRevision: 'ml-1' }],
  ]);
  await unmount();
});

test('a shipped preset is read-only: no rename, no save, a prompt to clone; Activate names the active revision', async () => {
  const calls = [];
  const list = LIST.map((item) => (item.id === 'active' ? { ...item, presetId: 'freedog' } : item));
  const run = fixtureRun(calls, {
    getInstructionFile: (args) =>
      args[0] === 'harness'
        ? { ...list.find((item) => item.id === args[1]), blocks: BLOCKS }
        : ruleAnswer(args[1].replace(/^freedog/, 'my-lite'), { id: args[1], readOnly: true }),
  });
  const { host, unmount } = await mount({ run, list });
  assert.equal(button(host, 'Rename').disabled, true);
  assert.equal(button(host, 'Save'), undefined);
  assert.match(host.textContent, /Shipped presets are read-only\. Clone one to edit it\./);
  assert.equal(host.querySelector('.harness-draft textarea').readOnly, true);
  assert.equal(host.querySelector('.harness-toggle input').disabled, true);
  await unmount();

  const calls2 = [];
  const elsewhere = LIST.map((item) => (item.id === 'active' ? { ...item, presetId: 'gone' } : item));
  const second = await mount({
    run: fixtureRun(calls2, {
      getInstructionFile: (args) =>
        args[0] === 'harness'
          ? { ...elsewhere.find((item) => item.id === args[1]), blocks: BLOCKS }
          : ruleAnswer(args[1]),
    }),
    list: elsewhere,
  });
  assert.equal(button(second.host, 'In use'), undefined);
  await second.click(button(second.host, 'Activate'));
  assert.deepEqual(calls2.at(-1), [
    'saveInstructionFile',
    [{ group: 'harness', id: 'active', presetId: 'mixdog', expectedRevision: 'act-1' }],
  ]);
  await second.unmount();
});

test('the conversation context is read-only and the live request comes from toolsStatus with the snapshot flag', async () => {
  const calls = [];
  const invokes = [];
  const { host, click, unmount } = await mount({ run: fixtureRun(calls), api: fixtureApi(invokes) });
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

  const before = calls.length;
  await click(button(host, 'Draft preview'));
  await act(async () => {});
  assert.match(host.querySelector('.harness-strip--draft').textContent, /Unsaved draft/);
  const sections = [...host.querySelectorAll('.harness-draft-section pre')].map((node) => node.textContent);
  assert.deepEqual(sections, ['Core saved.\n<!-- tools: explore -->\n\nBoundaries.', LEAD_BODY]);
  assert.deepEqual(
    calls.slice(before).map(([, args]) => args[1]),
    ['my-lite/shared/10-boundaries', 'my-lite/lead/LEAD'],
    'neither the edited block nor a disabled one is read again for the preview'
  );
  await unmount();
});

test('on a remote surface the live request is disabled with an explanation; the draft preview still works', async () => {
  window.mixdogRemoteServer = {};
  try {
    const calls = [];
    const invokes = [];
    const { host, unmount } = await mount({
      run: fixtureRun(calls),
      api: {
        ...fixtureApi(invokes),
        listAgentPool: async () => {
          invokes.push({ capability: 'listAgentPool' });
          return [];
        },
      },
    });
    assert.equal(button(host, 'Actual request').disabled, true);
    assert.equal(button(host, 'Draft preview').getAttribute('aria-selected'), 'true');
    assert.match(host.textContent, /read from the core on this PC only/);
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

const conflict = () =>
  Object.assign(new Error('INSTRUCTION_FILE_CONFLICT: changed since it was loaded'), {
    code: 'INSTRUCTION_FILE_CONFLICT',
  });
const DRAFT = 'My draft.\n<!-- tools: explore -->';

test("switching a block takes its rule's new revision and keeps the unsaved draft, so the next save is accepted", async () => {
  const calls = [];
  let flips = 0;
  const run = fixtureRun(calls, {
    saveInstructionFile: ([input]) => {
      if (input.preset) {
        flips += 1;
        return { ...presetAnswer('my-lite'), revision: 'ml-2' };
      }
      return ruleAnswer(input.id, { body: input.body, revision: 'saved' });
    },
    getInstructionFile: (args) =>
      args[0] === 'harness'
        ? presetAnswer(args[1])
        : ruleAnswer(args[1], { revision: `${args[1]}@${1 + flips}`, disabled: flips > 0 }),
  });
  const { host, click, type, unmount } = await mount({ run });
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  await click(host.querySelector('.harness-toggle input'));
  assert.equal(host.querySelector('.harness-draft textarea').value, DRAFT, 'the draft survives the switch');
  await click(button(host, 'Save'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [{ group: 'rule', id: 'my-lite/shared/00-core', body: DRAFT, expectedRevision: 'my-lite/shared/00-core@2' }],
  ]);
  await unmount();
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test('after a block switch, Save and Reset wait for the refreshed rule; a failed refresh offers a retry and keeps the draft', async () => {
  const calls = [];
  let flips = 0;
  let gate;
  const run = fixtureRun(calls, {
    saveInstructionFile: ([input]) => {
      if (input.preset) {
        flips += 1;
        return { ...presetAnswer('my-lite'), revision: 'ml-2' };
      }
      return ruleAnswer(input.id, { body: input.body, revision: 'saved' });
    },
    getInstructionFile: (args) => {
      if (args[0] === 'harness') return presetAnswer(args[1]);
      const answer = ruleAnswer(args[1], { revision: `${args[1]}@${1 + flips}` });
      return gate ? gate.promise.then(() => answer) : answer;
    },
  });
  const { host, click, type, unmount } = await mount({ run });
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  assert.equal(button(host, 'Save').disabled, false);
  assert.equal(button(host, 'Reset to default').disabled, false);

  gate = deferred();
  await click(host.querySelector('.harness-toggle input'));
  assert.match(host.textContent, /Refreshing this block after the switch/);
  assert.equal(button(host, 'Save').disabled, true, 'no save on the old revision while the refresh is pending');
  assert.equal(button(host, 'Reset to default').disabled, true);

  const failed = gate;
  await act(async () => failed.reject(new Error('core offline')));
  assert.match(host.textContent, /Could not refresh this block after the switch; your draft is kept: core offline/);
  assert.equal(button(host, 'Save').disabled, true, 'no save on the old revision after a failed refresh');
  assert.equal(button(host, 'Reset to default').disabled, true);
  assert.equal(host.querySelector('.harness-draft textarea').value, DRAFT);

  gate = undefined;
  await click(button(host, 'Retry'));
  assert.doesNotMatch(host.textContent, /refresh this block|Refreshing this block/);
  assert.equal(host.querySelector('.harness-draft textarea').value, DRAFT, 'the retry keeps the draft');
  assert.equal(button(host, 'Save').disabled, false);
  await click(button(host, 'Save'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [{ group: 'rule', id: 'my-lite/shared/00-core', body: DRAFT, expectedRevision: 'my-lite/shared/00-core@2' }],
  ]);
  await unmount();
});

test('cloning with an unsaved draft says the draft is discarded before anything is written', async () => {
  const calls = [];
  const confirms = [];
  const { host, click, type, unmount } = await mount({
    run: fixtureRun(calls),
    confirm: (options) => confirms.push(options),
  });
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  await click(button(host, 'Clone'));
  assert.match(confirms.at(-1).description, /shared\/00-core are not saved.*draft is discarded/);
  assert.equal(confirms.at(-1).danger, true);
  assert.equal(
    calls.some(([capability]) => capability === 'saveInstructionFile'),
    false
  );
  await unmount();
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
    return args[0] === 'harness'
      ? { ...elsewhere.find((item) => item.id === args[1]), blocks: BLOCKS }
      : ruleAnswer(args[1]);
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

test('the activation answer stands in only until the listing catches up once, so a later return to A is not shown as B', async () => {
  const withActive = (presetId, revision) =>
    LIST.map((item) => (item.id === 'active' ? { ...item, presetId, revision } : item));
  const run = fixtureRun([], {
    saveInstructionFile: ([input]) => ({ group: 'harness', id: 'active', presetId: input.presetId, revision: 'act-B' }),
  });
  const { host, click, setList, unmount } = await mount({ run, list: withActive('my-lite', 'act-A') });
  const options = async () => {
    await act(async () => host.querySelector('[aria-label="Preset"]').click());
    const labels = [...document.querySelectorAll('[role="option"]')].map((node) => node.textContent.trim());
    await act(async () => host.querySelector('[aria-label="Preset"]').click());
    return labels;
  };
  assert.ok((await options()).includes('My Lite (in use)'));

  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  const freedog = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent.trim() === 'Freedog');
  await act(async () => freedog.click());
  await act(async () => {});
  await click(button(host, 'Activate'));
  assert.ok((await options()).includes('Freedog (in use)'), 'the write answer shows before the listing refreshes');
  assert.equal(button(host, 'In use').disabled, true);

  await setList(withActive('freedog', 'act-B'));
  assert.ok((await options()).includes('Freedog (in use)'));

  await setList(withActive('my-lite', 'act-A'));
  const after = await options();
  assert.ok(after.includes('My Lite (in use)'), 'another device activated A again');
  assert.ok(!after.includes('Freedog (in use)'), 'the old answer is not applied again');
  assert.equal(button(host, 'Activate').disabled, false);
  await unmount();
});

test('a body changed elsewhere during the post-switch refresh keeps Save off and the draft until the saved text is reloaded', async () => {
  const calls = [];
  let flips = 0;
  const run = fixtureRun(calls, {
    saveInstructionFile: ([input]) => {
      if (input.preset) {
        flips += 1;
        return { ...presetAnswer('my-lite'), revision: 'ml-2' };
      }
      return ruleAnswer(input.id, { body: input.body, revision: 'saved' });
    },
    getInstructionFile: (args) =>
      args[0] === 'harness'
        ? presetAnswer(args[1])
        : flips > 0
          ? ruleAnswer(args[1], { body: 'Changed on the phone.', revision: `${args[1]}@phone` })
          : ruleAnswer(args[1]),
  });
  const { host, click, type, unmount } = await mount({ run });
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  await click(host.querySelector('.harness-toggle input'));
  assert.match(host.textContent, /This block was changed elsewhere while you had a draft/);
  assert.equal(host.querySelector('.harness-draft textarea').value, DRAFT, 'the draft is kept');
  assert.equal(button(host, 'Save').disabled, true, 'no save over a body changed elsewhere');
  assert.equal(button(host, 'Reset to default').disabled, true);

  await click(button(host, 'Reload saved text'));
  assert.doesNotMatch(host.textContent, /changed elsewhere while you had a draft/);
  assert.equal(host.querySelector('.harness-draft textarea').value, 'Changed on the phone.');
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  await click(button(host, 'Save'));
  assert.deepEqual(calls.at(-1), [
    'saveInstructionFile',
    [{ group: 'rule', id: 'my-lite/shared/00-core', body: DRAFT, expectedRevision: 'my-lite/shared/00-core@phone' }],
  ]);
  await unmount();
});

test('a second activation waits until the listing has caught up with the first', async () => {
  const withActive = (presetId, revision) =>
    LIST.map((item) => (item.id === 'active' ? { ...item, presetId, revision } : item));
  const run = fixtureRun([], {
    saveInstructionFile: ([input]) => ({ group: 'harness', id: 'active', presetId: input.presetId, revision: 'act-B' }),
  });
  const { host, click, setList, unmount } = await mount({ run, list: withActive('my-lite', 'act-A') });
  const choose = async (label) => {
    await act(async () => host.querySelector('[aria-label="Preset"]').click());
    const option = [...document.querySelectorAll('[role="option"]')].find((node) =>
      node.textContent.trim().startsWith(label)
    );
    await act(async () => option.click());
    await act(async () => {});
  };
  await choose('Freedog');
  await click(button(host, 'Activate'));
  await choose('Mixdog default');
  assert.equal(button(host, 'Activate').disabled, true, 'no activation on a revision the listing has not caught up with');

  await setList(withActive('freedog', 'act-B'));
  assert.equal(button(host, 'Activate').disabled, false);
  await unmount();
});

test('a re-read that returns the old active revision still replaces the activation answer', async () => {
  const withActive = (presetId, revision) =>
    LIST.map((item) => (item.id === 'active' ? { ...item, presetId, revision } : item));
  const run = fixtureRun([], {
    saveInstructionFile: ([input]) => ({ group: 'harness', id: 'active', presetId: input.presetId, revision: 'act-B' }),
  });
  const { host, click, setList, unmount } = await mount({ run, list: withActive('my-lite', 'act-A') });
  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  const freedog = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent.trim() === 'Freedog');
  await act(async () => freedog.click());
  await act(async () => {});
  await click(button(host, 'Activate'));
  assert.equal(button(host, 'In use').disabled, true);

  await setList(withActive('my-lite', 'act-A'));
  assert.equal(button(host, 'Activate').disabled, false, 'another device reactivated A before the re-read arrived');
  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  const labels = [...document.querySelectorAll('[role="option"]')].map((node) => node.textContent.trim());
  await act(async () => host.querySelector('[aria-label="Preset"]').click());
  assert.ok(labels.includes('My Lite (in use)') && !labels.includes('Freedog (in use)'));
  await unmount();
});

test("the live drift compares the conversation's own pinned preset; no pin is mixdog; only a missing snapshot is unknown", async () => {
  const pinnedFreedog = { ...SESSION_STATE, harnessPresetId: 'freedog', harnessAppliedRevision: 'fc-1' };
  const first = await mount({ run: fixtureRun([]), api: fixtureApi([], pinnedFreedog) });
  const drift = first.host.querySelector('.harness-drift');
  assert.match(drift.textContent, /This conversation uses the Freedog preset\./);
  assert.match(drift.textContent, /Edits to My Lite do not reach this conversation/);
  assert.ok(first.host.querySelector('.harness-drift--current'));
  assert.equal(first.host.querySelector('.harness-revisions').textContent, 'Applied fc-1 · current fc-1');
  await first.unmount();

  // The core writes no pin fields for an unpinned or `mixdog` conversation (D1).
  const { harnessPresetId, harnessAppliedRevision, ...unpinned } = SESSION_STATE;
  const second = await mount({ run: fixtureRun([]), api: fixtureApi([], unpinned) });
  const mixdog = second.host.querySelector('.harness-drift');
  assert.match(mixdog.textContent, /^Mixdog default · not pinned/);
  assert.match(mixdog.textContent, /Edits to My Lite do not reach this conversation/);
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

test('failed reads show what failed with a retry: the preset, the block and a preview body', async () => {
  const calls = [];
  const failing = new Set(['harness:my-lite', 'rule:my-lite/shared/00-core', 'rule:my-lite/shared/10-boundaries']);
  const run = fixtureRun(calls, {
    getInstructionFile: (args) => {
      const key = `${args[0]}:${args[1]}`;
      if (failing.delete(key)) throw new Error(`boom ${key}`);
      return args[0] === 'harness' ? presetAnswer(args[1]) : ruleAnswer(args[1]);
    },
  });
  const { host, click, unmount } = await mount({ run });
  assert.match(
    host.querySelector('.harness-pane--tree').textContent,
    /Could not read this preset: boom harness:my-lite/
  );
  await click(button(host, 'Retry'));
  assert.ok(treeItem(host, '00-core'), 'the retry lists the blocks');
  assert.match(host.querySelector('.harness-pane--editor').textContent, /Could not read this block: boom rule/);
  await click(button(host.querySelector('.harness-pane--editor'), 'Retry'));
  assert.ok(host.querySelector('.harness-draft textarea'));

  await click(button(host, 'Draft preview'));
  await act(async () => {});
  const preview = host.querySelector('.harness-draft-preview');
  assert.match(preview.textContent, /Could not read shared\/10-boundaries; they are left out of this preview\./);
  assert.doesNotMatch(preview.textContent, /Boundaries\./);
  await click(button(preview, 'Retry'));
  await act(async () => {});
  assert.match(host.querySelector('.harness-draft-preview').textContent, /Boundaries\./);
  assert.doesNotMatch(host.querySelector('.harness-draft-preview').textContent, /Could not read/);
  await unmount();
});

test('a failed read of a disabled selected block does not flag the draft preview as unread', async () => {
  const calls = [];
  const run = fixtureRun(calls, {
    getInstructionFile: (args) => {
      if (args[0] === 'rule' && args[1] === 'my-lite/shared/25-plan') {
        throw new Error('boom disabled');
      }
      return args[0] === 'harness' ? presetAnswer(args[1]) : ruleAnswer(args[1]);
    },
  });
  const { host, click, unmount } = await mount({ run });
  await click(button(host, 'Draft preview'));
  await act(async () => {});
  await click(treeItem(host, '25-plan'));
  await act(async () => {});
  assert.match(host.querySelector('.harness-pane--editor').textContent, /Could not read this block: boom disabled/);
  const preview = host.querySelector('.harness-draft-preview');
  assert.doesNotMatch(preview.textContent, /Could not read/);
  assert.match(preview.textContent, /Boundaries\./);
  await unmount();
});

test('a clone whose id was taken meanwhile asks for another name and does not adopt the other preset', async () => {
  const calls = [];
  const notices = [];
  const confirms = [];
  const run = async (capability, args, _key, refresh) => {
    calls.push([capability, args, refresh]);
    if (capability === 'saveInstructionFile') throw conflict();
    if (capability !== 'getInstructionFile') return undefined;
    if (args[1] === 'my-lite-2') return { ...presetAnswer('my-lite'), id: 'my-lite-2', label: 'Phone preset' };
    return args[0] === 'harness' ? presetAnswer(args[1]) : ruleAnswer(args[1]);
  };
  const { host, click, unmount } = await mount({
    run,
    confirm: (options) => confirms.push(options),
    notice: (message) => notices.push(message),
  });
  await click(button(host, 'Clone'));
  await act(async () => confirms.at(-1).onConfirm('My Lite'));
  assert.deepEqual(calls.at(-1), ['getInstructionFile', ['harness', 'my-lite-2'], true], 'the listing is re-read');
  assert.deepEqual(notices, ['A preset with the id my-lite-2 already exists. Choose another name.']);
  assert.match(host.querySelector('.harness-preset-select').textContent, /My Lite \(in use\)/);
  assert.doesNotMatch(host.textContent, /Phone preset/);
  await unmount();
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
  assert.match(host.querySelector('.harness-badge').textContent, /Role assignment applies from new conversations/);
  assert.match(host.querySelector('.harness-preset-select').textContent, /Freedog \(default\)/);
  await choose(host, 'Preset', 'My Lite');
  assert.match(host.querySelector('.harness-topbar').textContent, /Assigned to Reviewer/);
  assert.equal(button(host, 'Activate'), undefined, 'the default is set in Role assignment');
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

test('an assignment refused as stale rebases onto the latest: another device\'s roles stay, a role changed on both shows the latest', async (t) => {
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
        return { group: 'harness', id: 'active', presetId: 'freedog', roleOverrides: { lead: 'my-lite' }, revision: 'act-2' };
      }
      return args[0] === 'harness'
        ? { ...ROLE_LIST.find((item) => item.id === args[1]), blocks: BLOCKS }
        : ruleAnswer(args[1]);
    },
  });
  const { host, click, type, unmount } = await mount({ run, list: ROLE_LIST, notice: (text) => notices.push(text) });
  await choose(host, 'Preset', 'My Lite');
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  await choose(host, 'Preset for Worker', 'Freedog');
  await choose(host, 'Preset for Lead', 'Freedog');
  await click(button(host, 'Save assignment'));
  assert.deepEqual(calls.at(-1), ['getInstructionFile', ['harness', 'active']], 'the latest is re-read');
  assert.deepEqual(notices, [
    'The role assignment was changed elsewhere, also for Lead; those now show the latest. Your other changes are kept: save again to apply them.',
  ]);
  assert.match(select(host, 'Preset for Worker').textContent, /Freedog/, 'the untouched pick is kept');
  assert.match(select(host, 'Preset for Lead').textContent, /My Lite/, 'a role changed on both shows the latest');
  assert.equal(host.querySelector('.harness-draft textarea').value, DRAFT, 'the rule draft is kept');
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
        return { group: 'harness', id: 'active', presetId: 'freedog', roleOverrides: { lead: 'my-lite' }, revision: 'act-2' };
      }
      return args[0] === 'harness'
        ? { ...ROLE_LIST.find((item) => item.id === args[1]), blocks: BLOCKS }
        : ruleAnswer(args[1]);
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

test('saving a new default keeps an implicitly shown preset and its unsaved rule draft in the editor', async (t) => {
  withRoster(t);
  const list = ROLE_LIST.map((item) =>
    item.id === 'active' ? { ...item, presetId: 'my-lite', roleOverrides: {} } : item
  );
  const calls = [];
  const run = fixtureRun(calls, {
    saveInstructionFile: ([input]) => ({ ...input, revision: 'act-2' }),
    getInstructionFile: (args) =>
      args[0] === 'harness'
        ? { ...list.find((item) => item.id === args[1]), blocks: BLOCKS }
        : ruleAnswer(args[1].replace(/^freedog/, 'my-lite'), { id: args[1] }),
  });
  const { host, click, type, unmount } = await mount({ run, list });
  assert.match(host.querySelector('.harness-preset-select').textContent, /My Lite \(default\)/);
  await type(host.querySelector('.harness-draft textarea'), DRAFT);
  await choose(host, 'Default preset', 'Freedog');
  await click(button(host, 'Save assignment'));
  assert.equal(calls.filter(([capability]) => capability === 'saveInstructionFile').at(-1)[1][0].presetId, 'freedog');
  assert.match(select(host, 'Default preset').textContent, /Freedog/);
  assert.equal(host.querySelector('.harness-preset-select .mx-select-value').textContent, 'My Lite');
  assert.equal(host.querySelector('.harness-block-path').textContent, 'shared/00-core');
  assert.equal(host.querySelector('.harness-draft textarea').value, DRAFT, 'the unsaved rule draft is kept');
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
  const run = fixtureRun([], {
    getInstructionFile: (args) =>
      args[0] === 'harness' ? { ...list.find((item) => item.id === args[1]), blocks: BLOCKS } : ruleAnswer(args[1]),
  });
  const { host, unmount } = await mount({ run, list });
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
