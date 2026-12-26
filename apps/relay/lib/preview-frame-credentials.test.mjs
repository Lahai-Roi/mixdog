import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { serveStatic } from './relay-static-gate.mjs';
import {
  cookieCredentialAllowed,
  deviceCookieHeaders,
  PAIRING_COOKIE_NAME,
  pairingCookieHeaders,
  requestCookieToken,
} from './static-http.mjs';
import { recordingResponse } from './test-recording-response.mjs';

const TOKEN = 'a'.repeat(64);
const relayRoot = fileURLToPath(new URL('..', import.meta.url));

/** Headers of a fetch/subresource from the opaque-origin preview frame. */
const FROM_PREVIEW_FRAME = {
  origin: 'null',
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
};

test('the static gate serves the opt-in network-blocked bootstrap without changing ordinary previews', () => {
  const request = (url, method = 'GET') => {
    const response = recordingResponse();
    serveStatic('', {}, { allow: () => true }, { method, url, headers: {}, socket: {} }, response);
    assert.equal(response.recorded[0].status, 200);
    return response.recorded[0].headers['Content-Security-Policy'];
  };
  const strict = request('/preview-frame?net=none');
  assert.match(strict, /^sandbox allow-scripts allow-forms;/);
  assert.match(strict, /connect-src 'none'; frame-src 'none'/);
  assert.match(strict, /worker-src 'none'/);
  assert.match(strict, /form-action 'none'; frame-ancestors 'self'$/);
  assert.doesNotMatch(strict, /https?:|allow-same-origin|allow-top-navigation|allow-popups/);
  assert.equal(request('/preview-frame?net=none', 'HEAD'), strict);
  assert.match(request('/preview-frame'), /connect-src https:; frame-src https:/);
});

test('only the strict bootstrap disables both WebRTC constructors before accepting the parent document', () => {
  for (const strict of [false, true]) {
    const response = recordingResponse();
    const url = strict ? '/preview-frame?net=none' : '/preview-frame';
    serveStatic('', {}, { allow: () => true }, { method: 'GET', url, headers: {}, socket: {} }, response);
    const { body } = response.recorded[0];
    const [, script] = /<script>([\s\S]+)<\/script>/.exec(body);
    const writes = [];
    const parent = { postMessage() {} };
    let receive;
    const rtc = function RTCPeerConnection() {};
    const window = {
      parent,
      RTCPeerConnection: rtc,
      webkitRTCPeerConnection: rtc,
      addEventListener: (_type, callback) => (receive = callback),
    };
    const steps = [];
    function HTMLIFrameElement() {}
    function HTMLTemplateElement() {}
    function Element() {}
    function Document() {}
    function DocumentFragment() {}
    Object.defineProperty(HTMLTemplateElement.prototype, 'content', { get: () => null });
    Element.prototype.attachShadow = () => ({});
    Element.prototype.matches = () => false;
    Element.prototype.remove = () => {};
    Element.prototype.removeAttribute = () => {};
    for (const type of [Element, Document, DocumentFragment]) {
      type.prototype.querySelectorAll = () => [];
    }
    const document = {
      open: () => steps.push('open'),
      write: (html) => {
        steps.push('write');
        writes.push(html);
      },
      close() {},
    };
    runInNewContext(script, {
      window,
      document,
      HTMLIFrameElement,
      HTMLTemplateElement,
      Element,
      Document,
      DocumentFragment,
      DOMParser: class {
        parseFromString(html) {
          return { nodeType: 9, documentElement: { outerHTML: html } };
        }
      },
      MutationObserver: class {
        observe() {
          steps.push('observe');
        }
      },
    });
    for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
      assert.equal(window[key], strict ? undefined : rtc);
      assert.equal(Object.getOwnPropertyDescriptor(window, key).configurable, !strict);
      assert.equal(Object.getOwnPropertyDescriptor(window, key).enumerable, !strict);
    }
    const data = { type: 'mixdog-preview-document', html: '<p>widget</p>' };
    receive({ source: {}, data });
    receive({ source: parent, data: Object.assign([], data) });
    assert.deepEqual(writes, []);
    receive({ source: parent, data });
    receive({ source: parent, data });
    assert.deepEqual(writes, [data.html]);
    assert.deepEqual(steps, strict ? ['open', 'observe', 'write'] : ['open', 'write']);
  }
});

test('relay cookies are SameSite=Lax, host-only, and the pairing token is HttpOnly', () => {
  for (const encrypted of [false, true]) {
    const request = { socket: { encrypted } };
    for (const header of [pairingCookieHeaders(TOKEN, request), deviceCookieHeaders('device-1', request)]) {
      const cookie = header['Set-Cookie'];
      assert.match(cookie, /; SameSite=Lax(;|$)/);
      assert.doesNotMatch(cookie, /SameSite=None|Domain=/i);
      assert.equal(/; Secure$/.test(cookie), encrypted);
    }
    assert.match(
      pairingCookieHeaders(TOKEN, request)['Set-Cookie'],
      new RegExp(`^${PAIRING_COOKIE_NAME}=[^;]+; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax`)
    );
  }
});

test('no relay code sets a cookie except through the SameSite=Lax helper', () => {
  const sources = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.m?js$/.test(entry.name) && !/\.test\.m?js$/.test(entry.name)) sources.push(path);
    }
  };
  walk(relayRoot);
  const setters = sources.filter((path) => /['"]Set-Cookie['"]\s*:\s*`/.test(readFileSync(path, 'utf8')));
  assert.deepEqual(
    setters.map((path) => path.slice(relayRoot.length).replace(/\\/g, '/')),
    ['lib/static-http.mjs']
  );
});

test('a cookie authenticates only same-origin, browser-initiated or top-level navigation requests', () => {
  const allowed = [
    {},
    { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  ];
  for (const headers of allowed) assert.equal(cookieCredentialAllowed(headers), true, JSON.stringify(headers));
  const refused = [
    FROM_PREVIEW_FRAME,
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
    // The frame navigating itself (a nested frame) to a relay URL.
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
  ];
  for (const headers of refused) assert.equal(cookieCredentialAllowed(headers), false, JSON.stringify(headers));
  const cookie = `${PAIRING_COOKIE_NAME}=${TOKEN}`;
  assert.equal(requestCookieToken({ headers: { cookie } }), TOKEN);
  assert.equal(requestCookieToken({ headers: { ...FROM_PREVIEW_FRAME, cookie } }), '');
});

test('the static gate ignores the pairing cookie on a request from the preview frame', () => {
  const store = { deviceIdForClientToken: (token) => (token === TOKEN ? 'device-1' : null), isKnown: () => false };
  const limiter = { allow: () => true };
  const request = (headers) => ({
    method: 'GET',
    url: '/',
    headers: { cookie: `${PAIRING_COOKIE_NAME}=${TOKEN}`, ...headers },
    socket: {},
  });
  const framed = recordingResponse();
  serveStatic('', store, limiter, request(FROM_PREVIEW_FRAME), framed);
  assert.equal(framed.recorded[0].status, 401);
  const app = recordingResponse();
  serveStatic(
    '',
    store,
    limiter,
    request({ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }),
    app
  );
  assert.notEqual(app.recorded[0].status, 401, 'the app itself still authenticates by cookie');
});
