// An agent waits on these cards: one whose code cannot be fetched says so, with a way on, instead of leaving its place empty.
import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { refuseImports } from './test-support/lazy-import.mjs';
import { installTestDom } from './test-support/test-dom.mjs';
import { waitFor } from './test-support/wait-for.mjs';

const { document, root, restore } = installTestDom(null, {
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement'],
  rootId: 'root',
});
test.after(() => restore());
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.Element.prototype.scrollIntoView = () => {};
window.mixdogDesktop = {};

const { LazyApprovalCard, LazyHeldRequestCard, LazyQuestionCard } = await import('./approval-state.tsx');
const { LazyBrowserApprovalCard } = await import('./browser-approval-queue.tsx');

const h = React.createElement;
const host = document.getElementById('root');
const buttons = () => [...host.querySelectorAll('.error-notice button')];
const button = (label) => buttons().find((node) => node.textContent === label);
const show = (node) => act(async () => root.render(node));

const approval = { id: 'ap1', name: 'shell', args: { command: 'npm test' } };
const questions = [{ question: 'Which?', header: 'W', options: [{ label: 'A', description: '' }] }];
const prompt = {
  id: 'b1',
  action: 'click',
  url: 'https://staging.example/signup',
  sessionId: 's1',
  target: 'button "Create account"',
  paths: [],
  remember: { kinds: ['submit'], session: true },
};

test('a held request whose card cannot load says so in its row', async (t) => {
  refuseImports(t, 'ApprovalCard.tsx');
  await show(h(LazyHeldRequestCard, { held: { id: 'h1', status: 'pending', tool: 'shell' }, sessionId: 's1' }));
  await waitFor(() => host.querySelector('.error-notice'));
  assert.equal(host.querySelector('.error-notice-copy strong').textContent, 'Waiting for approval');
  await show(null);
});

test('each request card that cannot load names what waits and offers Retry and a reload; Retry brings the card', async (t) => {
  const cards = [
    // The approval card before the browser's, whose module brings it along.
    ['QuestionCard.tsx', 'Waiting for your answer', '.question-card', h(LazyQuestionCard, { questions, resolve() {} })],
    ['ApprovalCard.tsx', 'Waiting for approval', '.approval-prompt', h(LazyApprovalCard, { approval, resolve() {} })],
    ['BrowserApprovalHost.tsx', 'Waiting for approval', '.approval-prompt', h(LazyBrowserApprovalCard, { prompt })],
  ];
  for (const [file, waiting, card, node] of cards) {
    const chunk = refuseImports(t, file);
    await show(node);
    await waitFor(() => host.querySelector('.error-notice'));
    assert.equal(host.querySelector('.error-notice').getAttribute('role'), 'alert');
    assert.equal(host.querySelector('.error-notice-copy strong').textContent, waiting, file);
    assert.ok(button('Reload interface'), file);
    const before = chunk.refused();
    await act(async () => button('Retry').click());
    await waitFor(() => chunk.refused() > before && !button('Retry').disabled);
    assert.equal(host.querySelector(card), null, file);
    chunk.allow();
    await act(async () => button('Retry').click());
    await waitFor(() => host.querySelector(card));
    assert.equal(host.querySelector('.error-notice'), null, file);
    await show(null);
  }
});
