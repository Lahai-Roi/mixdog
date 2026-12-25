import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import {
  APPROVED_CLAIM_RETAIN_MS,
  CLAIM_TTL_MS,
  EXPIRED_CLAIM_RETAIN_MS,
  MAX_PENDING_CLAIMS,
  MAX_PENDING_CLAIMS_PER_DEVICE,
  MAX_PENDING_CLAIMS_PER_SOURCE,
  MAX_REPLACED_CLAIMS_PER_DEVICE,
  MAX_REPLACED_CLAIMS_PER_SOURCE,
  handleClaimRequest,
  handleClientRegistration,
} from './relay-pairing.mjs';
import { startRelay } from '../server.mjs';
import { recordingResponse } from './test-recording-response.mjs';

test('pending claim pool bounds are the ones the HTTP handler enforces', () => {
  assert.equal(MAX_PENDING_CLAIMS, 64);
  assert.equal(MAX_PENDING_CLAIMS_PER_DEVICE, 8);
  assert.equal(MAX_PENDING_CLAIMS_PER_SOURCE, 8);
  assert.equal(CLAIM_TTL_MS, 300_000);
});

test('client registration refuses non-POST and cross-origin callers', async () => {
  const response = recordingResponse();
  await handleClientRegistration({}, { allow: () => true }, { method: 'GET', headers: {}, socket: {} }, response);
  assert.equal(response.recorded[0].status, 405);
  await handleClientRegistration(
    {},
    { allow: () => true },
    { method: 'POST', headers: { origin: 'https://evil.example', host: 'relay.example' }, socket: { encrypted: true } },
    response
  );
  assert.equal(response.recorded[1].status, 403);
});

async function pollClaim(claims, claimId) {
  const response = recordingResponse();
  await handleClaimRequest(
    { store: {}, liveDesktops: new Map(), claims, unauthorizedLimiter: { allow: () => true } },
    { method: 'GET', url: `/claim/${claimId}`, headers: {} },
    response
  );
  assert.equal(response.recorded[0].status, 200);
  return JSON.parse(response.recorded[0].body);
}

test('claim GET for an id this relay does not hold is unknown, not expired or 404', async () => {
  assert.deepEqual(await pollClaim(new Map(), 'missing'), { status: 'unknown' });
});

function claimRecord(overrides) {
  return {
    id: 'c1',
    deviceId: 'dev',
    clientId: 'bbbbbbbb',
    status: 'approved',
    token: 'a'.repeat(64),
    sealed: { box: 'opaque' },
    expiresAt: Date.now() + APPROVED_CLAIM_RETAIN_MS,
    ...overrides,
  };
}

test('an approved claim can be read again until its retention ends, then it is unknown', async (t) => {
  const claim = claimRecord();
  const claims = new Map([[claim.id, claim]]);
  const approved = { status: 'approved', clientId: 'bbbbbbbb', token: claim.token, sealed: { box: 'opaque' } };
  assert.deepEqual(await pollClaim(claims, 'c1'), approved);
  assert.deepEqual(await pollClaim(claims, 'c1'), approved, 'a lost answer can be asked for again');
  // Another claim id is not this claim: no credential for a guess.
  assert.deepEqual(await pollClaim(claims, 'c2'), { status: 'unknown' });
  t.mock.method(Date, 'now', () => claim.expiresAt + 1);
  assert.deepEqual(await pollClaim(claims, 'c1'), { status: 'unknown' });
  assert.equal(claims.size, 0);
});

test('a lapsed pending claim answers expired for a while, then unknown', async (t) => {
  const claim = claimRecord({ status: 'pending', token: '', sealed: null, expiresAt: Date.now() - 1 });
  const claims = new Map([[claim.id, claim]]);
  assert.deepEqual(await pollClaim(claims, 'c1'), { status: 'expired' });
  assert.deepEqual(await pollClaim(claims, 'c1'), { status: 'expired' });
  t.mock.method(Date, 'now', () => claim.expiresAt + EXPIRED_CLAIM_RETAIN_MS + 10);
  assert.deepEqual(await pollClaim(claims, 'c1'), { status: 'unknown' });
});

test('registering with the claim credential ends the re-read window', async () => {
  const claim = claimRecord();
  const other = claimRecord({ id: 'c2', token: 'b'.repeat(64) });
  const claims = new Map([
    [claim.id, claim],
    [other.id, other],
  ]);
  const store = {
    clientAccessForToken: (token) => (token === claim.token ? { deviceId: 'dev', clientId: 'bbbbbbbb' } : null),
    touchClient() {},
  };
  const response = recordingResponse();
  const request = new EventEmitter();
  request.method = 'POST';
  request.url = '/client/register';
  request.headers = { origin: 'https://relay.example', host: 'relay.example', authorization: `Bearer ${claim.token}` };
  request.socket = { encrypted: true };
  queueMicrotask(() => {
    request.emit('data', Buffer.from(JSON.stringify({ clientId: 'bbbbbbbb' })));
    request.emit('end');
  });
  await handleClientRegistration(store, { allow: () => true }, request, response, claims);
  assert.equal(response.recorded[0].status, 200);
  assert.deepEqual([...claims.keys()], ['c2']);
});

test('claim POST refuses malformed fields before lookup and unknown desktops after lookup', async () => {
  const deviceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  for (const [body, expectedChecks] of [
    [{ deviceId: 'nope', clientId: 'nope', publicKey: 'x' }, []],
    [{ deviceId, clientId: 'bbbbbbbb', publicKey: 'A'.repeat(86) }, [deviceId]],
  ]) {
    const request = new EventEmitter();
    request.method = 'POST';
    request.url = '/claim';
    request.headers = { origin: 'https://relay.example', host: 'relay.example' };
    request.socket = { encrypted: true };
    queueMicrotask(() => {
      request.emit('data', Buffer.from(JSON.stringify(body)));
      request.emit('end');
    });
    const checkedDevices = [];
    const response = recordingResponse();
    await handleClaimRequest(
      {
        store: {
          isKnown(id) {
            checkedDevices.push(id);
            return false;
          },
        },
        liveDesktops: new Map(),
        claims: new Map(),
        unauthorizedLimiter: { allow: () => true },
      },
      request,
      response
    );
    assert.equal(response.recorded[0].status, 404);
    assert.deepEqual(checkedDevices, expectedChecks);
  }
});

const SECRET = '0123456789abcdef';
const basic = (deviceId) => `Basic ${Buffer.from(`${deviceId}:${SECRET}`).toString('base64')}`;

async function withRelay(options, run) {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-relay-pairing-'));
  const relay = await startRelay({ port: 0, dataDir: join(dir, 'data'), ...options });
  const sockets = [];
  /** The desktop leg of `deviceId`, or the status its upgrade was refused with. */
  const dial = (deviceId, headers = {}, path = '/desktop') =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${relay.port}${path}`, {
        headers: { Authorization: basic(deviceId), ...headers },
      });
      sockets.push(socket);
      socket.frames = [];
      socket.on('message', (raw) => socket.frames.push(JSON.parse(String(raw))));
      socket.once('open', () => resolve(socket));
      socket.once('unexpected-response', (_request, response) => resolve(response.statusCode));
      socket.once('error', reject);
    });
  try {
    await run({ relay, dial, origin: `http://127.0.0.1:${relay.port}` });
  } finally {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Settles once the relay handled everything `socket` sent before. */
const handled = (socket) =>
  new Promise((resolve) => {
    socket.once('pong', resolve);
    socket.ping();
  });

const askClaim = (origin, deviceId, index, clientId = 'bbbbbbbb') =>
  fetch(`${origin}/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ deviceId, clientId, publicKey: String(index).padStart(2, '0').repeat(43) }),
  });

test('an approval is still there for a phone that slept for minutes', async (t) => {
  await withRelay({}, async ({ dial, origin }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    const { claimId } = await (await askClaim(origin, deviceId, 1)).json();
    desktop.send(JSON.stringify({ type: 'claim-approve', claimId, sealed: { box: 'opaque' } }));
    await handled(desktop);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 4 * 60_000);
    const poll = await (await fetch(`${origin}/claim/${claimId}`)).json();
    assert.equal(poll.status, 'approved');
    assert.match(poll.token, /^[0-9a-f]{64}$/);
  });
});

test('a desktop that names its claim is told in the listing what became of it, and of no other desktop’s claim', async (t) => {
  await withRelay({}, async ({ relay, dial, origin }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    relay.store.registerClient(deviceId, 'bbbbbbbb', {});
    const list = async (socket, claimId) => {
      const requestId = randomUUID();
      socket.send(JSON.stringify({ type: 'list-clients', requestId, claimId }));
      await handled(socket);
      return socket.frames.find((frame) => frame.requestId === requestId).clients;
    };
    const approve = async (index) => {
      const { claimId } = await (await askClaim(origin, deviceId, index)).json();
      desktop.send(JSON.stringify({ type: 'claim-approve', claimId, sealed: { box: 'opaque' } }));
      return claimId;
    };
    const taken = await approve(1);
    assert.deepEqual(
      (await list(desktop, taken)).map((row) => row.claim),
      ['approved']
    );
    assert.equal('claim' in (await list(desktop))[0], false);

    const failing = t.mock.method(relay.store, 'saveOrLog', () => false);
    const refused = await approve(2);
    assert.deepEqual(
      (await list(desktop, refused)).map((row) => row.claim),
      ['denied'],
      'the phone’s earlier pairing is still listed'
    );
    failing.mock.restore();

    const otherId = randomUUID();
    const other = await dial(otherId);
    relay.store.registerClient(otherId, 'bbbbbbbb', {});
    assert.equal((await list(other, taken))[0].claim, 'unknown', 'nothing is said of another desktop’s claim');
  });
});

test('a desktop is told outright that the relay does not hold the claim it names', async () => {
  await withRelay({}, async ({ relay, dial }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    relay.store.registerClient(deviceId, 'bbbbbbbb', {});
    desktop.send(JSON.stringify({ type: 'list-clients', requestId: 'r1', claimId: randomUUID() }));
    await handled(desktop);
    const { clients } = desktop.frames.find((frame) => frame.requestId === 'r1');
    assert.deepEqual(
      clients.map((row) => row.claim),
      ['unknown']
    );
  });
});

test('asking again after a cancel does not use up the claims, the user’s no does', async () => {
  await withRelay({}, async ({ dial, origin }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    const deny = async (claimId) => {
      desktop.send(JSON.stringify({ type: 'claim-deny', claimId }));
      await handled(desktop);
    };
    let previous = null;
    // The desktop denies a client's older request when a newer one arrives.
    for (let index = 0; index < 20; index += 1) {
      const response = await askClaim(origin, deviceId, index);
      assert.equal(response.status, 202, `request ${index}`);
      const { claimId } = await response.json();
      if (previous) await deny(previous);
      previous = claimId;
    }
    await deny(previous);
    for (let index = 1; index < MAX_PENDING_CLAIMS_PER_DEVICE; index += 1) {
      const response = await askClaim(origin, deviceId, index, 'cccccccc');
      assert.equal(response.status, 202);
      await deny((await response.json()).claimId);
    }
    assert.equal((await askClaim(origin, deviceId, 90, 'cccccccc')).status, 503);
  });
});

test('claims that ran out on an idle relay leave room for the next request', async (t) => {
  await withRelay({}, async ({ dial, origin }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    let claimId;
    for (let index = 0; index < MAX_PENDING_CLAIMS_PER_DEVICE; index += 1) {
      const response = await askClaim(origin, deviceId, index);
      assert.equal(response.status, 202);
      ({ claimId } = await response.json());
      desktop.send(JSON.stringify({ type: 'claim-deny', claimId }));
      await handled(desktop);
    }
    assert.equal((await askClaim(origin, deviceId, 90)).status, 503);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + CLAIM_TTL_MS + 2 * EXPIRED_CLAIM_RETAIN_MS);
    assert.equal((await askClaim(origin, deviceId, 91)).status, 202);
    const poll = await (await fetch(`${origin}/claim/${claimId}`)).json();
    assert.equal(poll.status, 'expired', 'a phone that slept is still told, and does not ask by itself again');
  });
});

test('a source that keeps replacing its own request is stopped, and another phone still gets in', async () => {
  await withRelay({ trustLocalProxy: true }, async ({ dial, origin }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    const ask = (from, clientId, index) =>
      fetch(`${origin}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Forwarded-For': from },
        body: JSON.stringify({ deviceId, clientId, publicKey: String(index).padStart(4, '0').padEnd(86, 'A') }),
      });
    let previous = null;
    let accepted = 0;
    for (let index = 0; index < 200; index += 1) {
      const response = await ask('203.0.113.9', 'bbbbbbbb', index);
      if (response.status !== 202) {
        assert.equal(response.status, 503);
        continue;
      }
      accepted += 1;
      const { claimId } = await response.json();
      if (previous) desktop.send(JSON.stringify({ type: 'claim-deny', claimId: previous }));
      await handled(desktop);
      previous = claimId;
    }
    assert.equal(accepted, MAX_REPLACED_CLAIMS_PER_SOURCE + 1);
    assert.equal((await ask('198.51.100.4', 'cccccccc', 0)).status, 202);
    assert.ok(MAX_REPLACED_CLAIMS_PER_DEVICE > MAX_REPLACED_CLAIMS_PER_SOURCE);
  });
});

test('an unpair asked again after its answer was lost is confirmed', async () => {
  await withRelay({}, async ({ relay, dial }) => {
    const deviceId = randomUUID();
    const desktop = await dial(deviceId);
    relay.store.registerClient(deviceId, 'bbbbbbbb', {});
    for (const requestId of ['r1', 'r2']) {
      desktop.send(JSON.stringify({ type: 'revoke-client', requestId, clientId: 'bbbbbbbb' }));
      await handled(desktop);
      assert.equal(desktop.frames.find((frame) => frame.requestId === requestId).ok, true, requestId);
    }
  });
});

test('with a list of PCs a stranger’s PC is refused and a PC of today’s store stays', async () => {
  const { parseAllowedPcs, DeviceStore } = await import('./device-store.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-relay-list-'));
  const [paired, mine, stranger] = [randomUUID(), randomUUID(), randomUUID()];
  const token = (() => {
    const today = new DeviceStore(dir);
    today.authenticate(paired, SECRET);
    return today.registerClient(paired, 'bbbbbbbb', {}).token;
  })();
  try {
    const allowedPcs = parseAllowedPcs(` ${mine.toUpperCase()}, not-an-id,`);
    await withRelay({ dataDir: dir, allowedPcs }, async ({ relay, dial }) => {
      assert.equal(await dial(stranger), 401);
      assert.equal(await dial(stranger, {}, '/hookleg'), 401);
      assert.equal(relay.store.isKnown(stranger), false);
      assert.equal((await dial(mine)).readyState, WebSocket.OPEN);
      assert.equal((await dial(paired)).readyState, WebSocket.OPEN);
      assert.deepEqual(relay.store.clientAccessForToken(token), { deviceId: paired, clientId: 'bbbbbbbb' });
    });
    assert.equal(parseAllowedPcs(''), null, 'unset: any PC may register');
    assert.deepEqual([...parseAllowedPcs('typo')], [], 'a list with only mistakes lets nobody in');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('behind a local proxy each caller has limits of its own, and without the option the header is ignored', async () => {
  for (const trustLocalProxy of [true, false]) {
    await withRelay({ trustLocalProxy }, async ({ dial, origin }) => {
      const guess = (from) =>
        fetch(`${origin}/pair-code/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': from },
          body: '{"code":"x"}',
        });
      for (let index = 0; index < 5; index += 1) assert.equal((await guess('203.0.113.9')).status, 404);
      assert.equal((await guess('203.0.113.9')).status, 429);
      assert.equal((await guess('192.0.2.1, 203.0.113.9')).status, 429, 'an address the caller wrote changes nothing');
      assert.equal((await guess('198.51.100.4')).status, trustLocalProxy ? 404 : 429);

      for (let index = 0; index < 5; index += 1) {
        assert.equal(typeof (await dial(randomUUID(), { 'X-Forwarded-For': '203.0.113.9' })), 'object');
      }
      assert.equal(await dial(randomUUID(), { 'X-Forwarded-For': '203.0.113.9' }), 429);
      const other = await dial(randomUUID(), { 'X-Forwarded-For': '198.51.100.4' });
      assert.equal(typeof other === 'object', trustLocalProxy);
    });
  }
});
