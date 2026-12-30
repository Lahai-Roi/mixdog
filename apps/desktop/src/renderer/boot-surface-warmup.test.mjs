import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';
import { waitFor } from './test-support/wait-for.mjs';

const idle = [];
const { document, restore } = installTestDom(null, {
  html: '<!doctype html><html><body><div id="root"></div></body></html>',
  jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
  globals: {
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile' },
    requestIdleCallback: (callback) => idle.push(callback),
  },
  expose: ['navigator', 'Node', 'Element', 'HTMLElement', 'Event', 'CustomEvent'],
});

test.after(() => restore());

test('the request cards are loaded at idle after boot, on a phone too, so an agent that asks later finds them', async () => {
  window.requestIdleCallback = (callback) => idle.push(callback);
  const { armBootWarmup } = await import('./boot-warmup.ts');
  const { useAppModuleWarmup } = await import('./use-app-boot.ts');
  const { loadedApprovalCardExports } = await import('./approval-state.tsx');
  const { createRoot } = await import('react-dom/client');
  const bootRoot = createRoot(document.createElement('div'));
  function Boot({ settled }) {
    useAppModuleWarmup(settled);
    return null;
  }
  await act(async () => bootRoot.render(React.createElement(Boot, { settled: false })));
  armBootWarmup();
  assert.equal(idle.length, 0, 'nothing before the boot has settled');
  await act(async () => bootRoot.render(React.createElement(Boot, { settled: true })));
  assert.equal(loadedApprovalCardExports(), null);
  await waitFor(
    () => loadedApprovalCardExports() !== null,
    () => idle.shift()?.()
  );
  await act(async () => bootRoot.unmount());
});
