import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['Element', 'HTMLElement', 'KeyboardEvent', 'Event', 'CustomEvent', 'navigator'],
});
window.requestAnimationFrame = (callback) => window.setTimeout(callback, 0);
window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
window.HTMLElement.prototype.attachEvent = () => {};
window.HTMLElement.prototype.detachEvent = () => {};
globalThis.ResizeObserver = window.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.MutationObserver ??= window.MutationObserver;
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
Object.defineProperty(window.navigator, 'userAgent', { configurable: true, get: () => 'Mozilla/5.0 Electron/30' });

const { default: BrowserPane } = await import('./BrowserPane.lazy.tsx');
const { clearBorrowedBrowserTab, showBorrowedBrowserTab } = await import('./browser-pane-borrowed-tab.ts');
const { PANE_DOCK_CLOSE_EVENT } = await import('./pane-dock-chrome.tsx');
const { holdBrowserTakeover } = await import('./browser-takeover-input.ts');

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => act(async () => wait(120));

const OWNER_TAB = {
  id: 'p4',
  title: 'OpenDART',
  url: 'https://opendart.example/',
  active: true,
  loading: false,
  kind: 'page',
};

test("a paired client's borrowed tab ✕ only dismisses the view: the child's real tab stays (session tabs on)", async () => {
  const controls = [];
  window.mixdogDesktop = {
    remoteBrowserStream: async () => {},
    remoteBrowserStreamAck() {},
    onRemoteBrowserFrame: () => () => {},
    remoteBrowserSessionTabs: true,
    remoteBrowserControl: async (sessionId, input) => {
      controls.push([sessionId, input.type]);
      return input.type === 'close-tab' ? { remainingTabs: 0 } : undefined;
    },
    onBrowserOpenRequested: () => () => {},
    openExternal: async () => {},
  };
  const agent = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
  });
  showBorrowedBrowserTab('conv', { ownerSessionId: 'task', ownerName: '예측', tabId: 'p4' });
  const closes = [];
  const onClose = (event) => closes.push(event.detail);
  window.addEventListener(PANE_DOCK_CLOSE_EVENT, onClose);
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(React.createElement(BrowserPane, { sessionId: 'conv', active: true, foreground: true }))
    );
    await flush();
    await act(async () => host.querySelector('.browser-tab-close').click());
    await flush();
    assert.deepEqual(
      controls.filter(([, type]) => type === 'close-tab'),
      [],
      "the child's tab is not closed"
    );
    assert.deepEqual(closes, [{ surface: 'browser', sessionId: 'conv' }]);
  } finally {
    window.removeEventListener(PANE_DOCK_CLOSE_EVENT, onClose);
    if (agent) Object.defineProperty(window.navigator, 'userAgent', agent);
    else delete window.navigator.userAgent;
    await act(async () => root.unmount());
    clearBorrowedBrowserTab('conv');
    host.remove();
  }
});

const PHONE_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
/** A sign-in's card in conversation `conv` holds the page like this (ApprovalCard.tsx). */
const SIGN_IN = { tab: 'P4', request: { id: 'ask-1', viewer: 'conv', favicon: '' } };

/** A paired client whose conversation `conv` shows the page of `owner`, asked to sign in there. `held`: what else the PC
 *  says of that page; `desktop`: what else it offers; `open`: the panel is open from the start. */
async function mountSignIn(
  body,
  { phone = false, owner = 'task', card = SIGN_IN, oldHost = false, held = {}, desktop = {}, open = true } = {}
) {
  const view = { answers: [], resyncs: [], streams: [], frame: null, reply: async () => true };
  // What the PC mirrors to its clients under `loginTakeover`.
  let mirrored = oldHost ? undefined : { [owner]: { id: 'ask-1', opened: true, ...held } };
  let push = () => {};
  const entry = () => mirrored && { section: 'hostState', key: 'loginTakeover', value: mirrored };
  window.mixdogDesktop = {
    remoteBrowserStream: async (sessionId, options) => {
      view.streams.push([sessionId, options]);
    },
    remoteBrowserStreamAck() {},
    onRemoteBrowserFrame: (listener) => {
      view.frame = listener;
      return () => {};
    },
    remoteBrowserSessionTabs: true,
    remoteBrowserControl: async () => {},
    onBrowserOpenRequested: () => () => {},
    openExternal: async () => {},
    ...desktop,
    resolveToolApprovalForSession: (...args) => {
      view.answers.push(args);
      return view.reply();
    },
    resyncSessionState: async (...args) => {
      view.resyncs.push(args);
      return true;
    },
    sections: {
      snapshot: async () => ({ entries: entry() ? [entry()] : [] }),
      subscribe: (listener) => {
        push = listener;
        return () => {};
      },
    },
  };
  view.mirror = (value) =>
    act(async () => {
      mirrored = value;
      push({ kind: 'sections', changes: [{ section: 'hostState', key: 'loginTakeover', entry: entry() ?? null }] });
    });
  const agent = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
  if (phone) Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: PHONE_AGENT });
  if (owner !== 'conv') showBorrowedBrowserTab('conv', { ownerSessionId: owner, ownerName: '예측', tabId: 'p4' });
  let release = () => {};
  view.ask = (next) =>
    act(async () => {
      release();
      release = next ? holdBrowserTakeover(owner, next.tab, next.request) : () => {};
    });
  view.show = (tabId, tabs = [{ ...OWNER_TAB, id: tabId }]) =>
    act(async () =>
      view.frame({
        sessionId: owner,
        seq: 1,
        frameId: 'f',
        documentId: `${tabId}:1`,
        url: OWNER_TAB.url,
        title: OWNER_TAB.title,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        width: 0,
        height: 0,
        viewportWidth: 0,
        viewportHeight: 0,
        tabs,
      })
    );
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  view.host = host;
  view.row = () => host.querySelector('.browser-remote-takeover');
  view.done = () => view.row().querySelector('button');
  view.press = () => act(async () => view.done().click());
  view.failure = () => view.row()?.querySelector('p[data-failed]')?.textContent ?? '';
  view.open = async () => {
    await act(async () =>
      root.render(React.createElement(BrowserPane, { sessionId: 'conv', active: true, foreground: true }))
    );
    await flush();
    await view.show('p4');
  };
  try {
    await view.ask(card);
    if (open) await view.open();
    await body(view);
  } finally {
    await act(async () => root.unmount());
    await view.ask(null);
    clearBorrowedBrowserTab('conv');
    host.remove();
    if (agent) Object.defineProperty(window.navigator, 'userAgent', agent);
    else delete window.navigator.userAgent;
  }
}

for (const phone of [true, false]) {
  const client = phone ? 'the phone' : 'a paired PC';
  test(`${client} finishes a child's sign-in under its page: Done answers the conversation's request once`, async () => {
    await mountSignIn(
      async (view) => {
        const row = view.row();
        assert.ok(row, 'the page is handed over');
        assert.equal(row.previousElementSibling.className, 'browser-remote-stage', 'the page ends above the row');
        const keyboard = view.host.querySelector('.browser-remote-keyboard');
        assert.equal(row.nextElementSibling, phone ? keyboard : null);
        assert.equal(Boolean(row.compareDocumentPosition(keyboard) & window.Node.DOCUMENT_POSITION_PRECEDING), !phone);

        let settle;
        view.reply = () => new Promise((resolve) => (settle = resolve));
        await view.press();
        assert.equal(view.done().disabled, true);
        assert.equal(row.getAttribute('aria-busy'), 'true');
        await view.press();
        assert.deepEqual(view.answers, [['conv', 'ask-1', { approved: true, response: 'done' }]]);
        await act(async () => settle(true));
        assert.equal(view.row(), null, 'an accepted answer ends the row before the conversation catches up');
        assert.equal(view.streams.at(-1)[1] !== null, true, 'the page stays on view');
      },
      { phone }
    );
  });
}
for (const phone of [true, false]) {
  const client = phone ? 'the phone' : 'a paired PC';
  test(`${client}: Import on a refused sign-in's card opens the import dialog in the view, for the PC, and says to approve it there`, async (t) => {
    const chrome = {
      id: 'chrome',
      name: 'Google Chrome',
      profiles: [{ id: 'Default', name: '길동' }],
      supports: { passwords: false, cookies: true, history: false },
    };
    const jobs = [];
    const desktop = {
      browserProfileImportSources: async () => [chrome],
      onBrowserProfileImportProgress: () => () => {},
      browserProfileImportStart: (request) => new Promise((resolve) => jobs.push({ request, resolve })),
    };
    const refused = { refusedProvider: 'Google' };
    const { ApprovalCard } = await import('./ApprovalCard.tsx');
    const { onBrowserPageRevealRequested } = await import('./browser-page-request.ts');
    // The phone's test decides 900 ms ahead on its own clock, and no press counts for 400 ms after a decision.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + (phone ? 0 : 900) });
    // A sub-agent's page is on view already; the conversation's own is opened by the request itself.
    for (const owner of ['task', 'conv']) {
      await mountSignIn(
        async (view) => {
          const reveals = [];
          const stopReveals = onBrowserPageRevealRequested((request) => reveals.push(request.sessionId));
          const cardHost = document.createElement('section');
          document.body.append(cardHost);
          const cardRoot = createRoot(cardHost);
          const approval = {
            id: 'ask-1',
            name: 'ask_user',
            kind: 'takeover',
            sessionId: owner,
            takeover: { surface: 'browser', instructions: '', purpose: 'login', tab: 'p4', url: OWNER_TAB.url },
          };
          const dialog = () => view.host.querySelector('.browser-import-dialog');
          const said = () => dialog().querySelector('[role="status"]')?.textContent;
          const press = (selector) => act(async () => dialog().querySelector(selector).click());
          const answer = (result) =>
            act(async () => {
              jobs.at(-1).resolve(result);
              await wait();
            });
          try {
            await act(async () =>
              cardRoot.render(
                React.createElement(ApprovalCard, { approval, resolve: async () => true, hostSessionId: 'conv' })
              )
            );
            await act(async () => {
              t.mock.timers.tick(450);
              window.dispatchEvent(new window.Event('focus'));
            });
            assert.equal(cardHost.querySelector('.approval-title').textContent, 'Google blocked sign-in');
            assert.equal(dialog(), null);
            const importButton = [...cardHost.querySelectorAll('.approval-button')].at(-1);
            assert.equal(importButton.querySelector('.approval-button-label').textContent, 'Import');
            await act(async () => importButton.click());
            assert.deepEqual(reveals, ['conv']);
            await (owner === 'task' ? flush() : view.open());
            assert.ok(dialog(), `${owner}: the dialog is open in the view`);
            assert.ok(
              view.streams.every(([sessionId]) => sessionId === owner),
              'over the page of the session that asked'
            );
            assert.match(dialog().querySelector('select').textContent, /Google Chrome · 길동/);

            await press('.browser-import-admin input');
            assert.equal(said(), undefined, 'nothing waits on the PC yet');
            await press('.browser-import-primary');
            assert.deepEqual(jobs.at(-1).request.items, ['cookies']);
            assert.equal(jobs.at(-1).request.administratorApproved, true);
            assert.equal(said(), 'Approve it in the confirmation prompt on the PC.');
            const { jobId } = jobs.at(-1).request;
            await answer({ jobId, counts: {}, errors: { cookies: 'Elevation was cancelled or failed.' } });
            assert.equal(said(), undefined);
            assert.match(dialog().textContent, /Cookies could not be imported: Elevation was cancelled or failed\./);
            await press('.browser-import-primary');
            assert.equal(said(), 'Approve it in the confirmation prompt on the PC.', 'asked again on Retry');
            await answer({ jobId, counts: { cookies: 12 }, errors: {} });
            assert.match(dialog().textContent, /Browser data imported/);
            await press('.browser-import-secondary');
            assert.equal(dialog(), null);
            assert.ok(view.host.querySelector('.browser-remote-content'), 'the page is there again');
          } finally {
            stopReveals();
            await act(async () => cardRoot.unmount());
            cardHost.remove();
          }
        },
        { phone, owner, card: null, held: refused, desktop, open: owner === 'task' }
      );
    }
  });
}
