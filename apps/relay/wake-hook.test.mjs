import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

import { startRelay } from './server.mjs';
import { DESKTOP_OFFLINE_CLOSE } from './lib/relay-legs.mjs';

const SECRET = '0123456789abcdef';

async function setup(onDesktopWake) {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-relay-wake-'));
  const renderer = join(dir, 'renderer');
  mkdirSync(renderer);
  writeFileSync(join(renderer, 'index.html'), '<!doctype html><title>Mixdog</title>');
  const relay = await startRelay({
    port: 0,
    dataDir: join(dir, 'data'),
    rendererDir: renderer,
    offlineGraceMs: 5_000,
    onDesktopWake,
  });
  const deviceId = randomUUID();
  relay.store.authenticate(deviceId, SECRET);
  const registered = relay.store.registerClient(deviceId, 'bbbbbbbb', {});
  const auth = `Basic ${Buffer.from(`${deviceId}:${SECRET}`).toString('base64')}`;
  return { relay, deviceId, token: registered.token, auth };
}

function phoneUrl(relay, token, hold) {
  return `ws://127.0.0.1:${relay.port}/ws?token=${token}${hold ? '&hold=1' : ''}`;
}

function openPhone(relay, token, hold) {
  return new WebSocket(phoneUrl(relay, token, hold), { headers: { Origin: `http://127.0.0.1:${relay.port}` } });
}

function opened(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

function closed(ws, ms = 2_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timed out')), ms);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.once('error', () => {});
  });
}

function nextJson(ws, type, ms = 2_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${type} timed out`)), ms);
    const onMessage = (raw) => {
      let value;
      try {
        value = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (value?.type !== type) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(value);
    };
    ws.on('message', onMessage);
  });
}

function terminateAll(sockets) {
  for (const ws of sockets) {
    try {
      ws.terminate();
    } catch {}
  }
}

test('authenticated hold phone with desktop offline wakes and stays parked until desktop joins', async () => {
  const calls = [];
  const { relay, deviceId, token, auth } = await setup((info) => calls.push(info));
  const sockets = [];
  try {
    const phone = openPhone(relay, token, true);
    sockets.push(phone);
    let phoneClosed = false;
    phone.once('close', () => {
      phoneClosed = true;
    });
    await opened(phone);
    await delay(100);
    assert.deepEqual(calls, [{ deviceId, clientId: 'bbbbbbbb', hold: true }]);
    assert.equal(phoneClosed, false);

    const desktop = new WebSocket(`ws://127.0.0.1:${relay.port}/desktop`, { headers: { Authorization: auth } });
    sockets.push(desktop);
    const announced = nextJson(desktop, 'client-open');
    await opened(desktop);
    assert.equal((await announced).browserClientId, 'bbbbbbbb');
    assert.equal(phoneClosed, false);
    assert.equal(calls.length, 1);
  } finally {
    terminateAll(sockets);
    await relay.close();
  }
});

test('authenticated phone with desktop online does not wake', async () => {
  const calls = [];
  const { relay, token, auth } = await setup((info) => calls.push(info));
  const sockets = [];
  try {
    const desktop = new WebSocket(`ws://127.0.0.1:${relay.port}/desktop`, { headers: { Authorization: auth } });
    sockets.push(desktop);
    await opened(desktop);
    for (const hold of [true, false]) {
      const announced = nextJson(desktop, 'client-open');
      const phone = openPhone(relay, token, hold);
      sockets.push(phone);
      await opened(phone);
      await announced;
    }
    await delay(100);
    assert.deepEqual(calls, []);
  } finally {
    terminateAll(sockets);
    await relay.close();
  }
});

test('unauthenticated or invalid token phone does not wake', async () => {
  const calls = [];
  const { relay } = await setup((info) => calls.push(info));
  const sockets = [];
  try {
    for (const hold of [true, false]) {
      const phone = openPhone(relay, 'not-a-real-token', hold);
      sockets.push(phone);
      await closed(phone).catch(() => {});
      const bare = new WebSocket(`ws://127.0.0.1:${relay.port}/ws${hold ? '?hold=1' : ''}`, {
        headers: { Origin: `http://127.0.0.1:${relay.port}` },
      });
      sockets.push(bare);
      await closed(bare).catch(() => {});
    }
    await delay(100);
    assert.deepEqual(calls, []);
  } finally {
    terminateAll(sockets);
    await relay.close();
  }
});

test('throwing or rejecting wake hook never breaks the relay', async () => {
  for (const hook of [
    () => {
      throw new Error('boom');
    },
    async () => {
      throw new Error('async boom');
    },
  ]) {
    let called = 0;
    const { relay, token, auth } = await setup((info) => {
      called += 1;
      return hook(info);
    });
    const sockets = [];
    try {
      const phone = openPhone(relay, token, true);
      sockets.push(phone);
      await opened(phone);
      await delay(100);
      assert.equal(called, 1);
      assert.equal(phone.readyState, WebSocket.OPEN);
      const offline = openPhone(relay, token, false);
      sockets.push(offline);
      assert.equal(await closed(offline), DESKTOP_OFFLINE_CLOSE);
      const desktop = new WebSocket(`ws://127.0.0.1:${relay.port}/desktop`, { headers: { Authorization: auth } });
      sockets.push(desktop);
      const announced = nextJson(desktop, 'client-open');
      await opened(desktop);
      assert.equal((await announced).browserClientId, 'bbbbbbbb');
    } finally {
      terminateAll(sockets);
      await relay.close();
    }
  }
});

test('authenticated non-hold phone with desktop offline wakes and still gets 4002', async () => {
  const calls = [];
  const { relay, deviceId, token } = await setup((info) => calls.push(info));
  const sockets = [];
  try {
    const phone = openPhone(relay, token, false);
    sockets.push(phone);
    assert.equal(await closed(phone), DESKTOP_OFFLINE_CLOSE);
    await delay(50);
    assert.deepEqual(calls, [{ deviceId, clientId: 'bbbbbbbb', hold: false }]);
  } finally {
    terminateAll(sockets);
    await relay.close();
  }
});

test('relay without wake hook behaves as before', async () => {
  const { relay, token } = await setup(undefined);
  const sockets = [];
  try {
    assert.equal(relay.onDesktopWake, undefined);
    const phone = openPhone(relay, token, false);
    sockets.push(phone);
    assert.equal(await closed(phone), DESKTOP_OFFLINE_CLOSE);
  } finally {
    terminateAll(sockets);
    await relay.close();
  }
});
