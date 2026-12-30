import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const choice = (id, valueLabel) => ({ id, valueLabel });

// A phone's card row names the delegation mode alone (07-mobile-chrome.css); the label still names the workflow in its
// title and opens the same route menu.
test('route label on a phone: the workflow name is hidden, the mode, title and menu stay; desktop unchanged', async (t) => {
  const { root, document, window } = installTestDom(t, { rootId: 'root', expose: ['HTMLElement', 'Node'] });
  const { ComposerRouteLabel, routeLabelParts } = await import('./composer-route-label.tsx');
  const style = document.createElement('style');
  style.textContent = ['15-composer.css', '07-mobile-chrome.css']
    .map((file) => readFileSync(new URL(`./desktop/${file}`, import.meta.url), 'utf8'))
    .join('\n');
  document.head.append(style);
  const parts = routeLabelParts([choice('workflow', 'Review'), choice('orchestration-mode', 'Swarm')]);
  let opened = 0;
  await act(async () =>
    root.render(
      React.createElement(
        'div',
        { className: 'composer-place' },
        React.createElement('button', { type: 'button', className: 'model-trigger', onClick: () => (opened += 1) }),
        React.createElement(ComposerRouteLabel, { parts, modelBeside: true })
      )
    )
  );
  const label = document.querySelector('.composer-route-label');
  const workflow = label.querySelector('.composer-route-label-workflow');
  const display = () => window.getComputedStyle(workflow).display;
  assert.notEqual(display(), 'none', 'desktop shows "workflow · mode"');
  document.documentElement.setAttribute('data-mixdog-mobile-tabs', '');
  assert.equal(display(), 'none', 'the phone hides the workflow name');
  assert.equal(label.title, 'Review · Swarm', 'the title still names both');
  assert.match(label.getAttribute('aria-label'), /Review · Swarm$/);
  await act(async () => label.click());
  assert.equal(opened, 1, 'a tap opens the model trigger’s menu, where the workflow can still be changed');
});
