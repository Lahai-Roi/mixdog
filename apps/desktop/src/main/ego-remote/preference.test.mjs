import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { applyEgoRemoteEnabled, createEgoRemotePreference } from './preference.ts';

/** A preference that was on, whose file can no longer be written (a directory stands where it was). */
function unwritable() {
  const directory = mkdtempSync(path.join(tmpdir(), 'ego-pref-'));
  const file = path.join(directory, 'ego-remote.json');
  writeFileSync(file, JSON.stringify({ enabled: true }));
  const preference = createEgoRemotePreference(file);
  rmSync(file);
  mkdirSync(file);
  return { preference, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test('turning access off revokes it and still runs the shutdown when the file cannot be written', async () => {
  const { preference, cleanup } = unwritable();
  try {
    assert.equal(preference.get(), true);
    let afterChange = 0;
    await assert.rejects(
      applyEgoRemoteEnabled(preference, false, () => {
        afterChange += 1;
        assert.equal(preference.get(), false, 'access is already gone when the worker is ended');
      })
    );
    assert.equal(afterChange, 1);
    assert.equal(preference.get(), false);
  } finally {
    cleanup();
  }
});

test('turning access on is not granted when it cannot be stored', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ego-pref-'));
  const file = path.join(directory, 'ego-remote.json');
  mkdirSync(file);
  try {
    const preference = createEgoRemotePreference(file);
    await assert.rejects(applyEgoRemoteEnabled(preference, true, () => undefined));
    assert.equal(preference.get(), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a stored choice is read back, and an unreadable file is off', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ego-pref-'));
  const file = path.join(directory, 'nested', 'ego-remote.json');
  try {
    const preference = createEgoRemotePreference(file);
    assert.equal(preference.get(), false);
    assert.equal(preference.set(true), true);
    assert.equal(createEgoRemotePreference(file).get(), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
