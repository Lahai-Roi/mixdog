import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const { createRendererConnection } = await import('./core-direct/renderer-connection.ts');

function fakeProtocolClient() {
  const listeners = new Set();
  return {
    status: { state: 'ready' },
    store: { sections: () => [], section: () => undefined, appFeed: () => undefined, subscribe: () => () => undefined },
    call: async () => ({}),
    notify: () => undefined,
    subscribeApp: async () => undefined,
    on: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => undefined,
    become(state) {
      this.status = { state };
      for (const listener of [...listeners]) listener({ type: 'status', status: { state } });
    },
  };
}

test('a PC window whose core went away and came back reads its cached settings again, once; its start reads them once', async (t) => {
  const { root, window } = installTestDom(t, { rootId: 'root' });
  // A desktop window has a port bridge to its core.
  window.mixdogCorePort = {};
  let configured = 'focused';
  let reads = 0;
  let model = 'old';
  const api = {
    listProviderModels: async () => [{ provider: 'p', model }],
    invokeCapability: async ({ capability }) => {
      if (capability === 'getConfiguredOrchestrationMode') reads += 1;
      return { value: configured };
    },
  };
  window.mixdogDesktop = api;
  const { watchLocalCoreLink } = await import('./local-core-link.ts');
  const { useInheritedOrchestrationMode } = await import('./orchestration-mode-store.ts');
  const { subscribeModelCatalogInvalidation } = await import('./model-catalog-cache.ts');
  const { readSidebarReference, subscribeProviderModelsSync, loadSidebarReferences } = await import(
    './sidebar-reference-cache.ts'
  );
  let catalogDrops = 0;
  t.after(subscribeModelCatalogInvalidation(() => (catalogDrops += 1)));
  t.after(subscribeProviderModelsSync(api));
  const railModel = async () => {
    await loadSidebarReferences(api, ['quickProviderModels']);
    return readSidebarReference('quickProviderModels')[0].model;
  };

  let client;
  const connection = createRendererConnection({ open: async () => (client = fakeProtocolClient()) });
  t.after(() => connection.close());
  watchLocalCoreLink(connection);
  let shown;
  function Composer() {
    shown = useInheritedOrchestrationMode(true);
    return null;
  }
  await act(async () => root.render(React.createElement(Composer)));
  await act(async () => connection.start());
  assert.equal(await railModel(), 'old');
  assert.equal(shown, 'focused');
  assert.deepEqual([reads, catalogDrops], [1, 0], 'a normal start reads nothing twice');

  const returns = {
    'the same client finds the new core': () => {
      client.become('reconnecting');
      client.become('ready');
    },
    'the ended client is replaced': () => {
      client.become('closed');
      return connection.ensureOpen();
    },
  };
  let round = 0;
  for (const [path, comeBack] of Object.entries(returns)) {
    round += 1;
    configured = `mode-${round}`;
    model = `new-${round}`;
    const dropped = catalogDrops;
    await act(async () => comeBack());
    assert.equal(shown, configured, path);
    assert.equal(reads, 1 + round, `${path}: once`);
    assert.ok(catalogDrops > dropped, `${path}: the pickers ask for the models again`);
    assert.equal(await railModel(), model, path);
  }
});
