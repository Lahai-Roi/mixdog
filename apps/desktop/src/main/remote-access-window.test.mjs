import assert from 'node:assert/strict';
import test from 'node:test';

import { remoteAccessInfoFromDescriptor } from './remote-access-info.ts';
import { remoteAccessWindowHtml } from './remote-access-window.ts';

const descriptor = (clientUrl) => ({ relay: { clientUrl, token: 'token', clients: [] } });

test('the phone QR encodes the relay /app install page, not the browser client URL', async (t) => {
  const QRCode = (await import('qrcode')).default;
  const encoded = [];
  const original = QRCode.toString;
  t.mock.method(QRCode, 'toString', (value, options) => {
    encoded.push(value);
    return original.call(QRCode, value, options);
  });
  const info = await remoteAccessInfoFromDescriptor(descriptor('https://relay.example/d/device/'));
  assert.deepEqual(encoded, ['https://relay.example/d/device/', 'https://relay.example/app']);
  assert.equal(info?.relayBrowserUrl, 'https://relay.example/d/device/');
});

test('the window shows the QR that opens this PC in the browser, and says so', async () => {
  const info = await remoteAccessInfoFromDescriptor(descriptor('https://relay.example/d/device/'));
  const html = remoteAccessWindowHtml(info);
  assert.ok(html.includes(info.relayBrowserQrSvg));
  assert.ok(!html.includes(info.relayAppQrSvg));
  assert.match(html, /<b>Scan with your phone camera to open this PC in the browser<\/b>/);
  assert.match(html, /Or, in the Mixdog app, tap Connect with a code/);
  assert.doesNotMatch(html, /install/i);
});

