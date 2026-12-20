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
    url: 'https://freedog98.asuscomm.com/d/test-host/',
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

test('cover-screen Android Mobile launch switches to fold UI on unfold, survives IME shrink, and reverts on fold', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://freedog98.asuscomm.com/d/test-host/',
  });
  let width = 412;
  let height = 915;
  let screenW = 412;
  let screenH = 915;
  Object.defineProperty(dom.window, 'innerWidth', { get: () => width, configurable: true });
  Object.defineProperty(dom.window, 'innerHeight', { get: () => height, configurable: true });
  Object.defineProperty(dom.window.screen, 'width', { get: () => screenW, configurable: true });
  Object.defineProperty(dom.window.screen, 'height', { get: () => screenH, configurable: true });
  Object.defineProperty(dom.window.navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Linux; Android 16; SM-F966N; wv) AppleWebKit/537.36 Chrome/136.0.0.0 Mobile Safari/537.36',
    configurable: true,
  });
  Object.defineProperty(dom.window.navigator, 'maxTouchPoints', { value: 5, configurable: true });
  const mediaListeners = new Set();
  const evalMedia = (query) => {
    if (query === '(pointer: coarse)') return true;
    const minW = /\(min-width:\s*(\d+)px\)/.exec(query);
    const minH = /\(min-height:\s*(\d+)px\)/.exec(query);
    if (minW && minH) {
      if (width < Number(minW[1]) || height < Number(minH[1])) return false;
      const ratio = width / height;
      const maxAr = /\(max-aspect-ratio:\s*(\d+)\s*\/\s*(\d+)\)/.exec(query);
      if (maxAr && ratio > Number(maxAr[1]) / Number(maxAr[2])) return false;
      const minAr = /\(min-aspect-ratio:\s*(\d+)\s*\/\s*(\d+)\)/.exec(query);
      if (minAr && ratio < Number(minAr[1]) / Number(minAr[2])) return false;
      return true;
    }
    return false;
  };
  dom.window.matchMedia = (query) => ({
    get matches() {
      return evalMedia(query);
    },
    media: query,
    addEventListener(_type, fn) {
      mediaListeners.add(fn);
    },
    removeEventListener(_type, fn) {
      mediaListeners.delete(fn);
    },
  });
  // Disable RAF scheduling so installMobileSurfaceMarker applies synchronously in test.
  dom.window.requestAnimationFrame = undefined;
  dom.window.cancelAnimationFrame = undefined;

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  t.after(() => {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    Object.defineProperty(globalThis, 'navigator', { value: prev.navigator, configurable: true });
    dom.window.close();
  });

  const { installMobileSurfaceMarker, isMobileRemoteSurface, isWideTouchRemoteSurface } = await import(
    './mobile-surface.ts'
  );
  const dispose = installMobileSurfaceMarker();
  try {
    // 1. Launched on cover screen: phone UI with data-mixdog-mobile-tabs.
    assert.equal(isMobileRemoteSurface(), true);
    assert.equal(isWideTouchRemoteSurface(), false);
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);

    // 2. Unfold to Fold 7 inner display (UA still keeps `Mobile`, even if screen lags at cover size):
    width = 728;
    height = 656;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), false);
    assert.equal(isWideTouchRemoteSurface(), true);
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), false);

    // 3. Soft keyboard opens while unfolded (height shrinks to 350px, screen still stale at cover):
    height = 350;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), false, 'IME height shrink must not drop unfolded fold UI');
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), false);

    // 4. Fold back to cover screen: immediately returns to phone UI.
    width = 412;
    height = 915;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), true);
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);

    // 5. Rotate folded cover screen to landscape (915x412): stays phone UI, not fold UI.
    width = 915;
    height = 412;
    screenW = 915;
    screenH = 412;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), true, 'landscape cover/bar phone must keep phone UI');
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);

    // 6. Unfold into narrow split-screen (innerWidth 360, screen 728x656): uses phone UI.
    width = 360;
    height = 656;
    screenW = 728;
    screenH = 656;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), true, 'narrow split-screen on unfolded foldable uses phone UI');
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);

    // 7. Expand split-screen back to full unfolded inner display (even with IME open): fold UI.
    width = 728;
    height = 360;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), false, 'near-square unfolded screen metric enables fold UI even with IME');
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), false);

    // 8. Fold DIRECTLY from unfolded (728x656) into landscape cover screen (915x412) with no portrait step:
    width = 728;
    height = 656;
    screenW = 728;
    screenH = 656;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), false);
    width = 915;
    height = 412;
    screenW = 915;
    screenH = 412;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(
      isMobileRemoteSurface(),
      true,
      'folding directly from unfolded inner display to landscape cover must revert to phone UI'
    );
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);

    // 9. Delayed window.screen metrics during direct fold to landscape cover must NOT relatch 915px:
    width = 728;
    height = 656;
    screenW = 728;
    screenH = 656;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), false);
    // Viewport folds to landscape cover while screen briefly lags at 728x656:
    width = 915;
    height = 412;
    window.dispatchEvent(new dom.window.Event('resize'));
    // Once screen catches up to 915x412, latch must NOT have overwritten 728 -> 915:
    screenW = 915;
    screenH = 412;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(
      isMobileRemoteSurface(),
      true,
      'delayed screen update during fold-to-landscape must still revert to phone UI'
    );
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);

    // 10. Large bar phone with reduced scaling in landscape (1200x570, aspect 2.1:1): stays phone UI.
    width = 1200;
    height = 570;
    screenW = 1200;
    screenH = 570;
    window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isMobileRemoteSurface(), true, '2.1:1 scaled landscape bar phone must keep phone UI');
    assert.equal(document.documentElement.hasAttribute('data-mixdog-mobile-tabs'), true);
  } finally {
    dispose();
  }
});

test('booting on cover screen and unfolding automatically restores the docked fold sidebar', async (t) => {
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { installTestDom } = await import('./test-support/test-dom.mjs');

  let width = 412;
  let height = 915;
  let screenW = 412;
  let screenH = 915;
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><div id="root"></div></body></html>',
    url: 'https://freedog98.asuscomm.com/d/test-host/',
    expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver'],
  });
  t.after(restore);

  Object.defineProperty(dom.window, 'innerWidth', { get: () => width, configurable: true });
  Object.defineProperty(dom.window, 'innerHeight', { get: () => height, configurable: true });
  Object.defineProperty(dom.window.screen, 'width', { get: () => screenW, configurable: true });
  Object.defineProperty(dom.window.screen, 'height', { get: () => screenH, configurable: true });
  Object.defineProperty(dom.window.navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Linux; Android 16; SM-F966N; wv) AppleWebKit/537.36 Chrome/136.0.0.0 Mobile Safari/537.36',
    configurable: true,
  });
  Object.defineProperty(dom.window.navigator, 'maxTouchPoints', { value: 5, configurable: true });

  const listenersByQuery = new Map();
  const evalMedia = (query) => {
    if (query === '(pointer: coarse)') return true;
    if (query === '(max-width: 760px)') return width <= 760;
    if (query === '(max-width: 940px)') return width <= 940;
    const minW = /\(min-width:\s*(\d+)px\)/.exec(query);
    const minH = /\(min-height:\s*(\d+)px\)/.exec(query);
    if (minW && minH) {
      if (width < Number(minW[1]) || height < Number(minH[1])) return false;
      const ratio = width / height;
      const maxAr = /\(max-aspect-ratio:\s*(\d+)\s*\/\s*(\d+)\)/.exec(query);
      if (maxAr && ratio > Number(maxAr[1]) / Number(maxAr[2])) return false;
      const minAr = /\(min-aspect-ratio:\s*(\d+)\s*\/\s*(\d+)\)/.exec(query);
      if (minAr && ratio < Number(minAr[1]) / Number(minAr[2])) return false;
      return true;
    }
    return false;
  };
  dom.window.matchMedia = (query) => ({
    get matches() {
      return evalMedia(query);
    },
    media: query,
    addEventListener(_type, fn) {
      let set = listenersByQuery.get(query);
      if (!set) {
        set = new Set();
        listenersByQuery.set(query, set);
      }
      set.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersByQuery.get(query)?.delete(fn);
    },
  });
  const notifyMedia = () => {
    for (const [query, set] of listenersByQuery) {
      const event = { matches: evalMedia(query), media: query };
      for (const fn of set) fn(event);
    }
  };

  const { useAppShellPanels } = await import('./use-app-shell-panels.ts');
  let latest;
  function Harness() {
    latest = useAppShellPanels('L1');
    return null;
  }
  const root = createRoot(document.getElementById('root'));
  try {
    // Launch folded on cover screen: sidebar starts closed, wideTouchRemote is false.
    act(() => {
      root.render(React.createElement(Harness));
    });
    assert.equal(latest.wideTouchRemote, false);
    assert.equal(latest.sidebarOpen, false);

    // Unfold to Fold 7 inner display (728x656): wideTouchRemote becomes true and docked sidebar opens.
    act(() => {
      width = 728;
      height = 656;
      screenW = 728;
      screenH = 656;
      notifyMedia();
      window.dispatchEvent(new dom.window.Event('resize'));
    });
    assert.equal(latest.wideTouchRemote, true);
    assert.equal(latest.sidebarOpen, true, 'unfolding from cover screen must restore docked sidebar open');

    // Fold back to cover screen: sidebar closes again cleanly.
    act(() => {
      width = 412;
      height = 915;
      screenW = 412;
      screenH = 915;
      notifyMedia();
      window.dispatchEvent(new dom.window.Event('resize'));
    });
    assert.equal(latest.wideTouchRemote, false);
    assert.equal(latest.sidebarOpen, false);
  } finally {
    act(() => root.unmount());
  }
});
