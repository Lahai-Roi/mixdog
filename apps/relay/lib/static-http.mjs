// Static asset serving for the relay (apps/relay/server.mjs). The MIME table,
// path-escape guard, SPA fallback rule, gzip negotiation and pairing cookie
// live here outside the server entrypoint.
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { brotliDecompressSync, createGzip, gunzipSync } from 'node:zlib';

import { HASHED_ASSET_NAME } from './hashed-asset-name.mjs';
export { HASHED_ASSET_NAME };

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

export const PAIRING_COOKIE_NAME = 'mixdog_token';
// The installed web app launches at /d/<deviceId>/ but loads plain root asset URLs; this cookie carries the route across them.
export const DEVICE_COOKIE_NAME = 'mixdog_device';

// Text assets ship uncompressed otherwise: the renderer bundle alone is ~1.3MB
// over a phone link. woff/woff2 and raster images are already compressed, so
// they stay raw (gzip would only burn CPU); TrueType is uncompressed tables.
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|wasm)|image\/svg|font\/ttf)/;
const COMPRESS_MIN_BYTES = 1024;
const NO_CACHE_SUFFIXES = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  'sw-shell.js',
  'sw-media.js',
  'ui-language.js',
  'boot.js',
];
// Siblings written by `npm run stage:web` next to each text asset.
const PRECOMPRESSED_EXTENSIONS = new Set(['.br', '.gz']);
// Keep validators, not asset bodies, across requests. Release swaps and
// in-place edits invalidate the entry, including precompressed siblings.
function fileStamp(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function readFileSnapshot(path) {
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    const body = readFileSync(fd);
    return { info, body };
  } finally {
    closeSync(fd);
  }
}

const staticValidators = new Map();
function staticEtag(target, encoding, preRead) {
  if (preRead) {
    const stamp = fileStamp(preRead.info);
    const cacheKey = `${target}\0${encoding}`;
    const cached = staticValidators.get(cacheKey);
    if (cached?.stamp === stamp) return { etag: cached.etag, info: preRead.info, body: preRead.body };
    const etag = `W/"${createHash('sha256').update(encoding).update(preRead.body).digest('hex')}"`;
    staticValidators.delete(cacheKey);
    staticValidators.set(cacheKey, { stamp, etag });
    while (staticValidators.size > 256) staticValidators.delete(staticValidators.keys().next().value);
    return { etag, info: preRead.info, body: preRead.body };
  }
  const info = statSync(target);
  const stamp = fileStamp(info);
  const cacheKey = `${target}\0${encoding}`;
  const cached = staticValidators.get(cacheKey);
  if (cached?.stamp === stamp) return { etag: cached.etag, info, body: undefined };
  const snap = readFileSnapshot(target);
  const realStamp = fileStamp(snap.info);
  const etag = `W/"${createHash('sha256').update(encoding).update(snap.body).digest('hex')}"`;
  staticValidators.delete(cacheKey);
  staticValidators.set(cacheKey, { stamp: realStamp, etag });
  while (staticValidators.size > 256) staticValidators.delete(staticValidators.keys().next().value);
  return { etag, info: snap.info, body: snap.body };
}

function notModified(request, etag) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  return String(request.headers['if-none-match'] || '')
    .split(',')
    .some((value) => {
      const candidate = value.trim();
      return candidate === '*' || candidate.replace(/^W\//, '') === etag.replace(/^W\//, '');
    });
}
export const BROWSER_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "connect-src 'self' ws: wss:",
    "img-src 'self' data: blob: https://github.com https://avatars.githubusercontent.com",
    "media-src 'self' data: blob:",
    // 'self' covers the /preview-frame route (relay-preview-frame.mjs).
    "frame-src 'self' blob:",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '),
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
});

const releaseSecurityHeaders = new Map();
const verifiedHtmlSiblings = new Map();

function precompressedHtmlMatchesTarget(target, htmlInfo, htmlBody, precompressed) {
  const htmlStamp = fileStamp(htmlInfo);
  const siblingStamp = fileStamp(precompressed.info);
  const cacheKey = `${target}\0${precompressed.encoding}`;
  const cached = verifiedHtmlSiblings.get(cacheKey);
  if (cached?.htmlStamp === htmlStamp && cached.siblingStamp === siblingStamp) {
    return { matches: cached.matches, siblingSnap: null };
  }
  try {
    const siblingSnap = readFileSnapshot(precompressed.path);
    const htmlSnap = htmlBody ? null : readFileSnapshot(target);
    if (htmlSnap && fileStamp(htmlSnap.info) !== htmlStamp) return { matches: false, siblingSnap: null };
    const expected = htmlBody ?? htmlSnap.body;
    const decoded =
      precompressed.encoding === 'br' ? brotliDecompressSync(siblingSnap.body) : gunzipSync(siblingSnap.body);
    const matches = decoded.equals(expected);
    verifiedHtmlSiblings.delete(cacheKey);
    verifiedHtmlSiblings.set(cacheKey, { htmlStamp, siblingStamp: fileStamp(siblingSnap.info), matches });
    while (verifiedHtmlSiblings.size > 64) {
      verifiedHtmlSiblings.delete(verifiedHtmlSiblings.keys().next().value);
    }
    return { matches, siblingSnap };
  } catch {
    return { matches: false, siblingSnap: null };
  }
}
function browserSecurityHeadersForTarget(target) {
  if (!target.endsWith('index.html')) {
    return { headers: BROWSER_SECURITY_HEADERS, targetInfo: null, targetBody: null };
  }
  const bootPath = join(dirname(target), 'boot.js');
  let bootInfo;
  let targetInfo;
  try {
    bootInfo = statSync(bootPath);
    targetInfo = statSync(target);
  } catch {
    releaseSecurityHeaders.delete(target);
    return { headers: BROWSER_SECURITY_HEADERS, targetInfo: null, targetBody: null };
  }
  const stamp = `${fileStamp(targetInfo)}|${fileStamp(bootInfo)}`;
  const cached = releaseSecurityHeaders.get(target);
  if (cached?.stamp === stamp) {
    releaseSecurityHeaders.delete(target);
    releaseSecurityHeaders.set(target, cached);
    return { headers: cached.headers, targetInfo, targetBody: null };
  }
  try {
    const bootSnap = readFileSnapshot(bootPath);
    const docSnap = readFileSnapshot(target);
    const realStamp = `${fileStamp(docSnap.info)}|${fileStamp(bootSnap.info)}`;
    const source = bootSnap.body.toString('utf8');
    const document = docSnap.body.toString('utf8');
    const headers = document.includes(`<script>${source}</script>`)
      ? Object.freeze({
          ...BROWSER_SECURITY_HEADERS,
          'Content-Security-Policy': BROWSER_SECURITY_HEADERS['Content-Security-Policy'].replace(
            "script-src 'self'",
            `script-src 'self' 'sha256-${createHash('sha256').update(source).digest('base64')}'`
          ),
        })
      : BROWSER_SECURITY_HEADERS;
    releaseSecurityHeaders.delete(target);
    releaseSecurityHeaders.set(target, { stamp: realStamp, headers });
    while (releaseSecurityHeaders.size > 64) {
      releaseSecurityHeaders.delete(releaseSecurityHeaders.keys().next().value);
    }
    return { headers, targetInfo: docSnap.info, targetBody: docSnap.body };
  } catch {
    releaseSecurityHeaders.delete(target);
    return { headers: BROWSER_SECURITY_HEADERS, targetInfo: null, targetBody: null };
  }
}

function parseCookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

/** Per-browser credentials ride Authorization/localStorage; the cookie is the
 *  fallback for asset requests a browser sends with no header of its own. */
export function parseCookieToken(header) {
  return parseCookieValue(header, PAIRING_COOKIE_NAME);
}

/** Whether a request's cookie may count as a credential: same-origin, browser-initiated (`Sec-Fetch-Site: none`) and top-level document navigations pass; any other cross-site request, and `Origin: null` (opaque-origin preview frame), never does. Browsers without Fetch Metadata are judged by SameSite=Lax alone. */
export function cookieCredentialAllowed(headers = {}) {
  if (
    String(headers.origin ?? '')
      .trim()
      .toLowerCase() === 'null'
  )
    return false;
  const site = String(headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site !== 'cross-site' && site !== 'same-site') return true;
  return (
    String(headers['sec-fetch-mode'] ?? '').toLowerCase() === 'navigate' &&
    String(headers['sec-fetch-dest'] ?? '').toLowerCase() === 'document'
  );
}

/** The pairing cookie of `request`, when it may authenticate (see above). */
export function requestCookieToken(request) {
  return cookieCredentialAllowed(request?.headers) ? parseCookieToken(request?.headers?.cookie) : '';
}

/** Which desktop this container was launched for: set by the /d/<id>/ entry
 *  navigation, read by every root asset request that follows. */
export function parseCookieDevice(header) {
  return parseCookieValue(header, DEVICE_COOKIE_NAME);
}

function cookieHeader(name, value, request, { httpOnly = false } = {}) {
  if (!value) return {};
  const secure = request?.socket?.encrypted ? '; Secure' : '';
  const flags = httpOnly ? 'HttpOnly; ' : '';
  return {
    'Set-Cookie': `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; ${flags}SameSite=Lax${secure}`,
  };
}

/** Headers that persist the entry token; empty when the request had none. */
export function pairingCookieHeaders(queryToken, request) {
  return cookieHeader(PAIRING_COOKIE_NAME, queryToken, request, { httpOnly: true });
}

/** Not HttpOnly on purpose: it names no secret, and the app shell reads it to
 *  recover its device route when a navigation lands outside /d/<id>/. */
export function deviceCookieHeaders(deviceId, request) {
  return cookieHeader(DEVICE_COOKIE_NAME, deviceId, request);
}

/** One response may set both cookies; a plain object spread would drop one. */
export function mergeCookieHeaders(...headerSets) {
  const cookies = [];
  for (const set of headerSets) {
    const value = set?.['Set-Cookie'];
    if (Array.isArray(value)) cookies.push(...value);
    else if (value) cookies.push(value);
  }
  return cookies.length > 0 ? { 'Set-Cookie': cookies } : {};
}

/** Device-scoped manifest for /d/<deviceId>/: id, start_url, scope and the share_target action point at the device route so an installed app knows which desktop it wants. False when the manifest cannot be read. */
export function sendDeviceManifest(request, response, target, deviceId) {
  let body;
  try {
    const manifest = JSON.parse(readFileSync(target, 'utf8'));
    const base = `/d/${deviceId}/`;
    manifest.id = base;
    manifest.start_url = base;
    manifest.scope = base;
    // An installer ignores a share_target whose action falls outside the
    // manifest scope, so the share sheet entry follows the device route
    // exactly like start_url does.
    if (manifest.share_target && typeof manifest.share_target.action === 'string') {
      manifest.share_target = {
        ...manifest.share_target,
        action: `${base}${manifest.share_target.action.replace(/^\/+/, '')}`,
      };
    }
    body = JSON.stringify(manifest);
  } catch {
    return false;
  }
  const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
  const unchanged = notModified(request, etag);
  response.writeHead(unchanged ? 304 : 200, {
    ...BROWSER_SECURITY_HEADERS,
    'Content-Type': MIME_TYPES['.webmanifest'],
    'Cache-Control': 'no-cache',
    ETag: etag,
    ...(unchanged ? {} : { 'Content-Length': Buffer.byteLength(body) }),
    ...deviceCookieHeaders(deviceId, request),
  });
  response.end(unchanged || request.method === 'HEAD' ? undefined : body);
  return true;
}

function pathIsWithin(root, target) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve a request path inside `rootDir`.
 *  Returns { status: 403 } for an escape attempt, { status: 404 } for a missing
 *  file route, else { status: 200, target }. */
export function resolveStaticTarget(rootDir, pathname) {
  // Precompressed siblings answer through content negotiation on the asset's
  // own URL; a direct request for one would hand back an encoded body with no
  // Content-Encoding and the wrong type.
  if (PRECOMPRESSED_EXTENSIONS.has(extname(pathname).toLowerCase())) {
    return { status: 404, target: '' };
  }
  const root = resolve(rootDir);
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { status: 404, target: '' };
  }
  let target = resolve(root, `.${pathname}`);
  if (!pathIsWithin(root, target)) return { status: 403, target: '' };
  try {
    if (target === root || !statSync(target).isFile()) target = join(root, 'index.html');
  } catch {
    target = join(root, 'index.html');
  }
  // SPA fallback belongs to extension-less routes only: a missing file must
  // 404 instead of masquerading as the web app.
  const fellBack = target === join(root, 'index.html');
  if (fellBack && extname(pathname) && pathname !== '/index.html') return { status: 404, target: '' };
  if (!existsSync(target)) return { status: 404, target: '' };
  try {
    const realTarget = realpathSync(target);
    if (!pathIsWithin(realRoot, realTarget)) return { status: 403, target: '' };
    if (!statSync(realTarget).isFile()) return { status: 404, target: '' };
    return { status: 200, target: realTarget };
  } catch {
    return { status: 404, target: '' };
  }
}

/** Accept-Encoding as a name -> quality table. q=0 is an explicit REFUSAL, not
 *  a preference: `gzip;q=0` or `*;q=0` means the client cannot decode that
 *  body, and answering it encoded anyway breaks the response outright. */
export function parseAcceptEncoding(header) {
  const table = new Map();
  for (const part of String(header || '').split(',')) {
    const [rawName, ...parameters] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let quality = 1;
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(parameter);
      if (match) quality = Number(match[1]);
    }
    table.set(name, Number.isFinite(quality) ? quality : 0);
  }
  return table;
}

/** True only when the client actually accepts `encoding`. */
export function encodingAccepted(header, encoding) {
  const table = parseAcceptEncoding(header);
  const direct = table.get(encoding);
  if (direct !== undefined) return direct > 0;
  const wildcard = table.get('*');
  return wildcard !== undefined && wildcard > 0;
}

// Repeats resolveStaticTarget's escape check: a symlinked sibling must not return bytes from outside the root.
function precompressedSibling(target, suffix, fileExists) {
  const path = `${target}${suffix}`;
  if (!fileExists(path)) return null;
  try {
    if (realpathSync(path) !== `${realpathSync(target)}${suffix}`) return null;
    const info = statSync(path);
    if (!info.isFile()) return null;
    return { path, info };
  } catch {
    return null;
  }
}

function selectPrecompressedEntry(target, acceptEncoding, fileExists = existsSync) {
  if (encodingAccepted(acceptEncoding, 'br')) {
    const entry = precompressedSibling(target, '.br', fileExists);
    if (entry) return { path: entry.path, encoding: 'br', info: entry.info };
  }
  if (encodingAccepted(acceptEncoding, 'gzip')) {
    const entry = precompressedSibling(target, '.gz', fileExists);
    if (entry) return { path: entry.path, encoding: 'gzip', info: entry.info };
  }
  return null;
}

/** The precompressed sibling (`.br`/`.gz`, written by `npm run stage:web`) the client accepts, or null when none was staged. */
export function selectPrecompressed(target, acceptEncoding, fileExists = existsSync) {
  const entry = selectPrecompressedEntry(target, acceptEncoding, fileExists);
  return entry ? { path: entry.path, encoding: entry.encoding } : null;
}

function cacheControlForTarget(target, hashedAsset) {
  if (NO_CACHE_SUFFIXES.some((suffix) => target.endsWith(suffix))) return 'no-cache';
  return hashedAsset ? 'public, max-age=31536000, immutable' : 'public, max-age=86400';
}

/** Stream a resolved file with cache/compression/HEAD handling. */
export function sendStaticFile(request, response, target, extraHeaders = {}, { varyOnCookie = false } = {}) {
  const type = MIME_TYPES[extname(target).toLowerCase()] || 'application/octet-stream';
  const isHtmlShell = target.endsWith('index.html');
  let security = browserSecurityHeadersForTarget(target);
  let info = security.targetInfo ?? statSync(target);
  let size = info.size;
  const hashedAsset = target.split(sep).includes('assets') && HASHED_ASSET_NAME.test(target);
  let compressible = COMPRESSIBLE_TYPE.test(type) && size > COMPRESS_MIN_BYTES;
  let precompressed = compressible ? selectPrecompressedEntry(target, request.headers['accept-encoding']) : null;
  let siblingSnap = null;
  if (isHtmlShell && precompressed) {
    const verified = precompressedHtmlMatchesTarget(target, info, security.targetBody, precompressed);
    if (!verified.matches) precompressed = null;
    else siblingSnap = verified.siblingSnap;
  }
  let gzip = !precompressed && compressible && encodingAccepted(request.headers['accept-encoding'], 'gzip');
  let preRead = precompressed
    ? (siblingSnap ?? undefined)
    : security.targetBody
      ? { info, body: security.targetBody }
      : undefined;
  let validator = staticEtag(
    precompressed?.path || target,
    precompressed?.encoding || (gzip ? 'gzip' : 'identity'),
    preRead
  );
  if (isHtmlShell) {
    const currentTargetInfo = precompressed || !security.targetInfo ? statSync(target) : validator.info;
    if (fileStamp(currentTargetInfo) !== fileStamp(info)) {
      security = browserSecurityHeadersForTarget(target);
      info = security.targetInfo ?? currentTargetInfo;
      size = info.size;
      compressible = COMPRESSIBLE_TYPE.test(type) && size > COMPRESS_MIN_BYTES;
      precompressed = compressible ? selectPrecompressedEntry(target, request.headers['accept-encoding']) : null;
      siblingSnap = null;
      if (precompressed) {
        const verified = precompressedHtmlMatchesTarget(target, info, security.targetBody, precompressed);
        if (!verified.matches) precompressed = null;
        else siblingSnap = verified.siblingSnap;
      }
      gzip = !precompressed && compressible && encodingAccepted(request.headers['accept-encoding'], 'gzip');
      preRead = precompressed
        ? (siblingSnap ?? undefined)
        : security.targetBody
          ? { info, body: security.targetBody }
          : undefined;
      validator = staticEtag(
        precompressed?.path || target,
        precompressed?.encoding || (gzip ? 'gzip' : 'identity'),
        preRead
      );
    }
  }
  const headers = {
    ...security.headers,
    'Content-Type': type,
    'Cache-Control': cacheControlForTarget(target, hashedAsset),
    // Hashed build assets are content-addressed, identical in every release.
    Vary: varyOnCookie && !hashedAsset ? 'Accept-Encoding, Cookie' : 'Accept-Encoding',
    ETag: validator.etag,
    ...extraHeaders,
  };
  if (notModified(request, headers.ETag)) {
    response.writeHead(304, headers);
    response.end();
    return;
  }
  // A precompressed file has a known length, so the browser gets a real
  // progress figure. Live gzip does not: its byte count is only settled when
  // the stream ends.
  const body = preRead?.body ?? validator.body;
  if (precompressed) {
    headers['Content-Encoding'] = precompressed.encoding;
    headers['Content-Length'] = body ? body.length : validator.info.size;
  } else if (gzip) {
    headers['Content-Encoding'] = 'gzip';
  } else {
    headers['Content-Length'] = body ? body.length : validator.info.size;
  }
  response.writeHead(200, headers);
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  if (body) {
    if (gzip) {
      const compressor = createGzip({ level: 6 }).on('error', () => response.destroy());
      compressor.pipe(response);
      compressor.end(body);
    } else {
      response.end(body);
    }
    return;
  }
  // pipeline, not pipe: a download the client aborts must close the file too.
  const source = createReadStream(precompressed ? precompressed.path : target);
  const done = () => {};
  if (gzip) pipeline(source, createGzip({ level: 6 }), response, done);
  else pipeline(source, response, done);
}
