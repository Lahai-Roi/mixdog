import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from '../test-support/test-dom.mjs';
import { useAppTabActions } from './use-app-tab-actions.ts';

/** Real session surfaces and pane docks under useAppTabActions, over panes
 *  whose tabs the test sets. */
async function mountShell(t, panes) {
  const { dom } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['navigator', 'HTMLElement', 'Event', 'CustomEvent', 'localStorage'],
  });
  window.mixdogDesktop = {};
  const { useSessionPaneSurfaces } = await import('../use-session-pane-surfaces.ts');
  const { usePaneSideDocks } = await import('../pane-side-dock-state.ts');
  const shell = { surfaces: null, docks: null, actions: null, panes, focused: 0, opened: [], commits: [] };
  const leaves = () =>
    shell.panes.map(({ id, tabs, active }) => ({
      id,
      tabs: tabs.map((tabId) => ({ kind: 'session', id: tabId })),
      activeKey: `session:${active}`,
    }));
  function Harness() {
    const current = leaves();
    shell.surfaces = useSessionPaneSurfaces(current.flatMap((leaf) => leaf.tabs.map((tab) => tab.id)));
    const surfaces = shell.surfaces;
    // Every commit: which sessions are tabs and which a panel would mount.
    React.useLayoutEffect(() => {
      shell.commits.push({
        tabs: current.flatMap((leaf) => leaf.tabs.map((tab) => tab.id)),
        panels: [...surfaces.agentSessionPanels]
          .filter(([host]) => surfaces.sessionPanelViews.get(host) === 'agent-session')
          .map(([, target]) => target.sessionId),
      });
    });
    const focusedLeaf = current[shell.focused];
    shell.docks = usePaneSideDocks({
      leafIds: current.map((leaf) => leaf.id),
      groups: [['session-diff'], ['visualize'], ['agent-session']],
      sessionOf: (leafId) => shell.panes.find((pane) => pane.id === leafId)?.active ?? '',
    });
    shell.actions = useAppTabActions({
      paneWorkspace: {
        leaves: current,
        focusedLeafId: focusedLeaf.id,
        focusedLeaf,
        focusLeaf() {},
        openInFocused() {},
        splitFocused() {},
      },
      setTabs() {},
      closeSidebarPanels() {},
      setSessionSideSurface: shell.surfaces.setSessionSideSurface,
      paneSideDocks: shell.docks,
      closePaneRightRegion() {},
      sessionPaneSurfaces: { ...shell.surfaces, browserSurfaces: { ensure() {} } },
      openFileTab() {},
      openSession: async (sessionId, _force, title) => {
        shell.opened.push({ sessionId, title });
      },
      activeProjectPath: '/p',
      openQuickOpen() {},
    });
    return null;
  }
  const root = createRoot(dom.window.document.getElementById('root'));
  const render = () => act(async () => root.render(React.createElement(Harness)));
  await render();
  t.after(async () => {
    await act(async () => root.unmount());
  });
  return { shell, render };
}

test('an agent row opens its session in the chat side panel and another row swaps it', async (t) => {
  const { shell } = await mountShell(t, [{ id: 'leaf-1', tabs: ['lead'], active: 'lead' }]);
  await act(async () => shell.actions.dockPeekAgentSession('sub-1', 'Worker', 'lead'));
  assert.equal(shell.surfaces.sessionPanelViews.get('lead'), 'agent-session');
  assert.deepEqual(shell.surfaces.agentSessionPanels.get('lead'), { sessionId: 'sub-1', title: 'Worker' });
  assert.equal(shell.docks.entryFor('leaf-1').view, 'agent-session');
  assert.equal(shell.opened.length, 0, 'the chat stays; nothing opens as a tab');
  const panels = shell.surfaces.agentSessionPanels;
  await act(async () => shell.actions.dockPeekAgentSession('sub-1', 'Worker', 'lead'));
  assert.equal(shell.surfaces.agentSessionPanels, panels, 'the session already shown is kept');
  await act(async () => shell.actions.dockPeekAgentSession('sub-2', 'Reviewer', 'lead'));
  assert.equal(shell.surfaces.agentSessionPanels.get('lead').sessionId, 'sub-2');
});

test('text typed in the panel is a loss while it is open: no reload opens the panel again', async (t) => {
  const { dom } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: [
      'navigator',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'Node',
      'Event',
      'MutationObserver',
      'localStorage',
    ],
  });
  window.mixdogDesktop = {};
  const { AgentSessionPanel } = await import('../AgentSessionPanel.tsx');
  const { stashComposerDraft } = await import('../composer-draft.ts');
  const { reloadLosesInput } = await import('../unsent-input.ts');
  const root = createRoot(dom.window.document.getElementById('root'));
  t.after(() => stashComposerDraft('sub-typed', ''));
  await act(async () =>
    root.render(
      React.createElement(AgentSessionPanel, {
        target: { sessionId: 'sub-typed', title: 'Worker' },
        active: true,
        renderConversation: () => null,
        onOpenAsTab() {},
        onClose() {},
      })
    )
  );
  assert.equal(reloadLosesInput(), false, 'nothing typed');
  stashComposerDraft('sub-typed', 'half a reply');
  assert.equal(reloadLosesInput(), true);
  stashComposerDraft('sub-typed', '');
  assert.equal(reloadLosesInput(), false, 'sent or emptied');
  stashComposerDraft('sub-typed', 'half a reply');
  await act(async () => root.unmount());
  assert.equal(reloadLosesInput(), false, 'the panel is closed: out of sight before any reload');
});

test('an ended sub-agent keeps its final transcript across a host chat switch, until its panel target goes', async (t) => {
  const { dom } = installTestDom(null, { jsdom: { url: 'https://mixdog.test/' } });
  window.mixdogDesktop = {};
  const { defaultSessionLaneStore: store } = await import('../session-lane-store.ts');
  const { useSessionPaneSurfaces } = await import('../use-session-pane-surfaces.ts');
  const { AgentSessionPanel } = await import('../AgentSessionPanel.tsx');
  store.setShownSessionIds(['sub-a', 'sub-b']);
  const frame = (sessionId, itemId) => ({
    sessionId,
    snapshot: { sessionId, items: [{ id: itemId }] },
    frameSource: 'live',
  });
  store.apply(frame('sub-a', 'a-final'));
  store.apply(frame('sub-b', 'b-live'));
  const shell = { host: 'chat-1', surfaces: null, held: undefined };
  // The dock's mount, as use-app-workbench-views: one panel keyed by its
  // sub-agent, so a host switch to another sub-agent remounts it.
  function Harness() {
    shell.surfaces = useSessionPaneSurfaces(['chat-1', 'chat-2']);
    const target = shell.surfaces.agentSessionPanels.get(shell.host);
    if (!target) return null;
    return React.createElement(AgentSessionPanel, {
      key: target.sessionId,
      target,
      active: true,
      heldLanes: shell.surfaces.heldAgentLanes,
      renderConversation: (_id, _title, held) => {
        shell.held = held;
        return null;
      },
      onOpenAsTab() {},
      onClose() {},
    });
  }
  const root = createRoot(dom.window.document.getElementById('root'));
  const render = () => act(async () => root.render(React.createElement(Harness)));
  await render();
  t.after(async () => {
    await act(async () => root.unmount());
    store.setShownSessionIds([]);
  });
  await act(async () => shell.surfaces.showAgentSessionPanel('chat-1', { sessionId: 'sub-a', title: 'A' }));
  await act(async () => shell.surfaces.showAgentSessionPanel('chat-2', { sessionId: 'sub-b', title: 'B' }));
  await act(async () => shell.surfaces.showAgentSessionPanel('chat-1', { sessionId: 'sub-a', title: 'A' }));
  assert.equal(shell.held, null, 'live: nothing held');

  await act(async () => store.apply({ sessionId: 'sub-a', snapshot: null, frameSource: 'live', laneEnd: 'gone' }));
  assert.deepEqual(shell.held?.items, [{ id: 'a-final' }], 'ended panel shows the final transcript');

  shell.host = 'chat-2';
  await render();
  assert.equal(shell.held, null, 'chat 2 shows live B');
  shell.host = 'chat-1';
  await render();
  assert.deepEqual(shell.held?.items, [{ id: 'a-final' }], 'back on chat 1, A’s final transcript remains');

  // Fold keeps the target (and its snapshot); another view discards both.
  await act(async () => shell.surfaces.setSessionPanelView('chat-1', null, { fold: true }));
  assert.equal(shell.surfaces.heldAgentLanes.has('sub-a'), true);
  await act(async () => shell.surfaces.setSessionPanelView('chat-1', 'visualize'));
  assert.equal(shell.surfaces.heldAgentLanes.has('sub-a'), false, 'released with its panel target');
});
test('S5: AgentSessionPanel does not re-render for live streamed frames (visible or hidden), and still holds the last frame when ended', async (t) => {
  const { dom, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'MutationObserver'],
  });
  // Synchronous-flushable animation frames so each streamed frame notifies without sleeping.
  const scheduled = new Map();
  let nextFrame = 1;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrame++;
    scheduled.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    scheduled.delete(id);
  };
  const flushFrames = async () => {
    const batch = [...scheduled.values()];
    scheduled.clear();
    await act(async () => {
      for (const cb of batch) cb(performance.now());
    });
  };

  window.mixdogDesktop = {};
  const { defaultSessionLaneStore: store } = await import('../session-lane-store.ts');
  const { AgentSessionPanel } = await import('../AgentSessionPanel.tsx');
  store.setShownSessionIds(['sub-stream']);
  const frame = (n) => ({
    sessionId: 'sub-stream',
    contentRevision: n + 1,
    snapshot: {
      sessionId: 'sub-stream',
      items: [{ id: 'm-1', kind: 'assistant', text: `chunk-${n}`, streaming: true }],
      streamingTail: { id: 'm-1', text: `chunk-${n}`, streaming: true },
    },
    frameSource: 'live',
  });
  store.apply(frame(0));

  let renderCount = 0;
  let lastHeld;
  const heldLanes = new Map();
  const root = createRoot(dom.window.document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    store.setShownSessionIds([]);
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    restore();
  });

  const mountPanel = (active) =>
    act(async () =>
      root.render(
        React.createElement(AgentSessionPanel, {
          target: { sessionId: 'sub-stream', title: 'Worker' },
          active,
          heldLanes,
          renderConversation: (_id, _title, held) => {
            renderCount += 1;
            lastHeld = held;
            return null;
          },
          onOpenAsTab() {},
          onClose() {},
        })
      )
    );

  await mountPanel(true);
  assert.equal(lastHeld, null);
  renderCount = 0;

  // 10 streamed frames while visible must not re-render AgentSessionPanel.
  for (let i = 1; i <= 10; i += 1) {
    await act(async () => store.apply(frame(i)));
    await flushFrames();
  }
  assert.equal(renderCount, 0, `visible panel re-rendered ${renderCount} times across 10 streamed frames`);

  // Hide the panel and stream 10 more frames.
  await mountPanel(false);
  renderCount = 0;
  for (let i = 11; i <= 20; i += 1) {
    await act(async () => store.apply(frame(i)));
    await flushFrames();
  }
  assert.equal(renderCount, 0, `hidden panel re-rendered ${renderCount} times across 10 streamed frames`);

  // When the lane ends, the very last live frame (chunk-20) is held and rendered once.
  await act(async () => store.apply({ sessionId: 'sub-stream', snapshot: null, frameSource: 'live', laneEnd: 'gone' }));
  assert.equal(renderCount, 1);
  assert.equal(lastHeld?.items?.[0]?.text, 'chunk-20');
});
