// Settings → System → Settings backup: file → dry-run preview → section choice
// → apply, against a mocked core (instructions group `settings`, id `bundle`).
import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { installTestDom } from '../test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
  expose: ['HTMLElement', 'Event', 'MouseEvent'],
});
globalThis.React = React;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const { createRoot } = await import('react-dom/client');
const { SettingsBundleGroup } = await import('./settings-bundle-panel.tsx');
const { BUNDLE_FILE_MAX_BYTES, CLIENT_BACKUP_KEY, CLIENT_VALUE_MAX_BYTES } = await import('./settings-bundle-contract.ts');
const { sizedCall } = await import('../core-direct/sized-call.ts');
const BUNDLE = {
  format: 'freedog-settings-bundle',
  schemaVersion: 1,
  exportedAt: '2026-12-18T07:00:00Z',
  app: { name: 'Freedog', version: '1.5.7', defaultsVersion: 3 },
  sections: {
    routes: { lead: 'b' },
    general: {},
    harness: {},
    client: { storage: { 'mixdog.desktop.chat-text-size.v1': 'small', 'mixdog.remote-token': 'stolen' } },
  },
};

// The core gets the bundle as text, without the section that is this device's own.
const { client: _client, ...CORE_SECTIONS } = BUNDLE.sections;
const CORE_BUNDLE_TEXT = JSON.stringify({ ...BUNDLE, sections: CORE_SECTIONS });

const PREVIEW = {
  preview: {
    sections: [
      { id: 'routes', status: 'change', changes: [{ key: 'lead', before: 'a', after: 'b' }] },
      { id: 'general', status: 'same', changes: [] },
      { id: 'harness', status: 'refused', reason: 'desktopOnly', changes: [{ key: 'presets', after: ['lite'] }] },
    ],
    skipped: [],
    warnings: [],
  },
  revision: 'rev-1',
};

function fixtureRun(calls, overrides = {}) {
  return async (capability, args, key, refresh, silent, errorMode) => {
    calls.push({ capability, input: args[0], key, refresh, silent, errorMode });
    const input = args[0];
    if (overrides[capability]) return overrides[capability](input, calls);
    if (capability === 'saveInstructionFile' && input.dryRun) return PREVIEW;
    if (capability === 'saveInstructionFile') {
      return { applied: input.sections, archive: 'C:/data/settings/archive/20261218', revision: 'rev-2' };
    }
    return undefined;
  };
}

async function mount({ run }) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  const notices = [];
  const confirms = [];
  const context = {
    run,
    pending: '',
    notice: (message, tone) => notices.push([message, tone]),
    confirm: (options) => confirms.push(options),
  };
  await act(async () => root.render(React.createElement(SettingsBundleGroup, { context })));
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return {
    host,
    notices,
    confirms,
    click: (node) => act(async () => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))),
    pick: async (text, name = 'freedog-settings.json') => {
      const input = host.querySelector('input[type="file"]');
      Object.defineProperty(input, 'files', { configurable: true, value: [{ name, text: async () => text }] });
      await act(async () => input.dispatchEvent(new dom.window.Event('change', { bubbles: true })));
      await settle();
    },
    confirmLast: async () => {
      await act(async () => confirms.at(-1).onConfirm());
      await settle();
    },
    unmount: () => act(async () => root.unmount()),
  };
}

const button = (host, text) => [...host.querySelectorAll('button')].find((node) => node.textContent === text);
const section = (host, id) => host.querySelector(`.settings-bundle-section[data-section="${id}"]`);
const checkbox = (host, id) => section(host, id).querySelector('input[type="checkbox"]');

test.beforeEach(() => window.localStorage.clear());

test('the group says secrets are never included and that a backup comes first', async () => {
  const { host, unmount } = await mount({ run: fixtureRun([]) });
  assert.match(host.textContent, /API keys, logins, cookies and SSH or pairing keys are never included/);
  assert.match(host.textContent, /backed up automatically before the import/);
  assert.ok(button(host, 'Export'));
  assert.ok(button(host, 'Choose file'));
  await unmount();
});

test('a file that is not a settings bundle is refused before the core is asked', async () => {
  const calls = [];
  const { host, pick, unmount } = await mount({ run: fixtureRun(calls) });
  await pick('{"format":"something-else"}');
  assert.match(host.querySelector('[role="alert"]').textContent, /not a Freedog settings file/);
  await pick(JSON.stringify({ ...BUNDLE, schemaVersion: 2 }));
  assert.match(host.querySelector('[role="alert"]').textContent, /newer version of Freedog/);
  assert.deepEqual(calls, []);
  await unmount();
});

test('the preview lists every section; PC-only parts cannot be picked and change sections start picked', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  const calls = [];
  const { host, pick, unmount } = await mount({ run: fixtureRun(calls) });
  await pick(JSON.stringify(BUNDLE));

  assert.deepEqual(calls[0], {
    capability: 'saveInstructionFile',
    input: { group: 'settings', id: 'bundle', bundle: CORE_BUNDLE_TEXT, dryRun: true },
    key: 'settings-bundle-preview',
    refresh: false,
    silent: true,
    errorMode: 'throw',
  });
  assert.deepEqual(
    [...host.querySelectorAll('.settings-bundle-section')].map((node) => node.dataset.section),
    ['routes', 'harness', 'general', 'client']
  );
  assert.match(section(host, 'routes').textContent, /Changes: 1/);
  assert.match(section(host, 'harness').textContent, /PC only/);
  assert.match(section(host, 'client').textContent, /This device only/);
  assert.equal(checkbox(host, 'routes').checked, true);
  assert.equal(checkbox(host, 'client').checked, true);
  assert.equal(checkbox(host, 'general').checked, false);
  assert.equal(checkbox(host, 'harness').checked, false);
  assert.equal(checkbox(host, 'harness').disabled, true);
  const clientChanges = section(host, 'client').querySelector('details').textContent;
  assert.match(clientChanges, /mixdog\.desktop\.chat-text-size\.v1/);
  assert.match(clientChanges, /large/);
  assert.doesNotMatch(clientChanges, /remote-token/, 'a pairing key in the file is never shown or applied');
  await unmount();
});

test('changes show their real before → after values, and a member the merge drops shows as removed', async () => {
  const general = {
    id: 'general',
    status: 'change',
    changes: [
      { key: 'compaction.autoCompactTokenLimit', before: 120000, after: 180000 },
      { key: 'notifications.sound', before: false, after: true },
      { key: 'profile.nickname', before: '', after: 'Hasu' },
    ],
  };
  const routes = {
    id: 'routes',
    status: 'change',
    changes: [{ key: 'lead.fast', before: true }],
  };
  const run = fixtureRun([], {
    saveInstructionFile: () => ({ ...PREVIEW, preview: { ...PREVIEW.preview, sections: [general, routes] } }),
  });
  const { host, pick, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  const rows = (id) =>
    [...section(host, id).querySelectorAll('.settings-bundle-changes li')].map((row) => [
      row.querySelector('code').textContent,
      row.querySelector('.settings-bundle-before').textContent,
      row.querySelector('.settings-bundle-after').textContent,
    ]);
  assert.match(section(host, 'general').textContent, /Changes: 3/);
  assert.deepEqual(rows('general'), [
    ['compaction.autoCompactTokenLimit', '120000', '180000'],
    ['notifications.sound', 'false', 'true'],
    ['profile.nickname', '""', 'Hasu'],
  ]);
  assert.doesNotMatch(section(host, 'general').textContent, /\(removed\)/);
  assert.match(section(host, 'routes').textContent, /Changes: 1/);
  assert.deepEqual(rows('routes'), [['lead.fast', 'true', '(removed)']]);
  await unmount();
});

test('confirming applies the picked core sections with the preview revision, then the client section', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  const calls = [];
  let clientAtApply;
  const run = fixtureRun(calls, {
    saveInstructionFile: (input) => {
      if (input.dryRun) return PREVIEW;
      clientAtApply = window.localStorage.getItem('mixdog.desktop.chat-text-size.v1');
      return { applied: input.sections, archive: 'C:/data/settings/archive/20261218', revision: 'rev-2' };
    },
  });
  const { host, pick, click, confirms, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  assert.equal(confirms.length, 1);
  assert.match(confirms[0].description, /backed up automatically first/);
  await confirmLast();

  const apply = calls.at(-1);
  assert.deepEqual(apply.input, {
    group: 'settings',
    id: 'bundle',
    bundle: CORE_BUNDLE_TEXT,
    dryRun: false,
    sections: ['routes'],
    expectedRevision: 'rev-1',
  });
  assert.equal(apply.refresh, true, 'the settings are re-read after the import');
  assert.equal(clientAtApply, 'large', 'this device changes only after the core import succeeded');
  assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), 'small');
  assert.equal(window.localStorage.getItem('mixdog.remote-token'), null);
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem(CLIENT_BACKUP_KEY)).backups.map((backup) => backup.values),
    [{ 'mixdog.desktop.chat-text-size.v1': 'large' }]
  );
  const outcome = host.querySelector('.settings-bundle-outcome').textContent;
  assert.match(outcome, /Imported: Models, roles and fallbacks, Display preferences on this device/);
  assert.match(outcome, /C:\/data\/settings\/archive\/20261218/);
  assert.equal(host.querySelector('.settings-bundle-section'), null);
  await unmount();
});

test('only the client section picked: the core is not asked to apply anything', async () => {
  const calls = [];
  const { host, pick, click, confirmLast, unmount } = await mount({ run: fixtureRun(calls) });
  await pick(JSON.stringify(BUNDLE));
  await click(checkbox(host, 'routes'));
  assert.equal(checkbox(host, 'routes').checked, false);
  await click(button(host, 'Import selected'));
  await confirmLast();
  assert.equal(calls.filter((call) => call.input?.dryRun === false).length, 0);
  assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), 'small');
  await unmount();
});

test('a core section that fails leaves this device untouched and names the failure', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  const calls = [];
  const run = fixtureRun(calls, {
    saveInstructionFile: (input) =>
      input.dryRun
        ? PREVIEW
        : { applied: [], failed: { section: 'routes', message: 'disk full' }, archive: 'C:/a', revision: 'rev-1' },
  });
  const { host, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();
  assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), 'large');
  assert.equal(window.localStorage.getItem(CLIENT_BACKUP_KEY), null);
  const outcome = host.querySelector('.settings-bundle-outcome').textContent;
  assert.match(outcome, /Not imported: Models, roles and fallbacks \(disk full\)/);
  assert.match(outcome, /left as they were/);
  await unmount();
});

test('a stale revision re-runs the preview instead of overwriting newer settings', async () => {
  const calls = [];
  let applies = 0;
  const run = fixtureRun(calls, {
    saveInstructionFile: (input) => {
      if (input.dryRun) return { ...PREVIEW, revision: applies ? 'rev-9' : 'rev-1' };
      applies += 1;
      throw new Error('INSTRUCTION_FILE_CONFLICT: settings changed');
    },
  });
  const { host, notices, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();
  assert.deepEqual(
    calls.map((call) => call.input.dryRun),
    [true, false, true]
  );
  assert.equal(notices.at(-1)[1], 'warn');
  assert.match(notices.at(-1)[0], /changed while you were reviewing/);
  assert.ok(section(host, 'routes'), 'the refreshed preview is shown');
  assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), null, 'nothing was applied');

  await click(button(host, 'Import selected'));
  await confirmLast();
  assert.equal(calls.filter((call) => call.input.dryRun === false).at(-1).input.expectedRevision, 'rev-9');
  await unmount();
});

test('a conflict the core reports part-way re-runs the preview and names what was already imported', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  const calls = [];
  const twoChanges = {
    ...PREVIEW,
    preview: {
      ...PREVIEW.preview,
      sections: [PREVIEW.preview.sections[0], { id: 'general', status: 'change', changes: [{ key: 'a', after: 1 }] }],
    },
  };
  let applies = 0;
  const run = fixtureRun(calls, {
    saveInstructionFile: (input) => {
      if (input.dryRun) return { ...twoChanges, revision: applies ? 'rev-9' : 'rev-1' };
      applies += 1;
      return {
        applied: ['routes'],
        failed: { section: 'general', message: 'INSTRUCTION_FILE_CONFLICT: config.json changed' },
        archive: 'C:/a',
        revision: 'rev-9',
      };
    },
  });
  const { host, notices, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();

  assert.deepEqual(
    calls.map((call) => call.input.dryRun),
    [true, false, true]
  );
  assert.equal(notices.at(-1)[1], 'warn');
  assert.match(notices.at(-1)[0], /changed while you were reviewing/);
  assert.match(
    host.querySelector('.settings-bundle-review').textContent,
    /Already imported before the settings changed: Models, roles and fallbacks/
  );
  assert.equal(host.querySelector('.settings-bundle-outcome'), null, 'no final result yet');
  assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), 'large', 'this device is untouched');
  assert.equal(window.localStorage.getItem(CLIENT_BACKUP_KEY), null);
  await unmount();
});

test('an older core without the bundle says so instead of failing silently', async () => {
  const run = fixtureRun([], { saveInstructionFile: () => ({ group: 'settings', id: 'bundle' }) });
  const { host, pick, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  assert.match(host.querySelector('[role="alert"]').textContent, /cannot import settings yet/);
  await unmount();
});

test('a core from before the bundle came as text says that Freedog on the PC must be updated', async () => {
  const { directError } = await import('../core-direct/errors.ts');
  const { phoneCallError } = await import('../remote-protocol-scm.ts');
  const rpc = (data) =>
    Object.assign(new Error('refused'), { detail: { kind: 'rpc', code: -32000, message: 'refused', data } });
  const older = {
    small: rpc({
      reason: 'domainError',
      domain: 'instructions',
      code: 'SETTINGS_BUNDLE_REFUSED',
      message: 'SETTINGS_BUNDLE_REFUSED: the bundle must be an object',
    }),
    large: rpc({ reason: 'invalidParams', path: '/input/bundle', expected: 'a string' }),
  };
  const other = rpc({
    reason: 'domainError',
    domain: 'instructions',
    code: 'SETTINGS_BUNDLE_REFUSED',
    message: 'SETTINGS_BUNDLE_REFUSED: section routes cannot be imported',
  });
  for (const shown of [directError, phoneCallError]) {
    for (const [failure, expected] of [
      [older.small, /Update Freedog on the PC/],
      [older.large, /Update Freedog on the PC/],
      [other, /Could not preview the import: .*section routes cannot be imported/],
    ]) {
      const run = fixtureRun([], {
        saveInstructionFile: () => {
          throw shown(failure);
        },
      });
      const { host, pick, unmount } = await mount({ run });
      await pick(JSON.stringify(BUNDLE));
      assert.match(host.querySelector('[role="alert"]').textContent, expected);
      await unmount();
    }
  }
});

test('files larger than 8 MiB are rejected before reading or parsing', async () => {
  const calls = [];
  let textCalls = 0;
  const { host, unmount } = await mount({ run: fixtureRun(calls) });
  const input = host.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [
      {
        name: 'huge.json',
        size: BUNDLE_FILE_MAX_BYTES + 1,
        text: async () => {
          textCalls += 1;
          return JSON.stringify(BUNDLE);
        },
      },
    ],
  });
  await act(async () => input.dispatchEvent(new dom.window.Event('change', { bubbles: true })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

  assert.equal(textCalls, 0);
  assert.deepEqual(calls, []);
  assert.match(host.querySelector('[role="alert"]').textContent, /too large/i);
  await unmount();
});

test('invalid sections display their reason and oversized client preferences are marked invalid', async () => {
  const invalidRoutes = {
    ...PREVIEW,
    preview: {
      ...PREVIEW.preview,
      sections: [{ id: 'routes', status: 'invalid', reason: 'Invalid routes schema', changes: [] }],
    },
  };
  const oversizedBundle = {
    ...BUNDLE,
    sections: {
      ...BUNDLE.sections,
      client: { storage: { 'mixdog.desktop.skin.v1': 'x'.repeat(CLIENT_VALUE_MAX_BYTES + 1) } },
    },
  };
  const { host, pick, unmount } = await mount({
    run: fixtureRun([], { saveInstructionFile: () => invalidRoutes }),
  });
  await pick(JSON.stringify(oversizedBundle));

  assert.match(section(host, 'routes').textContent, /Invalid routes schema/);
  assert.equal(checkbox(host, 'routes').disabled, true);
  assert.equal(section(host, 'client').dataset.status, 'invalid');
  assert.match(section(host, 'client').textContent, /exceed the size limit/i);
  assert.equal(checkbox(host, 'client').disabled, true);
  await unmount();
});

test('export and import warnings are displayed in the UI', async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:https://mixdog.test/export';
  URL.revokeObjectURL = () => {};
  try {
    const run = fixtureRun([], {
      getInstructionFile: () => ({
        group: 'settings',
        id: 'bundle',
        bundle: BUNDLE,
        revision: 'r1',
        warnings: ['style/broken.md: unreadable, left out'],
      }),
      saveInstructionFile: (input) =>
        input.dryRun
          ? PREVIEW
          : {
              applied: input.sections,
              archive: 'C:/data/settings/archive/20261218',
              warnings: ['C:/data/settings/archive/20261218/meta.json: not written'],
              revision: 'rev-2',
            },
    });
    const { host, notices, pick, click, confirmLast, unmount } = await mount({ run });

    await click(button(host, 'Export'));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(host.textContent, /style\/broken\.md: unreadable, left out/);
    assert.equal(notices.at(-1)[1], 'warn');

    await pick(JSON.stringify(BUNDLE));
    await click(button(host, 'Import selected'));
    await confirmLast();
    assert.match(
      host.querySelector('.settings-bundle-outcome').textContent,
      /C:\/data\/settings\/archive\/20261218\/meta\.json: not written/
    );
    await unmount();
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test('conflict retry preserves the archive path and warnings alongside the refreshed preview', async () => {
  const calls = [];
  let applies = 0;
  const run = fixtureRun(calls, {
    saveInstructionFile: (input) => {
      if (input.dryRun) return { ...PREVIEW, revision: applies ? 'rev-9' : 'rev-1' };
      applies += 1;
      return {
        applied: ['routes'],
        failed: { section: 'general', message: 'INSTRUCTION_FILE_CONFLICT: config.json changed' },
        archive: 'C:/data/archive/conflict-1',
        warnings: ['C:/data/archive/conflict-1/meta.json: permission denied'],
        revision: 'rev-9',
      };
    },
  });
  const { host, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();

  const reviewText = host.querySelector('.settings-bundle-review').textContent;
  assert.match(reviewText, /C:\/data\/archive\/conflict-1/);
  assert.match(reviewText, /C:\/data\/archive\/conflict-1\/meta\.json: permission denied/);
  assert.match(reviewText, /Already imported before the settings changed: Models, roles and fallbacks/);
  await unmount();
});

test('a QuotaExceededError while writing device preferences rolls back partial writes', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  const twoClientBundle = {
    ...BUNDLE,
    sections: {
      ...BUNDLE.sections,
      client: {
        storage: {
          'mixdog.desktop.chat-text-size.v1': 'small',
          'mixdog.desktop.link-preview.v1': 'off',
        },
      },
    },
  };
  const proto = Object.getPrototypeOf(window.localStorage);
  const originalSetItem = proto.setItem;
  proto.setItem = function (key, value) {
    if (key === 'mixdog.desktop.link-preview.v1') throw new Error('QuotaExceededError');
    return originalSetItem.call(this, key, value);
  };
  try {
    const { host, pick, click, confirmLast, unmount } = await mount({ run: fixtureRun([]) });
    await pick(JSON.stringify(twoClientBundle));
    await click(checkbox(host, 'routes'));
    await click(button(host, 'Import selected'));
    await confirmLast();

    assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), 'large');
    assert.equal(window.localStorage.getItem('mixdog.desktop.link-preview.v1'), null);
    assert.equal(window.localStorage.getItem(CLIENT_BACKUP_KEY), null);
    assert.match(host.querySelector('.settings-bundle-outcome').textContent, /QuotaExceededError/);
    await unmount();
  } finally {
    proto.setItem = originalSetItem;
  }
});

test('concurrent device preference changes refuse to overwrite and refresh the preview', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  const calls = [];
  const { host, notices, pick, click, confirmLast, unmount } = await mount({ run: fixtureRun(calls) });
  await pick(JSON.stringify(BUNDLE));

  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'medium');
  await click(button(host, 'Import selected'));
  await confirmLast();

  assert.equal(window.localStorage.getItem('mixdog.desktop.chat-text-size.v1'), 'medium');
  assert.equal(window.localStorage.getItem(CLIENT_BACKUP_KEY), null);
  assert.equal(calls.filter((call) => call.input?.dryRun === false).length, 0);
  assert.equal(notices.at(-1)[1], 'warn');
  assert.match(section(host, 'client').querySelector('details').textContent, /medium/);
  await unmount();
});

test('export omits oversized client preferences with a warning and rejects bundles over 8 MiB', async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const blobs = [];
  URL.createObjectURL = (file) => {
    blobs.push(file);
    return 'blob:https://mixdog.test/export';
  };
  URL.revokeObjectURL = () => {};
  try {
    window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'small');
    window.localStorage.setItem('mixdog.desktop.skin.v1', 's'.repeat(CLIENT_VALUE_MAX_BYTES + 1));
    let returnHuge = false;
    const run = fixtureRun([], {
      getInstructionFile: () => ({
        group: 'settings',
        id: 'bundle',
        bundle: returnHuge
          ? { ...BUNDLE, sections: { ...BUNDLE.sections, general: { blob: 'z'.repeat(BUNDLE_FILE_MAX_BYTES) } } }
          : BUNDLE,
        revision: 'r1',
        warnings: [],
      }),
    });
    const { host, notices, click, unmount } = await mount({ run });

    await click(button(host, 'Export'));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(blobs.length, 1);
    assert.match(host.textContent, /client\.mixdog\.desktop\.skin\.v1: larger than 512 KB, left out/);
    assert.equal(notices.at(-1)[1], 'warn');
    const exportedJson = JSON.parse(await blobs[0].text());
    assert.equal(exportedJson.sections.client.storage['mixdog.desktop.skin.v1'], undefined);
    assert.equal(exportedJson.sections.client.storage['mixdog.desktop.chat-text-size.v1'], 'small');

    returnHuge = true;
    await click(button(host, 'Export'));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(blobs.length, 1, 'oversized bundle is never downloaded');
    assert.match(host.querySelector('[role="alert"]').textContent, /too large to export/i);
    await unmount();
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test('accumulated archive paths and warnings survive a failed preview refresh and subsequent successful retry', async () => {
  let stage = 'initial';
  const run = fixtureRun([], {
    saveInstructionFile: (input) => {
      if (input.dryRun) {
        if (stage === 'fail-refresh') throw new Error('network lost');
        return { ...PREVIEW, revision: stage === 'initial' ? 'rev-1' : 'rev-9' };
      }
      if (stage === 'initial') {
        stage = 'fail-refresh';
        return {
          applied: ['routes'],
          failed: { section: 'general', message: 'INSTRUCTION_FILE_CONFLICT: config changed' },
          archive: 'C:/data/archive/conflict-1',
          warnings: ['C:/data/archive/conflict-1/meta.json: locked'],
          revision: 'rev-9',
        };
      }
      return {
        applied: ['routes'],
        archive: 'C:/data/archive/retry-2',
        warnings: ['C:/data/archive/retry-2/meta.json: notice'],
        revision: 'rev-10',
      };
    },
  });
  const { host, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();

  assert.match(host.querySelector('[role="alert"]').textContent, /network lost/);
  assert.match(host.textContent, /C:\/data\/archive\/conflict-1/);
  assert.match(host.textContent, /C:\/data\/archive\/conflict-1\/meta\.json: locked/);

  stage = 'retry';
  await pick(JSON.stringify(BUNDLE));
  assert.doesNotMatch(host.textContent, /C:\/data\/archive\/conflict-1/, 'fresh file pick resets prior history');

  stage = 'initial';
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();
  stage = 'retry';

  // Trigger a second conflict directly on a refreshed preview, then succeed on the retry.
  const runRetry = fixtureRun([], {
    saveInstructionFile: (input) => {
      if (input.dryRun) return { ...PREVIEW, revision: stage === 'initial' ? 'rev-1' : 'rev-9' };
      if (stage === 'initial') {
        stage = 'retry';
        return {
          applied: ['routes'],
          failed: { section: 'general', message: 'INSTRUCTION_FILE_CONFLICT: config changed' },
          archive: 'C:/data/archive/conflict-a',
          warnings: ['warning-a'],
          revision: 'rev-9',
        };
      }
      return {
        applied: ['routes'],
        archive: 'C:/data/archive/success-b',
        warnings: ['warning-b'],
        revision: 'rev-10',
      };
    },
  });
  stage = 'initial';
  const second = await mount({ run: runRetry });
  await second.pick(JSON.stringify(BUNDLE));
  await second.click(button(second.host, 'Import selected'));
  await second.confirmLast();
  await second.click(button(second.host, 'Import selected'));
  await second.confirmLast();

  const outcomeText = second.host.querySelector('.settings-bundle-outcome').textContent;
  assert.match(outcomeText, /C:\/data\/archive\/conflict-a/);
  assert.match(outcomeText, /C:\/data\/archive\/success-b/);
  assert.match(outcomeText, /warning-a/);
  assert.match(outcomeText, /warning-b/);

  await second.click(button(second.host, 'Close'));
  assert.equal(second.host.querySelector('.settings-bundle-outcome'), null);
  assert.doesNotMatch(second.host.textContent, /C:\/data\/archive\/conflict-a/);
  await second.unmount();
  await unmount();
});

test('final outcome retains previously committed core sections across a client-only retry', async () => {
  window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  let stage = 'initial';
  const run = fixtureRun([], {
    saveInstructionFile: (input) => {
      if (input.dryRun) {
        if (stage === 'initial') return PREVIEW;
        return {
          ...PREVIEW,
          revision: 'rev-2',
          preview: {
            sections: [
              { id: 'routes', status: 'same', summary: 'no changes' },
              { id: 'general', status: 'same', summary: 'no changes' },
            ],
          },
        };
      }
      stage = 'client-retry';
      window.localStorage.setItem('mixdog.desktop.chat-text-size.v1', 'medium');
      return {
        applied: ['routes'],
        archive: 'C:/data/archive/core-done',
        revision: 'rev-2',
      };
    },
  });
  const { host, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(BUNDLE));
  await click(button(host, 'Import selected'));
  await confirmLast();

  await click(button(host, 'Import selected'));
  await confirmLast();

  const outcomeText = host.querySelector('.settings-bundle-outcome').textContent;
  assert.match(outcomeText, /Models, roles and fallbacks/);
  assert.match(outcomeText, /Display preferences/);
  assert.match(outcomeText, /C:\/data\/archive\/core-done/);
  await unmount();
});

test('a backup larger than one request frame reaches the core whole, as an uploaded blob', async () => {
  const files = Object.fromEntries(
    Array.from({ length: 5 }, (_, index) => [`workflows/flow-${index}/WORKFLOW.md`, `${index}한글"\\\n`.repeat(12_000)])
  );
  const bundle = { ...BUNDLE, sections: { ...BUNDLE.sections, workflow: { files } } };
  const received = [];
  const blobs = new Map();
  const client = {
    server: { limits: { maxInboundFrameBytes: 256 * 1024, maxUploadInFlightBytes: 32 * 1024 * 1024 } },
    putBlob: async (bytes) => {
      const digest = `sha256:${String(blobs.size).padStart(64, '0')}`;
      blobs.set(digest, new TextDecoder().decode(bytes));
      return { blob: { digest } };
    },
    call: async (method, params) => {
      assert.equal(method, 'instructions/saveInstructionFile');
      assert.ok(JSON.stringify(params).length < 256 * 1024);
      assert.equal(params.input.bundle.as, 'text');
      received.push(JSON.parse(blobs.get(params.input.bundle.$blobRef)));
      return params.input.dryRun ? PREVIEW : { applied: params.input.sections, revision: 'rev-2' };
    },
  };
  const run = fixtureRun([], {
    saveInstructionFile: (input) => sizedCall(client, 'instructions/saveInstructionFile', { input }),
  });
  const { host, pick, click, confirmLast, unmount } = await mount({ run });
  await pick(JSON.stringify(bundle));
  assert.equal(host.querySelector('[role="alert"]'), null);
  await click(button(host, 'Import selected'));
  await confirmLast();
  assert.equal(received.length, 2, 'previewed, then applied');
  for (const core of received) assert.deepEqual(core.sections.workflow, { files });
  await unmount();
});
