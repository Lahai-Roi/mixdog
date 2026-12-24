// A foldable launched folded boots in the narrow shell; unfolding past it must
// bring the sidebar back per the saved preference, not the folded boot (#670).
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

installTestDom(null, {
  expose: ['navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent'],
  globals: {
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  },
});

let width = 344;
const queries = new Set();
window.matchMedia = (media) => {
  const max = Number(/max-width:\s*(\d+)px/u.exec(media)?.[1]);
  const query = {
    media,
    get matches() {
      return Number.isFinite(max) && width <= max;
    },
    listeners: new Set(),
    addEventListener(_type, listener) {
      this.listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      this.listeners.delete(listener);
    },
  };
  queries.add(query);
  return query;
};
function resizeTo(next) {
  width = next;
  window.dispatchEvent(new window.Event('resize'));
  for (const query of queries) for (const listener of query.listeners) listener();
}

// Galaxy Z Fold 5 in CSS px: cover 344x882, inner 690x829. A desktop window is no touch device.
const FOLD_UA = 'Mozilla/5.0 (Linux; Android 14; SM-F946B) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36';
let userAgent = DESKTOP_UA;
let folded = false;
const getter = (target, key, get) => Object.defineProperty(target, key, { configurable: true, get });
getter(window, 'innerWidth', () => width);
getter(window.navigator, 'userAgent', () => userAgent);
getter(window.navigator, 'maxTouchPoints', () => (userAgent === FOLD_UA ? 5 : 0));
getter(window.screen, 'width', () => (folded ? 344 : 829));
getter(window.screen, 'height', () => (folded ? 882 : 690));

const { useAppShellPanels } = await import('./use-app-shell-panels.ts');
const { SIDEBAR_OPEN_KEY } = await import('./side-panel-preferences.ts');
const setFolded = (on) =>
  act(async () => {
    folded = on;
    window.dispatchEvent(new window.Event('resize'));
  });
const savedSidebar = () => window.localStorage.getItem(SIDEBAR_OPEN_KEY);
const closePage = () => window.dispatchEvent(new window.Event('pagehide'));
async function mountAt(bootWidth, { fold }) {
  width = bootWidth;
  userAgent = fold ? FOLD_UA : DESKTOP_UA;
  folded = fold === 'folded';
  const harness = { panels: null };
  function Harness() {
    harness.panels = useAppShellPanels('pane-1');
    return null;
  }
  const root = createRoot(document.getElementById('root'));
  await act(async () => root.render(React.createElement(Harness)));
  harness.unmount = () => act(async () => root.unmount());
  return harness;
}

test('a window booted folded gets the saved sidebar once unfolded, in portrait too', async () => {
  for (const unfoldedWidth of [690, 829]) {
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
    const harness = await mountAt(344, { fold: 'folded' });
    try {
      assert.equal(harness.panels.sidebarOpen, false, 'folded: the drawer starts closed');
      closePage();
      assert.equal(savedSidebar(), 'true');
      await setFolded(false);
      await act(async () => resizeTo(unfoldedWidth));
      assert.equal(harness.panels.sidebarOpen, true, 'unfolded: the saved open sidebar is back');
      closePage();
      assert.equal(savedSidebar(), 'true');
    } finally {
      await harness.unmount();
    }
  }
});

test('a foldable turned sideways while folded still gets the saved sidebar once unfolded', async () => {
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
  const harness = await mountAt(344, { fold: 'folded' });
  try {
    await act(async () => resizeTo(882));
    assert.equal(harness.panels.sidebarOpen, false, 'still a phone: the drawer stays closed');
    closePage();
    assert.equal(savedSidebar(), 'true');
    await setFolded(false);
    assert.equal(harness.panels.sidebarOpen, true);
  } finally {
    await harness.unmount();
  }
});

test('a foldable launched unfolded in portrait gets the saved sidebar after folding and unfolding wide', async () => {
  for (const order of ['screen first', 'band first']) {
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
    const harness = await mountAt(690, { fold: 'unfolded' });
    try {
      await act(async () => resizeTo(344));
      await setFolded(true);
      if (order === 'screen first') await setFolded(false);
      await act(async () => resizeTo(829));
      if (order === 'band first') await setFolded(false);
      assert.equal(harness.panels.sidebarOpen, true, order);
    } finally {
      await harness.unmount();
    }
  }
});

test('a sidebar closed by the user stays closed through folding and unfolding', async () => {
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
  const harness = await mountAt(829, { fold: 'unfolded' });
  try {
    await act(async () => harness.panels.toggleSidebar({ timeStamp: 1000 }));
    closePage();
    assert.equal(savedSidebar(), 'false');
    await act(async () => resizeTo(344));
    await setFolded(true);
    await act(async () => resizeTo(829));
    await setFolded(false);
    assert.equal(harness.panels.sidebarOpen, false);
    closePage();
    assert.equal(savedSidebar(), 'false');
  } finally {
    await harness.unmount();
  }
});

test('a phone keeps the drawer at every width: neither its toggles nor a sideways start are saved', async () => {
  for (const bootWidth of [412, 915]) {
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
    const harness = await mountAt(bootWidth, { fold: 'folded' });
    try {
      await act(async () => resizeTo(915));
      assert.equal(harness.panels.sidebarOpen, false, `booted at ${bootWidth}: closed`);
      for (const [timeStamp, open] of [
        [1000, true],
        [2000, false],
      ]) {
        await act(async () => harness.panels.toggleSidebar({ timeStamp }));
        assert.equal(harness.panels.sidebarOpen, open);
        closePage();
        assert.equal(savedSidebar(), 'true');
      }
    } finally {
      await harness.unmount();
    }
  }
});

test('an open drawer and the bottom panel replace each other on a sideways phone, and stand together beside a docked sidebar', async () => {
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'false');
  for (const [bootWidth, fold, together] of [
    [915, 'folded', false],
    [690, 'unfolded', true],
  ]) {
    const harness = await mountAt(bootWidth, { fold });
    try {
      if (harness.panels.bottomPanel.open) await act(async () => harness.panels.toggleBottomPanel());
      await act(async () => harness.panels.toggleBottomPanel());
      await act(async () => harness.panels.openSidebar());
      assert.equal(harness.panels.bottomPanel.open, together, `${bootWidth}: opening the sidebar`);
      if (!together) await act(async () => harness.panels.toggleBottomPanel());
      assert.equal(harness.panels.sidebarOpen, together, `${bootWidth}: opening the bottom panel`);
    } finally {
      await harness.unmount();
    }
  }
});

// An ordinary phone turned sideways (412x915 to 915x412) leaves the narrow band but stays a phone.
test('a phone turned sideways keeps its closed drawer', async () => {
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
  const harness = await mountAt(412, { fold: 'folded' });
  try {
    await act(async () => resizeTo(915));
    assert.equal(harness.panels.sidebarOpen, false);
  } finally {
    await harness.unmount();
  }
});

test('a narrow desktop or web boot keeps its folded sidebar when widened', async () => {
  window.localStorage.setItem(SIDEBAR_OPEN_KEY, 'true');
  const harness = await mountAt(600, {});
  try {
    await act(async () => resizeTo(1024));
    assert.equal(harness.panels.sidebarOpen, false);
  } finally {
    await harness.unmount();
  }
});
