import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopPermissionAllowed } from './permission-policy.ts';

test('the trusted desktop renderer can copy text, use camera/microphone and enter fullscreen', () => {
  const renderer = {};
  for (const permission of ['clipboard-sanitized-write', 'media', 'fullscreen']) {
    assert.equal(desktopPermissionAllowed(permission, renderer, renderer), true, permission);
  }
});

test('a trusted window does not confer permissions on opaque origins or the preview frame', () => {
  const renderer = {};
  for (const permission of ['clipboard-sanitized-write', 'media', 'fullscreen']) {
    for (const [details, origin] of [
      [{ isMainFrame: false }, 'null'],
      [{ securityOrigin: 'null' }, undefined],
      [{ isMainFrame: true }, 'mixdog-media://preview-frame'],
      [{}, 'mixdog-media://preview-frame/'],
      [{ isMainFrame: false, requestingUrl: 'mixdog-media://preview-frame/index.html' }, 'file://'],
      [{ isMainFrame: false, requestingUrl: 'https://relay.test/preview-frame?net=none' }, 'https://relay.test'],
      [{ isMainFrame: false, requestingUrl: '/preview-frame' }, undefined],
      [{ isMainFrame: false, requestingUrl: 'http://127.0.0.1:5173/lease/index.html' }, 'about:srcdoc'],
      [{ isMainFrame: false, requestingUrl: 'data:text/html,video' }, undefined],
      [{ isMainFrame: false, requestingUrl: 'blob:https://relay.test/id' }, undefined],
      [{ isMainFrame: false }, undefined],
    ]) {
      assert.equal(desktopPermissionAllowed(permission, renderer, renderer, details, origin), false);
    }
    assert.equal(desktopPermissionAllowed(permission, renderer, renderer, { isMainFrame: true }, 'file://'), true);
  }
});

test('a delegated Visualize HTML video iframe can enter fullscreen but cannot request main-frame permissions', () => {
  const renderer = {};
  const details = { isMainFrame: false, requestingUrl: 'http://127.0.0.1:5173/lease/index.html' };
  assert.equal(desktopPermissionAllowed('fullscreen', renderer, renderer, details), true);
  assert.equal(desktopPermissionAllowed('fullscreen', renderer, renderer, details, 'http://127.0.0.1:5173'), true);
  assert.equal(desktopPermissionAllowed('media', renderer, renderer, details), false);
  assert.equal(desktopPermissionAllowed('clipboard-sanitized-write', renderer, renderer, details), false);
});

test('clipboard reads and unrelated permissions remain denied in the desktop renderer', () => {
  const renderer = {};
  for (const permission of [
    'clipboard-read',
    'deprecated-sync-clipboard-read',
    'geolocation',
    'notifications',
    'openExternal',
    'display-capture',
    'fileSystem',
    'unknown',
  ]) {
    assert.equal(desktopPermissionAllowed(permission, renderer, renderer), false, permission);
  }
});

test('other pages and missing senders cannot obtain desktop copy, media or fullscreen permissions', () => {
  const renderer = {};
  for (const permission of ['clipboard-sanitized-write', 'media', 'fullscreen']) {
    for (const sender of [{}, null, undefined]) {
      assert.equal(desktopPermissionAllowed(permission, sender, renderer), false, permission);
    }
    for (const missing of [null, undefined]) {
      assert.equal(desktopPermissionAllowed(permission, renderer, missing), false, permission);
      assert.equal(desktopPermissionAllowed(permission, missing, missing), false, permission);
    }
  }
});
