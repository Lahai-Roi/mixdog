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
  ]) {
    const field = await pageOf(html).read();
    assert.deepEqual([field.secret, takesCode(field)], [secret, code], html);
    assert.deepEqual(Object.keys(field), ['id', 'secret'], html);
  }
  assert.equal(takesCode({ id: '', secret: true }), false, 'a field that cannot be read counts as a password');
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
