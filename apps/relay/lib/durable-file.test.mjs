import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DeviceStore } from './device-store.mjs';
import { VAPID_FILE, loadOrCreateVapidKeys } from './web-push.mjs';

/** Runs `run` with `fs[name]` failing on its call number `failing` and later ones. */
function withFailing(t, name, failing, run) {
  const real = fs[name];
  let calls = 0;
  t.mock.method(fs, name, (...args) => {
    calls += 1;
    if (calls >= failing) throw Object.assign(new Error(`${name} failed`), { code: 'EIO' });
    return real(...args);
  });
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  return logged;
}

test('a write that does not reach the disk is refused and leaves the old file and the old state', (t) => {
  for (const step of ['fsyncSync', 'renameSync']) {
    const dir = mkdtempSync(join(tmpdir(), 'mixdog-relay-durable-'));
    try {
      const store = new DeviceStore(dir);
      const kept = randomUUID();
      const refused = randomUUID();
      store.authenticate(kept, '0123456789abcdef');
      withFailing(t, step, 1, () => assert.equal(store.authenticate(refused, '0123456789abcdef'), false, step));
      assert.equal(store.isKnown(refused), false);
      assert.deepEqual([...new DeviceStore(dir).devices.keys()], [kept]);
      assert.deepEqual(readdirSync(dir), ['devices.json'], 'no half-written file is left');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a rename the disk does not confirm counts, since the new file is live, and is logged once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-relay-durable-'));
  try {
    const store = new DeviceStore(dir);
    const ids = [randomUUID(), randomUUID()];
    const logged = ids.flatMap((id) =>
      withFailing(t, 'fsyncSync', 2, () => assert.equal(store.authenticate(id, '0123456789abcdef'), true))
    );
    assert.equal(logged.length, 1);
    assert.match(logged[0], /power cut .* previous devices\.json/);
    assert.deepEqual([...new DeviceStore(dir).devices.keys()], ids);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('credential files are flushed before they take the live name, so a power cut leaves a complete one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-relay-durable-'));
  const { renameSync, fsyncSync } = fs;
  const steps = [];
  t.mock.method(fs, 'fsyncSync', (handle) => {
    fsyncSync(handle);
    steps.push('flush');
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    renameSync(from, to);
    steps.push('rename');
  });
  syncBuiltinESMExports();
  try {
    const store = new DeviceStore(dir);
    const deviceId = randomUUID();
    assert.equal(store.authenticate(deviceId, '0123456789abcdef'), true);
    assert.deepEqual(steps.splice(0), ['flush', 'rename', 'flush']);
    assert.ok(loadOrCreateVapidKeys(dir));
    assert.deepEqual(steps.splice(0), ['flush', 'rename', 'flush']);
    assert.deepEqual([...new DeviceStore(dir).devices.keys()], [deviceId]);
    assert.ok(JSON.parse(readFileSync(join(dir, VAPID_FILE), 'utf8')).publicKey);
    assert.deepEqual(readdirSync(dir).sort(), ['devices.json', VAPID_FILE]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
