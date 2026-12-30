import assert from 'node:assert/strict';
import test from 'node:test';

import {
  codeRelayOrigins,
  DEFAULT_RELAY_ORIGIN,
  emptyHostBook,
  extractPairingLink,
  fetchHostPresence,
  installPageRelayOrigin,
  pairingTextFromAppUrl,
  redeemCode,
  redeemCodeAt,
  rememberHost,
} from './hosts.ts';

const DEVICE = '0123456789abcdef0123456789abcdef';
const json = (status: number, body: unknown): typeof fetch =>
  (async () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

test('a pairing deep link still pairs, and a desktop session link is not taken for one', () => {
  const pairing = `https://relay.mixdog.test/d/${DEVICE}/`;
  const opened = (url: string) => {
    const text = pairingTextFromAppUrl(url);
    return text === null ? null : extractPairingLink(text);
  };
  const paired = { url: pairing, deviceId: DEVICE };
  assert.deepEqual(opened(`mixdog://pair?link=${encodeURIComponent(pairing)}`), paired);
  assert.deepEqual(opened(pairing), paired);
  // Null: the app ignores the URL instead of showing the "not a pairing link" error.
  assert.equal(pairingTextFromAppUrl('mixdog://session/sess_1_2_3_abc'), null);
  assert.equal(pairingTextFromAppUrl(`mixdog://session/x?link=${encodeURIComponent(pairing)}`), null);
});

test('a right code yields the host route and a one-time ticket, nothing else', async () => {
  const result = await redeemCode(
    DEFAULT_RELAY_ORIGIN,
    '482917',
    json(200, { deviceId: DEVICE, name: 'Home PC', ticket: 'a'.repeat(32) })
  );
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.link.url, `${DEFAULT_RELAY_ORIGIN}/d/${DEVICE}/`);
  assert.equal(result.name, 'Home PC');
  const book = rememberHost(emptyHostBook(), result.link, 1, result.name);
  assert.equal(book.hosts[0].name, 'Home PC');
});

const OTHER = 'fedcba9876543210fedcba9876543210';

test('each relay’s presence is told as it answers, without waiting on a stalled one', async () => {
  const desk = `https://a.example/d/${DEVICE}/`;
  const laptop = `https://b.example/d/${OTHER}/`;
  let book = rememberHost(emptyHostBook(), { url: laptop, deviceId: OTHER }, 1, 'Laptop');
  book = rememberHost(book, { url: desk, deviceId: DEVICE }, 2, 'Desk');
  let answerLaptop!: (response: Response) => void;
  const stalled = new Promise<Response>((resolve) => (answerLaptop = resolve));
  const updates: Array<Array<[string, boolean]>> = [];
  const doFetch = (async (url: string) => {
    if (url.startsWith('https://b.example')) return stalled;
    return new Response(JSON.stringify({ online: { [DEVICE]: false } }), { status: 200 });
  }) as unknown as typeof fetch;

  const all = fetchHostPresence(book.hosts, doFetch, (online) => updates.push([...online]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(updates, [[[desk, false]]]);

  answerLaptop(new Response(JSON.stringify({ online: { [OTHER]: true } }), { status: 200 }));
  assert.deepEqual([...(await all)].sort(), [
    [desk, false],
    [laptop, true],
  ]);
});

test('installPageRelayOrigin accepts https and loopback /app or /connect URLs only', () => {
  assert.equal(installPageRelayOrigin('https://custom.relay.example/app'), 'https://custom.relay.example');
  assert.equal(installPageRelayOrigin('https://custom.relay.example/connect/'), 'https://custom.relay.example');
  assert.equal(installPageRelayOrigin('http://127.0.0.1:9800/app'), 'http://127.0.0.1:9800');
  assert.equal(installPageRelayOrigin('http://custom.relay.example/app'), null);
  assert.equal(installPageRelayOrigin('https://custom.relay.example/other'), null);
});

test('codeRelayOrigins tries the hint, then saved hosts, never the upstream default when a trusted relay exists', () => {
  let book = rememberHost(emptyHostBook(), { url: `https://old.example/d/${DEVICE}/`, deviceId: DEVICE }, 1, 'Old');
  book = rememberHost(book, { url: `https://new.example/d/${OTHER}/`, deviceId: OTHER }, 2, 'New');
  assert.deepEqual(codeRelayOrigins(book, 'https://hint.example'), [
    'https://hint.example',
    'https://new.example',
    'https://old.example',
  ]);
  assert.deepEqual(codeRelayOrigins(book, null), ['https://new.example', 'https://old.example']);
  assert.deepEqual(codeRelayOrigins(emptyHostBook(), 'https://hint.example'), ['https://hint.example']);
  assert.deepEqual(codeRelayOrigins(emptyHostBook(), null), [DEFAULT_RELAY_ORIGIN]);
  assert.deepEqual(codeRelayOrigins(emptyHostBook(), 'http://not-allowed.example'), [DEFAULT_RELAY_ORIGIN]);
});

test('redeemCodeAt falls back to secondary relay and ranks failure reasons', async () => {
  const seen: string[] = [];
  const hitSecond = await redeemCodeAt(['https://old.example', 'https://new.example'], '123456', (async (
    url: string
  ) => {
    seen.push(url);
    if (url.startsWith('https://old.example')) throw new TypeError('offline');
    return new Response(JSON.stringify({ deviceId: DEVICE, name: 'Main PC', ticket: 'a'.repeat(32) }), { status: 200 });
  }) as typeof fetch);
  assert.equal(hitSecond.ok, true);
  assert.deepEqual(seen, ['https://old.example/pair-code/resolve', 'https://new.example/pair-code/resolve']);

  const allFail = await redeemCodeAt(['https://a.example', 'https://b.example'], '123456', (async (url: string) => {
    if (url.startsWith('https://a.example')) throw new TypeError('offline');
    return new Response(JSON.stringify({ status: 'invalid-code' }), { status: 404 });
  }) as typeof fetch);
  assert.deepEqual(allFail, { ok: false, reason: 'invalid' });
});
