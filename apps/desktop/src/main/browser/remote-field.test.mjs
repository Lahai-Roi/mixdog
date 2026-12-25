import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { createFocusMemory, FOCUS_COMMANDS, readFocus, takesCode } from './remote-field.ts';

const { script } = FOCUS_COMMANDS['Runtime.evaluate'];
const inside = FOCUS_COMMANDS['Runtime.callFunctionOn'].script;

/** Reads the focus of `html`'s page, its scripts run in it: once its first field has the focus, unless `none`. */
function pageOf(html, { none = false } = {}) {
  const { window } = new JSDOM(html, { runScripts: 'outside-only' });
  // jsdom has no editing: what a browser says of an element in an editing host.
  Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', {
    get() {
      return this.closest('[contenteditable]') !== null;
    },
  });
  if (!none) window.document.querySelector('input, [contenteditable], [tabindex]').focus();
  let held = null;
  const remote = (value) => {
    if (typeof value === 'string') return { result: { value } };
    held = value;
    return { result: { objectId: 'held' } };
  };
  const answers = {
    'Page.createIsolatedWorld': () => ({ executionContextId: 1 }),
    'Runtime.evaluate': ({ expression }) => {
      assert.equal(expression, script);
      return remote(window.eval(expression));
    },
    'DOM.describeNode': () => ({ node: {} }),
    'Runtime.callFunctionOn': ({ functionDeclaration }) => {
      assert.equal(functionDeclaration, inside);
      return remote(window.eval(`(${functionDeclaration})`).call(held));
    },
    'Runtime.releaseObjectGroup': () => ({}),
  };
  const memory = Object.assign(createFocusMemory(), { mainFrame: 'main' });
  const page = {
    port: { sendCommand: async (method, params) => answers[method](params) },
    sessions: () => undefined,
    focusedFrame: () => null,
  };
  return { document: window.document, read: () => readFocus(page, memory) };
}

test('a one-time code is told from a password beside the answer, which says only that both are secret', async () => {
  for (const [html, secret, code] of [
    ['<input>', false, false],
    ['<input autocomplete="section-a one-time-code">', true, true],
    ['<input type="password">', true, false],
    ['<input type="password" autocomplete="one-time-code">', true, false],
    ['<input type="text" autocomplete="current-password">', true, false],
    ['<input autocomplete="section-a New-Password" name="otp">', true, false],
    ['<input autocomplete="cc-number">', true, false],
    ['<input autocomplete="section-pay billing CC-CSC">', true, false],
    ['<input autocomplete="cc-exp">', true, false],
    ['<input autocomplete="cc-exp-month">', true, false],
    ['<input autocomplete="cc-name">', false, false],
    ['<input autocomplete="tel">', false, false],
    ['<input name="cvc">', true, false],
    ['<input id="cardNumber">', true, false],
    ['<input name="card_no" maxlength="19">', true, false],
    ['<label>카드번호 <input type="tel"></label>', true, false],
    ['<input placeholder="유효기간 MM/YY">', true, false],
    ['<span id="l">보안 코드</span><input aria-labelledby="l">', true, false],
    ['<input placeholder="인증번호 6자리">', true, true],
    ['<input name="card1" autocomplete="cc-number" maxlength="4">', true, true],
    ['<label>카드번호 <input maxlength="4"></label>', true, true],
    ['<input name="cvc" maxlength="3">', true, false],
    ['<input type="text" name="password">', false, false],
    ['<input type="search" name="cardNumber">', false, false],
    ['<input name="cardNotes">', false, false],
    ['<input name="accNumber">', false, false],
    ['<label>Card expenses <input></label>', false, false],
    ['<input placeholder="Search tokens">', false, false],
    ['<label>카드 이름 <input></label>', false, false],
  ]) {
    const field = await pageOf(html).read();
    assert.deepEqual([field.secret, takesCode(field)], [secret, code], html);
    assert.deepEqual(Object.keys(field), ['id', 'secret'], html);
  }
  assert.equal(takesCode({ id: '', secret: true }), false, 'a field that cannot be read counts as a password');
});

test('a field told as a secret stays one after the page took its words off or shows its text', async () => {
  for (const [html, secret, code] of [
    ['<input autocomplete="cc-csc">', true, false],
    ['<input autocomplete="one-time-code">', true, true],
    ['<input type="password" name="password">', true, false],
    ['<input type="password" autocomplete="cc-csc">', true, false],
  ]) {
    const { document, read } = pageOf(html);
    const { id } = await read();
    const field = document.querySelector('input');
    field.removeAttribute('autocomplete');
    field.type = 'text';
    const after = await read();
    assert.deepEqual([after, takesCode(after)], [{ id, secret }, code], html);
  }
});

test('an editor is a field of its own for as long as the focus stays in it; what takes no text is none', async () => {
  for (const tag of ['div', 'pre', 'x-editor']) {
    const { document, read } = pageOf(`<${tag} contenteditable tabindex="0"></${tag}><input type="password">`);
    const editor = await read();
    assert.equal(editor.secret, false, tag);
    assert.notEqual(editor.id, '', tag);
    document.activeElement.append('typed');
    assert.deepEqual(await read(), editor, tag);
    document.querySelector('input').focus();
    const password = await read();
    assert.equal(password.secret, true, tag);
    assert.notEqual(password.id, editor.id, tag);
  }
  assert.notEqual((await pageOf('<body contenteditable>', { none: true }).read()).id, '', 'the whole page is one');
  assert.deepEqual(await pageOf('<div tabindex="0"></div>').read(), { id: '', secret: false });
  assert.deepEqual(await pageOf('<div contenteditable></div>', { none: true }).read(), { id: '', secret: false });
});

test('B13: OOPIF focus read shares one interval across multiple CDP calls instead of one per command', async (t) => {
  let intervalsCreated = 0;
  let intervalsCleared = 0;
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  globalThis.setInterval = (...args) => {
    intervalsCreated += 1;
    return origSet(...args);
  };
  globalThis.clearInterval = (...args) => {
    intervalsCleared += 1;
    return origClear(...args);
  };
  t.after(() => {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  });
  const sessions = new Map([['oopif-sess', { frameId: 'child-frame' }]]);
  let oopifCalls = 0;
  const page = {
    port: {
      sendCommand: async (method, _params, sessionId) => {
        if (sessionId) oopifCalls += 1;
        if (method === 'Page.createIsolatedWorld') return { executionContextId: sessionId ? 2 : 1 };
        if (method === 'Runtime.evaluate') {
          return sessionId ? { result: { objectId: 'shadow-host' } } : { result: { objectId: 'iframe-el' } };
        }
        if (method === 'DOM.describeNode') {
          return sessionId
            ? { node: { shadowRoots: [{ backendNodeId: 7, shadowRootType: 'closed' }] } }
            : { node: { frameId: 'child-frame' } };
        }
        if (method === 'DOM.resolveNode') return { object: { objectId: 'closed-root' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: '5:password' } };
        return {};
      },
    },
    sessions: () => sessions,
    focusedFrame: () => null,
  };
  const memory = Object.assign(createFocusMemory(), { mainFrame: 'main' });
  const field = await readFocus(page, memory);
  assert.equal(field?.secret, true);
  assert.ok(oopifCalls >= 5, `expected >= 5 OOPIF CDP calls, got ${oopifCalls}`);
  assert.equal(intervalsCreated, 1, 'all OOPIF commands in one read share a single interval');
  assert.equal(intervalsCleared, 1, 'shared interval is cleaned up');
});
