// Settings → System → Settings backup: the bundle file, the core's preview and
// apply answers, and this device's `client` section.
import assert from 'node:assert/strict';
import test from 'node:test';

const {
  applyClientValues,
  BUNDLE_FILE_MAX_BYTES,
  bundleFileName,
  bundleWithClient,
  CLIENT_BACKUP_KEY,
  CLIENT_BACKUP_LIMIT,
  CLIENT_PREFERENCE_KEYS,
  CLIENT_TOTAL_MAX_BYTES,
  CLIENT_VALUE_MAX_BYTES,
  clientStorageChanged,
  clientValues,
  defaultSelection,
  exportClientSection,
  exportedBundle,
  isClientPreferenceKey,
  isConflictFailure,
  orderSections,
  parseApplyResult,
  parseBundleText,
  parseExportResult,
  parsePreview,
  previewClientSection,
  readClientBackups,
  readClientSection,
  selectable,
  serializeExportBundle,
  snapshotClientStorage,
} = await import('./settings-bundle-contract.ts');

const BUNDLE = {
  format: 'freedog-settings-bundle',
  schemaVersion: 1,
  exportedAt: '2026-12-18T07:00:00Z',
  app: { name: 'Freedog', version: '1.5.7', defaultsVersion: 3 },
  sections: { routes: { lead: 'x' }, general: {} },
};

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

const PAIRING_KEYS = [
  'mixdog.remote-token',
  'mixdog.remote-e2ee-secret',
  'mixdog.remote-device-key',
  'mixdog.remote-token:0123456789abcdef0123456789abcdef',
  'mixdog.savedPcs',
  'mixdog.push-server-key',
];

const THEMES = 'mixdog.desktop.user-themes.v1';

test('a bundle file is checked for its format, schema version and sections', () => {
  const parsed = parseBundleText(`\uFEFF${JSON.stringify(BUNDLE)}`);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.bundle.sections, BUNDLE.sections);
  assert.equal(parsed.bundle.app.name, 'Freedog');

  assert.deepEqual(parseBundleText('{not json'), { ok: false, problem: 'json' });
  assert.deepEqual(parseBundleText('[]'), { ok: false, problem: 'format' });
  assert.deepEqual(parseBundleText(JSON.stringify({ ...BUNDLE, format: 'mixdog-settings' })), {
    ok: false,
    problem: 'format',
  });
  assert.deepEqual(parseBundleText(JSON.stringify({ ...BUNDLE, schemaVersion: 2 })), {
    ok: false,
    problem: 'version',
    version: 2,
  });
  assert.deepEqual(parseBundleText(JSON.stringify({ ...BUNDLE, schemaVersion: '1' })), {
    ok: false,
    problem: 'version',
    version: undefined,
  });
  assert.deepEqual(parseBundleText(JSON.stringify({ ...BUNDLE, sections: [] })), { ok: false, problem: 'sections' });
});

test('the export answer yields its bundle; anything else yields none', () => {
  assert.deepEqual(exportedBundle({ group: 'settings', id: 'bundle', bundle: BUNDLE, revision: 'r1' }).sections, BUNDLE.sections);
  assert.equal(exportedBundle({ group: 'settings', id: 'bundle', revision: 'r1' }), undefined);
  assert.equal(exportedBundle(undefined), undefined);
});

test('pairing, push and backup keys are never client preferences', () => {
  for (const key of PAIRING_KEYS) assert.equal(isClientPreferenceKey(key), false, key);
  assert.equal(isClientPreferenceKey(CLIENT_BACKUP_KEY), false);
  assert.ok(CLIENT_PREFERENCE_KEYS.every((key) => isClientPreferenceKey(key)));
  for (const key of ['mixdog.desktop.pane-layout.v1', 'mixdog.composer-drafts', 'mixdog.desktop-session-catalog.v1']) {
    assert.equal(isClientPreferenceKey(key), false, key);
  }
});

const setValues = (section) => Object.fromEntries(Object.entries(section.storage).filter(([, value]) => value !== null));

test('an export carries only the allowed preferences, those this device has not set as null', () => {
  const storage = memoryStorage({
    'mixdog.desktop.chat-text-size.v1': 'large',
    'mixdog.desktop.session-tab-mode.v1': 'single',
    'mixdog.desktop.pane-layout.v1': '{"panes":[]}',
    ...Object.fromEntries(PAIRING_KEYS.map((key) => [key, 'secret'])),
  });
  const section = readClientSection(storage);
  assert.deepEqual(setValues(section), {
    'mixdog.desktop.chat-text-size.v1': 'large',
    'mixdog.desktop.session-tab-mode.v1': 'single',
  });
  assert.deepEqual(
    Object.keys(section.storage),
    CLIENT_PREFERENCE_KEYS.filter((key) => key !== THEMES)
  );
  const full = bundleWithClient(BUNDLE, storage);
  assert.deepEqual(Object.keys(full.sections), ['routes', 'general', 'client']);
  assert.doesNotMatch(JSON.stringify(full), /secret/);
  assert.deepEqual(readClientSection(null), { storage: {} });
});

test('an imported client section drops keys outside the allowlist and non-string values', () => {
  const values = clientValues({
    storage: {
      'mixdog.desktop.chat-text-size.v1': 'small',
      'mixdog.desktop.link-preview.v1': 1,
      'mixdog.remote-token': 'stolen',
      'mixdog.savedPcs': '[]',
      'mixdog.desktop.pane-layout.v1': '{}',
    },
  });
  assert.deepEqual(values, { 'mixdog.desktop.chat-text-size.v1': 'small' });
  assert.equal(clientValues({ storage: [] }), undefined);
  assert.equal(clientValues('x'), undefined);
});

test('the client preview lists each preference the file would change', () => {
  const storage = memoryStorage({ 'mixdog.desktop.chat-text-size.v1': 'large', 'mixdog.desktop.time-format.v1': '24h' });
  const section = {
    storage: {
      'mixdog.desktop.chat-text-size.v1': 'small',
      'mixdog.desktop.time-format.v1': '24h',
      'mixdog.desktop.link-preview.v1': 'off',
      'mixdog.remote-token': 'x',
    },
  };
  assert.deepEqual(previewClientSection(section, storage), {
    id: 'client',
    status: 'change',
    changes: [
      { key: 'mixdog.desktop.chat-text-size.v1', before: 'large', after: 'small' },
      { key: 'mixdog.desktop.link-preview.v1', after: 'off' },
    ],
  });
  assert.equal(previewClientSection({ storage: { 'mixdog.desktop.time-format.v1': '24h' } }, storage).status, 'same');
  assert.equal(previewClientSection(undefined, storage).status, 'absent');
  assert.equal(previewClientSection({ nope: 1 }, storage).status, 'invalid');
});

test('applying client values backs up the previous values first and never writes a pairing key', () => {
  const storage = memoryStorage({ 'mixdog.desktop.chat-text-size.v1': 'large', 'mixdog.remote-token': 'mine' });
  const written = applyClientValues(
    {
      'mixdog.desktop.chat-text-size.v1': 'small',
      'mixdog.desktop.link-preview.v1': 'off',
      'mixdog.remote-token': 'theirs',
    },
    storage,
    new Date('2026-12-18T08:00:00Z')
  );
  assert.deepEqual(written, ['mixdog.desktop.chat-text-size.v1', 'mixdog.desktop.link-preview.v1']);
  assert.deepEqual(JSON.parse(storage.getItem(CLIENT_BACKUP_KEY)), {
    backups: [
      {
        savedAt: '2026-12-18T08:00:00.000Z',
        values: { 'mixdog.desktop.chat-text-size.v1': 'large', 'mixdog.desktop.link-preview.v1': null },
      },
    ],
  });
  assert.equal(storage.getItem('mixdog.desktop.chat-text-size.v1'), 'small');
  assert.equal(storage.getItem('mixdog.remote-token'), 'mine');

  const before = storage.getItem(CLIENT_BACKUP_KEY);
  assert.deepEqual(applyClientValues({ 'mixdog.desktop.chat-text-size.v1': 'small' }, storage), []);
  assert.equal(storage.getItem(CLIENT_BACKUP_KEY), before, 'nothing changed: no backup is added');
});

test('the device keeps its last five backups, oldest dropped first, newest always kept', () => {
  const storage = memoryStorage({ 'mixdog.desktop.chat-text-size.v1': 'v0' });
  for (let index = 1; index <= 7; index += 1) {
    applyClientValues(
      { 'mixdog.desktop.chat-text-size.v1': `v${index}` },
      storage,
      new Date(Date.UTC(2026, 11, 18, 8, index))
    );
  }
  const backups = readClientBackups(storage);
  assert.equal(CLIENT_BACKUP_LIMIT, 5);
  assert.deepEqual(
    backups.map((backup) => [backup.savedAt, backup.values['mixdog.desktop.chat-text-size.v1']]),
    [
      ['2026-12-18T08:03:00.000Z', 'v2'],
      ['2026-12-18T08:04:00.000Z', 'v3'],
      ['2026-12-18T08:05:00.000Z', 'v4'],
      ['2026-12-18T08:06:00.000Z', 'v5'],
      ['2026-12-18T08:07:00.000Z', 'v6'],
    ]
  );

  storage.setItem(CLIENT_BACKUP_KEY, '{not json');
  assert.deepEqual(readClientBackups(storage), []);
  applyClientValues({ 'mixdog.desktop.chat-text-size.v1': 'v8' }, storage, new Date('2026-12-18T09:00:00Z'));
  assert.deepEqual(readClientBackups(storage), [
    { savedAt: '2026-12-18T09:00:00.000Z', values: { 'mixdog.desktop.chat-text-size.v1': 'v7' } },
  ]);
});

test('the preview answer is parsed, its client entry dropped, and only change sections preselected', () => {
  const preview = parsePreview({
    preview: {
      sections: [
        { id: 'general', status: 'same', changes: [] },
        {
          id: 'routes',
          status: 'change',
          changes: [{ key: 'lead', before: 'a', after: 'b' }, { nokey: 1 }, { key: 'kept', before: 'x' }],
        },
        { id: 'harness', status: 'refused', reason: 'desktopOnly', changes: [] },
        { id: 'client', status: 'change', changes: [] },
        { id: 'style', status: 'bogus' },
      ],
      skipped: ['secrets', 3],
      warnings: ['Older file'],
    },
    revision: 'rev-1',
  });
  assert.deepEqual(
    preview.sections.map((section) => section.id),
    ['general', 'routes', 'harness']
  );
  assert.deepEqual(
    preview.sections[1].changes,
    [{ key: 'lead', before: 'a', after: 'b' }, { key: 'kept', before: 'x' }],
    'a change without `after` is a removal and stays listed'
  );
  assert.equal(isConflictFailure({ section: 'general', message: 'INSTRUCTION_FILE_CONFLICT: changed' }), true);
  assert.equal(isConflictFailure({ section: 'general', message: 'disk full' }), false);
  assert.equal(isConflictFailure(undefined), false);
  assert.deepEqual(preview.skipped, ['secrets']);
  assert.equal(preview.revision, 'rev-1');
  assert.equal(parsePreview({ revision: 'x' }), undefined);

  const ordered = orderSections([...preview.sections, { id: 'client', status: 'change', changes: [] }]);
  assert.deepEqual(
    ordered.map((section) => section.id),
    ['routes', 'harness', 'general', 'client']
  );
  assert.deepEqual(defaultSelection(ordered), ['routes', 'client']);
  assert.equal(selectable(preview.sections[2]), false, 'a refused section cannot be picked');
});

test('the apply answer is parsed', () => {
  assert.deepEqual(
    parseApplyResult({ applied: ['routes'], failed: { section: 'general', message: 'disk full' }, archive: 'C:/a', revision: 'r2' }),
    { applied: ['routes'], failed: { section: 'general', message: 'disk full' }, archive: 'C:/a', revision: 'r2' }
  );
  assert.deepEqual(parseApplyResult({ applied: [], revision: 'r2' }), {
    applied: [],
    failed: undefined,
    archive: undefined,
    revision: 'r2',
  });
  assert.equal(parseApplyResult({ revision: 'r2' }), undefined);
});

test('the export file name carries the local date and time', () => {
  assert.equal(bundleFileName(new Date(2026, 11, 8, 9, 5)), 'freedog-settings-20261208-0905.json');
});

test('export and apply answers preserve warnings when present', () => {
  assert.deepEqual(
    parseExportResult({ group: 'settings', id: 'bundle', bundle: BUNDLE, revision: 'r1', warnings: ['style/x.md: left out', 42] }),
    { bundle: BUNDLE, warnings: ['style/x.md: left out'] }
  );
  assert.equal(parseExportResult({ group: 'settings', id: 'bundle', revision: 'r1', warnings: ['ignored'] }), undefined);
  assert.deepEqual(
    parseApplyResult({
      applied: ['routes'],
      archive: 'C:/a',
      warnings: ['C:/a/meta.json: not written'],
      revision: 'r2',
    }),
    {
      applied: ['routes'],
      failed: undefined,
      archive: 'C:/a',
      warnings: ['C:/a/meta.json: not written'],
      revision: 'r2',
    }
  );
});

test('clientValues and previewClientSection enforce per-key and total byte caps', () => {
  const storage = memoryStorage();
  const atKeyLimit = 'a'.repeat(CLIENT_VALUE_MAX_BYTES);
  assert.deepEqual(clientValues({ storage: { 'mixdog.desktop.skin.v1': atKeyLimit } }), {
    'mixdog.desktop.skin.v1': atKeyLimit,
  });

  const overKeyLimit = 'a'.repeat(CLIENT_VALUE_MAX_BYTES + 1);
  assert.equal(clientValues({ storage: { 'mixdog.desktop.skin.v1': overKeyLimit } }), undefined);
  assert.deepEqual(previewClientSection({ storage: { 'mixdog.desktop.skin.v1': overKeyLimit } }, storage), {
    id: 'client',
    status: 'invalid',
    reason: 'sizeLimit',
    changes: [],
  });

  const chunk = 'b'.repeat(CLIENT_VALUE_MAX_BYTES);
  const overTotal = {
    storage: {
      'mixdog.desktop.skin.v1': chunk,
      'mixdog.desktop.skin-plate.v1': chunk,
      'mixdog.desktop.skin-photo.v1': chunk,
      'mixdog.desktop.skin-accent.v1': chunk,
      'mixdog.desktop.skin-buddy.v1': 'x',
    },
  };
  assert.ok(4 * CLIENT_VALUE_MAX_BYTES === CLIENT_TOTAL_MAX_BYTES);
  assert.equal(clientValues(overTotal), undefined);
  assert.equal(previewClientSection(overTotal, storage).status, 'invalid');
});

test('applyClientValues rolls back written keys and backup slot when setItem fails mid-loop', () => {
  const inner = memoryStorage({
    'mixdog.desktop.chat-text-size.v1': 'large',
  });
  const storage = {
    getItem: inner.getItem,
    removeItem: inner.removeItem,
    setItem: (key, value) => {
      if (key === 'mixdog.desktop.time-format.v1') throw new Error('QuotaExceededError');
      inner.setItem(key, value);
    },
  };

  assert.throws(
    () =>
      applyClientValues(
        {
          'mixdog.desktop.chat-text-size.v1': 'small',
          'mixdog.desktop.link-preview.v1': 'off',
          'mixdog.desktop.time-format.v1': '24h',
        },
        storage,
        new Date('2026-12-18T10:00:00Z')
      ),
    /QuotaExceededError/
  );

  assert.equal(inner.getItem('mixdog.desktop.chat-text-size.v1'), 'large');
  assert.equal(inner.getItem('mixdog.desktop.link-preview.v1'), null);
  assert.equal(inner.getItem('mixdog.desktop.time-format.v1'), null);
  assert.equal(inner.getItem(CLIENT_BACKUP_KEY), null);
});

test('snapshotClientStorage detects concurrent edits, additions and removals', () => {
  const storage = memoryStorage({ 'mixdog.desktop.chat-text-size.v1': 'large' });
  const snapshot = snapshotClientStorage(storage);
  assert.equal(clientStorageChanged(snapshot, storage), false);

  storage.setItem('mixdog.desktop.chat-text-size.v1', 'small');
  assert.equal(clientStorageChanged(snapshot, storage), true);

  storage.setItem('mixdog.desktop.chat-text-size.v1', 'large');
  assert.equal(clientStorageChanged(snapshot, storage), false);

  storage.setItem('mixdog.desktop.time-format.v1', '24h');
  assert.equal(clientStorageChanged(snapshot, storage), true);

  storage.removeItem('mixdog.desktop.time-format.v1');
  storage.removeItem('mixdog.desktop.chat-text-size.v1');
  assert.equal(clientStorageChanged(snapshot, storage), true);
});

test('exportClientSection and serializeExportBundle enforce client and bundle size caps', () => {
  const oversizedKey = 'k'.repeat(CLIENT_VALUE_MAX_BYTES + 1);
  const chunk = 'c'.repeat(CLIENT_VALUE_MAX_BYTES);
  const storage = memoryStorage({
    'mixdog.desktop.chat-text-size.v1': 'small',
    'mixdog.desktop.skin.v1': oversizedKey,
    'mixdog.desktop.skin-plate.v1': chunk,
    'mixdog.desktop.skin-photo.v1': chunk,
    'mixdog.desktop.skin-accent.v1': chunk,
    'mixdog.desktop.skin-buddy.v1': chunk,
  });
  const clientOut = exportClientSection(storage);
  assert.equal(clientOut.section.storage['mixdog.desktop.chat-text-size.v1'], 'small');
  assert.equal(clientOut.section.storage['mixdog.desktop.skin.v1'], undefined);
  assert.equal(clientOut.section.storage['mixdog.desktop.skin-buddy.v1'], undefined);
  assert.ok(clientValues(clientOut.section), 'exported client section is importable');
  assert.equal(clientOut.warnings.length, 2);
  const hugeBundle = {
    ...BUNDLE,
    sections: { ...BUNDLE.sections, general: { blob: 'x'.repeat(BUNDLE_FILE_MAX_BYTES) } },
  };
  const rejected = serializeExportBundle({ bundle: hugeBundle, warnings: [] }, memoryStorage());
  assert.equal(rejected.ok, false);
  assert.equal(rejected.problem, 'sizeLimit');
});

test("a file never clears the user's own themes, and an unreadable preference is left out, not reset", () => {
  const storage = memoryStorage({ [THEMES]: '[{"id":"harbor"}]', 'mixdog.desktop.prompt-rail.v1': 'off' });
  for (const file of [readClientSection(memoryStorage()), { storage: { [THEMES]: null } }]) {
    applyClientValues(clientValues(file), storage);
    assert.equal(storage.getItem(THEMES), '[{"id":"harbor"}]');
  }
  const { section, warnings } = exportClientSection({
    getItem: (key) => {
      if (key === 'mixdog.desktop.prompt-rail.v1') throw new Error('denied');
      return null;
    },
  });
  assert.equal('mixdog.desktop.prompt-rail.v1' in section.storage, false);
  assert.deepEqual(warnings, ['client.mixdog.desktop.prompt-rail.v1: could not be read, left out']);
});

test('a device backup taken at the defaults puts them back; an older file leaves them alone', () => {
  const backup = JSON.parse(JSON.stringify(readClientSection(memoryStorage({ 'mixdog.desktop.time-format.v1': '24h' }))));
  const changed = {
    'mixdog.desktop.prompt-rail.v1': 'off',
    'mixdog.desktop.chat-text-size.v1': 'large',
    'mixdog.desktop.time-format.v1': '12h',
  };
  const storage = memoryStorage(changed);
  assert.deepEqual(previewClientSection(backup, storage).changes, [
    { key: 'mixdog.desktop.chat-text-size.v1', before: 'large' },
    { key: 'mixdog.desktop.prompt-rail.v1', before: 'off' },
    { key: 'mixdog.desktop.time-format.v1', before: '12h', after: '24h' },
  ]);
  applyClientValues(clientValues(backup), storage);
  assert.equal(storage.getItem('mixdog.desktop.prompt-rail.v1'), null);
  assert.equal(storage.getItem('mixdog.desktop.chat-text-size.v1'), null);
  assert.equal(storage.getItem('mixdog.desktop.time-format.v1'), '24h');
  assert.deepEqual(readClientBackups(storage)[0].values, changed);
  assert.equal(previewClientSection(backup, storage).status, 'same');

  const old = memoryStorage(changed);
  applyClientValues(clientValues({ storage: { 'mixdog.desktop.time-format.v1': '24h' } }), old);
  assert.equal(old.getItem('mixdog.desktop.prompt-rail.v1'), 'off');
  assert.equal(old.getItem('mixdog.desktop.chat-text-size.v1'), 'large');
});
