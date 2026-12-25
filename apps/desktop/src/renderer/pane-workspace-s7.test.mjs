import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S7: PaneWorkspace skips renderConversation for retained tabs while keeping them mounted', async (t) => {
  const { document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'localStorage'],
  });
  window.mixdogDesktop = {};
  const { PaneWorkspace } = await import('./PaneWorkspace.tsx');

  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  const makeLeaf = (activeId) => ({
    id: 'leaf-1',
    tabs: [
      { kind: 'session', id: 's-1', title: 'S1' },
      { kind: 'session', id: 's-2', title: 'S2' },
      { kind: 'session', id: 's-3', title: 'S3' },
      { kind: 'session', id: 's-4', title: 'S4' },
    ],
    activeKey: `session:${activeId}`,
  });

  const callsBySession = new Map();
  const noop = () => {};
  const renderWorkspace = (activeId, tick) => {
    const leaf = makeLeaf(activeId);
    const workspace = {
      layout: { type: 'leaf', id: leaf.id, tabs: leaf.tabs, activeKey: leaf.activeKey },
      leaves: [leaf],
      focusedLeafId: 'leaf-1',
      focusedLeaf: leaf,
      focusLeaf: noop,
      splitLeaf: noop,
      moveTab: noop,
      mergeLeaf: noop,
      setRatio: noop,
    };
    const renderConversation = (selection) => {
      callsBySession.set(selection.id, (callsBySession.get(selection.id) ?? 0) + 1);
      return React.createElement('div', { 'data-conv': selection.id, 'data-tick': String(tick) }, selection.id);
    };
    return act(async () =>
      root.render(
        React.createElement(PaneWorkspace, {
          workspace,
          renderStrip: () => null,
          renderActive: () => null,
          renderConversation,
          onFocusSelection: noop,
        })
      )
    );
  };

  // Visit s-1, s-2, s-3, then s-4 so s-1..s-3 become retained tabs in the portal stack.
  await renderWorkspace('s-1', 0);
  await renderWorkspace('s-2', 0);
  await renderWorkspace('s-3', 0);
  await renderWorkspace('s-4', 0);
  assert.equal(document.querySelectorAll('[data-conv]').length, 4, 'all 4 tabs stay mounted (1 active + 3 retained)');

  // 5 catalog-style re-renders with a fresh renderConversation closure while s-4 stays active.
  callsBySession.clear();
  for (let tick = 1; tick <= 5; tick += 1) {
    await renderWorkspace('s-4', tick);
  }
  const retainedCalls =
    (callsBySession.get('s-1') ?? 0) + (callsBySession.get('s-2') ?? 0) + (callsBySession.get('s-3') ?? 0);
  assert.equal(retainedCalls, 0, `retained tabs invoked renderConversation ${retainedCalls} times across 5 updates`);
  assert.equal(callsBySession.get('s-4'), 5, 'active tab still renders on each update');
  assert.equal(document.querySelectorAll('[data-conv]').length, 4, 'retained tabs stay mounted');
});

test('S7: WorkspaceTabStrip avoids close-active-tab listener churn and quadratic tab lookups', async (t) => {
  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'localStorage'],
  });
  window.mixdogDesktop = {
    sections: {
      snapshot: async () => ({ status: 'ready', entries: [] }),
      subscribe: () => () => {},
    },
  };

  let closeListenerAdds = 0;
  const origAdd = window.addEventListener.bind(window);
  window.addEventListener = (type, listener, options) => {
    if (type === 'mixdog:close-active-tab') closeListenerAdds += 1;
    return origAdd(type, listener, options);
  };

  const { WorkspaceTabStrip } = await import('./WorkspaceTabStrip.tsx');
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  const makeTabs = (tick) =>
    Array.from({ length: 20 }, (_, i) => ({
      key: `session:t-${i}`,
      title: `Tab ${i} (${tick})`,
      selection: { kind: 'session', id: `t-${i}` },
      pinned: true,
    }));

  const noop = () => {};
  const renderStrip = (focused, tick) =>
    act(async () =>
      root.render(
        React.createElement(WorkspaceTabStrip, {
          tabs: makeTabs(tick),
          activeKey: 'session:t-0',
          sessions: [],
          focused,
          paneId: 'pane-1',
          onSelectTab: noop,
          onCloseTab: () => {},
          onReorderTab: noop,
          onNewTask: noop,
        })
      )
    );

  // Unfocused pane must attach 0 close-active-tab listeners.
  closeListenerAdds = 0;
  await renderStrip(false, 0);
  await renderStrip(false, 1);
  assert.equal(closeListenerAdds, 0, `unfocused strip attached close-active-tab ${closeListenerAdds} times`);

  // Focused pane attaches once and does not detach/re-attach across 5 tab updates.
  closeListenerAdds = 0;
  for (let tick = 1; tick <= 5; tick += 1) {
    await renderStrip(true, tick);
  }
  assert.equal(closeListenerAdds, 1, `focused strip re-attached close-active-tab ${closeListenerAdds} times`);
});

test('S7: useAppPaneChrome resolves tab and session titles in O(T + S), not O(T^2 + T*S)', async (t) => {
  const { document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'localStorage'],
  });
  window.mixdogDesktop = {};
  const { useAppPaneChrome } = await import('./use-app-pane-chrome.tsx');
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  let sessionIdReads = 0;
  let tabKeyReads = 0;
  const sessions = Array.from({ length: 100 }, (_, i) => ({
    get id() {
      sessionIdReads += 1;
      return `s-${i}`;
    },
    title: `Session ${i}`,
    updatedAt: 1000 + i,
  }));
  const leafTabs = Array.from({ length: 20 }, (_, i) => ({ kind: 'session', id: `s-${80 + i}` }));
  const registeredTabs = leafTabs.map((selection, i) => ({
    get key() {
      tabKeyReads += 1;
      return `session:s-${80 + i}`;
    },
    title: '',
    selection,
  }));
  const leaf = { id: 'leaf-1', tabs: leafTabs, activeKey: 'session:s-80' };
  const noop = () => {};
  const noopAsync = async () => {};
  let stripEl = null;

  function Harness() {
    const chrome = useAppPaneChrome({
      tabs: registeredTabs,
      sessions,
      dirtyFileKeys: new Set(),
      paneWorkspace: {
        leaves: [leaf],
        focusedLeafId: 'leaf-1',
        now: () => ({ leaves: [leaf], focusedLeafId: 'leaf-1' }),
        focusLeaf: noop,
        activateTab: noop,
        reorderTab: noop,
        closePaneKeepingTabs: noop,
      },
      selectionRef: { current: leafTabs[0] },
      viewedSessionRef: { current: 's-80' },
      unreadViewedSessionRef: { current: 's-80' },
      lastSessionStorageKey: 'test:last',
      setSelection: noop,
      startTask: noop,
      activateSelection: noop,
      openFileTab: noop,
      startProject: noop,
      navigateTab: noop,
      closeTab: noop,
      pinPaneTab: noop,
      renameSession: noopAsync,
      favoriteSession: noopAsync,
    });
    stripEl = chrome.paneStripFor(leaf);
    return null;
  }

  await act(async () => root.render(React.createElement(Harness)));
  assert.ok(stripEl, 'paneStripFor returned tab strip element');
  // Before fix: 20 tabs * ~90 sessions avg = ~1800 sessionIdReads and 20 * 10 = ~210 tabKeyReads.
  // After fix: O(S) = 100 sessionIdReads + O(T) = 20 tabKeyReads.
  assert.ok(
    sessionIdReads <= 120,
    `expected O(S) session lookups (<=120 reads for 100 sessions & 20 tabs), got ${sessionIdReads}`
  );
  assert.ok(
    tabKeyReads <= 40,
    `expected O(T) tab lookups (<=40 reads for 20 tabs), got ${tabKeyReads}`
  );
});
