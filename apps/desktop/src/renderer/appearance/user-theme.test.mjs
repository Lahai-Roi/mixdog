import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from '../test-support/test-dom.mjs';
import { THEME_PRESETS } from './theme-presets';
import { THEME_SCHEMA_URL } from './theme-file';

async function themeDom(t) {
  const dom = installTestDom(t, { actEnvironment: false, expose: ['MutationObserver'] });
  const root = dom.document.documentElement;
  const theme = await import('./user-theme');
  const desktopTheme = await import('../desktop-theme');
  desktopTheme.applyDesktopThemePreference('dark');
  theme.applyStoredUserTheme();
  const sheet = () => dom.document.getElementById('mixdog-user-theme')?.textContent ?? '';
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { ...dom, root, theme, desktopTheme, sheet, settle };
}

const PAIR_THEME = JSON.stringify({
  $schema: THEME_SCHEMA_URL,
  name: 'Harbor',
  defs: { night: '#0f1720', paper: '#f6f3ea', violet: '#8a63d2' },
  roles: {
    background: { dark: 'night', light: 'paper' },
    text: { dark: '#e6edf3', light: '#1d232b' },
    'accent-fill': 'violet',
  },
});

test('a full storage still applies a theme choice until the app closes', async (t) => {
  const { root, theme, desktopTheme, sheet, window } = await themeDom(t);
  const proto = window.Storage.prototype;
  const realSet = proto.setItem;
  t.after(() => {
    proto.setItem = realSet;
  });
  proto.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  desktopTheme.setDesktopThemePreference('white');
  assert.equal(root.dataset.mixdogTheme, 'light');
  assert.equal(desktopTheme.getDesktopThemePreference(), 'white');
  const result = theme.importUserTheme(PAIR_THEME);
  assert.equal(theme.getActiveUserThemeId(), result.id);
  assert.match(sheet(), /--mx-bg-deep: #f6f3ea;/);
  theme.setActiveUserTheme(null);
  assert.equal(sheet(), '');
  // Writes that land end what this window held, which the next tests share.
  proto.setItem = realSet;
  theme.removeUserTheme(result.id);
  assert.deepEqual(JSON.parse(window.localStorage.getItem('mixdog.desktop.user-themes.v1')), []);
  desktopTheme.setDesktopThemePreference('dark');
  assert.equal(desktopTheme.getDesktopThemePreference(), 'dark');
});
test('an invalid file changes nothing; a stored theme that no longer reads shows the built-in theme and the error', async (t) => {
  const { root, theme, sheet, window } = await themeDom(t);
  const bad = theme.importUserTheme('{"name": "Broken", "roles": {"text": "#12"}}');
  assert.deepEqual(bad, { ok: false, error: { code: 'color', detail: 'roles.text' } });
  assert.deepEqual(theme.listUserThemes(), []);
  assert.equal(sheet(), '');
  // A stored theme corrupted outside the app (or by an older build).
  window.localStorage.setItem(
    'mixdog.desktop.user-themes.v1',
    JSON.stringify([{ id: 'old', name: 'Old', source: '{"name":"Old","defs":{"a":"b","b":"a"}}' }])
  );
  window.localStorage.setItem('mixdog.desktop.user-theme.v1', 'old');
  theme.applyStoredUserTheme();
  assert.equal(sheet(), '', 'built-in theme');
  assert.equal(root.dataset.mixdogUserTheme, undefined);
  assert.deepEqual(theme.userThemeReport().error, { code: 'cycle', detail: 'a → b → a' });
});
test('a preset applies at once, follows light/dark, exports, is never stored and cannot be removed', async (t) => {
  const { root, theme, desktopTheme, sheet, settle, window } = await themeDom(t);
  const almanac = THEME_PRESETS.find((entry) => entry.id === 'preset:almanac');
  let events = 0;
  theme.subscribeUserTheme(() => events++);
  theme.setActiveUserTheme(almanac.id);
  assert.equal(events, 1);
  assert.equal(theme.getActiveUserThemeId(), almanac.id);
  assert.equal(window.localStorage.getItem('mixdog.desktop.user-theme.v1'), almanac.id);
  assert.equal(window.localStorage.getItem('mixdog.desktop.user-themes.v1'), null, 'nothing stored in the import list');
  assert.equal(root.dataset.mixdogUserTheme, almanac.id);
  assert.match(sheet(), /--mx-bg-deep: #0f0f0f;/);
  assert.match(sheet(), /--mx-reply-bold: #f3c98b;/);
  const report = theme.userThemeReport();
  assert.deepEqual(
    { ...report, adjustments: report.adjustments.map((entry) => `${entry.role} ${entry.from} → ${entry.to}`) },
    {
      name: 'Almanac',
      warnings: [],
      adjustments: ['skill-mention #e3a25a → #e7ae70', 'danger-bg #33231f → #2e201d'],
      error: null,
    }
  );
  assert.equal(theme.userThemeAccent('dark'), '#9a5622');
  assert.deepEqual(theme.exportThemeFile(), { name: 'almanac.mixdog-theme.json', text: almanac.source });
  desktopTheme.setDesktopThemePreference('white');
  await settle();
  assert.match(sheet(), /--mx-bg-deep: #fafaf8;/);
  theme.removeUserTheme(almanac.id);
  assert.equal(theme.getActiveUserThemeId(), almanac.id, 'Remove leaves a preset alone');
  assert.deepEqual(
    theme.listColorThemes().map((entry) => entry.id),
    THEME_PRESETS.map((entry) => entry.id)
  );
  theme.setActiveUserTheme(null);
  assert.equal(root.dataset.mixdogUserTheme, undefined);
  assert.equal(sheet(), '');
});
