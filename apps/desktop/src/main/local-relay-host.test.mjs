import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalRelayHost, parseDotEnv, resolveLocalRelayConfig } from './local-relay-host';

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'local-relay-host-'));
  const relayDir = join(root, 'relay');
  const dataDir = join(root, 'data');
  const certsDir = join(dataDir, 'certs');
  mkdirSync(relayDir, { recursive: true });
  mkdirSync(certsDir, { recursive: true });
  writeFileSync(join(relayDir, 'server.mjs'), '// stub\n');
  writeFileSync(join(certsDir, 'relay-localhost.crt'), 'CERT');
  writeFileSync(join(certsDir, 'relay-localhost.key'), 'KEY');
  const fcmPath = join(root, 'fcm.json');
  writeFileSync(fcmPath, '{}');
  const envFile = join(root, 'relay.local.env');
  writeFileSync(
    envFile,
    [
      '# comment',
      'PORT=9800',
      `DATA_DIR="${dataDir}"`,
      `FCM_SERVICE_ACCOUNT_JSON=${fcmPath}`,
      'RELAY_PUBLIC_URL=wss://example.ts.net',
    ].join('\n')
  );
  t.after(() => {
    // Scratch temp dir left for OS cleanup; no recursive delete needed.
  });
  return { root, relayDir, dataDir, envFile, fcmPath };
}

test('parseDotEnv strips quotes and comments', () => {
  const parsed = parseDotEnv('# header\nPORT=9800\nDATA_DIR="C:\\foo bar"\nSINGLE=\'abc\'\n');
  assert.deepEqual(parsed, { PORT: '9800', DATA_DIR: 'C:\\foo bar', SINGLE: 'abc' });
});

test('resolveLocalRelayConfig returns null when disabled or incomplete', (t) => {
  const fx = makeFixture(t);
  assert.equal(resolveLocalRelayConfig({ MIXDOG_RELAY_URL: 'off', MIXDOG_LOCAL_RELAY_DIR: fx.relayDir }), null);
  assert.equal(resolveLocalRelayConfig({ MIXDOG_RELAY_URL: 'wss://example.ts.net' }), null);
  const cfg = resolveLocalRelayConfig({
    MIXDOG_RELAY_URL: 'wss://example.ts.net',
    MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
    MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
  });
  assert.equal(cfg?.port, 9800);
  assert.equal(cfg?.fcmServiceAccountJson, fx.fcmPath);
});

test('starts hidden with ELECTRON_RUN_AS_NODE, preserves on release-core, and kills on full quit', async (t) => {
  const fx = makeFixture(t);
  const spawned = [];
  const killed = [];
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    execPath: 'C:\\Fake\\Mixdog.exe',
    isPortListening: async () => false,
    spawnImpl: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts });
      return { pid: 42424, unref() {} };
    },
    killImpl: (pid, sig) => killed.push([pid, sig]),
  });

  const started = await host.start();
  assert.deepEqual(started, { started: true, adopted: false, pid: 42424 });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.windowsHide, true);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(spawned[0].opts.env.PORT, '9800');

  await host.stop({ preserve: true });
  assert.deepEqual(killed, [], 'release-core reload keeps the relay alive');

  await host.stop({ preserve: false });
  assert.deepEqual(killed, [[42424, 'SIGTERM']]);
  const saved = JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8'));
  assert.equal(saved.pid, null);
});

test('adopts previously managed relay after release-core reload and stops it on full quit', async (t) => {
  const fx = makeFixture(t);
  writeFileSync(join(fx.dataDir, 'managed-relay.json'), JSON.stringify({ pid: 55111, port: 9800 }));
  const killed = [];
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => true,
    spawnImpl: () => {
      throw new Error('must not spawn when port is already listening');
    },
    killImpl: (pid, sig) => killed.push([pid, sig]),
  });

  const res = await host.start();
  assert.deepEqual(res, { started: false, adopted: true, pid: 55111 });
  await host.stop({ preserve: false });
  assert.deepEqual(killed, [[55111, 'SIGTERM']]);
});

test('does not stop an externally started relay', async (t) => {
  const fx = makeFixture(t);
  const killed = [];
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => true,
    killImpl: (pid, sig) => killed.push([pid, sig]),
  });

  const res = await host.start();
  assert.deepEqual(res, { started: false, adopted: false, pid: null });
  await host.stop({ preserve: false });
  assert.deepEqual(killed, []);
});
