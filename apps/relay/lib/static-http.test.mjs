import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createServer, request } from 'node:http';
import fs, { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { sendStaticFile, sendDeviceManifest } from './static-http.mjs';

const MANIFEST_BODY = JSON.stringify({ name: 'test', start_url: '/' });
const ORIGINAL = '<p>asset content</p>'.repeat(200);

async function withStaticServer(run) {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-static-validator-'));
  const target = join(dir, 'index.html');
  const manifest = join(dir, 'manifest.webmanifest');
  writeFileSync(target, ORIGINAL);
  writeFileSync(`${target}.gz`, gzipSync(ORIGINAL));
  writeFileSync(`${target}.br`, brotliCompressSync(ORIGINAL));
  writeFileSync(manifest, MANIFEST_BODY);
  const server = createServer((req, res) => {
    if (req.url.startsWith('/manifest/')) {
      sendDeviceManifest(req, res, manifest, req.url.split('/').at(-1));
    } else {
      sendStaticFile(req, res, target, { 'Set-Cookie': 'device=test; HttpOnly' });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (headers = {}, method = 'GET', path = '/') =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: server.address().port, path, method, headers, agent: false },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  try {
    await run({ get, target });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

test('each representation of an asset has its own validator', () =>
  withStaticServer(async ({ get }) => {
    const raw = await get();
    assert.equal(raw.status, 200);
    assert.equal(raw.body.toString(), ORIGINAL);
    const br = await get({ 'accept-encoding': 'br' });
    const gz = await get({ 'accept-encoding': 'gzip' });
    assert.equal(new Set([raw.headers.etag, br.headers.etag, gz.headers.etag]).size, 3);
  }));

test('a download the client aborts closes its file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-static-abort-'));
  const target = join(dir, 'large.bin');
  writeFileSync(target, Buffer.alloc(32 * 1024 * 1024));
  const { createReadStream } = fs;
  let source;
  t.mock.method(fs, 'createReadStream', (...args) => {
    source = createReadStream(...args);
    return source;
  });
  syncBuiltinESMExports();
  let gone;
  const server = createServer((req, res) => {
    gone = new Promise((resolve) => res.once('close', resolve));
    sendStaticFile(req, res, target);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const at = { host: '127.0.0.1', port: server.address().port, agent: false };
    // The first answer comes from the bytes read for the validator; later ones are streamed.
    await new Promise((resolve, reject) => {
      const first = request({ ...at, method: 'HEAD' }, (res) => res.resume().once('end', resolve));
      first.once('error', reject);
      first.end();
    });
    await new Promise((resolve) => {
      const req = request(at, (res) => {
        res.on('error', () => {});
        res.once('data', () => {
          res.pause();
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => {});
      req.end();
    });
    await gone;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.destroyed, true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    source?.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a conditional request keeps security headers and cookies on a 304 in every encoding', () =>
  withStaticServer(async ({ get }) => {
    for (const encoding of ['identity', 'br', 'gzip']) {
      const initial = await get({ 'accept-encoding': encoding });
      for (const method of ['GET', 'HEAD']) {
        const cached = await get(
          {
            'accept-encoding': encoding,
            'if-none-match': `"unrelated", ${initial.headers.etag.replace('W/', '')}`,
          },
          method
        );
        assert.equal(cached.status, 304);
        assert.equal(cached.body.length, 0);
        assert.equal(cached.headers['content-length'], undefined);
        assert.equal(cached.headers['cache-control'], 'no-cache');
        assert.equal(cached.headers.vary, 'Accept-Encoding');
        assert.equal(cached.headers['x-content-type-options'], 'nosniff');
        assert.deepEqual(cached.headers['set-cookie'], ['device=test; HttpOnly']);
      }
    }
  }));

test('a wildcard validator matches but another representation validator does not', () =>
  withStaticServer(async ({ get }) => {
    const raw = await get();
    assert.equal((await get({ 'if-none-match': '*' })).status, 304);
    assert.equal((await get({ 'accept-encoding': 'br', 'if-none-match': raw.headers.etag })).status, 200);
  }));

test('an edited asset gets a new validator and body', () =>
  withStaticServer(async ({ get, target }) => {
    const raw = await get();
    writeFileSync(target, `${ORIGINAL}!`);
    const changed = await get({ 'if-none-match': raw.headers.etag });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.toString(), `${ORIGINAL}!`);
    assert.notEqual(changed.headers.etag, raw.headers.etag);
  }));

test('an edited precompressed sibling invalidates its validator', () =>
  withStaticServer(async ({ get, target }) => {
    const br = await get({ 'accept-encoding': 'br' });
    writeFileSync(`${target}.br`, brotliCompressSync(`${ORIGINAL}changed sibling`));
    assert.equal((await get({ 'accept-encoding': 'br', 'if-none-match': br.headers.etag })).status, 200);
  }));

test('the device manifest is conditional per device', () =>
  withStaticServer(async ({ get }) => {
    const a = await get({}, 'GET', '/manifest/a');
    const unchanged = await get({ 'if-none-match': a.headers.etag }, 'GET', '/manifest/a');
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body.length, 0);
    const b = await get({ 'if-none-match': a.headers.etag }, 'GET', '/manifest/b');
    assert.equal(b.status, 200);
    assert.equal(JSON.parse(b.body).start_url, '/d/b/');
  }));

test('release CSP script-src hash caches across requests and invalidates on release changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-static-csp-'));
  const target = join(dir, 'index.html');
  const boot = join(dir, 'boot.js');
  const sourceV1 = 'window.mixdogBoot = "v1";';
  writeFileSync(boot, sourceV1);
  writeFileSync(target, `<!doctype html><script>${sourceV1}</script>`);
  const server = createServer((req, res) => sendStaticFile(req, res, target));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: server.address().port, path: '/', method: 'GET', headers },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  try {
    const hash1 = createHash('sha256').update(sourceV1).digest('base64');
    const first = await get();
    assert.equal(
      first.headers['content-security-policy'].match(/script-src[^;]*/)?.[0],
      `script-src 'self' 'sha256-${hash1}'`
    );
    const second = await get({ 'if-none-match': first.headers.etag });
    assert.equal(second.status, 304);
    assert.equal(second.headers['content-security-policy'], first.headers['content-security-policy']);

    // Atomic same-length release swap (with precompressed .br) must invalidate
    // both the cached CSP hash and the ETag validator without returning a stale 304.
    const sameLenV1 = 'window.mixdogBoot = "11";'.padEnd(200, ' ');
    const sameLenV2 = 'window.mixdogBoot = "22";'.padEnd(200, ' ');
    const htmlPad = 'x'.repeat(1100);
    const stagedBoot = join(dir, 'boot.js.next');
    const stagedHtml = join(dir, 'index.html.next');
    const stagedBr = join(dir, 'index.html.br.next');
    const htmlV1 = `<!doctype html><!--${htmlPad}--><script>${sameLenV1}</script>`;
    const htmlV2 = `<!doctype html><!--${htmlPad}--><script>${sameLenV2}</script>`;
    writeFileSync(boot, sameLenV1);
    writeFileSync(target, htmlV1);
    writeFileSync(`${target}.br`, brotliCompressSync(htmlV1));
    const v1 = await get({ 'accept-encoding': 'br' });
    const v1Cached = await get({ 'accept-encoding': 'br', 'if-none-match': v1.headers.etag });
    assert.equal(v1Cached.status, 304);
    assert.equal(v1Cached.headers['content-security-policy'], v1.headers['content-security-policy']);

    writeFileSync(stagedBoot, sameLenV2);
    writeFileSync(stagedHtml, htmlV2);
    writeFileSync(stagedBr, brotliCompressSync(htmlV2));
    renameSync(stagedBoot, boot);
    renameSync(stagedHtml, target);

    // Mid-swap window: index.html is v2 while index.html.br is still v1.
    // Must not serve stale 304 or v1 Brotli paired with v2 CSP hash.
    const hash2 = createHash('sha256').update(sameLenV2).digest('base64');
    const midSwap = await get({ 'accept-encoding': 'br, gzip', 'if-none-match': v1.headers.etag });
    assert.equal(midSwap.status, 200);
    assert.notEqual(midSwap.headers.etag, v1.headers.etag);
    assert.notEqual(midSwap.headers['content-encoding'], 'br');
    assert.equal(
      midSwap.headers['content-security-policy'].match(/script-src[^;]*/)?.[0],
      `script-src 'self' 'sha256-${hash2}'`
    );

    // Once index.html.br is also swapped to v2, Brotli resumes with v2 ETag and CSP.
    renameSync(stagedBr, `${target}.br`);
    const updated = await get({ 'accept-encoding': 'br', 'if-none-match': v1.headers.etag });
    assert.equal(updated.status, 200);
    assert.equal(updated.headers['content-encoding'], 'br');
    assert.notEqual(updated.headers.etag, v1.headers.etag);
    assert.equal(
      updated.headers['content-security-policy'].match(/script-src[^;]*/)?.[0],
      `script-src 'self' 'sha256-${hash2}'`
    );
    rmSync(boot);
    rmSync(`${target}.br`);
    const withoutBoot = await get();
    assert.equal(withoutBoot.headers['content-security-policy'].match(/script-src[^;]*/)?.[0], "script-src 'self'");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identity and live-gzip representations maintain distinct validators on the same asset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-static-live-gzip-'));
  const target = join(dir, 'app.js');
  writeFileSync(target, 'console.log("hello");'.repeat(120));
  const server = createServer((req, res) => sendStaticFile(req, res, target));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: server.address().port, path: '/app.js', method: 'GET', headers },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  try {
    const raw = await get({ 'accept-encoding': 'identity' });
    const gz = await get({ 'accept-encoding': 'gzip' });
    assert.notEqual(raw.headers.etag, gz.headers.etag);
    assert.equal((await get({ 'accept-encoding': 'identity', 'if-none-match': raw.headers.etag })).status, 304);
    assert.equal((await get({ 'accept-encoding': 'gzip', 'if-none-match': gz.headers.etag })).status, 304);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a release swap between initial stat and body read keeps Content-Length, ETag, CSP, and served bytes consistent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mixdog-static-swap-race-'));
  const target = join(dir, 'index.html');
  const boot = join(dir, 'boot.js');
  const asset = join(dir, 'app.js');
  const bootV1 = 'window.mixdogBoot = "swap-v1";';
  const bootV2 = 'window.mixdogBoot = "swap-v2-longer-payload";';
  const htmlV1 = `<!doctype html><!--${'a'.repeat(1200)}--><script>${bootV1}</script>`;
  const htmlV2 = `<!doctype html><!--${'b'.repeat(2400)}--><script>${bootV2}</script>`;
  const assetV1 = 'console.log("v1");'.repeat(80);
  const assetV2 = 'console.log("v2-longer");'.repeat(160);
  writeFileSync(boot, bootV1);
  writeFileSync(target, htmlV1);
  writeFileSync(`${target}.br`, brotliCompressSync(htmlV1));
  writeFileSync(asset, assetV1);
  writeFileSync(`${asset}.br`, brotliCompressSync(assetV1));

  let swapHtmlOnWriteHead = false;
  let swapAssetBeforeEtag = false;
  const server = createServer((req, res) => {
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (...args) => {
      if (swapHtmlOnWriteHead) {
        swapHtmlOnWriteHead = false;
        writeFileSync(boot, bootV2);
        writeFileSync(target, htmlV2);
        writeFileSync(`${target}.br`, brotliCompressSync(htmlV2));
      }
      return origWriteHead(...args);
    };
    if (req.url === '/app.js') {
      const origAccept = req.headers['accept-encoding'];
      let reads = 0;
      Object.defineProperty(req.headers, 'accept-encoding', {
        configurable: true,
        get() {
          reads += 1;
          if (swapAssetBeforeEtag && reads === 1) {
            swapAssetBeforeEtag = false;
            writeFileSync(`${asset}.br`, brotliCompressSync(assetV2));
            writeFileSync(asset, assetV2);
          }
          return origAccept;
        },
      });
      sendStaticFile(req, res, asset);
      return;
    }
    sendStaticFile(req, res, target);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path, method: 'GET', headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });

  try {
    // Swap index.html + index.html.br right after verified in-memory snapshots are taken (before body write).
    swapHtmlOnWriteHead = true;
    const htmlBr = await get('/', { 'accept-encoding': 'br' });
    assert.equal(htmlBr.status, 200);
    assert.equal(htmlBr.headers['content-encoding'], 'br');
    assert.equal(Number(htmlBr.headers['content-length']), htmlBr.body.length);
    assert.equal(htmlBr.body.equals(brotliCompressSync(htmlV1)), true);
    const hash1 = createHash('sha256').update(bootV1).digest('base64');
    assert.equal(
      htmlBr.headers['content-security-policy'].match(/script-src[^;]*/)?.[0],
      `script-src 'self' 'sha256-${hash1}'`
    );

    // Next request serves the new v2 release cleanly.
    const htmlV2Res = await get('/', { 'accept-encoding': 'identity' });
    assert.equal(htmlV2Res.status, 200);
    assert.equal(Number(htmlV2Res.headers['content-length']), htmlV2Res.body.length);
    assert.equal(htmlV2Res.body.toString(), htmlV2);

    // Swap precompressed asset between initial stat/selection and staticEtag readFileSnapshot.
    swapAssetBeforeEtag = true;
    const assetBr = await get('/app.js', { 'accept-encoding': 'br' });
    assert.equal(assetBr.status, 200);
    assert.equal(assetBr.headers['content-encoding'], 'br');
    assert.equal(Number(assetBr.headers['content-length']), assetBr.body.length);
    assert.equal(assetBr.body.equals(brotliCompressSync(assetV2)), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
