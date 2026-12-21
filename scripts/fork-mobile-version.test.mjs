import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkNewVersion,
  compareVersions,
  isValidVersion,
  main,
  resolveVersion,
  versionCode,
  versionsFromText,
} from './fork-mobile-version.mjs';

const vectors = JSON.parse(
  readFileSync(new URL('../apps/mobile/test-vectors/app-update-version.json', import.meta.url), 'utf8')
);

test('valid versions and their versionCodes', () => {
  for (const { version, code } of vectors.valid) {
    assert.equal(isValidVersion(version), true, version);
    assert.equal(versionCode(version), code, version);
  }
  assert.ok(versionCode('20.999.999z') <= 2 ** 31 - 1);
});

test('invalid versions are rejected', () => {
  for (const version of vectors.invalid) {
    assert.equal(isValidVersion(version), false, JSON.stringify(version));
    assert.equal(versionCode(version), -1, JSON.stringify(version));
  }
});

test('order matches versionCode order', () => {
  const { order } = vectors;
  for (let i = 0; i < order.length; i++) {
    for (let k = i + 1; k < order.length; k++) {
      assert.equal(compareVersions(order[i], order[k]), -1);
      assert.equal(compareVersions(order[k], order[i]), 1);
      assert.ok(versionCode(order[i]) < versionCode(order[k]));
    }
  }
});

test('resolve picks the base, then the next unused suffix, and never goes backwards', () => {
  for (const { base, existing, expected } of vectors.resolve) {
    if (expected === null) assert.throws(() => resolveVersion(base, existing), `${base} ${existing}`);
    else assert.equal(resolveVersion(base, existing), expected, `${base} ${existing}`);
  }
});

test('requested versions must be unused and strictly newest', () => {
  for (const { version, existing, ok } of vectors.requested) {
    if (ok) assert.equal(checkNewVersion(version, existing), version);
    else assert.throws(() => checkNewVersion(version, existing), version);
  }
});

test('mobile-v refs are read from ls-remote output and tag-name lines', () => {
  const text = [
    'abc\trefs/tags/mobile-v1.5.7',
    'def\trefs/tags/mobile-v1.5.7^{}',
    'abc\trefs/tags/mobile-v1.5.8a',
    'mobile-v1.5.8',
    'v1.5.8',
    'effort-judge-v1',
    '',
  ].join('\n');
  assert.deepEqual(versionsFromText(text), ['1.5.7', '1.5.8a', '1.5.8']);
});

test('CLI resolve and verify-pre-publish use tags and releases together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fork-mobile-version-'));
  const saved = process.env.GITHUB_OUTPUT;
  delete process.env.GITHUB_OUTPUT;
  try {
    const base = join(dir, 'package.json');
    const tags = join(dir, 'tags.txt');
    const releases = join(dir, 'releases.txt');
    writeFileSync(base, JSON.stringify({ version: '1.5.8' }));
    writeFileSync(tags, 'abc\trefs/tags/mobile-v1.5.7\n');
    writeFileSync(releases, 'mobile-v1.5.8\n');
    const files = [`--base-file=${base}`, `--tags-file=${tags}`, `--releases-file=${releases}`];
    assert.deepEqual(main(['--mode=resolve', ...files]), { version: '1.5.8a', code: 100500801, tag: 'mobile-v1.5.8a' });
    assert.equal(main(['--mode=verify-pre-publish', '--version=1.5.8a', ...files]).tag, 'mobile-v1.5.8a');
    assert.throws(() => main(['--mode=verify-pre-publish', '--version=1.5.8', ...files]));
    assert.throws(() => main(['--mode=resolve', '--version=1.5.7', ...files]));
    assert.throws(() => main(['--mode=other', ...files]));
  } finally {
    if (saved === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
