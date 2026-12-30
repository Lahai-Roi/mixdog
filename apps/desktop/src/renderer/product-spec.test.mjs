import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEVICE_SETTINGS_CATEGORIES,
  SETTINGS_CATEGORIES,
  isHarnessCategory,
  settingsCategoriesForSurface,
  settingsCategoryForSurface,
} from './settings/settings-items.ts';

test('remote settings hide desktop-local credential categories', () => {
  assert.equal(settingsCategoriesForSurface(true), settingsCategoriesForSurface(true));
  const remoteCategories = settingsCategoriesForSurface(true).map((category) => category.value);
  assert.equal(remoteCategories.includes('providers'), false);
  assert.equal(remoteCategories.includes('mcp'), false);
  assert.equal(remoteCategories.includes('skills'), false);
  assert.equal(remoteCategories.includes('plugins'), false);
  assert.equal(settingsCategoryForSurface('providers', true), 'general');
  assert.equal(settingsCategoryForSurface('providers', false), 'providers');
  assert.equal(settingsCategoryForSurface('mcp', false), 'general');
});

test('the rail runs in Basics, AI behavior, Integrations, Support and Harness configuration sections, Bots right after General', () => {
  const local = settingsCategoriesForSurface(false);
  const harnessOrder = [
    'harness-system',
    'harness-roles',
    'harness-tools',
    'output-style',
    'delegation',
    'harness-model',
    // Freedog presets: role assignment and the live request, beside the editors above.
    'harness',
  ];
  assert.deepEqual(
    local.map((category) => category.value),
    [
      'general',
      'bots',
      'notifications',
      'skin',
      'display',
      'composer',
      'context',
      'work',
      'worktrees',
      'providers',
      'models',
      'connection',
      'auth',
      'system',
      'storage',
      'developer',
      'shortcuts',
      'credits',
      'about',
      ...harnessOrder,
    ]
  );
  const groups = local.map((category) => category.group);
  assert.deepEqual(
    groups.filter((group, index) => group !== groups[index - 1]),
    ['Basics', 'AI behavior', 'Integrations', 'Support', 'Harness configuration'],
    'each section is one adjacent run'
  );
  assert.equal(SETTINGS_CATEGORIES.find((category) => category.value === 'bots')?.label, 'Bots');
  const deviceIds = new Set(DEVICE_SETTINGS_CATEGORIES.map((category) => category.value));
  for (const id of harnessOrder) {
    assert.equal(isHarnessCategory(id), true, id);
    assert.equal(deviceIds.has(id), false, `${id} stays a PC-side page`);
    for (const [remote, open] of [
      [false, false],
      [true, false],
      [true, true],
    ]) {
      assert.equal(
        settingsCategoriesForSurface(remote, open).some((category) => category.value === id),
        true,
        `${id} visible for remote=${remote} open=${open}`
      );
      assert.equal(settingsCategoryForSurface(id, remote, open), id);
    }
  }
  assert.equal(isHarnessCategory('system'), false);
  assert.equal(isHarnessCategory('general'), false);
});

test('a host with open access shows remote clients the Providers and Developer pages', () => {
  const trusted = settingsCategoriesForSurface(true, true).map((category) => category.value);
  assert.equal(trusted.includes('providers'), true);
  assert.equal(trusted.includes('developer'), true);
  assert.equal(settingsCategoryForSurface('providers', true, true), 'providers');
  assert.equal(settingsCategoryForSurface('developer', true, true), 'developer');
  // Moved extension pages stay folded into General either way.
  assert.equal(settingsCategoryForSurface('mcp', true, true), 'general');
  assert.equal(
    settingsCategoriesForSurface(true, false).some((category) => category.value === 'providers'),
    false
  );
});
