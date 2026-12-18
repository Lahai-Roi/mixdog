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
