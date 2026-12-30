import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { renderPairing, STRINGS, stateForPreview, viewFor, type Hooks, type PreviewState } from './pairing-ui.ts';

const noHooks: Hooks = {
  onAction() {},
  onCodeInput() {},
  onOpenHost() {},
  onForgetHost() {},
};

function paint(state: PreviewState, codeValue = '') {
  const dom = new JSDOM('<!doctype html><div id="screen"></div>');
  const root = dom.window.document.getElementById('screen') as HTMLElement;
  const s = STRINGS.ko;
  const screenState = stateForPreview(state, s);
  renderPairing(root, { view: viewFor(screenState, s), state: screenState, strings: s, codeValue }, noHooks);
  return root;
}

test('start: v4 copy, QR primary + keypad secondary, text-only buttons, no saved-PC list or link', () => {
  const empty = paint('start-empty');
  assert.equal(empty.querySelector('.mxp-title')?.textContent, 'PC에 연결');
  assert.equal(empty.querySelector('.mxp-sub')?.textContent, 'PC의 Freedog에서 설정 > 연결 > 휴대폰으로 이동하세요.');
  const buttons = [...empty.querySelectorAll<HTMLButtonElement>('.mxp-actions button')];
  assert.deepEqual(
    buttons.map((b) => [b.textContent, b.classList.contains('sec'), Boolean(b.querySelector('svg'))]),
    [
      ['QR 코드 스캔', false, false],
      ['코드로 연결', true, false],
    ]
  );
  assert.equal(empty.querySelector('.mxp-link, .mxp-pc, .mxp-section, .mxp-back'), null);
});

test('code step: one redemption at a time — input and button wait with a pending label', () => {
  const dom = new JSDOM('<!doctype html><div id="screen"></div>');
  const root = dom.window.document.getElementById('screen') as HTMLElement;
  const s = STRINGS.ko;
  const state = { ...stateForPreview('code', s), busy: true };
  renderPairing(root, { view: viewFor(state, s), state, strings: s, codeValue: '482917' }, noHooks);
  assert.equal((root.querySelector('input') as HTMLInputElement).disabled, true);
  const connect = root.querySelector('[data-action="connect"]') as HTMLButtonElement;
  assert.deepEqual([connect.disabled, connect.textContent], [true, '연결 중…']);
});
