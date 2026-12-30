import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';

import { installTestDom } from './test-support/test-dom.mjs';
import { AppUpdateBanner, phoneAppUpdateView, appUpdateView } from './AppUpdateBanner.tsx';
import { RailUpdateSlot, useRailUpdate } from './RailUpdateSlot.tsx';
import { PhoneUpdatePanel } from './settings/phone-app-update-group.tsx';

const base = { installed: '1.3.2', version: '1.4.0' };

function mount(t, native) {
  const { root, document, window } = installTestDom(t, {
    rootId: 'root',
    expose: ['Event', 'HTMLInputElement', 'HTMLTextAreaElement'],
  });
  if (native) window.mixdogNative = native;
  return { root, document, window };
}

test('android banner follows the native event and drives the bridge', async (t) => {
  let state = { ...base, status: 'available' };
  const calls = [];
  const native = {
    platform: 'android',
    version: '1',
    call: (method, _args) => {
      calls.push(method);
      if (method === 'startAppUpdate') state = { ...base, status: 'downloading', receivedBytes: 1, totalBytes: 2 };
      return Promise.resolve(method === 'openAppUpdateInBrowser' ? true : state);
    },
  };
  const { root, document, window } = mount(t, native);
  await act(async () => root.render(React.createElement(AppUpdateBanner)));
  const banner = document.querySelector('.app-update-banner');
  assert.ok(banner);
  assert.equal(banner.querySelectorAll('.mx-button').length, 1);
  assert.equal(banner.querySelector('.mx-button.is-primary').textContent, 'Update');
  await act(async () => banner.querySelector('.mx-button.is-primary').click());
  assert.ok(calls.includes('startAppUpdate'));
  assert.equal(document.querySelector('.app-update-banner').dataset.kind, 'downloading');
  state = { ...base, status: 'up-to-date' };
  await act(async () => window.dispatchEvent(new window.Event('mixdognativeupdate')));
  assert.equal(document.querySelector('.app-update-banner'), null);
});

function Harness({ desktopState, installDesktop, openSettings }) {
  return React.createElement(RailUpdateSlot, { update: useRailUpdate(desktopState, installDesktop, openSettings) });
}

test('rail slot (desktop): reads the desktop updater', async (t) => {
  const { root, document } = mount(t, undefined);
  const calls = [];
  const opened = [];
  const show = (desktopState) =>
    act(async () =>
      root.render(
        React.createElement(Harness, {
          desktopState,
          installDesktop: () => calls.push('install'),
          openSettings: (s) => opened.push(s),
        })
      )
    );
  const slot = () => document.querySelector('.rail-update-slot');
  for (const status of ['disabled', 'idle', 'checking', 'up-to-date']) {
    await show({ status });
    assert.equal(slot(), null, status);
  }
  await show({ status: 'error', message: 'x' });
  assert.equal(slot(), null);
  await show({ status: 'ready', version: '1.2.7' });
  assert.equal(slot().getAttribute('aria-label'), 'Mixdog v1.2.7 install');
  await act(async () => slot().click());
  assert.deepEqual(calls, ['install']);
  await show({ status: 'downloading', version: '1.2.7', percent: 40 });
  assert.equal(slot().getAttribute('aria-label'), 'Mixdog v1.2.7 downloading 40%');
  await act(async () => slot().click());
  assert.deepEqual(opened, ['update']);
  await show({ status: 'downloading', version: '1.2.7' });
  assert.equal(slot().getAttribute('aria-label'), 'Mixdog v1.2.7 downloading');
  await show({ status: 'available', version: '1.6.0' });
  assert.equal(slot().getAttribute('aria-label'), 'Mixdog v1.6.0 update');
  await act(async () => slot().click());
  assert.deepEqual(opened, ['update', 'update']);
  assert.deepEqual(calls, ['install']);
});

test('settings view mirrors the host updater rows', () => {
  const at = new Date(2026, 9, 19, 9, 48).getTime();
  const view = (state) => {
    const v = phoneAppUpdateView(state, '0.1.17');
    return [v.current, v.latest, v.install.id, v.install.label, v.busy];
  };
  assert.deepEqual(view(null), ['0.1.17', '0.1.17', null, 'Check for update', false]);
  assert.deepEqual(view({ ...base, status: 'up-to-date' }), ['1.3.2', '1.4.0', null, 'Up to date', false]);
  assert.deepEqual(view({ ...base, status: 'checking' }), ['1.3.2', '1.4.0', null, 'Checking for update…', true]);
  assert.deepEqual(
    view({ ...base, status: 'available', auto: true, waiting: true }),
    ['1.3.2', '1.4.0', 'start', 'Update to v1.4.0', false],
    'an automatic download that waits for Wi-Fi can be started over mobile data'
  );
  assert.equal(appUpdateView({ ...base, status: 'available', auto: true, waiting: true }), null, 'and shows no toast');
  // dismissed is ignored: the update can always be started from settings
  assert.deepEqual(view({ ...base, status: 'available', dismissed: true }), [
    '1.3.2',
    '1.4.0',
    'start',
    'Update to v1.4.0',
    false,
  ]);
  assert.deepEqual(view({ ...base, status: 'downloading', auto: true, receivedBytes: 62, totalBytes: 100 }), [
    '1.3.2',
    '1.4.0',
    null,
    'Downloading v1.4.0… 62%',
    true,
  ]);
  assert.deepEqual(view({ ...base, status: 'ready' }), ['1.3.2', '1.4.0', 'install', 'Update to v1.4.0', false]);
  assert.deepEqual(view({ ...base, status: 'installing' }), ['1.3.2', '1.4.0', null, 'Installing v1.4.0…', false]);
  assert.deepEqual(view({ ...base, status: 'failed', error: 'network' }), [
    '1.3.2',
    '1.4.0',
    'start',
    'Try again',
    false,
  ]);
  assert.equal(phoneAppUpdateView({ ...base, status: 'failed' }).note, "Couldn't download the update");
  const failedCheck = phoneAppUpdateView({
    installed: '1.3.2',
    status: 'idle',
    lastCheckError: 'network',
    lastCheckAt: at,
  });
  assert.match(failedCheck.note, /^Couldn't check for updates · last tried .*9:48/u);
  assert.equal(
    phoneAppUpdateView({ installed: '1.3.2', status: 'idle', lastCheckError: 'network' }).note,
    "Couldn't check for updates"
  );
  assert.equal(phoneAppUpdateView({ ...base, status: 'up-to-date' }).note, '');
});

test('an update that waits for Wi-Fi: Check now works, and the rail offers it instead of a download at 0%', async (t) => {
  const waits = { ...base, status: 'available', auto: true, waiting: true, receivedBytes: 0, totalBytes: 4 };
  const calls = [];
  const native = {
    platform: 'android',
    version: '1.3.2',
    call: (method, args) => {
      calls.push([method, args]);
      return Promise.resolve(method === 'startAppUpdate' ? { ...base, status: 'downloading' } : waits);
    },
  };
  const { root, document } = mount(t, native);
  let rail;
  function Both() {
    rail = useRailUpdate(undefined, undefined, () => {});
    return React.createElement(PhoneUpdatePanel);
  }
  await act(async () => root.render(React.createElement(Both)));
  assert.equal(rail.kind, 'available');
  const check = document.querySelector('.settings-resource-actions button');
  assert.equal(check.disabled, false);
  await act(async () => check.click());
  assert.deepEqual(calls.at(-1), ['getAppUpdate', { check: true }]);
  await act(async () => rail.press());
  assert.equal(calls.at(-1)[0], 'startAppUpdate');
});
