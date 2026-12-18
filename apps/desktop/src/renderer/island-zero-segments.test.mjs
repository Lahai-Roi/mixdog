// The island's work segments (Agents, Shell) stay in the pill at zero and open
// an empty panel; an approval, a flash and a waiting resume keep their place.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const { dom, restore } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
  expose: [
    'Node',
    'Element',
    'HTMLElement',
    'Event',
    'KeyboardEvent',
    'MutationObserver',
    'getComputedStyle',
    'navigator',
  ],
  globals: {
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  },
});
after(restore);
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
dom.window.mixdogDesktop = { invokeCapability: async () => ({ value: null }) };

const { createRoot } = await import('react-dom/client');
const { ComposerIsland } = await import('./ComposerIsland.tsx');
const { t } = await import('./i18n.ts');

async function mountIsland(t_, props) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t_.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const render = (next) => act(async () => root.render(React.createElement(ComposerIsland, { ...props, ...next })));
  await render({});
  return { host, render };
}

test('a shown session keeps Agents 0 and Shell 0 in the pill, each opening an empty panel with nothing to clear', async (context) => {
  const { host } = await mountIsland(context, { sessionId: 'zero-session', pinnedWork: true });
  const agents = host.querySelector('.composer-island-seg-agents');
  const shells = host.querySelector('.composer-island-seg-shell');
  assert.equal(agents?.dataset.empty, 'true');
  assert.equal(shells?.dataset.empty, 'true');
  assert.equal(agents.querySelector('.composer-island-seg-num').dataset.count, '0');
  assert.equal(shells.querySelector('.composer-island-seg-num').dataset.count, '0');
  assert.equal(agents.querySelector('.composer-island-mark-slot'), null, 'no state mark for nothing');
  assert.equal(shells.querySelector('.composer-island-mark-slot'), null);

  await act(async () => agents.click());
  const island = host.querySelector('.composer-island');
  assert.equal(island.dataset.mode, 'panel');
  assert.equal(island.dataset.expanded, 'agents');
  const agentsPanel = host.querySelector('.composer-island-panel');
  assert.equal(agentsPanel.querySelector('.composer-island-empty').textContent, t('No agents or tasks'));
  assert.equal(
    agentsPanel.querySelector('.composer-island-row, .composer-island-agent-item'),
    null,
    'no invented rows'
  );
  assert.equal(agentsPanel.querySelector('.composer-island-tidy'), null, 'nothing finished: no clear button');
  assert.ok(host.querySelector('.composer-island-pill').hidden, 'the panel takes the pill');
  await act(async () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })));
  assert.equal(island.dataset.mode, 'pill', 'Escape closes it');

  await act(async () => host.querySelector('.composer-island-seg-shell').click());
  assert.equal(island.dataset.expanded, 'shells', 'an empty Shell panel stays open, never closed for being empty');
  const shellsPanel = host.querySelector('.composer-island-panel');
  assert.equal(shellsPanel.querySelector('.composer-island-empty').textContent, t('No shells are running.'));
  assert.equal(shellsPanel.querySelector('.composer-island-row, .composer-island-tidy'), null);
});

test('an approval, then a flash, take the island over the zero segments; a draft island has none', async (context) => {
  const { host, render } = await mountIsland(context, { sessionId: 'zero-priority', pinnedWork: true });
  const island = () => host.querySelector('.composer-island');
  await act(async () => host.querySelector('.composer-island-seg-agents').click());
  assert.equal(island().dataset.mode, 'panel');
  await render({ approval: React.createElement('div', { className: 'approval-prompt' }, 'Allow?') });
  assert.equal(island().dataset.mode, 'approval', 'the approval outranks an open panel');
  assert.ok(host.querySelector('.composer-island-pill').hidden);
  assert.equal(host.querySelector('.composer-island-panel'), null);
  await render({ approval: null, flash: { key: 'f1', text: 'Approved' } });
  assert.equal(island().dataset.mode, 'flash');
  await render({ flash: null, sessionId: '' });
  assert.equal(host.querySelector('.composer-island-seg-agents, .composer-island-seg-shell'), null);
  await render({ sessionId: 'zero-priority', pinnedWork: false });
  assert.equal(
    host.querySelector('.composer-island-seg-agents, .composer-island-seg-shell'),
    null,
    'an island whose work is not pinned shows a segment only with rows'
  );
});
