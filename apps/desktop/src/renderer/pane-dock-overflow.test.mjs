import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const ANDROID_PHONE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const ANDROID_TABLET =
  'Mozilla/5.0 (Linux; Android 14; SM-F956N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const ELECTRON_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) mixdog/1.0.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36';
const LABELS = { visualize: 'Visualize', browser: 'Browser', terminal: 'Terminal' };
const LEAF = 'leaf-overflow';

function install(userAgent) {
  const installed = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['Element', 'HTMLElement', 'Node', 'KeyboardEvent', 'MouseEvent', 'Event', 'CustomEvent'],
    globals: { navigator: { userAgent, platform: 'Linux armv8l', maxTouchPoints: 5 } },
  });
  const { window } = installed;
  window.requestAnimationFrame = (callback) => window.setTimeout(callback, 0);
  window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
  globalThis.ResizeObserver = window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.MutationObserver ??= window.MutationObserver;
  return installed;
}

/** The pane strip over `groups`, with the pane's conversation offering its find bar. */
async function mountStrip({
  userAgent = ANDROID_PHONE,
  groups,
  sessionId = '',
  coarse = false,
  tabs,
  hidden,
  onWatch,
}) {
  const installed = install(userAgent);
  const { document, window } = installed;
  if (tabs) {
    const remoteBrowserTabs = async (watch) => {
      if (watch) onWatch?.();
      return tabs;
    };
    window.mixdogDesktop = { remoteBrowserTabs, onRemoteBrowserTabs: () => () => {} };
  }
  if (hidden) window.localStorage.setItem('mixdog.desktop.hidden-dock-icons.v1', JSON.stringify(hidden));
  window.matchMedia = (query) => ({
    matches: query === '(pointer: coarse)' && coarse,
    addEventListener() {},
    removeEventListener() {},
  });
  const { createRoot } = await import('react-dom/client');
  const { PaneDockToggles } = await import('./pane-dock-toggles.tsx');
  const { offerConversationFind } = await import('./conversation-find-store.ts');
  const withdraw = offerConversationFind(LEAF, { open: false, toggle() {} });
  const Icon = () => React.createElement('svg');
  const descriptors = new Map(Object.entries(LABELS).map(([id, label]) => [id, { id, label, icon: Icon }]));
  const calls = [];
  const host = document.getElementById('root');
  const root = createRoot(host);
  const render = (activeRoot = null) =>
    act(async () =>
      root.render(
        React.createElement(PaneDockToggles, {
          groups,
          descriptors,
          activeRoot,
          sessionBound: true,
          sessionId,
          leafId: LEAF,
          onSelect: (id) => calls.push(['select', id]),
          onClose: () => calls.push(['close']),
        })
      )
    );
  await render();
  return {
    document,
    calls,
    render,
    strip: () => [...host.querySelectorAll('.pane-dock-toggles > button')].map((b) => b.getAttribute('aria-label')),
    more: () => host.querySelector('.pane-dock-toggles > button[aria-label="More"]'),
    menuItems: () =>
      [...document.querySelectorAll('[role="menu"] [data-action-id]')].map((item) => [
        item.textContent,
        item.getAttribute('aria-checked'),
      ]),
    item: (id) => document.querySelector(`[role="menu"] [data-action-id="${id}"]`),
    click: (element) => act(async () => element.click()),
    dispose: async () => {
      await act(async () => root.unmount());
      withdraw();
      installed.restore();
    },
  };
}

const ALL = [['visualize'], ['browser'], ['terminal']];

test('the phone header shows find, Visualize and ⋯; the other panels open and close from the ⋯ menu', async () => {
  const view = await mountStrip({ groups: ALL });
  try {
    assert.deepEqual(view.strip(), ['Find in conversation', 'Visualize', 'More']);
    assert.equal(view.more().getAttribute('aria-pressed'), 'false');
    await view.click(view.more());
    assert.deepEqual(view.menuItems(), [
      ['Browser', 'false'],
      ['Terminal', 'false'],
    ]);
    await view.click(view.item('browser'));
    assert.deepEqual(view.calls, [['select', 'browser']]);
    assert.equal(view.item('browser'), null, 'choosing a panel closes the menu');
    // The terminal open: ⋯ tells something under it is open, and its row reads open.
    await view.render('terminal');
    assert.equal(view.more().getAttribute('aria-pressed'), 'true');
    await view.click(view.more());
    assert.deepEqual(view.menuItems(), [
      ['Browser', 'false'],
      ['Terminal', 'true'],
    ]);
    await view.click(view.item('terminal'));
    assert.deepEqual(view.calls.at(-1), ['close']);
  } finally {
    await view.dispose();
  }
});

test('a panel the user hid stays out of ⋯, a session without Visualize has no slot, and nothing under ⋯ drops it', async () => {
  const hidden = await mountStrip({ groups: [['browser'], ['terminal']] });
  try {
    hidden.document.defaultView.localStorage.setItem('mixdog.desktop.hidden-dock-icons.v1', '["browser"]');
    await act(async () =>
      hidden.document.defaultView.dispatchEvent(
        new hidden.document.defaultView.StorageEvent('storage', { key: 'mixdog.desktop.hidden-dock-icons.v1' })
      )
    );
    assert.deepEqual(hidden.strip(), ['Find in conversation', 'More']);
    await hidden.click(hidden.more());
    assert.deepEqual(hidden.menuItems(), [['Terminal', 'false']]);
  } finally {
    hidden.document.defaultView.localStorage.clear();
    await hidden.dispose();
  }
  const bare = await mountStrip({ groups: [['visualize']] });
  try {
    assert.deepEqual(bare.strip(), ['Find in conversation', 'Visualize']);
  } finally {
    await bare.dispose();
  }
});

test('Ego Lite sits right under Browser Use in ⋯ when the PC offers it, and opens the Ego Lite view', async () => {
  const lobby = [{ id: 'main-browser-ego-home', title: 'Ego Lite', url: '', loading: false }];
  const offering = async (list) => {
    const view = await mountStrip({ groups: ALL });
    window.mixdogDesktop = { remoteBrowserTabs: async () => list, onRemoteBrowserTabs: () => () => {} };
    await view.click(view.more());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    return view;
  };
  const { closeEgoRemote, egoRemoteOpen } = await import('./ego-remote-request.ts');
  const offered = await offering(lobby);
  try {
    assert.deepEqual(
      offered.menuItems().map(([label]) => label),
      ['Browser', 'Ego Lite', 'Terminal']
    );
    await offered.click(offered.item('switch-ego-lite'));
    assert.equal(egoRemoteOpen(), true);
    assert.deepEqual(offered.calls, [], 'no dock panel opens for it');
  } finally {
    closeEgoRemote();
    await offered.dispose();
  }
  const refused = await offering([]);
  try {
    assert.equal(refused.item('switch-ego-lite'), null);
  } finally {
    await refused.dispose();
  }
});

test('an unfolded foldable has an Ego Lite button right after Browser Use, and it opens the Ego Lite view', async () => {
  const lobby = [{ id: 'main-browser-ego-home', title: 'Ego Lite', url: '', loading: false }];
  const { closeEgoRemote, egoRemoteOpen } = await import('./ego-remote-request.ts');
  const strip = async (options, check) => {
    const view = await mountStrip({ groups: ALL, coarse: options.userAgent === ANDROID_TABLET, ...options });
    try {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
      await check(view);
    } finally {
      closeEgoRemote();
      view.document.defaultView.localStorage.clear();
      await view.dispose();
    }
  };
  await strip({ userAgent: ANDROID_TABLET, tabs: lobby }, async (view) => {
    assert.deepEqual(view.strip(), ['Find in conversation', 'Visualize', 'Browser', 'Ego Lite', 'Terminal']);
    await view.click(view.document.querySelector('.pane-dock-toggle[data-view="ego-lite"]'));
    assert.equal(egoRemoteOpen(), true);
    assert.deepEqual(view.calls, [], 'no dock panel opens for it');
  });
  await strip({ userAgent: ANDROID_TABLET, tabs: lobby, hidden: ['browser'] }, (view) =>
    assert.deepEqual(view.strip(), ['Find in conversation', 'Visualize', 'Ego Lite', 'Terminal'])
  );
  await strip({ userAgent: ANDROID_TABLET, tabs: lobby, hidden: ['switch-ego-lite'] }, (view) =>
    assert.deepEqual(view.strip(), ['Find in conversation', 'Visualize', 'Browser', 'Terminal'])
  );
  await strip({ userAgent: ANDROID_TABLET, tabs: [] }, (view) =>
    assert.deepEqual(
      view.strip(),
      ['Find in conversation', 'Visualize', 'Browser', 'Terminal'],
      'not offered by the PC'
    )
  );
  await strip({ userAgent: ELECTRON_DESKTOP, tabs: lobby }, (view) =>
    assert.deepEqual(view.strip(), ['Visualize', 'Browser', 'Terminal'], 'the PC itself has no such button')
  );
});

test("the strip's Ego Lite button follows the connected host: it comes with the handshake and leaves with it", async () => {
  const { REMOTE_CONNECTION_READY_EVENT } = await import('./use-remote-browser-stream.ts');
  const lobby = [{ id: 'main-browser-ego-home', title: 'Ego Lite', url: '', loading: false }];
  const view = await mountStrip({ userAgent: ANDROID_TABLET, groups: ALL, coarse: true });
  const { defaultView } = view.document;
  const connect = (api) =>
    act(async () => {
      defaultView.mixdogDesktop = api;
      defaultView.dispatchEvent(new defaultView.Event(REMOTE_CONNECTION_READY_EVENT));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  const offered = () => view.strip().includes('Ego Lite');
  try {
    assert.equal(offered(), false, 'no host has answered yet');
    await connect({ remoteBrowserTabs: async () => lobby, onRemoteBrowserTabs: () => () => {} });
    assert.equal(offered(), true);
    await connect({});
    assert.equal(offered(), false, 'the next host serves no tab list');
    let answer = async () => lobby;
    const flaky = { remoteBrowserTabs: () => answer(), onRemoteBrowserTabs: () => () => {} };
    await connect(flaky);
    assert.equal(offered(), true);
    answer = async () => {
      throw new Error('refused');
    };
    await connect(flaky);
    assert.equal(offered(), false, 'the host did not say it offers Ego Lite');
    let failLost = () => {};
    answer = () =>
      new Promise((_, reject) => {
        failLost = reject;
      });
    await connect(flaky);
    answer = async () => lobby;
    await connect(flaky);
    await act(async () => failLost(new Error('connection lost')));
    assert.equal(offered(), true, 'a request lost with the earlier connection changes nothing');
  } finally {
    await view.dispose();
  }
});

test('a strip without Browser Use, as beside Studio, watches no tabs', async () => {
  let watches = 0;
  const onWatch = () => {
    watches += 1;
  };
  for (const [groups, expected] of [
    [[['terminal']], 0],
    [ALL, 1],
  ]) {
    const view = await mountStrip({ userAgent: ANDROID_TABLET, groups, coarse: true, tabs: [], onWatch });
    try {
      assert.equal(watches, expected);
    } finally {
      await view.dispose();
    }
  }
});

test("the terminal's run dot rides on ⋯ and beside Terminal while a command runs with the terminal closed", async () => {
  const sid = 'sess-overflow';
  const terminalId = `session-terminal:${sid}`;
  const view = await mountStrip({ groups: ALL, sessionId: sid });
  const { handleTerminalRunRequest } = await import('./terminal-command-request.ts');
  const { applyTerminalActivity } = await import('./terminal-activity-store.ts');
  const { releaseSessionTerminalTabs } = await import('./session-terminal-tabs.ts');
  try {
    assert.equal(view.more().querySelector('.pane-dock-dot'), null);
    await act(async () => handleTerminalRunRequest({ sessionId: sid, terminalId }));
    await act(async () => applyTerminalActivity({ id: terminalId, state: 'running' }));
    const dot = view.more().querySelector('.pane-dock-dot');
    assert.ok(dot?.classList.contains('is-running'));
    assert.equal(dot.getAttribute('aria-label'), 'Running a command in the terminal.');
    await view.click(view.more());
    assert.ok(view.item('terminal').querySelector('.pane-dock-dot.is-running'));
    assert.equal(view.item('browser').querySelector('.pane-dock-dot'), null);
  } finally {
    await act(async () => applyTerminalActivity({ id: terminalId, state: null }));
    releaseSessionTerminalTabs(sid);
    await view.dispose();
  }
});

test('desktop and a touch tablet keep every toggle in the strip, with no ⋯', async () => {
  const desktop = await mountStrip({ userAgent: ELECTRON_DESKTOP, groups: ALL });
  try {
    assert.deepEqual(desktop.strip(), ['Visualize', 'Browser', 'Terminal']);
  } finally {
    await desktop.dispose();
  }
  const tablet = await mountStrip({ userAgent: ELECTRON_DESKTOP, groups: ALL, coarse: true });
  try {
    assert.deepEqual(tablet.strip(), ['Find in conversation', 'Visualize', 'Browser', 'Terminal']);
  } finally {
    await tablet.dispose();
  }
});
