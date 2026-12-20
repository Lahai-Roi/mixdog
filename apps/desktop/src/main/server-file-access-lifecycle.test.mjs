import assert from 'node:assert/strict';
import { posix } from 'node:path';
import test from 'node:test';

import {
  createServerDownloads,
  createServerFilePreviews,
  createServerFiles,
  serverByteStream,
  ServerFileGrants,
} from './server-file-access.ts';

test('a project rooted at / keeps every character of the relative path', () => {
  const grants = new ServerFileGrants(async () => ({}), async () => []);
  for (const absolute of ['/tmp/report.txt', '/a']) {
    const row = grants.entry(absolute, { dir: false, size: 1 }, [{ path: '/' }]);
    assert.equal(row.projectPath, '/');
    assert.ok(row.relPath);
    assert.equal(posix.resolve(row.projectPath, row.relPath), absolute);
  }
});

test('a download whose start resolves after disposal is aborted and never tracked', async () => {
  const calls = [];
  let release;
  const core = async (method, args) => {
    calls.push([method, args]);
    if (method === 'serverDownloadBegin') return new Promise((resolve) => (release = resolve));
    return true;
  };
  const downloads = createServerDownloads({ core, serverId: 'srv', downloadsDir: () => '/dl' });
  const begun = downloads.begin('/p', 'a.txt');
  await downloads.dispose();
  release({ downloadId: 'd1', name: 'a.txt', size: 1 });
  await assert.rejects(begun, /closed/);
  assert.deepEqual(
    calls.filter(([method]) => method === 'serverDownloadAbort'),
    [['serverDownloadAbort', ['d1']]]
  );
  await assert.rejects(downloads.begin('/p', 'b.txt'), /closed/);
  calls.length = 0;
  await downloads.dispose();
  assert.equal(calls.length, 0);
});

function fakeSession() {
  let current = null;
  return {
    current: () => current,
    protocol: {
      handle: (_scheme, handler) => (current = handler),
      unhandle: () => (current = null),
      isProtocolHandled: () => current !== null,
    },
  };
}

test('a disposed preview manager cannot take the protocol back from its successor', () => {
  const session = fakeSession();
  const invoke = async () => ({});
  const a = createServerFilePreviews({ session, invoke });
  a.register('/p', 'a.png', '1:1');
  a.dispose();
  const b = createServerFilePreviews({ session, invoke });
  b.register('/p', 'b.png', '1:1');
  const owned = session.current();
  assert.throws(() => a.register('/p', 'late.png', '2:2'), /closed/);
  assert.equal(session.current(), owned);
  assert.equal(owned, b.handle);

  const files = createServerFiles({
    invoke,
    core: invoke,
    serverId: 'srv',
    listProjects: async () => [],
    session: () => session,
    downloadsDir: () => '/dl',
  });
  void files.dispose();
  assert.throws(() => files.previews.register('/p', 'c.png', '1:1'), /closed/);
  assert.equal(session.current(), owned);
});

const CHUNK = 4 * 1024 * 1024;
// The stat and the ranged read round a nanosecond mtime differently (sub-ULP apart).
const STAT_MTIME = 1767225600007.7778;
const READ_MTIME = 1767225600007.7776;

function rangedReads(mtimeFor) {
  const reads = [];
  const invoke = async (_method, [, , offset, length]) => {
    reads.push(offset);
    return { offset, size: CHUNK + 2, mtimeMs: mtimeFor(offset), data: Buffer.alloc(length).toString('base64') };
  };
  return { reads, invoke };
}

test('a ranged stream accepts reads whose mtime differs from the stat only by rounding', async () => {
  assert.notEqual(STAT_MTIME, READ_MTIME);
  const { reads, invoke } = rangedReads(() => READ_MTIME);
  const reader = serverByteStream(invoke, '/p', 'a.bin', 0, CHUNK + 1, CHUNK + 2).getReader();
  assert.equal((await reader.read()).value.length, CHUNK);
  assert.equal((await reader.read()).value.length, 2);
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(reads, [0, CHUNK]);
});

test('a ranged stream errors instead of splicing another file revision', async () => {
  const { reads, invoke } = rangedReads((offset) => (offset === 0 ? READ_MTIME : READ_MTIME + 1));
  const reader = serverByteStream(invoke, '/p', 'a.bin', 0, CHUNK + 1, CHUNK + 2).getReader();
  assert.equal((await reader.read()).value.length, CHUNK);
  await assert.rejects(reader.read(), /changed while it was read/);
  assert.deepEqual(reads, [0, CHUNK]);
});

test('a ranged stream errors when the file size is not the one the response was planned for', async () => {
  const { invoke } = rangedReads(() => READ_MTIME);
  const reader = serverByteStream(invoke, '/p', 'a.bin', 0, CHUNK + 1, CHUNK + 5).getReader();
  await assert.rejects(reader.read(), /changed while it was read/);
});
