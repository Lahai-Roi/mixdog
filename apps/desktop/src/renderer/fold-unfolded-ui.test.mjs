import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  favoriteOrderMode,
  resetBotOrder,
  setSharedFavoriteOrderMode,
  setSharedSidebarOrder,
  sharedSidebarOrder,
  SIDEBAR_FAVORITE_PREFIX,
} from './bot-order-store.ts';

function setupFoldUnfoldedDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://relay.example.com/d/test-host/',
  });
  Object.defineProperty(dom.window, 'innerWidth', { value: 690, configurable: true });
  Object.defineProperty(dom.window.navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Linux; Android 15; SM-F956N) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
    configurable: true,
  });
  Object.defineProperty(dom.window.navigator, 'maxTouchPoints', { value: 5, configurable: true });
  dom.window.matchMedia = (query) => ({
    matches: query === '(pointer: coarse)' || query === '(max-width: 760px)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    history: globalThis.history,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  globalThis.history = dom.window.history;
  return {
    dom,
    restore() {
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      Object.defineProperty(globalThis, 'navigator', { value: prev.navigator, configurable: true });
      globalThis.history = prev.history;
      dom.window.close();
    },
  };
}

test('unfolded foldable (690px Android touch) is wideTouchRemote without phone tabs', async (t) => {
  const env = setupFoldUnfoldedDom();
  t.after(() => env.restore());
  const { isMobileDeviceSurface, isMobileRemoteSurface, isWideTouchRemoteSurface } = await import(
    './mobile-surface.ts'
  );
  assert.equal(isMobileRemoteSurface(), false);
  assert.equal(isMobileDeviceSurface(), true);
  assert.equal(isWideTouchRemoteSurface(), true);
});

test('mobile-back arms history sentinel on unfolded foldable without data-mixdog-mobile-tabs', async (t) => {
  const env = setupFoldUnfoldedDom();
  t.after(() => env.restore());
  const { __resetMobileBackForTest, registerMobileBack } = await import('./mobile-back.ts');
  __resetMobileBackForTest();
  assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), false);

  let closed = false;
  const unregister = registerMobileBack(() => {
    closed = true;
  }, 'overlay');
  t.after(() => {
    unregister();
    __resetMobileBackForTest();
  });

  assert.equal(history.state?.mixdogBack, 1, 'sentinel must arm even without phone-tabs marker');
  await new Promise((resolve) => {
    window.addEventListener(
      'popstate',
      () => {
        setTimeout(resolve, 0);
      },
      { once: true }
    );
    history.back();
  });
  assert.equal(closed, true, 'Android Back must close Settings overlay instead of exiting');
});

test('shared favorite order and mode round-trip through bot-order-store', () => {
  resetBotOrder();
  setSharedSidebarOrder(SIDEBAR_FAVORITE_PREFIX, ['sess-freedog', 'sess-lutx']);
  assert.deepEqual(
    sharedSidebarOrder(SIDEBAR_FAVORITE_PREFIX, ['sess-lutx', 'sess-freedog']),
    ['sess-freedog', 'sess-lutx']
  );
  assert.equal(favoriteOrderMode(), null);
  setSharedFavoriteOrderMode('recent');
  assert.equal(favoriteOrderMode(), 'recent');
  setSharedFavoriteOrderMode('custom');
  assert.equal(favoriteOrderMode(), 'custom');
  resetBotOrder();
});

const COVER_LAUNCHED_UA =
  'Mozilla/5.0 (Linux; Android 16; SM-F966N; wv) AppleWebKit/537.36 Chrome/136.0.0.0 Mobile Safari/537.36';

/** Gives `dom` a Fold 7 launched on its cover screen (the UA keeps `Mobile`). `moveTo` puts the window on a display;
 *  `screen` is that display's size and differs from the window only for the soft keyboard and split screen. */
function installFoldDisplay(dom) {
  let view = { width: 412, height: 915 };
  let screen = view;
  const frames = [];
  const queries = new Map();
  const define = (target, key, descriptor) => Object.defineProperty(target, key, { configurable: true, ...descriptor });
  define(dom.window, 'innerWidth', { get: () => view.width });
  define(dom.window, 'innerHeight', { get: () => view.height });
  define(dom.window.screen, 'width', { get: () => screen.width });
  define(dom.window.screen, 'height', { get: () => screen.height });
  define(dom.window.navigator, 'userAgent', { value: COVER_LAUNCHED_UA });
  define(dom.window.navigator, 'maxTouchPoints', { value: 5 });
  dom.window.requestAnimationFrame = (callback) => frames.push(callback);
  dom.window.cancelAnimationFrame = () => {};
  const matches = (query) => {
    const maxWidth = /^\(max-width: (\d+)px\)$/.exec(query);
    return maxWidth ? view.width <= Number(maxWidth[1]) : query === '(pointer: coarse)';
  };
  dom.window.matchMedia = (query) => ({
    get matches() {
      return matches(query);
    },
    media: query,
    addEventListener(_type, listener) {
      if (!queries.has(query)) queries.set(query, new Set());
      queries.get(query).add(listener);
    },
    removeEventListener(_type, listener) {
      queries.get(query)?.delete(listener);
    },
  });
  return {
    moveTo(width, height, display = { width, height }) {
      view = { width, height };
      screen = display;
      dom.window.dispatchEvent(new dom.window.Event('resize'));
      this.runQueries();
    },
    /** The two halves of `moveTo` as a browser delivers them: resize first, media queries after. */
    resizeTo(width, height, display = { width, height }) {
      view = { width, height };
      screen = display;
      dom.window.dispatchEvent(new dom.window.Event('resize'));
    },
    runQueries() {
      for (const [query, listeners] of queries) {
        for (const listener of listeners) listener({ matches: matches(query), media: query });
      }
    },
    runFrames() {
      for (const frame of frames.splice(0)) frame(0);
    },
  };
}

test('a cover-screen launch switches to the fold layout on unfold, keeps it for keyboard and rotation, and reverts on fold', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://relay.example.com/d/test-host/',
  });
  const display = installFoldDisplay(dom);
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  const { installMobileSurfaceMarker, isMobileRemoteSurface, isWideTouchRemoteSurface } = await import(
    './mobile-surface.ts'
  );
  const dispose = installMobileSurfaceMarker();
  t.after(() => {
    dispose();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    Object.defineProperty(globalThis, 'navigator', { value: prev.navigator, configurable: true });
    dom.window.close();
  });
  const expectLayout = (layout, message) => {
    display.runFrames();
    assert.equal(isMobileRemoteSurface(), layout === 'phone', message);
    assert.equal(isWideTouchRemoteSurface(), layout === 'fold', message);
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), layout === 'phone', message);
  };
  const inner = { width: 728, height: 656 };
  const innerTurned = { width: 656, height: 728 };

  expectLayout('phone', 'launched on the cover screen');
  display.moveTo(412, 520, { width: 412, height: 915 });
  expectLayout('phone', 'soft keyboard on the cover screen');
  display.moveTo(915, 412);
  expectLayout('phone', 'cover screen turned sideways');
  display.moveTo(915, 180, { width: 915, height: 412 });
  expectLayout('phone', 'soft keyboard on the sideways cover screen');

  display.moveTo(728, 656);
  expectLayout('fold', 'unfolded');
  display.moveTo(728, 350, inner);
  expectLayout('fold', 'soft keyboard while unfolded');
  display.moveTo(656, 728);
  expectLayout('fold', 'unfolded and turned');
  display.moveTo(656, 400, innerTurned);
  expectLayout('fold', 'soft keyboard while unfolded and turned');

  display.moveTo(360, 656, inner);
  expectLayout('phone', 'narrow split screen while unfolded');
  display.moveTo(728, 360, inner);
  expectLayout('fold', 'split screen closed again, keyboard open');

  display.moveTo(915, 412);
  expectLayout('phone', 'folded straight onto a sideways cover screen');
  display.moveTo(728, 656);
  expectLayout('fold', 'unfolded again');
  display.moveTo(412, 915);
  expectLayout('phone', 'folded');
  display.moveTo(1200, 570);
  expectLayout('phone', 'a large bar phone at reduced scaling, sideways');
});

/** The shell panels on a Fold 7 with the real phone marker, launched on its cover screen unless `at` names another size. */
async function launchShell(t, savedSidebar, at = [412, 915]) {
  const React = (await import('react')).default;
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    url: 'https://relay.example.com/d/test-host/',
    expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver'],
  });
  const display = installFoldDisplay(dom);
  display.moveTo(...at);
  const { createRoot } = await import('react-dom/client');
  const { useAppShellPanels } = await import('./use-app-shell-panels.ts');
  const { useAppMobileInitialClose } = await import('./app-shell-mobile-back.ts');
  const { installMobileSurfaceMarker } = await import('./mobile-surface.ts');
  const { SIDEBAR_OPEN_KEY } = await import('./side-panel-preferences.ts');
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, savedSidebar);
  const removeMarker = installMobileSurfaceMarker();
  const shell = {
    panels: null,
    moveTo: async (...size) => {
      await act(async () => display.resizeTo(...size));
      await act(async () => display.runQueries());
      await act(async () => display.runFrames());
    },
    toggleSidebar: (timeStamp) => act(async () => shell.panels.toggleSidebar({ timeStamp })),
    /** What a page closed now leaves saved. */
    savedSidebar: () => {
      window.dispatchEvent(new window.Event('pagehide'));
      return window.localStorage.getItem(SIDEBAR_OPEN_KEY);
    },
  };
  const noop = () => {};
  function Harness() {
    shell.panels = useAppShellPanels('L1');
    useAppMobileInitialClose({
      applySidebarOpen: shell.panels.applySidebarOpen,
      closeDock: () => noop,
    });
    return null;
  }
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    removeMarker();
    restore();
  });
  await act(async () => root.render(React.createElement(Harness)));
  return shell;
}

async function launchShellOnCover(t, savedSidebar) {
  const shell = await launchShell(t, savedSidebar);
  assert.equal(shell.panels.wideTouchRemote, false);
  assert.equal(shell.panels.sidebarOpen, false, 'the cover-screen drawer starts closed');
  return shell;
}

test('folding straight onto a sideways cover, or starting on one, is no choice about the saved sidebar', async (t) => {
  for (const at of [
    [728, 656],
    [832, 750],
    [915, 412],
  ]) {
    await t.test(`launched at ${at.join('x')}`, async (t) => {
      const shell = await launchShell(t, 'true', at);
      await shell.moveTo(960, 412);
      assert.equal(shell.panels.sidebarOpen, false, 'the drawer is closed on the cover');
      assert.equal(shell.savedSidebar(), 'true');
      await shell.toggleSidebar(1000);
      assert.equal(shell.panels.sidebarOpen, true);
      await shell.moveTo(412, 960);
      await shell.moveTo(960, 412);
      assert.equal(shell.savedSidebar(), 'true');
      await shell.toggleSidebar(2000);
      assert.equal(shell.savedSidebar(), 'true', 'closing the drawer is not saved either');
      await shell.moveTo(832, 750);
      assert.equal(shell.panels.sidebarOpen, true, 'unfolded: docked as saved');
    });
  }
});

test('picking a session on a phone held sideways closes the drawer; a docked sidebar stays', async (t) => {
  const { useCloseSidebarForNavigation } = await import('./app-root/use-app-navigation-shell.ts');
  const shell = await launchShell(t, 'true', [960, 412]);
  await shell.toggleSidebar(1000);
  const React = (await import('react')).default;
  const { createRoot } = await import('react-dom/client');
  const docks = [];
  const paneSideDocks = { setOpen: (leafId, open) => docks.push([leafId, open]) };
  const focusedLeafIdRef = { current: 'L1' };
  let navigate;
  function Navigation() {
    navigate = useCloseSidebarForNavigation(shell.panels.applySidebarOpen, paneSideDocks, focusedLeafIdRef);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await React.act(async () => root.render(React.createElement(Navigation)));
  await React.act(async () => navigate());
  assert.equal(shell.panels.sidebarOpen, false);
  assert.deepEqual(docks, [['L1', false]]);

  await shell.moveTo(728, 656);
  document.documentElement.setAttribute('data-sidebar-docked', '');
  await React.act(async () => navigate());
  assert.equal(shell.panels.sidebarOpen, true);
  await React.act(async () => root.unmount());
});

test('Settings follows the shell: side panels are fixed on a phone at any width and free on an unfolded screen', async (t) => {
  const shell = await launchShell(t, 'true', [960, 412]);
  const React = (await import('react')).default;
  const { createRoot } = await import('react-dom/client');
  const { DisplayPanel } = await import('./settings/general-panel.tsx');
  const { t: translate } = await import('./i18n.ts');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await React.act(async () =>
    root.render(React.createElement(DisplayPanel, { data: {}, pending: '', run: async () => {}, api: {} }))
  );
  const fixed = () => host.querySelector(`button[aria-label="${translate('Side panels')}"]`).disabled;
  assert.equal(fixed(), true, 'a sideways cover');
  await shell.moveTo(750, 832);
  assert.equal(fixed(), false, 'unfolded, 750px wide');
  await shell.moveTo(412, 960);
  assert.equal(fixed(), true, 'folded again');
  await React.act(async () => root.unmount());
});

test('launched on the cover screen, unfolding docks the saved sidebar in both orientations', async (t) => {
  for (const [width, height] of [
    [728, 656],
    [656, 728],
  ]) {
    await t.test(`${width}x${height}`, async (t) => {
      const shell = await launchShellOnCover(t, 'true');
      await shell.moveTo(width, height);
      assert.equal(shell.panels.wideTouchRemote, true);
      assert.equal(shell.panels.sidebarOpen, true, 'unfolded: the saved open sidebar is docked');
      await shell.moveTo(412, 915);
      assert.equal(shell.panels.wideTouchRemote, false);
      assert.equal(shell.panels.sidebarOpen, false, 'folded: the drawer is closed');
      assert.equal(shell.savedSidebar(), 'true', 'folding is not a choice to close it');
      await shell.moveTo(width, height);
      assert.equal(shell.panels.sidebarOpen, true, 'unfolded again: docked again');
    });
  }
});

test('a sidebar saved closed stays closed when a cover-screen launch is unfolded', async (t) => {
  const shell = await launchShellOnCover(t, 'false');
  await shell.moveTo(728, 656);
  assert.equal(shell.panels.wideTouchRemote, true);
  assert.equal(shell.panels.sidebarOpen, false);
  assert.equal(shell.savedSidebar(), 'false');
});

test('a docked sidebar the user closed stays closed through folding and unfolding', async (t) => {
  const shell = await launchShellOnCover(t, 'true');
  await shell.moveTo(728, 656);
  assert.equal(shell.panels.sidebarOpen, true);
  await shell.toggleSidebar(1000);
  assert.equal(shell.panels.sidebarOpen, false);
  assert.equal(shell.savedSidebar(), 'false');
  await shell.moveTo(412, 915);
  await shell.moveTo(728, 656);
  assert.equal(shell.panels.wideTouchRemote, true);
  assert.equal(shell.panels.sidebarOpen, false);
  assert.equal(shell.savedSidebar(), 'false');
});

test('the soft keyboard and rotation leave the docked sidebar as it is', async (t) => {
  const shell = await launchShellOnCover(t, 'true');
  await shell.moveTo(728, 656);
  for (const [width, height, display] of [
    [728, 350, { width: 728, height: 656 }],
    [656, 728],
    [656, 400, { width: 656, height: 728 }],
    [728, 656],
  ]) {
    await shell.moveTo(width, height, display);
    assert.equal(shell.panels.wideTouchRemote, true, `${width}x${height}`);
    assert.equal(shell.panels.sidebarOpen, true, `${width}x${height}`);
  }
  await shell.toggleSidebar(1000);
  await shell.moveTo(728, 350, { width: 728, height: 656 });
  await shell.moveTo(656, 728);
  assert.equal(shell.panels.sidebarOpen, false, 'closed by the user: neither opens it again');
});

/** The real panels, side docks and sidebar hub of one pane on a Fold 7, whose conversation `show` changes. */
async function launchPanels(t, at) {
  const React = (await import('react')).default;
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    url: 'https://relay.example.com/d/test-host/',
    expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver'],
  });
  const display = installFoldDisplay(dom);
  display.moveTo(...at);
  const { createRoot } = await import('react-dom/client');
  const { useAppShellPanels } = await import('./use-app-shell-panels.ts');
  const { useSessionPaneSurfaces } = await import('./use-session-pane-surfaces.ts');
  const { useAppSideDocks } = await import('./use-app-side-docks.ts');
  const { useAppSidebarHub } = await import('./app-root/use-app-sidebar-hub.ts');
  const { installMobileSurfaceMarker } = await import('./mobile-surface.ts');
  const { __resetMobileBackForTest } = await import('./mobile-back.ts');
  __resetMobileBackForTest();
  const removeMarker = installMobileSurfaceMarker();
  const noop = () => {};
  const app = {
    act: (work) => act(async () => work()),
    moveTo: async (...size) => {
      await act(async () => display.resizeTo(...size));
      await act(async () => display.runQueries());
      await act(async () => display.runFrames());
    },
    open: () => ({ dock: app.docks.focusedPaneDockOpen, bottom: app.panels.bottomPanel.open }),
  };
  const focusedLeafIdRef = { current: 'L1' };
  const paneLeavesRef = { current: [] };
  function Harness() {
    const [sessionId, show] = React.useState('s1');
    const leaves = [
      { type: 'leaf', id: 'L1', tabs: [{ kind: 'session', id: sessionId }], activeKey: `session:${sessionId}` },
    ];
    paneLeavesRef.current = leaves;
    const panels = useAppShellPanels('L1');
    const sessionSurfaces = useSessionPaneSurfaces();
    const docks = useAppSideDocks({
      paneWorkspace: { leaves, focusedLeafId: 'L1' },
      sessionSurfaces,
      applySidebarOpen: panels.applySidebarOpen,
    });
    Object.assign(app, { panels, docks, show });
    useAppSidebarHub({
      ...panels,
      ...docks,
      ...sessionSurfaces,
      sessionPaneSurfaces: { pendingBrowserAutoReveal: { current: new Set() } },
      runningAutomationNames: { schedule: new Set(), webhook: new Set() },
      projects: [],
      projectCatalogReady: true,
      selectedProjectPath: '',
      extensionsSection: 'plugins',
      focusedLeafIdRef,
      paneLeavesRef,
      paneLeaves: leaves,
      focusedLeafId: 'L1',
      focusedPaneSelection: leaves[0].tabs[0],
      onboardingOpen: false,
      quickAccessMode: null,
      pendingUnsavedClose: null,
      updateDialogOpen: false,
      updaterState: { status: 'idle' },
      closeSidebarForNavigation: noop,
      setOnboardingOpen: noop,
      setQuickAccessMode: noop,
      cancelPendingTabClose: noop,
      closeDesktopUpdate: noop,
    });
    return null;
  }
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    __resetMobileBackForTest();
    removeMarker();
    restore();
  });
  await act(async () => root.render(React.createElement(Harness)));
  return app;
}

test('unfolding opens the side dock and bottom panel that folding closed, and nothing else', async (t) => {
  const UNFOLDED = [728, 656];
  const COVER = [412, 915];
  const cases = [
    ['side dock', { dock: true, bottom: false }],
    ['bottom panel', { dock: false, bottom: true }],
    ['both', { dock: true, bottom: true }],
    ['neither', { dock: false, bottom: false }],
  ];
  for (const [name, before] of cases) {
    await t.test(name, async (t) => {
      const app = await launchPanels(t, UNFOLDED);
      await app.act(() => {
        if (before.dock) app.docks.paneSideDocks.select('L1', 'sourceControl');
        app.panels.bottomPanel.setOpen(before.bottom);
      });
      assert.deepEqual(app.open(), before);
      await app.moveTo(...COVER);
      assert.deepEqual(app.open(), { dock: false, bottom: false }, 'folded: closed');
      await app.moveTo(...UNFOLDED);
      assert.deepEqual(app.open(), before, 'unfolded again');
      await app.act(() => {
        app.docks.paneSideDocks.setOpen('L1', false);
        app.panels.bottomPanel.setOpen(false);
      });
      await app.moveTo(...COVER);
      await app.moveTo(...UNFOLDED);
      assert.deepEqual(app.open(), { dock: false, bottom: false }, 'closed by the user before the next fold');
    });
  }
  // A foldable set to small text is wider than the bottom sheet's band.
  for (const unfolded of [UNFOLDED, [1000, 900]]) {
    await t.test(`opened and closed again while folded, ${unfolded[0]}px unfolded`, async (t) => {
      const app = await launchPanels(t, unfolded);
      const setAll = (open) =>
        app.act(() => {
          app.panels.applySidebarOpen(open);
          app.docks.paneSideDocks.setOpen('L1', open);
          app.panels.bottomPanel.setOpen(open);
        });
      const all = () => ({ sidebar: app.panels.sidebarOpen, ...app.open() });
      await app.act(() => app.docks.paneSideDocks.select('L1', 'sourceControl'));
      await setAll(true);
      await app.moveTo(...COVER);
      await app.moveTo(...unfolded);
      assert.deepEqual(all(), { sidebar: true, dock: true, bottom: true }, 'folded and unfolded');
      await app.moveTo(...COVER);
      await setAll(true);
      await setAll(false);
      await app.moveTo(...unfolded);
      assert.deepEqual(
        all(),
        { sidebar: true, dock: false, bottom: false },
        'panels closed by the user while folded stay closed; the sidebar follows its saved choice'
      );
    });
  }
  await t.test('opened while folded and left open', async (t) => {
    const app = await launchPanels(t, [1000, 900]);
    await app.moveTo(...COVER);
    await app.act(() => {
      app.docks.paneSideDocks.select('L1', 'sourceControl');
      app.panels.bottomPanel.setOpen(true);
    });
    await app.moveTo(1000, 900);
    assert.deepEqual(app.open(), { dock: true, bottom: true });
  });
  await t.test('closed after unfolding: turning the screen wider opens nothing', async (t) => {
    const app = await launchPanels(t, [800, 1200]);
    await app.act(() => app.panels.bottomPanel.setOpen(true));
    await app.moveTo(...COVER);
    await app.moveTo(800, 1200);
    assert.equal(app.open().bottom, true);
    await app.act(() => app.panels.bottomPanel.setOpen(false));
    await app.moveTo(1200, 800);
    assert.equal(app.open().bottom, false);
  });
  await t.test('turning the unfolded screen narrower and back, and folding onto a sideways cover', async (t) => {
    const app = await launchPanels(t, [1200, 800]);
    await app.act(() => app.panels.bottomPanel.setOpen(true));
    await app.moveTo(800, 1200);
    assert.equal(app.open().bottom, false, 'no sheet over the conversation');
    await app.moveTo(1200, 800);
    assert.equal(app.open().bottom, true);
    await app.moveTo(...COVER);
    await app.moveTo(960, 412);
    assert.equal(app.open().bottom, false, 'the cover held sideways is still the phone');
    await app.moveTo(1200, 800);
    assert.equal(app.open().bottom, true);
  });
  await t.test('launched folded', async (t) => {
    const app = await launchPanels(t, COVER);
    await app.moveTo(...UNFOLDED);
    assert.deepEqual(app.open(), { dock: false, bottom: false });
  });
  await t.test('files of a conversation left on the cover', async (t) => {
    const app = await launchPanels(t, UNFOLDED);
    await app.act(() => app.docks.paneSideDocks.openFile('L1', 'C:/p', 'src/a.ts'));
    assert.equal(app.open().dock, true);
    await app.moveTo(...COVER);
    await app.act(() => app.show('s2'));
    await app.moveTo(...UNFOLDED);
    assert.equal(app.open().dock, false, 'the other conversation had no panel');
  });
});
