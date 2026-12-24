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
      for (const [query, listeners] of queries) {
        for (const listener of listeners) listener({ matches: matches(query), media: query });
      }
      dom.window.dispatchEvent(new dom.window.Event('resize'));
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

/** The shell panels on a Fold 7 launched on its cover screen, with the real phone marker. */
async function launchShellOnCover(t, savedSidebar) {
  const React = (await import('react')).default;
  const { act } = React;
  const { installTestDom } = await import('./test-support/test-dom.mjs');
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    url: 'https://relay.example.com/d/test-host/',
    expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver'],
  });
  const display = installFoldDisplay(dom);
  const { createRoot } = await import('react-dom/client');
  const { useAppShellPanels } = await import('./use-app-shell-panels.ts');
  const { installMobileSurfaceMarker } = await import('./mobile-surface.ts');
  const { SIDEBAR_OPEN_KEY } = await import('./side-panel-preferences.ts');
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, savedSidebar);
  const removeMarker = installMobileSurfaceMarker();
  const shell = {
    panels: null,
    moveTo: async (...size) => {
      await act(async () => display.moveTo(...size));
      await act(async () => display.runFrames());
    },
    toggleSidebar: (timeStamp) => act(async () => shell.panels.toggleSidebar({ timeStamp })),
    /** What a page closed now leaves saved. */
    savedSidebar: () => {
      window.dispatchEvent(new window.Event('pagehide'));
      return window.localStorage.getItem(SIDEBAR_OPEN_KEY);
    },
  };
  function Harness() {
    shell.panels = useAppShellPanels('L1');
    return null;
  }
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    removeMarker();
    restore();
  });
  await act(async () => root.render(React.createElement(Harness)));
  assert.equal(shell.panels.wideTouchRemote, false);
  assert.equal(shell.panels.sidebarOpen, false, 'the cover-screen drawer starts closed');
  return shell;
}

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
