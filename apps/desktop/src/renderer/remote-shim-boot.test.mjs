import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

// The phone API installs itself only where nothing else provides window.mixdogDesktop: a relay-served page. Inside the desktop app the
// preload exposes the host half and the window composes the API afterwards, so the install must do nothing there.
test('the phone API is not installed in a window that has the desktop host half', async () => {
  const previous = { window: globalThis.window, WebSocket: globalThis.WebSocket };
  const host = {};
  globalThis.window = { mixdogDesktopHost: host };
  globalThis.WebSocket = class {};
  try {
    const { installPhoneShim } = await import('./remote-shim-boot.ts');
    installPhoneShim([]);
    assert.equal(globalThis.window.mixdogDesktop, undefined);
    assert.equal(globalThis.window.mixdogDesktopHost, host);
  } finally {
    globalThis.window = previous.window;
    globalThis.WebSocket = previous.WebSocket;
  }
});

test('a permission granted after the start still gets the renewals the worker reports, once', async (t) => {
  const worker = new EventTarget();
  installTestDom(t, {
    jsdom: { url: 'https://relay.test/d/device/' },
    expose: ['localStorage', 'location'],
    globals: {
      WebSocket: class {},
      Notification: { permission: 'default' },
      navigator: { serviceWorker: worker, userAgent: '' },
    },
    actEnvironment: false,
  });
  const context = {
    token: 'token',
    e2eePairing: {},
    pairingKeys: { claim: 'claim' },
    backgroundSuspended: true,
    showPairingScreen() {},
  };
  const installed = [];
  t.mock.module('./remote-shim-state.ts', {
    namedExports: { REMOTE_CONNECTION_READY_EVENT: 'ready', createRemoteShimContext: () => context },
  });
  t.mock.module('./remote-stored-view.ts', {
    namedExports: { installStoredView: () => ({ forget() {}, restore: async () => {} }) },
  });
  t.mock.module('./remote-shim-pairing.ts', { namedExports: { installRemotePairing() {} } });
  t.mock.module('./push-notification-bridge.ts', {
    namedExports: { installPushSubscriptionSync: (...args) => installed.push(args) },
  });
  t.mock.module('./native-push-bridge.ts', {
    namedExports: { REMOTE_NATIVE_PUSH_GLOBAL: 'push', createNativePushHost: () => ({}), installNativePushBridge() {} },
  });
  t.mock.module('./remote-shim-phone.ts', { namedExports: { createPhoneApi: () => ({}) } });
  const { installPhoneShim } = await import('./remote-shim-boot.ts?granted');
  installPhoneShim([]);
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  window.dispatchEvent(new window.Event('ready'));
  worker.dispatchEvent(new Event('message'));
  await settled();
  assert.equal(installed.length, 0, 'nothing is loaded for a page that may not notify');
  Notification.permission = 'granted';
  worker.dispatchEvent(new Event('message'));
  await settled();
  assert.equal(installed.length, 1);
  assert.equal(installed[0][5], true, 'it states the subscription at once');
  window.dispatchEvent(new window.Event('ready'));
  worker.dispatchEvent(new Event('message'));
  await settled();
  assert.equal(installed.length, 1);
});
