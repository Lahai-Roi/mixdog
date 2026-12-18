// Settings → Display → Composer: hovering a style redraws only the preview,
// pressing it applies the style, like Settings → Theme.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act } from 'react';
import { installTestDom } from '../test-support/test-dom.mjs';

const { restore } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['Node', 'HTMLElement', 'Event', 'PointerEvent', 'navigator'],
});
after(restore);

const { createRoot } = await import('react-dom/client');
const { ComposerStyleGroup } = await import('./composer-style-preview.tsx');
const { getComposerStyle, setComposerStyle } = await import('../composer-style-preference.ts');

test('composer style: hover previews a style, a press applies it', async () => {
  setComposerStyle('basic');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ComposerStyleGroup, { pending: null })));
  const preview = () => host.querySelector('.csp');
  const button = (value) => host.querySelector(`.skin-seg button[data-value="${value}"]`);
  assert.equal(preview().dataset.style, 'basic');

  await act(async () => button('detail').dispatchEvent(new window.Event('pointerover', { bubbles: true })));
  await act(async () => button('detail').focus());
  assert.equal(preview().dataset.style, 'detail', 'the preview follows the focused style');
  assert.equal(getComposerStyle(), 'basic', 'nothing applied yet');
  assert.ok(host.querySelector('.csp-pc .csp-card .csp-route'), 'detail shows the workflow and delegation in the card');
  // The sample readout is the composer's own: worded on the PC's line under the
  // card, the icon form on the phone's, both beside the project and branch.
  assert.equal(
    host.querySelector('.csp-pc .csp-usage').textContent,
    '27.4M tokens·87 tok/s·Cache hit 98.1%',
    'the PC line words the readout as the composer does'
  );
  assert.ok(host.querySelector('.csp-pc .csp-under .csp-context'), 'the project and branch lead the line');
  assert.equal(host.querySelector('.csp-phone .csp-usage').textContent, '27.4M87/s98.1%');
  assert.equal(host.querySelectorAll('.csp-phone .csp-usage svg').length, 3, 'each phone item has its icon');

  await act(async () => button('detail').blur());
  assert.equal(preview().dataset.style, 'basic', 'leaving restores the applied style');

  await act(async () => button('simple').click());
  assert.equal(getComposerStyle(), 'simple');
  assert.equal(preview().dataset.style, 'simple');
  assert.ok(host.querySelector('.csp-pc .csp-card .csp-model'), 'simple keeps the model in the card');
  assert.equal(host.querySelector('.csp-route'), null, 'without the route label');
  assert.equal(host.querySelector('.csp-usage'), null, 'and no usage readout');
  assert.equal(host.querySelector('.csp-context'), null, 'or project line');
  await act(async () => root.unmount());
  setComposerStyle('basic');
});

test('composer style: the room the preview takes does not depend on the previewed style', async () => {
  setComposerStyle('basic');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ComposerStyleGroup, { pending: null })));
  const button = (value) => host.querySelector(`.skin-seg button[data-value="${value}"]`);
  // jsdom has no layout, so compare what reserves height: each frame's blocks.
  const reserved = () =>
    [...host.querySelectorAll('.csp-pc, .csp-phone')].map((frame) =>
      [...frame.children].map((child) => child.className).join(' ')
    );
  const basic = reserved();
  for (const value of ['simple', 'detail']) {
    await act(async () => button(value).focus());
    assert.deepEqual(reserved(), basic, `${value} reserves the same blocks as standard in both frames`);
    await act(async () => button(value).blur());
  }
  await act(async () => root.unmount());
});

test('composer group: the status bar leaves out the Git group until its switch turns it on, saved on this device', async () => {
  const { getIslandGitSegments, setIslandGitSegments } = await import('../island-git-segments-preference.ts');
  window.localStorage.clear();
  assert.equal(getIslandGitSegments(), false, 'off by default');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ComposerStyleGroup, { pending: null })));
  const toggle = () => host.querySelector('input[type="checkbox"]');
  assert.equal(toggle().checked, false);
  await act(async () => toggle().click());
  assert.equal(getIslandGitSegments(), true);
  assert.equal(window.localStorage.getItem('mixdog.desktop.island-git-segments.v1'), 'shown');
  assert.equal(toggle().checked, true);
  await act(async () => toggle().click());
  assert.equal(getIslandGitSegments(), false);
  await act(async () => root.unmount());
  setIslandGitSegments(false);
});
