import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import test from 'node:test';

import { comparablePath, projectEntryPathIn, projectRelSeparators } from './project-entry-path.ts';
import { withTempDir } from '../../../../scripts/lib/scoped-temp.mjs';

const withRoot = (run) =>
  withTempDir('entry-path', async (base) => {
    const root = join(base, 'root');
    await fs.mkdir(join(root, 'sub'), { recursive: true });
    await run(root, base);
  });

test('resolves existing and missing entries under the root', async () => {
  await withRoot((root) => {
    assert.equal(projectEntryPathIn(root, 'sub'), resolve(root, 'sub'));
    assert.equal(projectEntryPathIn(root, 'sub/new/file.txt'), resolve(root, 'sub', 'new', 'file.txt'));
    assert.equal(projectEntryPathIn(root, ''), resolve(root));
    if (process.platform === 'win32') {
      assert.equal(projectEntryPathIn(root, 'sub\\a.txt'), resolve(root, 'sub', 'a.txt'));
    } else {
      // A POSIX filename may hold a literal backslash: it names that entry, not a nested one.
      assert.equal(projectEntryPathIn(root, 'sub\\a.txt'), resolve(root, 'sub\\a.txt'));
    }
  });
});

test('projectRelSeparators reads a backslash as a separator only on Windows', () => {
  assert.equal(projectRelSeparators('a\\b.txt', 'win32'), 'a/b.txt');
  assert.equal(projectRelSeparators('a\\b.txt', 'linux'), 'a\\b.txt');
  assert.equal(projectRelSeparators('a\\b.txt', 'darwin'), 'a\\b.txt');
  assert.equal(projectRelSeparators('a/b.txt', 'linux'), 'a/b.txt');
});

test('refuses lexical traversal out of the root', async () => {
  await withRoot((root) => {
    assert.throws(() => projectEntryPathIn(root, '../outside'), /outside the project/);
    assert.throws(() => projectEntryPathIn(root, 'sub/../../outside'), /outside the project/);
  });
});

test('refuses a symlinked directory that resolves outside the root', async (t) => {
  await withRoot(async (root, base) => {
    const outside = join(base, 'outside');
    await fs.mkdir(outside);
    try {
      await fs.symlink(outside, join(root, 'link'), 'junction');
    } catch {
      t.skip('symlink not permitted');
      return;
    }
    assert.throws(() => projectEntryPathIn(root, 'link/file.txt'), /resolves outside the project/);
  });
});

test('comparablePath folds case only on Windows', () => {
  assert.equal(comparablePath('A/B'), process.platform === 'win32' ? 'a/b' : 'A/B');
});

test('a drive or filesystem root accepts entries under it', () => {
  const root = parse(resolve(tmpdir())).root;
  const entry = 'mixdog-entry-path-missing/file.txt';
  assert.equal(projectEntryPathIn(root, entry), resolve(root, entry));
});

test('a dangling link is judged by where it points', async () => {
  await withRoot(async (root, base) => {
    const outside = join(base, 'outside');
    const inside = join(root, 'inside');
    await fs.mkdir(outside);
    await fs.mkdir(inside);
    await fs.symlink(outside, join(root, 'out'), 'junction');
    await fs.symlink(inside, join(root, 'in'), 'junction');
    await fs.rm(outside, { recursive: true });
    await fs.rm(inside, { recursive: true });
    assert.throws(() => projectEntryPathIn(root, 'out/x.txt'), /outside the project/);
    assert.doesNotThrow(() => projectEntryPathIn(root, 'in/x.txt'));
  });
});
