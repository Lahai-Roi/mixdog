import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from '../test-support/test-dom.mjs';

function updaterApi() {
  const calls = [];
  const api = {
    calls,
    async readCapabilities(requests) {
      return requests.map(() => ({ ok: true, value: null }));
    },
    async invokeCapability() {
      return { value: null, snapshot: null };
    },
    async listProviderModels() {
      return [];
    },
    async getSnapshot() {
      return null;
    },
    async getUpdaterState() {
      return { status: 'idle' };
    },
    async checkForDesktopUpdate() {
      calls.push(['check']);
      return { status: 'ready', version: '9.1.0' };
    },
    async showDesktopUpdate(confirmed) {
      calls.push(['install', confirmed]);
      return { status: 'installing', version: '9.1.0' };
    },
    subscribeState: () => () => {},
    subscribeUpdaterState: () => () => {},
  };
  return api;
}

const button = (document, text) =>
  [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === text);

test('checking for an update shows the found version, and installing it shows the install', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const { CapabilitySettings, preloadCapabilitySettings } = await import('./CapabilitySettings');
  const api = updaterApi();
  await preloadCapabilitySettings(api);
  await act(async () =>
    root.render(React.createElement(CapabilitySettings, { api, active: true, category: 'system' }))
  );
  await act(async () => button(document, 'Check now').click());
  assert.deepEqual(api.calls, [['check']]);
  assert.ok(button(document, 'Update to v9.1.0'), 'the checked state is shown');
  await act(async () => button(document, 'Update to v9.1.0').click());
  assert.deepEqual(api.calls, [['check'], ['install', false]]);
  assert.match(document.body.textContent, /Installing v9\.1\.0/);
  await act(async () => root.render(null));
});

test('a failed update check leaves the panel usable again', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const { CapabilitySettings, preloadCapabilitySettings } = await import('./CapabilitySettings');
  const api = updaterApi();
  api.checkForDesktopUpdate = async () => {
    api.calls.push(['check']);
    throw new Error('offline');
  };
  await preloadCapabilitySettings(api);
  await act(async () =>
    root.render(React.createElement(CapabilitySettings, { api, active: true, category: 'system' }))
  );
  await act(async () => button(document, 'Check now').click());
  await act(async () => button(document, 'Check now').click());
  assert.deepEqual(api.calls, [['check'], ['check']], 'the pending key is cleared after the failure');
  await act(async () => root.render(null));
});

test('a switch whose save failed shows the stored value again', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const { CapabilitySettings, preloadCapabilitySettings } = await import('./CapabilitySettings');
  const api = updaterApi();
  const saves = [];
  let refuse;
  api.invokeCapability = ({ capability, args }) => {
    if (capability !== 'setWebSearchEnabled') return Promise.resolve({ value: null, snapshot: null });
    saves.push(args);
    return new Promise((_, reject) => {
      refuse = () => reject(new Error('disk full'));
    });
  };
  await preloadCapabilitySettings(api);
  await act(async () => root.render(React.createElement(CapabilitySettings, { api, active: true, category: 'work' })));
  const input = () => document.querySelector('input[aria-label="Web search"]');
  assert.equal(input().checked, true);
  await act(async () => input().click());
  assert.deepEqual(saves, [[false]]);
  assert.equal(input().checked, false, 'the choice shows while it is being saved');
  await act(async () => refuse());
  assert.equal(input().checked, true);
  await act(async () => root.render(null));
});

test("a switch follows its own save alone: another call's failure leaves it, and the stored value stands once it is saved", async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const { CompactSwitch, trackSwitchSave } = await import('./capability-controls');
  const saves = {};
  const row = (name, checked) =>
    React.createElement(CompactSwitch, {
      key: name,
      label: name,
      checked,
      onChange: () =>
        void trackSwitchSave(new Promise((resolve, reject) => (saves[name] = { resolve, reject }))).catch(() => {}),
    });
  const input = (name) => document.querySelector(`input[aria-label="${name}"]`);
  await act(async () => root.render([row('kept', false), row('refused', false)]));
  await act(async () => input('kept').click());
  await act(async () => input('refused').click());
  await act(async () => saves.refused.reject(new Error('disk full')));
  assert.deepEqual([input('kept').checked, input('refused').checked], [true, false]);
  await act(async () => saves.kept.resolve());
  assert.equal(input('kept').checked, false, 'another device changed it back before it was read again');
  await act(async () => root.render(null));
});

test('a saved switch keeps the choice until the settings are read again, then shows what they hold', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const { CapabilitySettings, preloadCapabilitySettings } = await import('./CapabilitySettings');
  const api = updaterApi();
  let reads;
  await preloadCapabilitySettings(api);
  const { readCapabilities } = api;
  api.readCapabilities = async (requests) => {
    await reads;
    return readCapabilities(requests);
  };
  await act(async () => root.render(React.createElement(CapabilitySettings, { api, active: true, category: 'work' })));
  const input = () => document.querySelector('input[aria-label="Web search"]');
  let release;
  reads = new Promise((resolve) => {
    release = resolve;
  });
  await act(async () => input().click());
  assert.equal(input().checked, false, 'no flash of the value from before the save');
  await act(async () => release());
  assert.equal(input().checked, true, 'the stored value, which another device has set back');
  await act(async () => root.render(null));
});

test('Reset to defaults puts the chat text size back with the fonts', async (t) => {
  const { root, document } = installTestDom(t, { rootId: 'root' });
  const { FontsGroup } = await import('./appearance-panel');
  const { getChatTextSize, setChatTextSize } = await import('../chat-text-size-preference');
  await act(async () => setChatTextSize('large') && undefined);
  await act(async () => root.render(React.createElement(FontsGroup)));
  await act(async () => button(document, 'Reset to defaults').click());
  assert.equal(getChatTextSize(), 'default');
  await act(async () => root.render(null));
});
