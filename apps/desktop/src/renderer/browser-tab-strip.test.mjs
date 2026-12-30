import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['HTMLElement'],
});
const { BrowserTabStrip } = await import('./BrowserTabStrip.tsx');

test('tab chrome selects and closes exact pages and creates a tab', async () => {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  const calls = [];
  let tabs = [
    { id: 'p1', title: 'Original', url: 'https://a.test', active: true, loading: false, kind: 'page' },
    { id: 'p2', title: 'Login', url: 'https://a.test/login', active: false, loading: false, kind: 'popup' },
  ];
  const render = () =>
    root.render(
      React.createElement(BrowserTabStrip, {
        tabs,
        async onSelect(id) {
          calls.push(['select', id]);
          tabs = tabs.map((tab) => ({ ...tab, active: tab.id === id }));
          render();
        },
        async onClose(id) {
          calls.push(['close', id]);
        },
        async onCreate() {
          calls.push(['create']);
        },
      })
    );
  try {
    await act(async () => render());
    await act(async () => host.querySelectorAll('[role="tab"]')[1].click());
    assert.equal(host.querySelectorAll('[role="tab"]')[1].getAttribute('aria-selected'), 'true');
    await act(async () =>
      host.querySelector('[role="tablist"]').dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'Home',
          bubbles: true,
        })
      )
    );
    assert.equal(host.querySelector('[role="tab"]').getAttribute('aria-selected'), 'true');
    await act(async () => host.querySelector('[aria-label="Close tab: Login"]').click());
    await act(async () => host.querySelector('[aria-label="New tab"]').click());
    assert.deepEqual(calls, [['select', 'p2'], ['select', 'p1'], ['close', 'p2'], ['create']]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
test('an Ego Lite tab wears no site icon and asks the in-app browser for none', async () => {
  const asked = [];
  dom.window.mixdogDesktop = {
    browserPageIdentity: async (url) => {
      asked.push(url);
      return { url, favicon: 'data:image/png;base64,AAAA' };
    },
  };
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(BrowserTabStrip, {
          tabs: [{ id: 'main-browser-ego-a', title: 'A', url: 'https://ego.test/x', active: true, loading: false }],
          onSelect: async () => {},
          onClose: async () => {},
        })
      )
    );
    await act(async () => {});
    assert.deepEqual(asked, []);
    assert.ok(host.querySelector('[role="tab"] svg.lucide-globe'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete dom.window.mixdogDesktop;
  }
});
