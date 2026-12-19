import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';

import { shutdownCaptureImageWorker } from '../../capture-image-worker.ts';
import { MAX_INLINE_RESULT_BYTES } from './blob-upload.ts';
import { MAX_INLINE_SCREENSHOT_BYTES, registerScreenshot } from './screenshot.ts';

function jpegOf(bytes) {
  const body = Buffer.alloc(bytes, 7);
  body[0] = 255;
  body[1] = 216;
  body[bytes - 2] = 255;
  body[bytes - 1] = 217;
  return body;
}

function harness({ size = 1000, bytes = jpegOf(size), withheld = false, snapshotId = 'p1-s2', partialCrop = false, scaledFrom } = {}) {
  const handlers = new Map();
  const puts = [];
  const connection = {
    request: async (method, params) => {
      assert.equal(method, 'blob/put');
      puts.push(params);
      return {};
    },
    handleRequest: (method, handler) => handlers.set(method, handler),
  };
  const guest = { getURL: () => 'https://a.example/', isDestroyed: () => false };
  const state = {
    pageId: 'p1',
    documentGeneration: 1,
    cdpSessions: new Map(),
    accessibilityRefs: { snapshotId, refs: new Map() },
  };
  const calls = [];
  const shot = (extra) => ({
    bytes,
    base64: bytes.toString('base64'),
    width: 800,
    height: 600,
    mimeType: 'image/jpeg',
    fullPage: false,
    ...extra,
  });
  const host = {
    screenshots: {
      capture: async (_guest, background, options) => {
        calls.push(['capture', background, options]);
        if (withheld) throw new Error('Visual output withheld to protect a registered credential.');
        return shot({ fullPage: options.fullPage, ...(scaledFrom ? { scaledFrom } : {}) });
      },
      captureElement: async (_guest, background, options, rect, geometry) => {
        calls.push(['captureElement', background, options, rect, geometry]);
        return { ...shot(), partial: partialCrop };
      },
    },
    resolveRefRect: async (_guest, ref) => {
      calls.push(['resolveRefRect', ref]);
      return { x: 10, y: 20, width: 30, height: 40 };
    },
    evaluate: async () => ({ viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 0 } }),
  };
  const ctx = {
    page: (pageId) => (pageId === 'p1' ? { guest, state } : undefined),
    session: () => undefined,
    cdp: {},
    events: { flush: () => {}, facts: (pageId) => ({ pageId, seq: 1 }) },
    redactKnown: (_pageId, text) => text,
    isEngineMode: () => true,
  };
  registerScreenshot(connection, ctx, host);
  const call = (params) =>
    handlers.get('host/browser/screenshot')({ pageId: 'p1', ...params }, new AbortController().signal);
  return { call, calls, puts };
}

test('a picture of 128 KiB or less travels inline, one byte more goes to the blob store', async () => {
  const inline = harness({ size: MAX_INLINE_SCREENSHOT_BYTES });
  const small = await inline.call({ format: 'jpeg' });
  assert.equal(small.data, jpegOf(MAX_INLINE_SCREENSHOT_BYTES).toString('base64'));
  assert.equal(small.blob, undefined);
  assert.deepEqual([small.mimeType, small.width, small.height], ['image/jpeg', 800, 600]);
  assert.deepEqual(small.facts, { pageId: 'p1', seq: 1 });
  assert.deepEqual(inline.puts, []);

  const large = harness({ size: MAX_INLINE_SCREENSHOT_BYTES + 1 });
  const big = await large.call({ format: 'jpeg' });
  const bytes = jpegOf(MAX_INLINE_SCREENSHOT_BYTES + 1);
  assert.equal(big.data, undefined);
  assert.deepEqual(big.blob, {
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    size: bytes.length,
  });
  assert.equal(large.puts.length, 2);
  assert.equal(Buffer.concat(large.puts.map((put) => Buffer.from(put.bytesB64, 'base64'))).equals(bytes), true);
});

test('a full page and the background flag reach the capture', async () => {
  const h = harness();
  const result = await h.call({ format: 'png', fullPage: true, background: true });
  assert.equal(result.width, 800);
  assert.deepEqual(h.calls, [['capture', true, { format: 'png', fullPage: true }]]);
  const foreground = harness();
  await foreground.call({ format: 'jpeg', quality: 60 });
  assert.deepEqual(foreground.calls, [['capture', false, { format: 'jpeg', quality: 60, fullPage: false }]]);
});

test('a full page delivered scaled down carries the page size and scale; a picture at its own size carries none', async () => {
  const scaledFrom = { width: 1593, height: 72305, scale: 0.45318 };
  const scaled = await harness({ scaledFrom }).call({ format: 'png', fullPage: true });
  assert.deepEqual(scaled.scaledFrom, scaledFrom);
  assert.equal('scaledFrom' in (await harness().call({ format: 'png', fullPage: true })), false);
});

test('a rectangle clip is cropped from the viewport capture with the page geometry', async () => {
  const h = harness();
  await h.call({ format: 'jpeg', clip: { x: 1, y: 2, width: 3, height: 4 } });
  assert.deepEqual(h.calls, [
    [
      'captureElement',
      false,
      { format: 'jpeg' },
      { x: 1, y: 2, width: 3, height: 4 },
      { viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 0 } },
    ],
  ]);
});

test('an element crop the page clipped says so; one that fit and a whole-page capture say nothing', async () => {
  const clipped = await harness({ partialCrop: true }).call({
    format: 'jpeg',
    clip: { x: 1, y: 2, width: 3, height: 4 },
  });
  assert.equal(clipped.partial, true);
  const whole = await harness({ partialCrop: false }).call({
    format: 'jpeg',
    clip: { x: 1, y: 2, width: 3, height: 4 },
  });
  assert.equal(whole.partial, undefined);
  assert.equal((await harness({ partialCrop: true }).call({ format: 'jpeg' })).partial, undefined);
});

test('a ref clip resolves the ref of the current snapshot; a stale snapshot is -32013 and nothing is captured', async () => {
  const h = harness();
  await h.call({ format: 'jpeg', clip: { snapshotId: 'p1-s2', ref: 'p1-s2-e3' } });
  assert.deepEqual(
    h.calls.map((call) => call[0]),
    ['resolveRefRect', 'captureElement']
  );
  assert.deepEqual(h.calls[1][3], { x: 10, y: 20, width: 30, height: 40 });
  const stale = harness();
  await assert.rejects(
    stale.call({ format: 'jpeg', clip: { snapshotId: 'p1-s1', ref: 'p1-s1-e3' } }),
    (error) => error.code === -32013
  );
  assert.deepEqual(stale.calls, []);
});

test('bad params are -32602: format, quality with png, a clip with fullPage, a clip of neither shape', async () => {
  const h = harness();
  const bad = (params, text) =>
    assert.rejects(h.call(params), (error) => error.code === -32602 && error.message.includes(text));
  await bad({ format: 'webp' }, 'jpeg or png');
  await bad({ format: 'png', quality: 80 }, 'only with format=jpeg');
  await bad({ format: 'jpeg', quality: 101 }, 'between 0 and 100');
  await bad({ format: 'jpeg', fullPage: true, clip: { x: 0, y: 0, width: 1, height: 1 } }, 'drop fullPage');
  await bad({ format: 'jpeg', clip: { x: 1 } }, 'clip must be');
  assert.deepEqual(h.calls, []);
});

test('a capture the privacy check withholds is refused with its message and nothing is sent', async () => {
  const h = harness({ withheld: true });
  await assert.rejects(h.call({ format: 'jpeg' }), (error) => error.code === -32000 && /withheld/.test(error.message));
  assert.deepEqual(h.puts, []);
});

test('a 160 KiB inlineOnly screenshot is resized to a decodable preview without blob/put', async (t) => {
  t.after(shutdownCaptureImageWorker);
  const jpeg = await sharp({ create: { width: 800, height: 600, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const bytes = Buffer.alloc(160 * 1024);
  jpeg.copy(bytes);
  const h = harness({ bytes });
  const result = await h.call({ format: 'jpeg', quality: 75, inlineOnly: true });
  assert.equal(h.puts.length, 0);
  assert.equal(result.blob, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_INLINE_RESULT_BYTES);
  const preview = Buffer.from(result.data, 'base64');
  assert.ok(preview.length <= MAX_INLINE_SCREENSHOT_BYTES);
  const { width, height, format } = await sharp(preview).metadata();
  assert.deepEqual([width, height, format], [result.width, result.height, 'jpeg']);
  assert.ok(width < 800 && height < 600);
  assert.equal('scaledFrom' in result, false);
});

test('a detailed inlineOnly JPEG keeps a preview and reports the original full-page size', async (t) => {
  t.after(shutdownCaptureImageWorker);
  const raw = { width: 200, height: 150, channels: 3 };
  const pixels = createHash('shake256', { outputLength: raw.width * raw.height * raw.channels }).update('pixels').digest();
  const bytes = await sharp(pixels, { raw }).resize(800, 600, { kernel: 'nearest' }).jpeg({ quality: 75 }).toBuffer();
  assert.ok(bytes.length > MAX_INLINE_SCREENSHOT_BYTES);
  const h = harness({ bytes, scaledFrom: { width: 1600, height: 1200, scale: 0.5 } });
  const result = await h.call({ format: 'jpeg', quality: 75, inlineOnly: true, fullPage: true });
  assert.ok(result.data, 'a detailed page still has an approval preview');
  assert.ok(Buffer.from(result.data, 'base64').length <= MAX_INLINE_SCREENSHOT_BYTES);
  assert.deepEqual(result.scaledFrom, { width: 1600, height: 1200, scale: result.width / 1600 });
  assert.equal(h.puts.length, 0);
});

test('an unencodable 512 KiB inlineOnly screenshot returns metadata without data or blob/put', async (t) => {
  t.after(shutdownCaptureImageWorker);
  const h = harness({ size: 512 * 1024 });
  const result = await h.call({ format: 'jpeg', inlineOnly: true });
  assert.equal(h.puts.length, 0);
  assert.equal(result.data, undefined);
  assert.equal(result.blob, undefined);
  assert.deepEqual([result.mimeType, result.width, result.height], ['image/jpeg', 800, 600]);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_INLINE_RESULT_BYTES);
});
