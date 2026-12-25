import assert from 'node:assert/strict';
import test from 'node:test';

import { authenticateLeg, browserSocketOriginAllowed, clientIp, noteProxiedCaller } from './relay-http.mjs';

test('browser websocket upgrades require the relay origin', () => {
  assert.equal(
    browserSocketOriginAllowed({
      headers: { origin: 'https://relay.example', host: 'relay.example' },
      socket: { encrypted: true },
    }),
    true
  );
  assert.equal(
    browserSocketOriginAllowed({
      headers: { origin: 'http://127.0.0.1:9800', host: '127.0.0.1:9800' },
      socket: { encrypted: false },
    }),
    true
  );
  assert.equal(
    browserSocketOriginAllowed({
      headers: { origin: 'https://evil.example', host: 'relay.example' },
      socket: { encrypted: true },
    }),
    false
  );
  assert.equal(
    browserSocketOriginAllowed({
      headers: { host: 'relay.example' },
      socket: { encrypted: true },
    }),
    false
  );
  assert.equal(
    browserSocketOriginAllowed({
      headers: { origin: 'https://relay.example/path', host: 'relay.example' },
      socket: { encrypted: true },
    }),
    false
  );
});

test('caller identity falls back when the socket has no address', () => {
  assert.equal(clientIp({ socket: { remoteAddress: '203.0.113.9' } }), '203.0.113.9');
  assert.equal(clientIp({ socket: {} }), 'unknown');
  assert.equal(clientIp({}), 'unknown');
});

test('a proxy on this machine names the caller; what the caller wrote himself counts for nothing', () => {
  const caller = (remoteAddress, forwarded) => {
    const request = { socket: { remoteAddress }, headers: { 'x-forwarded-for': forwarded } };
    noteProxiedCaller(request);
    return clientIp(request);
  };
  assert.equal(caller('127.0.0.1', '203.0.113.9'), '203.0.113.9');
  assert.equal(caller('::ffff:127.0.0.1', '203.0.113.9'), '203.0.113.9');
  assert.equal(caller('::1', '203.0.113.9'), '203.0.113.9');
  assert.equal(caller('127.0.0.1', '10.0.0.1, 203.0.113.9'), '203.0.113.9', 'only the last address is the proxy’s');
  assert.equal(caller('198.51.100.4', '203.0.113.9'), '198.51.100.4', 'the header of a direct caller is ignored');
  for (const junk of [undefined, '', 'unknown', '203.0.113.9, x']) assert.equal(caller('127.0.0.1', junk), '127.0.0.1');
  assert.equal(caller('127.0.0.1', '::ffff:203.0.113.9'), '203.0.113.9');
  // One subscriber's IPv6 addresses are one caller.
  const one = caller('127.0.0.1', '2001:db8:1:ab01::1');
  assert.equal(caller('127.0.0.1', '2001:db8:1:abff:9:8:7:6'), one);
  assert.notEqual(caller('127.0.0.1', '2001:db8:1:ac01::1'), one);
  assert.equal(caller('127.0.0.1', '2001:db8::1'), caller('127.0.0.1', '2001:db8:0:0:1:2:3:4'));
});

test('trust-on-first-use upgrades charge unknown ids and failed secrets', () => {
  const store = {
    secrets: new Map(),
    isKnown(id) {
      return this.secrets.has(id);
    },
    authenticate(id, secret) {
      if (!this.secrets.has(id)) {
        this.secrets.set(id, secret);
        return true;
      }
      return this.secrets.get(id) === secret;
    },
  };
  const registerHits = [];
  const unauthorizedHits = [];
  const registerLimiter = {
    allow: (key) => {
      registerHits.push(key);
      return true;
    },
  };
  const unauthorizedLimiter = {
    allow: (key) => {
      unauthorizedHits.push(key);
      return true;
    },
  };
  const request = { socket: { remoteAddress: '198.51.100.4' } };
  const deviceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  assert.equal(authenticateLeg(store, registerLimiter, unauthorizedLimiter, request, 'nope', '0123456789abcdef'), 401);
  assert.equal(registerHits.length, 0);

  assert.equal(authenticateLeg(store, registerLimiter, unauthorizedLimiter, request, deviceId, 'short'), 401);
  assert.equal(authenticateLeg(store, registerLimiter, unauthorizedLimiter, request, deviceId, '0123456789abcdef'), 0);
  assert.deepEqual(registerHits, ['198.51.100.4']);
  assert.equal(authenticateLeg(store, registerLimiter, unauthorizedLimiter, request, deviceId, '0123456789abcdef'), 0);
  assert.equal(registerHits.length, 1);
  assert.equal(
    authenticateLeg(store, registerLimiter, unauthorizedLimiter, request, deviceId, 'ffffffffffffffff'),
    401
  );
  assert.deepEqual(unauthorizedHits, ['auth:198.51.100.4']);
});
