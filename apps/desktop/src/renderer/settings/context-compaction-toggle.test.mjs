import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { installTestDom } from '../test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['Node', 'HTMLElement', 'Event', 'KeyboardEvent'],
  actEnvironment: false,
});
globalThis.React = React;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.requestAnimationFrame = (callback) => window.setTimeout(callback, 0);
window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
window.HTMLElement.prototype.scrollIntoView = () => {};
window.mixdogDesktop = { setTitleBarDimmed() {}, rendererDiagnostic() {} };

// After the DOM: react-dom reads the document's event support when it loads.
const { createRoot } = await import('react-dom/client');
const { CategoryPanel } = await import('./capability-panels.tsx');
const { modelDisplayName } = await import('../provider-display.tsx');

const LABEL = 'Compaction summary model';

async function renderContext(compaction, run, extraData = {}) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  const paint = (nextCompaction) =>
    act(async () => {
      root.render(
        React.createElement(CategoryPanel, {
          category: 'context',
          context: {
            api: {},
            data: { compaction: nextCompaction, autoClear: {}, sessionTitles: {}, ...extraData },
            snapshot: null,
            pending: '',
            run,
          },
        })
      );
    });
  await paint(compaction);
  return {
    select: () => document.querySelector(`button[role="combobox"][aria-label="${LABEL}"]`),
    rerender: paint,
    async cleanup() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

test('compaction summary select renders the saved mode, Smart by default, and saves summaryMode', async () => {
  const calls = [];
  const view = await renderContext({}, async (capability, args) => {
    calls.push([capability, args]);
    return {};
  });
  try {
    const select = view.select();
    assert.ok(select);
    assert.equal(select.querySelector('.mx-select-value').textContent, 'Smart');
    assert.equal(document.querySelector('input[aria-label="Use the Maintainer model for compaction"]'), null);
    await act(async () => select.click());
    const options = [...document.querySelectorAll('[role="option"]')];
    assert.deepEqual(
      options.map((option) => option.textContent),
      ['Smart', 'Maintainer', 'Conversation model', 'Custom model']
    );
    await act(async () => options[2].click());
    assert.deepEqual(calls, [['setCompactionSettings', [{ summaryMode: 'self' }]]]);
  } finally {
    await view.cleanup();
  }
});

test('auto-clear idle windows name a custom provider by its registered name, built-ins by their label', async () => {
  const custom = 'custom-c07a1b4c-4df1-4f8a-9c10-2e5b8d9f0117';
  const view = await renderContext({}, async () => ({}), {
    autoClear: {
      providerDefaults: [{ provider: 'openai-oauth' }, { provider: custom }, { provider: 'custom-noname' }],
    },
    providerSetup: {
      api: [{ id: custom, name: 'Team Gateway', custom: true }],
      oauth: [{ id: 'openai-oauth', name: 'Renamed OAuth' }],
      local: [],
    },
  });
  try {
    const text = document.body.textContent;
    assert.match(text, /Team Gateway/);
    assert.equal(text.includes(custom), false);
    assert.match(text, /OpenAI OAuth/);
    assert.equal(text.includes('Renamed OAuth'), false);
    assert.match(text, /custom-noname/);
    assert.equal(text.includes('idle window'), false);
    assert.deepEqual(
      [...document.querySelectorAll('.settings-group > header h3')].map((h) => h.textContent),
      ['Session names', 'Compaction', 'Anthropic cache warming', 'Idle session cleanup']
    );
  } finally {
    await view.cleanup();
  }
});

const switchLabels = () =>
  [...document.querySelectorAll('input[type="checkbox"]')].map((input) => input.getAttribute('aria-label'));
const backgroundSwitch = () => document.querySelector('input[type="checkbox"][aria-label="Background compaction"]');

test('background compaction: below Auto-compact, on by default, on clears the key, off saves false', async () => {
  const calls = [];
  const run = async (capability, args) => {
    calls.push([capability, args]);
    return {};
  };
  let view = await renderContext({}, run);
  try {
    const labels = switchLabels();
    assert.equal(labels.indexOf('Background compaction'), labels.indexOf('Auto-compact') + 1);
    assert.match(
      document.body.textContent,
      /Writes a summary ahead as the context nears its limit and uses it when compacting\./
    );
    assert.equal(backgroundSwitch().checked, true, 'absent key: on');
    assert.equal(backgroundSwitch().disabled, false);
    await act(async () => backgroundSwitch().click());
    assert.deepEqual(calls, [['setCompactionSettings', [{ precompute: false }]]]);
  } finally {
    await view.cleanup();
  }
  calls.length = 0;
  view = await renderContext({ precompute: false }, run);
  try {
    assert.equal(backgroundSwitch().checked, false, 'saved off');
    await act(async () => backgroundSwitch().click());
    assert.deepEqual(calls, [['setCompactionSettings', [{ precompute: null }]]]);
  } finally {
    await view.cleanup();
  }
  view = await renderContext({ auto: false }, run);
  try {
    assert.equal(backgroundSwitch().disabled, true, 'auto-compact off disables it');
    assert.equal(backgroundSwitch().checked, true, 'keeps its value');
  } finally {
    await view.cleanup();
  }
});

const warmSwitch = () =>
  document.querySelector('input[type="checkbox"][aria-label="Keep the Anthropic prompt cache warm"]');

test('cache warming: one switch, off by default, with the learning note; saves on/off', async () => {
  const calls = [];
  const run = async (capability, args) => {
    calls.push([capability, args]);
    return {};
  };
  let view = await renderContext({}, run);
  try {
    assert.ok(warmSwitch());
    assert.equal(warmSwitch().checked, false, 'absent setting: off');
    assert.match(document.body.textContent, /Learns each chat’s pace and warms only when it pays off\./);
    assert.equal(document.querySelectorAll('input[type="checkbox"][aria-label$="(idle)"]').length, 0, 'no target list');
    await act(async () => warmSwitch().click());
    assert.deepEqual(calls, [['setCacheWarmingEnabled', [true]]]);
  } finally {
    await view.cleanup();
  }
  view = await renderContext({}, run, { cacheWarming: { enabled: true } });
  try {
    assert.equal(warmSwitch().checked, true, 'saved on');
  } finally {
    await view.cleanup();
  }
});

test('compaction timeout saves seconds as timeoutMs and resets to the default', async () => {
  const calls = [];
  const run = async (capability, args) => {
    calls.push([capability, args]);
    return {};
  };
  const timeoutInput = () => document.querySelector('input[aria-label="Compaction summary timeout (seconds)"]');
  const resetButton = () =>
    [...document.querySelectorAll('.settings-form-row')]
      .find((row) => row.contains(timeoutInput()))
      ?.querySelector('button');
  let view = await renderContext({}, run);
  try {
    assert.equal(timeoutInput().value, '');
    assert.equal(timeoutInput().placeholder, '300');
    assert.equal(resetButton() ?? null, null);
    await act(async () => {
      const input = timeoutInput();
      input.value = '120';
      input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
    });
    assert.deepEqual(calls, [['setCompactionSettings', [{ timeoutMs: 120000 }]]]);
    for (const [typed, sent] of [
      ['1.5', 1500],
      ['0.001', 1],
      ['0.0005', '0.0005'],
      ['abc', 'abc'],
    ]) {
      calls.length = 0;
      await act(async () => {
        const input = timeoutInput();
        input.value = typed;
        input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
      });
      assert.deepEqual(calls, [['setCompactionSettings', [{ timeoutMs: sent }]]], typed);
    }
  } finally {
    await view.cleanup();
  }
  view = await renderContext({ timeoutMs: 90000 }, run);
  try {
    assert.equal(timeoutInput().value, '90');
    await act(async () => resetButton().click());
    assert.deepEqual(calls.at(-1), ['setCompactionSettings', [{ timeoutMs: null }]]);
  } finally {
    await view.cleanup();
  }
});

test('compaction summary select shows each saved mode', async () => {
  for (const [summaryMode, label] of [
    ['smart', 'Smart'],
    ['maintainer', 'Maintainer'],
    ['self', 'Conversation model'],
    ['custom', 'Custom model'],
  ]) {
    const view = await renderContext({ summaryMode }, async () => ({}));
    try {
      assert.equal(view.select().querySelector('.mx-select-value').textContent, label);
    } finally {
      await view.cleanup();
    }
  }
});

const ROUTE_LABEL = 'Custom compaction model';
const routeTrigger = () => document.querySelector(`.model-trigger[aria-label="${ROUTE_LABEL}"]`);
const modelOption = (provider, model, display, extra = {}) => ({
  provider,
  model,
  display,
  effortOptions: [],
  fastCapable: false,
  fastPreferred: false,
  ...extra,
});
const summaryModels = {
  models: [
    modelOption('openai', 'gpt-x', 'GPT X', {
      effortOptions: ['low', 'high'].map((value) => ({ value, label: value })),
      savedEffort: 'high',
      resolvedEffort: 'high',
    }),
    modelOption('anthropic', 'claude-x', 'Claude X'),
    modelOption('acp-agent', 'agent-x', 'Agent X', { runner: 'acp', agent: 'agent-x' }),
  ],
  providerSetup: {
    api: [
      { id: 'openai', authenticated: true },
      { id: 'anthropic', authenticated: false },
    ],
    oauth: [],
    local: [],
  },
};
const GPT = modelDisplayName('gpt-x', 'openai', 'GPT X');
const CLAUDE = modelDisplayName('claude-x', 'anthropic', 'Claude X');
const AGENT = modelDisplayName('agent-x', 'acp-agent', 'Agent X');
const pickSummaryMode = async (view, label) => {
  await act(async () => view.select().click());
  const option = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent === label);
  await act(async () => option.click());
};
const sheetRow = (label) =>
  [...document.querySelectorAll('.route-sheet-row[role="menuitem"]')].find((node) =>
    node.textContent.startsWith(label)
  );

test('custom summary model with no saved route: the picker shows first, one save carries mode and route', async () => {
  const calls = [];
  const run = async (capability, args) => {
    calls.push([capability, args]);
    return {};
  };
  const view = await renderContext({ summaryMode: 'smart' }, run, summaryModels);
  try {
    assert.equal(routeTrigger(), null, 'no model row outside Custom');
    await pickSummaryMode(view, 'Custom model');
    assert.deepEqual(calls, [], 'Custom alone is never sent');
    assert.equal(view.select().querySelector('.mx-select-value').textContent, 'Custom model');
    assert.ok(routeTrigger(), 'the model row shows at once');
    assert.match(routeTrigger().textContent, /Select model/);
    assert.match(document.body.textContent, /Summaries always use this model, with no fallback\./);

    await act(async () => routeTrigger().click());
    await act(async () => sheetRow('Model').click());
    const rows = [...document.querySelectorAll('.model-option-row')].map((node) => node.textContent);
    assert.ok(
      rows.some((text) => text.includes(GPT)),
      'a connected provider model is offered'
    );
    assert.ok(!rows.some((text) => text.includes(CLAUDE)), 'an unconnected provider is not');
    assert.ok(!rows.some((text) => text.includes(AGENT)), 'an external agent is not');
    const gpt = [...document.querySelectorAll('.model-option-row')].find((node) => node.textContent.includes(GPT));
    await act(async () => gpt.click());
    assert.deepEqual(
      calls,
      [['setCompactionSettings', [{ summaryMode: 'custom', summaryRoute: { provider: 'openai', model: 'gpt-x' } }]]],
      'the main route’s saved effort does not travel with the pick'
    );

    // Saved: the draft gives way to the saved mode, and a later outside change is not overridden.
    await view.rerender({ summaryMode: 'custom', summaryRoute: { provider: 'openai', model: 'gpt-x' } });
    assert.ok(routeTrigger().textContent.includes(GPT));
    await view.rerender({ summaryMode: 'smart', summaryRoute: { provider: 'openai', model: 'gpt-x' } });
    assert.equal(view.select().querySelector('.mx-select-value').textContent, 'Smart');
    assert.equal(routeTrigger(), null);
  } finally {
    await view.cleanup();
  }
});

test('leaving an unsaved Custom draft clears it; only a different mode is saved', async () => {
  const calls = [];
  const run = async (capability, args) => {
    calls.push([capability, args]);
    return {};
  };
  const view = await renderContext({ summaryMode: 'self' }, run, summaryModels);
  try {
    await pickSummaryMode(view, 'Custom model');
    assert.ok(routeTrigger());
    await pickSummaryMode(view, 'Conversation model');
    assert.deepEqual(calls, [], 'back to the saved mode: nothing to save');
    assert.equal(routeTrigger(), null, 'the draft is gone');
    assert.equal(view.select().querySelector('.mx-select-value').textContent, 'Conversation model');
    await pickSummaryMode(view, 'Custom model');
    await pickSummaryMode(view, 'Maintainer');
    assert.deepEqual(calls, [['setCompactionSettings', [{ summaryMode: 'maintainer' }]]]);
    assert.equal(routeTrigger(), null, 'the draft is gone');
  } finally {
    await view.cleanup();
  }
});

test('Custom with a saved route saves at once; effort and switching away save immediately', async () => {
  const calls = [];
  const run = async (capability, args) => {
    calls.push([capability, args]);
    return {};
  };
  const summaryRoute = { provider: 'openai', model: 'gpt-x' };
  let view = await renderContext({ summaryMode: 'smart', summaryRoute }, run, summaryModels);
  try {
    assert.equal(routeTrigger(), null);
    await pickSummaryMode(view, 'Custom model');
    assert.deepEqual(calls, [['setCompactionSettings', [{ summaryMode: 'custom', summaryRoute }]]]);
  } finally {
    await view.cleanup();
  }
  calls.length = 0;
  view = await renderContext({ summaryMode: 'custom', summaryRoute }, run, summaryModels);
  try {
    assert.ok(routeTrigger().textContent.includes(GPT));
    assert.match(routeTrigger().textContent, /low/i, 'no saved effort reads as the compaction call’s low');
    assert.doesNotMatch(routeTrigger().textContent, /high/i, 'not the model’s general default');
    await act(async () => routeTrigger().click());
    await act(async () => sheetRow('Reasoning effort').click());
    const low = [...document.querySelectorAll('.route-sheet-option')].find((node) => node.textContent === 'low');
    assert.equal(low.getAttribute('aria-checked'), 'true');
    await act(async () => low.click());
    assert.deepEqual(calls, [
      ['setCompactionSettings', [{ summaryMode: 'custom', summaryRoute: { ...summaryRoute, effort: 'low' } }]],
    ]);
    calls.length = 0;
    await pickSummaryMode(view, 'Smart');
    assert.deepEqual(calls, [['setCompactionSettings', [{ summaryMode: 'smart' }]]]);
  } finally {
    await view.cleanup();
  }
  view = await renderContext(
    { summaryMode: 'custom', summaryRoute: { ...summaryRoute, effort: 'high' } },
    run,
    summaryModels
  );
  try {
    assert.match(routeTrigger().textContent, /high/i, 'a saved effort shows as saved');
  } finally {
    await view.cleanup();
  }
});
