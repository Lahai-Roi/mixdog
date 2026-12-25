import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { cookieSetDetails, createBrowserSessionStore, serializeSessionCookies } from './browser-session-store.ts';

const sessionCookie = (overrides = {}) => ({
  name: 'sid',
  value: 'secret-session',
  domain: '.example.test',
  path: '/',
  secure: true,
  httpOnly: true,
  hostOnly: false,
  session: true,
  sameSite: 'lax',
  ...overrides,
});

test('only session cookies are kept and a stored cookie is recreated without an expiry', () => {
  const records = serializeSessionCookies([
    sessionCookie(),
    sessionCookie({ name: 'persistent', session: false, expirationDate: 9_999_999_999 }),
    sessionCookie({ name: '', session: true }),
  ]);
  assert.deepEqual(
    records.map((record) => record.name),
    ['sid']
  );
  const details = cookieSetDetails(records[0]);
  assert.equal(details.url, 'https://example.test/');
  assert.equal(details.domain, '.example.test');
  assert.equal(details.expirationDate, undefined);
  assert.equal(cookieSetDetails({ ...records[0], hostOnly: true }).domain, undefined);
  assert.equal(cookieSetDetails({ ...records[0], domain: 'bad domain' }), null);
});

test('a save issued before restore finishes waits and never wipes the stored sign-ins', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-store-'));
  try {
    const jar = [sessionCookie()];
    const codec = {
      encrypt: async (text) => Buffer.from(text, 'utf8').reverse(),
      decrypt: async (data) => Buffer.from(data).reverse().toString('utf8'),
    };
    const seed = createBrowserSessionStore({
      cookies: { get: async () => jar, set: async () => {} },
      directory,
      ...codec,
    });
    assert.equal(await seed.save(), 1);

    let releaseSet;
    const gate = new Promise((resolve) => {
      releaseSet = resolve;
    });
    const restored = [];
    const emptyJar = [];
    const store = createBrowserSessionStore({
      cookies: {
        get: async () => emptyJar,
        set: async (details) => {
          await gate;
          restored.push(details);
          emptyJar.push(sessionCookie());
        },
      },
      directory,
      ...codec,
    });
    const restoring = store.restore();
    const saving = store.save();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await readFile(store.file)).length > 0, true, 'file survives while restore is pending');
    releaseSet();
    assert.equal(await restoring, 1);
    assert.equal(await saving, 1);
    assert.equal(restored.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('site logout preserves unrelated sessions when the old snapshot cannot be replaced', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-logout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jar = [sessionCookie(), sessionCookie({ domain: '.other.test' })];
  let canEncrypt = true;
  const writes = [];
  const host = {
    directory,
    cookies: { get: async () => jar, set: async (details) => writes.push(details) },
    encrypt: async (text) => (canEncrypt ? Buffer.from(text).reverse() : null),
    decrypt: async (data) => Buffer.from(data).reverse().toString(),
  };
  const store = createBrowserSessionStore(host);
  assert.equal(await store.save(), 2);
  await store.withSnapshotInvalidated(async () => {
    assert.equal(await createBrowserSessionStore(host).restore(), 1);
    assert.deepEqual(
      writes.splice(0).map((cookie) => cookie.domain),
      ['.other.test']
    );
    jar.shift();
    canEncrypt = false;
  }, 'example.test');
  assert.deepEqual(await readdir(directory), ['session-cookies.bin'], 'no second file that could be damaged alone');
  assert.equal(await createBrowserSessionStore(host).restore(), 1);
  assert.deepEqual(
    writes.splice(0).map((cookie) => cookie.domain),
    ['.other.test']
  );
  canEncrypt = true;
  jar.push(sessionCookie({ value: 'fixture-new-session' }));
  assert.equal(await store.save(), 2);
  assert.equal(await createBrowserSessionStore(host).restore(), 2);
  assert.deepEqual(
    writes.map((cookie) => cookie.domain),
    ['.other.test', '.example.test']
  );
});

test('a fresh sign-in saves while the startup snapshot remains unreadable', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-deferred-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jar = [sessionCookie({ path: '/old' }), sessionCookie({ domain: '.other.test' })];
  const restored = [];
  let canReadOld = false;
  const host = {
    directory,
    cookies: { get: async () => jar, set: async (details) => restored.push(details) },
    encrypt: async (text) => Buffer.from(`new:${Buffer.from(text).toString('base64')}`),
    decrypt: async (bytes) => {
      const [key, encoded] = bytes.toString().split(':');
      return key === 'old' && !canReadOld ? null : Buffer.from(encoded, 'base64').toString();
    },
  };
  const seed = createBrowserSessionStore({
    ...host,
    encrypt: async (text) => Buffer.from(`old:${Buffer.from(text).toString('base64')}`),
  });
  assert.equal(await seed.save(), 2);
  jar.length = 0;

  const store = createBrowserSessionStore(host);
  assert.equal(await store.restore(), 0);
  await store.withSnapshotInvalidated(async () => {}, 'example.test');
  jar.push(sessionCookie({ value: 'fresh-session' }));
  assert.equal(await store.save(), 1);
  assert.equal(await createBrowserSessionStore(host).restore(), 1);
  assert.deepEqual(
    restored.splice(0).map(({ value }) => value),
    ['fresh-session']
  );

  canReadOld = true;
  assert.equal(await createBrowserSessionStore(host).restore(), 2);
  assert.deepEqual(
    restored.map(({ domain, path, value }) => [domain, path, value]),
    [
      ['.other.test', '/', 'secret-session'],
      ['.example.test', '/', 'fresh-session'],
    ]
  );
});

test('a restore that failed does not stop this run from saving, nor lose what the file still holds', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-failed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const codec = {
    encrypt: async (text) => Buffer.from(text).reverse(),
    decrypt: async (data) => Buffer.from(data).reverse().toString(),
  };
  const run = (jar) =>
    createBrowserSessionStore({
      directory,
      cookies: {
        get: async () => jar,
        set: async ({ domain, value }) => jar.push(sessionCookie({ domain, value })),
      },
      ...codec,
    });
  const held = async () => {
    const jar = [];
    await run(jar).restore();
    return jar.map(({ domain, value }) => [domain, value]);
  };
  const seed = run([sessionCookie({ value: 'old' }), sessionCookie({ domain: '.other.test', value: 'old' })]);
  await seed.save();
  const signOuts = `${seed.file}.sign-outs.json`;

  // What names the signed-out sites cannot be read for now.
  await mkdir(signOuts);
  const jar = [];
  const store = run(jar);
  await assert.rejects(store.restore(), { code: 'EISDIR' });
  jar.push(sessionCookie({ value: 'this-run' }));
  await assert.rejects(store.save(), { code: 'EISDIR' }, 'tried again at each save, not given up for the run');
  await rmdir(signOuts);
  assert.equal(await store.save(), 1);
  assert.deepEqual(await held(), [
    ['.example.test', 'this-run'],
    ['.other.test', 'old'],
  ]);

  // What can never be read again holds nothing back.
  await writeFile(signOuts, '{');
  const damaged = run([sessionCookie({ value: 'after-damage' })]);
  await assert.rejects(damaged.restore(), SyntaxError);
  assert.equal(await damaged.save(), 1);
  assert.deepEqual(await held(), [['.example.test', 'after-damage']]);
});

test('autosave after a partial restore cannot promote an older cookie over a newer unreadable one', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-order-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let jar = [
    sessionCookie({ value: 'old' }),
    sessionCookie({ domain: '.signed-out.test', value: 'old-sign-in' }),
    sessionCookie({ domain: '.changed.test', value: 'before' }),
    sessionCookie({ domain: '.removed.test' }),
  ];
  let readable = new Set(['A']);
  const open = (key) =>
    createBrowserSessionStore({
      directory,
      cookies: {
        get: async () => jar,
        set: async ({ domain, path, value }) => {
          jar.push(sessionCookie({ domain, path, value }));
        },
      },
      encrypt: async (text) => Buffer.from(`${key}:${text}`),
      decrypt: async (sealed) => {
        const text = sealed.toString();
        return readable.has(text.slice(0, 1)) ? text.slice(2) : null;
      },
    });
  assert.equal(await open('A').save(), 4);
  readable = new Set(['B']);
  jar = [];
  const newer = open('B');
  assert.equal(await newer.restore(), 0);
  jar = [sessionCookie({ value: 'new' }), sessionCookie({ domain: '.signed-out.test', value: 'new-sign-in' })];
  assert.equal(await newer.save(), 2);

  readable = new Set(['A', 'C']);
  jar = [];
  const partial = open('C');
  assert.equal(await partial.restore(), 4);
  assert.equal(jar.find(({ domain }) => domain === '.example.test').value, 'old');
  await partial.save();
  await partial.withSnapshotInvalidated(async () => {
    jar = jar.filter(({ domain }) => domain !== '.signed-out.test' && domain !== '.removed.test');
    jar.find(({ domain }) => domain === '.changed.test').value = 'after';
  }, 'signed-out.test');
  await partial.save();

  readable.add('B');
  jar = [];
  assert.equal(await open('C').restore(), 2);
  assert.deepEqual(Object.fromEntries(jar.map(({ domain, value }) => [domain, value])), {
    '.example.test': 'new',
    '.changed.test': 'after',
  });
});

test('the store round-trips session cookies through the sealed file and discards stale files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-store-'));
  try {
    const set = [];
    let now = 1_000_000;
    const jar = [sessionCookie(), sessionCookie({ name: 'theme', value: 'dark', session: false })];
    const store = createBrowserSessionStore({
      cookies: {
        get: async () => jar,
        set: async (details) => {
          set.push(details);
        },
      },
      directory,
      encrypt: async (text) => Buffer.from(text, 'utf8').reverse(),
      decrypt: async (data) => Buffer.from(data).reverse().toString('utf8'),
      now: () => now,
    });
    assert.equal(await store.save(), 1);
    const sealed = await readFile(store.file);
    assert.doesNotMatch(sealed.toString('utf8'), /secret-session/, 'the file is not plain text');
    assert.equal(await store.restore(), 1);
    assert.equal(set.length, 1);
    assert.equal(set[0].name, 'sid');
    assert.equal(set[0].value, 'secret-session');

    now += 15 * 24 * 60 * 60 * 1_000;
    assert.equal(await store.restore(), 0, 'a two-week-old snapshot is not trusted');
    await assert.rejects(readFile(store.file), /ENOENT/);

    await writeFile(store.file, 'garbage');
    assert.equal(await store.restore(), 0);
    await assert.rejects(readFile(store.file), /ENOENT/);

    jar.length = 0;
    assert.equal(await store.save(), 0);
    await assert.rejects(readFile(store.file), /ENOENT/, 'no session cookies means no file');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an autosave of unchanged cookies writes nothing until the snapshot needs its age refreshed', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-unchanged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = 1_000_000;
  let encrypted = 0;
  const jar = [sessionCookie()];
  const store = createBrowserSessionStore({
    cookies: { get: async () => jar, set: async () => {} },
    directory,
    encrypt: async (text) => {
      encrypted += 1;
      return Buffer.from(text, 'utf8').reverse();
    },
    decrypt: async (data) => Buffer.from(data).reverse().toString('utf8'),
    now: () => now,
  });
  assert.equal(await store.save(), 1);
  now += 60_000;
  assert.equal(await store.save(), 1);
  assert.equal(encrypted, 1, 'the same cookies are not rewritten');
  jar.push(sessionCookie({ name: 'other' }));
  assert.equal(await store.save(), 2);
  assert.equal(encrypted, 2);
  now += 24 * 60 * 60 * 1_000;
  assert.equal(await store.save(), 2);
  assert.equal(encrypted, 3, 'a day-old unchanged snapshot is refreshed');
});

test('a NUL-filled snapshot restores nothing, and the next save replaces it without leaving a temp file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-store-'));
  try {
    const store = createBrowserSessionStore({
      cookies: { get: async () => [sessionCookie()], set: async () => {} },
      directory,
      encrypt: async (text) => Buffer.from(text, 'utf8').reverse(),
      decrypt: async (data) => Buffer.from(data).reverse().toString('utf8'),
    });
    await writeFile(store.file, Buffer.alloc(128));
    assert.equal(await store.restore(), 0);
    assert.equal(await store.save(), 1);
    assert.equal(await store.restore(), 1);
    assert.deepEqual(await readdir(directory), ['session-cookies.bin']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('B8: autosave skips cookies.get without pages only when nothing is owed, renews restored cookies, retries failed watcher saves, and persists mid-save changes', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { watchBrowserSessionCookies } = await import('./browser-session-store.ts');
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const directory = await mkdtemp(join(tmpdir(), 'mixdog-session-idle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let gets = 0;
  let hasPages = false;
  let now = 1_000_000;
  let failEncrypt = false;
  let failGet = false;
  let encryptGate = null;
  const jar = [sessionCookie()];
  const store = createBrowserSessionStore({
    cookies: {
      get: async () => {
        gets += 1;
        if (failGet) throw new Error('cookie store busy');
        return [...jar];
      },
      set: async () => {},
    },
    directory,
    autosaveMs: 60_000,
    now: () => now,
    encrypt: async (text) => {
      if (encryptGate) await encryptGate;
      return failEncrypt ? null : Buffer.from(text, 'utf8').reverse();
    },
    decrypt: async (data) => Buffer.from(data).reverse().toString('utf8'),
  });
  const cookies = new EventEmitter();
  const stopWatch = watchBrowserSessionCookies(cookies, store, { flushStore: async () => {} }, 1_000);
  const stopAuto = store.startAutosave(() => hasPages);
  t.after(() => {
    stopWatch();
    stopAuto();
  });
  const tickOnly = async (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const tickAndAwaitInFlightSave = async (ms, expectedGets) => {
    now += ms;
    t.mock.timers.tick(ms);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    assert.equal(gets, expectedGets, `timer itself started save #${expectedGets}`);
    await store.save().catch(() => undefined);
    assert.equal(gets, expectedGets, `joining in-flight save #${expectedGets} caused 0 extra reads`);
    await new Promise((resolve) => setImmediate(resolve));
  };

  // 1. Fresh/restored store (`lastWritten === null`): autosave is owed even with no pages open.
  await tickAndAwaitInFlightSave(60_000, 1);

  // 2. Nothing owed now: 5 idle autosave intervals perform 0 cookies.get calls.
  for (let i = 0; i < 5; i += 1) await tickOnly(60_000);
  assert.equal(gets, 1, '0 cookies.get reads over 5 idle intervals once saved and unchanged');

  // 3. After restore(), lastWritten is null again: restored cookies must be renewed on next autosave.
  await store.restore();
  await tickAndAwaitInFlightSave(60_000, 2);

  // 4. Watcher sees a session cookie change, but its save fails (encryption unavailable): next autosave retries!
  jar.push(sessionCookie({ name: 'sid2', value: 'second' }));
  failEncrypt = true;
  cookies.emit('changed', {}, { name: 'sid2', session: true }, 'explicit', false);
  await tickOnly(1_000);
  assert.equal(gets, 3, 'watcher attempted save');
  failEncrypt = false;
  await tickAndAwaitInFlightSave(60_000, 4);

  // 5. Watcher save throws: next autosave retries!
  jar.push(sessionCookie({ name: 'sid3', value: 'third' }));
  failGet = true;
  cookies.emit('changed', {}, { name: 'sid3', session: true }, 'explicit', false);
  await tickOnly(1_000);
  assert.equal(gets, 5, 'watcher attempted throwing save');
  failGet = false;
  await tickAndAwaitInFlightSave(60_000, 6);

  // 6. Mid-save jar change: hold a save after cookies.get, mutate jar + fire watcher, finish first save,
  //    then verify the next idle autosave stores the second change.
  let releaseEncrypt = () => {};
  encryptGate = new Promise((resolve) => {
    releaseEncrypt = resolve;
  });
  jar.push(sessionCookie({ name: 'sid4', value: 'fourth' }));
  cookies.emit('changed', {}, { name: 'sid4', session: true }, 'explicit', false);
  now += 1_000;
  t.mock.timers.tick(1_000);
  const firstSave = store.save();
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gets, 7, 'first save read the jar and is now held in encrypt');
  // Mutate the jar and fire the watcher while save #1 is still in flight.
  jar.push(sessionCookie({ name: 'sid5', value: 'fifth' }));
  cookies.emit('changed', {}, { name: 'sid5', session: true }, 'explicit', false);
  await tickOnly(1_000);
  assert.equal(gets, 7, 'watcher coalesced onto the in-flight save without re-reading yet');
  // Let save #1 finish writing (it only contains up to sid4).
  encryptGate = null;
  releaseEncrypt();
  await firstSave;
  await new Promise((resolve) => setImmediate(resolve));
  const firstSnapshot = JSON.parse(Buffer.from(await readFile(store.file)).reverse().toString('utf8'));
  assert.equal(
    firstSnapshot.cookies.some((c) => c.name === 'sid5'),
    false,
    'first save did not yet include the mid-save cookie'
  );
  // Next idle autosave must run (changeSeq > savedSeq) and persist sid5.
  await tickAndAwaitInFlightSave(60_000, 8);
  const secondSnapshot = JSON.parse(Buffer.from(await readFile(store.file)).reverse().toString('utf8'));
  assert.equal(
    secondSnapshot.cookies.some((c) => c.name === 'sid5' && c.value === 'fifth'),
    true,
    'second change persisted on next idle autosave'
  );

  // 7. Clean again: idle interval skips.
  await tickOnly(60_000);
  assert.equal(gets, 8, 'skips again once mid-save change is stored');

  // 8. After UNCHANGED_REFRESH_MS (24 h), snapshot age is refreshed even without pages.
  now += 24 * 60 * 60 * 1_000;
  await tickAndAwaitInFlightSave(60_000, 9);

  // 9. When a page is open, autosave runs normally (unchanged fingerprint returns early without disk write).
  hasPages = true;
  await tickOnly(60_000);
  assert.equal(gets, 10, 'runs normally when a page is open');
});
