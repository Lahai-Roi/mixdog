import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLocalRelayHost,
  matchesServerEntry,
  parseDotEnv,
  resolveLocalRelayConfig,
  verifyRelayProcessWithOs,
} from './local-relay-host';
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
    verifyRelayProcess: async ({ pid }) => pid === 42424,
    isPidAlive: () => false,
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
    verifyRelayProcess: async ({ pid }) => pid === 55111,
    isPidAlive: () => false,
    killImpl: (pid, sig) => killed.push([pid, sig]),
  });

  const res = await host.start();
  assert.deepEqual(res, { started: false, adopted: true, pid: 55111 });
  await host.stop({ preserve: false });
  assert.deepEqual(killed, [[55111, 'SIGTERM']]);
});

test('starts a fresh relay after an adopted process exits', async (t) => {
  const fx = makeFixture(t);
  const state = join(fx.dataDir, 'managed-relay.json');
  writeFileSync(state, JSON.stringify({ pid: 55111, port: 9800 }));
  let alive = true;
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => alive,
    verifyRelayProcess: async ({ pid }) => pid === 55111 && alive,
    isPidAlive: (pid) => pid === 55111 && alive,
    spawnImpl: () => ({ pid: 55112 }),
  });
  assert.deepEqual(await host.start(), { started: false, adopted: true, pid: 55111 });
  assert.deepEqual(await host.start(), { started: false, adopted: false, pid: 55111 });
  alive = false;
  assert.deepEqual(await host.start(), { started: true, adopted: false, pid: 55112 });
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).pid, 55112);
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

test('serializes overlapping start and stop calls so stop during checkPort aborts spawn and concurrent starts never double-spawn', async (t) => {
  const fx = makeFixture(t);
  let releasePortCheck;
  const portGate = new Promise((resolve) => {
    releasePortCheck = resolve;
  });
  let checkCalls = 0;
  let spawnedCount = 0;
  const killed = [];
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => {
      checkCalls += 1;
      if (checkCalls === 1) await portGate;
      return false;
    },
    spawnImpl: () => {
      spawnedCount += 1;
      return { pid: 61000 + spawnedCount, unref() {} };
    },
    verifyRelayProcess: async () => true,
    isPidAlive: () => false,
    killImpl: (pid, sig) => killed.push([pid, sig]),
  });

  const startPending = host.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stopPending = host.stop({ preserve: false });
  releasePortCheck();
  const [startRes] = await Promise.all([startPending, stopPending]);
  assert.deepEqual(startRes, { started: false, adopted: false, pid: null });
  assert.equal(spawnedCount, 0);
  assert.deepEqual(killed, []);

  const [s1, s2] = await Promise.all([host.start(), host.start()]);
  assert.equal(spawnedCount, 1);
  assert.deepEqual(s1, { started: true, adopted: false, pid: 61001 });
  assert.deepEqual(s2, { started: false, adopted: false, pid: 61001 });
  await host.stop({ preserve: false });
  assert.deepEqual(killed, [[61001, 'SIGTERM']]);
});

test('attaches child error and exit listeners to log safely and clean up state', async (t) => {
  const fx = makeFixture(t);
  const logs = [];
  const killed = [];
  const children = [];
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => false,
    spawnImpl: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 72001 + children.length,
        exitCode: null,
        signalCode: null,
        unref() {},
      });
      children.push(child);
      return child;
    },
    verifyRelayProcess: async () => true,
    isPidAlive: () => false,
    killImpl: (pid, sig) => killed.push([pid, sig]),
    onLog: (msg) => logs.push(msg),
  });

  const started = await host.start();
  assert.equal(started.pid, 72001);
  assert.equal(children[0].listenerCount('error'), 1);
  assert.equal(children[0].listenerCount('exit'), 1);

  children[0].emit('error', new Error('ephemeral failure'));
  assert.ok(logs.some((m) => m.includes('ephemeral failure')));

  children[0].exitCode = 1;
  children[0].emit('exit', 1, null);
  // Settles once the start it has made itself is over and written.
  assert.deepEqual(await host.start(), { started: false, adopted: false, pid: 72002 });
  const savedAfterExit = JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8'));
  assert.equal(savedAfterExit.pid, 72002, 'the record is of the one started in its place');
  children[1].exitCode = 1;
  await host.stop({ preserve: false });
  assert.deepEqual(killed, [], 'already-exited child is not signaled');
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, null);
});

test('a relay that died is started again, once when it dies early; one that was stopped is not', async (t) => {
  const fx = makeFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const children = [];
  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => false,
    spawnImpl: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 73001 + children.length,
        exitCode: null,
        signalCode: null,
        unref() {},
      });
      children.push(child);
      return child;
    },
    verifyRelayProcess: async () => true,
    isPidAlive: () => false,
    killImpl: () => {},
    onLog: () => {},
  });
  const die = (child) => {
    child.exitCode = 1;
    child.emit('exit', 1, null);
  };
  const started = async (count, why) => {
    const deadline = 500;
    for (let i = 0; i < deadline; i += 1) {
      if (children.length >= count) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(children.length, count, why);
    // Settles once the start before it is over.
    await host.start();
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

  await host.start();
  t.mock.timers.setTime(1_060_000);
  die(children[0]);
  await started(2, 'started again');
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, 73002);
  die(children[1]);
  await started(3, 'it may have run well and died early');
  die(children[2]);
  await settled();
  assert.equal(children.length, 3, 'twice in a row: it would end again');

  await host.start();
  t.mock.timers.setTime(1_120_000);
  await host.stop({ preserve: false });
  die(children[3]);
  await settled();
  assert.equal(children.length, 4, 'a stopped relay stays stopped');

  await host.start();
  die(children[4]);
  await started(6, 'the next deliberate start has its own second chance');
});

test('refuses to adopt or signal an unverified or reused PID', async (t) => {
  const fx = makeFixture(t);
  writeFileSync(
    join(fx.dataDir, 'managed-relay.json'),
    JSON.stringify({ pid: 88888, port: 9800, startedAt: 1000 })
  );
  const killed = [];
  const logs = [];
  const adoptHost = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => true,
    verifyRelayProcess: async () => false,
    killImpl: (pid, sig) => killed.push([pid, sig]),
    onLog: (msg) => logs.push(msg),
  });

  const adoptRes = await adoptHost.start();
  assert.deepEqual(adoptRes, { started: false, adopted: false, pid: null });
  await adoptHost.stop({ preserve: false });
  assert.deepEqual(killed, []);
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, null);
  assert.ok(logs.some((m) => m.includes('88888')));

  let allowVerify = true;
  const stopHost = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => false,
    spawnImpl: () => ({ pid: 88889, unref() {} }),
    verifyRelayProcess: async () => allowVerify,
    killImpl: (pid, sig) => killed.push([pid, sig]),
    onLog: (msg) => logs.push(msg),
  });

  await stopHost.start();
  allowVerify = false;
  await stopHost.stop({ preserve: false });
  assert.deepEqual(killed, [], 'must not SIGTERM a PID whose identity fails verification at stop time');
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, null);
  assert.ok(logs.some((m) => m.includes('88889')));
});

test('quit arriving during adoption still verifies and stops the handed-off relay', async (t) => {
  const fx = makeFixture(t);
  writeFileSync(
    join(fx.dataDir, 'managed-relay.json'),
    JSON.stringify({ pid: 55112, port: 9800, startedAt: 1000 })
  );
  let releasePort;
  const portGate = new Promise((resolve) => {
    releasePort = resolve;
  });
  let releaseVerify;
  const verifyGate = new Promise((resolve) => {
    releaseVerify = resolve;
  });
  let verifyCalls = 0;
  const killed = [];

  const host = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => {
      await portGate;
      return true;
    },
    verifyRelayProcess: async ({ pid }) => {
      verifyCalls += 1;
      if (verifyCalls === 1) await verifyGate;
      return pid === 55112;
    },
    isPidAlive: () => false,
    killImpl: (pid, sig) => killed.push([pid, sig]),
  });

  const startPending = host.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stopPending = host.stop({ preserve: false });
  releasePort();
  await new Promise((resolve) => setImmediate(resolve));
  releaseVerify();

  await Promise.all([startPending, stopPending]);
  assert.deepEqual(killed, [[55112, 'SIGTERM']]);
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, null);
});

test('inconclusive verification and unconfirmed exit retain managed-relay.json', async (t) => {
  const fx = makeFixture(t);
  const logs = [];
  const killed = [];

  // Inconclusive verification on adopt retains persisted PID.
  writeFileSync(join(fx.dataDir, 'managed-relay.json'), JSON.stringify({ pid: 91001, port: 9800 }));
  const adoptHost = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => true,
    verifyRelayProcess: async () => 'inconclusive',
    onLog: (msg) => logs.push(msg),
  });
  const adoptRes = await adoptHost.start();
  assert.deepEqual(adoptRes, { started: false, adopted: false, pid: null });
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, 91001);

  // Inconclusive verification on stop skips SIGTERM and retains persisted PID.
  let verifyOutcome = 'verified';
  let alive = false;
  const stopHost = createLocalRelayHost({
    env: {
      MIXDOG_RELAY_URL: 'wss://example.ts.net',
      MIXDOG_LOCAL_RELAY_DIR: fx.relayDir,
      MIXDOG_LOCAL_RELAY_ENV: fx.envFile,
    },
    isPortListening: async () => false,
    spawnImpl: () => ({ pid: 91002, unref() {} }),
    verifyRelayProcess: async () => verifyOutcome,
    isPidAlive: () => alive,
    killImpl: (pid, sig) => killed.push([pid, sig]),
    onLog: (msg) => logs.push(msg),
  });
  await stopHost.start();
  verifyOutcome = 'inconclusive';
  await stopHost.stop({ preserve: false });
  assert.deepEqual(killed, []);
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, 91002);

  // Verified stop where process fails to exit retains persisted PID so retry can stop it.
  verifyOutcome = 'verified';
  alive = true;
  await stopHost.stop({ preserve: false });
  assert.deepEqual(killed, [[91002, 'SIGTERM']]);
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, 91002);

  // Retry succeeds once process exits.
  alive = false;
  await stopHost.stop({ preserve: false });
  assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'managed-relay.json'), 'utf8')).pid, null);
});

test('POSIX verification forces LC_ALL=C and enforces exact serverEntry and start-time checks', async () => {
  const entry = '/Users/Test User/relay/server.mjs';
  assert.equal(matchesServerEntry(`"/app/Mixdog" "${entry}"`, entry, 'darwin'), true);
  assert.equal(matchesServerEntry(`/app/Mixdog ${entry} --flag`, entry, 'linux'), true);
  assert.equal(matchesServerEntry(`/app/Mixdog ${entry}.bak`, entry, 'linux'), false);
  assert.equal(matchesServerEntry(`/app/Mixdog /other${entry}`, entry, 'linux'), false);

  const startedAt = Date.parse('Fri Dec 18 19:00:00 2026');
  const seenEnvs = [];
  const ok = await verifyRelayProcessWithOs(
    { pid: 1234, port: 9800, serverEntry: entry, startedAt },
    {
      platform: 'linux',
      env: { LC_ALL: 'ko_KR.UTF-8', LANG: 'ko_KR.UTF-8' },
      isPidAlive: () => true,
      execFileImpl: (_file, _args, opts, cb) => {
        seenEnvs.push(opts.env);
        cb(null, `Fri Dec 18 19:00:02 2026 /app/Mixdog ${entry}\n`, '');
      },
    }
  );
  assert.equal(ok, 'verified');
  assert.equal(seenEnvs[0].LC_ALL, 'C');
  assert.equal(seenEnvs[0].LANG, 'C');

  const suffixSpoof = await verifyRelayProcessWithOs(
    { pid: 1234, port: 9800, serverEntry: entry, startedAt },
    {
      platform: 'linux',
      isPidAlive: () => true,
      execFileImpl: (_file, _args, _opts, cb) => {
        cb(null, `Fri Dec 18 19:00:02 2026 /app/Mixdog ${entry}.bak\n`, '');
      },
    }
  );
  assert.equal(suffixSpoof, 'not-ours');

  const staleStart = await verifyRelayProcessWithOs(
    { pid: 1234, port: 9800, serverEntry: entry, startedAt },
    {
      platform: 'linux',
      isPidAlive: () => true,
      execFileImpl: (_file, _args, _opts, cb) => {
        cb(null, `Fri Dec 18 19:05:00 2026 /app/Mixdog ${entry}\n`, '');
      },
    }
  );
  assert.equal(staleStart, 'not-ours');

  const timedOut = await verifyRelayProcessWithOs(
    { pid: 1234, port: 9800, serverEntry: entry, startedAt },
    {
      platform: 'linux',
      isPidAlive: () => true,
      execFileImpl: (_file, _args, _opts, cb) => {
        cb(new Error('ETIMEDOUT'), '', '');
      },
    }
  );
  assert.equal(timedOut, 'inconclusive');
});
