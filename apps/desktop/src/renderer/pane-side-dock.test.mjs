import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';
import {
  PaneSideDock,
  normalizePaneSideDocks,
  paneDockActiveFile,
  paneDockActiveRoot,
  samePaneSideDocks,
  withPaneDockFileClosed,
  withPaneDockFileOpened,
} from './pane-side-dock.tsx';
import { sessionSideDockEntryForSession } from './session-side-surface-policy.ts';
import { sideFileKey } from './side-file-tabs.ts';
import { SideFileEditorPortals } from './side-file-editor-portals.tsx';
import { FileDownloadError } from '../shared/file-downloads.ts';
import { DownloadSessionContext } from './project-file-download.ts';
import { navigationKey } from './text-format.ts';

/** A dock as the app draws it: its file editors come from the app's one portal host. */
const withEditors = (dock) =>
  React.createElement(React.Fragment, null, dock, React.createElement(SideFileEditorPortals, { kept: () => false }));

const RIGHT = [['source-control'], ['browser'], ['terminal'], ['pull-requests']];
const diffA = { kind: 'diff', project: 'C:/p', rel: 'src/a.ts', source: 'unstaged' };
const diffB = { kind: 'diff', project: 'C:/p', rel: 'src/b.ts', source: 'staged' };
const keyOf = (diff) => `diff:${diff.project}:${diff.source}:${diff.hash || ''}:${diff.rel}`;
const closed = (view = 'source-control') => ({ open: false, view, surface: '', diff: null });

// Mounts a dock in jsdom with pointer capture stubbed, so the panel's resize
// handle runs its real preview/cancel/commit gesture.
function mountResizableDock({ stored = {}, cellWidth = 0, pointerType = 'mouse' } = {}) {
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><main id="root"></main></body></html>',
    expose: ['navigator', 'Element', 'HTMLElement', 'Node', 'MouseEvent', 'MutationObserver'],
  });
  dom.window.requestAnimationFrame = (callback) => {
    callback(16);
    return 1;
  };
  dom.window.cancelAnimationFrame = () => {};
  for (const [key, value] of Object.entries(stored)) dom.window.localStorage.setItem(key, String(value));
  const captured = new Set();
  const proto = dom.window.Element.prototype;
  proto.setPointerCapture = (id) => {
    captured.add(`${id}`);
  };
  proto.hasPointerCapture = (id) => captured.has(`${id}`);
  proto.releasePointerCapture = (id) => captured.delete(`${id}`);
  const host = document.getElementById('root');
  let width = cellWidth;
  Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => width });
  const pointer = (type, clientX) => {
    const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    return event;
  };
  const handle = () => document.querySelector('.workbench-side-panel-resize');
  const renderedWidth = () =>
    document.querySelector('.workbench-side-panel')?.style.getPropertyValue('--workbench-side-panel-width');
  return {
    dom,
    restore,
    root: createRoot(host),
    setCellWidth: (next) => {
      width = next;
    },
    renderedWidth,
    stored: (key) => dom.window.localStorage.getItem(key),
    down: (x) => act(async () => handle().dispatchEvent(pointer('pointerdown', x))),
    move: (x) => act(async () => handle().dispatchEvent(pointer('pointermove', x))),
    up: (x) => act(async () => handle().dispatchEvent(pointer('pointerup', x))),
    cancel: () => act(async () => dom.window.dispatchEvent(new dom.window.Event('blur'))),
    escape: () =>
      act(async () =>
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      ),
  };
}

test('the stored diff survives; legacy diff LISTS keep the pointed-at one', () => {
  const stored = {
    'pane-1': {
      open: true,
      view: 'source-control',
      surface: 'diff',
      diff: diffB,
    },
    // Legacy multi-diff store: the surface key picks its diff.
    'pane-2': {
      open: true,
      view: 'source-control',
      surface: keyOf(diffA),
      diffs: [diffA, { kind: 'diff', rel: 'no-project' }, diffB],
    },
    // A stale surface key degrades to the panel view but keeps the diff.
    'pane-3': {
      open: true,
      view: 'source-control',
      surface: 'diff:gone',
      diffs: [diffA],
    },
  };
  assert.deepEqual(normalizePaneSideDocks(stored, ['pane-1', 'pane-2', 'pane-3'], RIGHT, false), {
    'pane-1': { open: true, view: 'source-control', surface: 'diff', diff: diffB },
    'pane-2': { open: true, view: 'source-control', surface: 'diff', diff: diffA },
    'pane-3': { open: true, view: 'source-control', surface: '', diff: diffA },
  });
});

test('malformed stored values degrade to defaults instead of throwing', () => {
  assert.deepEqual(normalizePaneSideDocks('garbage', ['pane-1'], RIGHT, false), { 'pane-1': closed() });
  assert.deepEqual(normalizePaneSideDocks({ 'pane-1': 42 }, ['pane-1'], RIGHT, false), { 'pane-1': closed() });
});

const fileLink = { project: 'C:/p', rel: 'src/a.ts', line: 12 };

test('a transcript file link opens the file surface as a tab; the preview tab is replaced by the next', () => {
  let entry = closed();
  entry = withPaneDockFileOpened(entry, fileLink, 1, { now: 10 });
  assert.equal(entry.open, true);
  assert.equal(entry.surface, 'file');
  assert.deepEqual(entry.files, [{ ...fileLink, nonce: 1, openedAt: 10 }]);
  assert.equal(paneDockActiveRoot(entry), null);
  entry = withPaneDockFileOpened(entry, { project: 'C:/p', rel: 'src/b.ts' }, 2, { preview: true, now: 20 });
  entry = withPaneDockFileOpened(entry, { project: 'C:/p', rel: 'src/c.ts' }, 3, { preview: true, now: 30 });
  assert.deepEqual(
    entry.files.map((file) => [file.rel, Boolean(file.preview)]),
    [
      ['src/a.ts', false],
      ['src/c.ts', true],
    ]
  );
  assert.equal(paneDockActiveFile(entry).rel, 'src/c.ts');
  assert.equal(entry.surface, 'file');
  entry = withPaneDockFileClosed(entry);
  assert.equal(paneDockActiveFile(entry).rel, 'src/a.ts');
  entry = withPaneDockFileClosed(entry);
  assert.equal(entry.files, undefined);
  assert.equal(entry.activeFile, undefined);
  assert.equal(entry.surface, '');
  assert.equal(entry.open, true);
});

test('the side files persist, restore, and stay in front of a session surface', () => {
  const stored = JSON.parse(JSON.stringify({ 'pane-1': withPaneDockFileOpened(closed(), fileLink, 5, { now: 6 }) }));
  const restored = normalizePaneSideDocks(stored, ['pane-1'], RIGHT, false);
  assert.deepEqual(restored['pane-1'].files, [{ ...fileLink, nonce: 5, openedAt: 6 }]);
  assert.equal(restored['pane-1'].surface, 'file');
  assert.equal(restored['pane-1'].open, true);
  assert.ok(samePaneSideDocks(restored, restored));
  assert.ok(!samePaneSideDocks(restored, { 'pane-1': { ...restored['pane-1'], files: undefined } }));
  // A file-scoped access token never survives a restart.
  const tokened = {
    'pane-1': { ...stored['pane-1'], files: [{ ...stored['pane-1'].files[0], accessToken: 't' }] },
  };
  assert.equal(normalizePaneSideDocks(tokened, ['pane-1'], RIGHT, false)['pane-1'].surface, '');
  // The session's browser surface does not hide a freshly opened file.
  const shown = sessionSideDockEntryForSession({ ...restored['pane-1'], owner: 'sess' }, 'sess', 'browser');
  assert.equal(shown.surface, 'file');
  // The session the file opened beside survives a restart, and counts as a change.
  const owned = { 'pane-1': { ...stored['pane-1'], owner: 'sess' } };
  assert.equal(normalizePaneSideDocks(owned, ['pane-1'], RIGHT, false)['pane-1'].owner, 'sess');
  assert.ok(!samePaneSideDocks(restored, normalizePaneSideDocks(owned, ['pane-1'], RIGHT, false)));
});

test("a session terminal's X closes the dock of its session even when that pane is not focused", async () => {
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><main id="root"></main></body></html>',
    expose: ['navigator', 'Element', 'HTMLElement', 'Node', 'CustomEvent'],
  });
  dom.window.requestAnimationFrame = (callback) => {
    callback(16);
    return 1;
  };
  dom.window.cancelAnimationFrame = () => {};
  const { requestPaneDockClose } = await import('./pane-dock-chrome.tsx');
  const Icon = () => React.createElement('span');
  const closes = [];
  const root = createRoot(document.getElementById('root'));
  try {
    await act(async () =>
      root.render(
        React.createElement(PaneSideDock, {
          leafId: 'pane-1',
          sessionId: 's1',
          groups: [['terminal']],
          descriptors: new Map([['terminal', { id: 'terminal', label: 'Terminal', icon: Icon }]]),
          focused: false,
          onSelect() {},
          onClose: () => closes.push('pane-1'),
          onCloseDiff() {},
          onFocusPane() {},
          openFileTab() {},
          renderTerminalSurface: () => null,
          renderView: () => null,
          entry: { open: true, view: 'source-control', surface: 'terminal', diff: null },
        })
      )
    );
    await act(async () => requestPaneDockClose('terminal', 's2'));
    assert.deepEqual(closes, [], "another session's X leaves this dock open");
    await act(async () => requestPaneDockClose('terminal'));
    assert.deepEqual(closes, [], 'without a session only the focused dock takes the X');
    await act(async () => requestPaneDockClose('terminal', 's1'));
    assert.deepEqual(closes, ['pane-1'], 'its own session closes it without focusing the pane first');
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});

test("the X of a child's terminal shown in its owner's dock closes that dock", async () => {
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><main id="root"></main></body></html>',
    expose: ['navigator', 'Element', 'HTMLElement', 'Node', 'CustomEvent'],
  });
  dom.window.requestAnimationFrame = (callback) => {
    callback(16);
    return 1;
  };
  dom.window.cancelAnimationFrame = () => {};
  const { requestPaneDockClose } = await import('./pane-dock-chrome.tsx');
  const Icon = () => React.createElement('span');
  const closes = [];
  const root = createRoot(document.getElementById('root'));
  try {
    await act(async () =>
      root.render(
        React.createElement(PaneSideDock, {
          leafId: 'pane-1',
          sessionId: 'owner',
          // An agent's `terminal` run opened the child's terminal in this dock.
          terminalSessionId: 'child',
          groups: [['terminal']],
          descriptors: new Map([['terminal', { id: 'terminal', label: 'Terminal', icon: Icon }]]),
          focused: false,
          onSelect() {},
          onClose: () => closes.push('pane-1'),
          onCloseDiff() {},
          onFocusPane() {},
          openFileTab() {},
          renderTerminalSurface: () => null,
          renderView: () => null,
          entry: { open: true, view: 'source-control', surface: 'terminal', diff: null },
        })
      )
    );
    await act(async () => requestPaneDockClose('terminal', 'other'));
    assert.deepEqual(closes, [], 'an unrelated session leaves the dock open');
    await act(async () => requestPaneDockClose('terminal', 'child'));
    assert.deepEqual(closes, ['pane-1'], "the shown child terminal's X closes its owner's dock");
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});

// Module-level so its identity is stable; holds an unsaved buffer in state.
function DirtyFileStub({ rel, active, side }) {
  const [edits, setEdits] = React.useState(0);
  React.useEffect(() => {
    side.onChrome({
      editable: true,
      dirty: edits > 0,
      saving: false,
      save() {},
      reveal() {},
      cursor: { short: 'Ln 1, Col 1', label: 'Ln 1, Col 1', onGoto() {} },
    });
  }, [side.onChrome, edits]);
  return React.createElement(
    'div',
    { 'data-testid': `editor-${rel}`, 'data-active': active ? 'true' : 'false', 'data-edits': String(edits) },
    React.createElement('button', {
      type: 'button',
      'data-testid': `edit-${rel}`,
      onClick: () => setEdits((n) => n + 1),
    }),
    React.createElement('button', { type: 'button', 'data-testid': `problems-${rel}`, onClick: side.onShowProblems })
  );
}

async function mountFileSurface() {
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><main id="root"></main></body></html>',
    expose: ['navigator', 'Element', 'HTMLElement', 'Node', 'MouseEvent'],
  });
  dom.window.requestAnimationFrame = (callback) => {
    callback(16);
    return 1;
  };
  dom.window.cancelAnimationFrame = () => {};
  const Icon = () => React.createElement('span');
  let entry = withPaneDockFileOpened(closed(), fileLink, 1, { now: 1 });
  entry = withPaneDockFileOpened(entry, { project: 'C:/p', rel: 'src/b.ts' }, 2, { now: 2 });
  const props = (next) => ({
    leafId: 'pane-1',
    groups: [['source-control']],
    descriptors: new Map([['source-control', { id: 'source-control', label: 'Source Control', icon: Icon }]]),
    focused: true,
    onSelect() {},
    onClose() {},
    onCloseDiff() {},
    onFocusPane() {},
    openFileTab() {},
    renderFileSurface: (file, active, side) => React.createElement(DirtyFileStub, { rel: file.rel, active, side }),
    renderFileProblems: (file) => React.createElement('div', { 'data-testid': 'side-problems' }, file.rel),
    renderView: () => null,
    entry: next,
  });
  const root = createRoot(document.getElementById('root'));
  const render = (next) => act(async () => root.render(withEditors(React.createElement(PaneSideDock, props(next)))));
  await render(entry);
  return {
    entry,
    render,
    editor: (rel) => document.querySelector(`[data-testid="editor-${rel}"]`),
    async unmount() {
      await act(async () => root.unmount());
      restore();
    },
  };
}

test('file surface: switching tabs or folding the dock hides a dirty editor without unmounting it', async () => {
  const view = await mountFileSurface();
  try {
    await act(async () => document.querySelector('[data-testid="edit-src/b.ts"]').click());
    const dirty = view.editor('src/b.ts');
    await view.render({ ...view.entry, activeFile: sideFileKey(fileLink) });
    assert.equal(view.editor('src/b.ts'), dirty, 'same mounted editor');
    assert.equal(dirty.dataset.edits, '1', 'unsaved buffer survives');
    assert.equal(dirty.closest('.pane-side-file-tab').hidden, true);
    assert.equal(view.editor('src/a.ts').dataset.active, 'true');
    await view.render({ ...view.entry, surface: '' });
    const hiddenCard = document.querySelector('.workbench-side-surface-slot');
    assert.equal(hiddenCard.dataset.surfaceActive, 'false');
    assert.equal(hiddenCard.getAttribute('aria-hidden'), 'true');
    assert.equal(view.editor('src/b.ts'), dirty);
    assert.equal(dirty.dataset.edits, '1');
    assert.equal(view.editor('src/b.ts').dataset.active, 'false');
  } finally {
    await view.unmount();
  }
});

// ── Phone header (behavioural) ──
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

function mountPhoneDock() {
  const { dom, restore } = installTestDom(null, {
    html: '<!doctype html><html><body><main id="root"></main></body></html>',
    globals: { navigator: { userAgent: PHONE_UA, platform: 'iPhone', maxTouchPoints: 5 } },
    expose: ['Element', 'HTMLElement', 'Node', 'MutationObserver'],
  });
  dom.window.requestAnimationFrame = (callback) => {
    callback(16);
    return 1;
  };
  dom.window.cancelAnimationFrame = () => {};
  return { dom, restore, root: createRoot(document.getElementById('root')) };
}

const phoneDescriptors = () => {
  const Icon = () => React.createElement('span');
  return new Map(
    ['source-control', 'browser', 'terminal', 'pull-requests'].map((id) => [
      id,
      { id, label: id[0].toUpperCase() + id.slice(1), icon: Icon },
    ])
  );
};

function phoneDockProps(leafId, extra) {
  return {
    leafId,
    groups: [['source-control'], ['browser'], ['terminal'], ['pull-requests']],
    descriptors: phoneDescriptors(),
    onSelect() {},
    onClose() {},
    onCloseDiff() {},
    onMoveGroup() {},
    onMoveView() {},
    onFocusPane() {},
    openFileTab() {},
    renderView: () => null,
    entry: { ...closed(), open: true },
    ...extra,
  };
}

const headerOf = (leafId) => document.querySelector(`[data-pane-id="${leafId}"] .dock-header-row`);

test('a paired device downloads a Git diff’s file as the pane’s conversation', async () => {
  const { dom, root, restore } = mountPhoneDock();
  const requests = [];
  dom.window.mixdogRemoteServer = 'https://relay.test';
  dom.window.mixdogDesktop = {
    fileDownloads: {
      available: () => true,
      authorize: async (request) => {
        requests.push(request);
        throw new FileDownloadError('not-linked', 'No reply links that file.');
      },
      begin: async () => assert.fail('never begins'),
      readRange: async () => assert.fail('never reads'),
      finish: async () => assert.fail('never finishes'),
      abort: async () => true,
    },
  };
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DownloadSessionContext.Provider,
          { value: 'sess-1' },
          React.createElement(PaneSideDock, {
            ...phoneDockProps('A', { focused: true, sessionBound: true }),
            entry: { ...closed(), open: true, surface: 'diff', diff: diffA },
          })
        )
      )
    );
    const external = headerOf('A').querySelector('.dock-header-external');
    assert.equal(external.getAttribute('aria-label'), 'Download / Share');
    await act(async () => external.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(
      requests.map((request) => request.source),
      [{ kind: 'project', sessionId: 'sess-1', projectPath: 'C:/p', relPath: 'src/a.ts' }]
    );
  } finally {
    await act(async () => root.unmount());
    delete dom.window.mixdogRemoteServer;
    restore();
  }
});

/** A pane as the app draws it: its tab strip's trailing buttons and its dock with the session panel; with
 *  `composer`, its conversation's composer, whose island stays drawn beside the panel. */
async function stripAndPanel(selection, { entry = closed(), closePaneRightRegion = () => {}, composer = false } = {}) {
  const { renderPaneSideDockView, renderPaneDockStripTrailing } = await import('./app-shell-side-dock.tsx');
  const { ComposerDock } = await import('./ComposerDock.tsx');
  const Icon = () => React.createElement('span');
  const leaf = { id: 'pane-strip', activeKey: navigationKey(selection), tabs: [selection] };
  function Conversation() {
    return React.createElement(
      ComposerDock,
      {
        sessionId: selection.id ?? '',
        goalSubmissionId: '',
        goalIsland: React.createElement('span', { className: 'probe-goal' }, 'goal'),
        showProjectSelector: false,
        reviewItems: [],
        reviewActive: false,
        reviewBusy: false,
        reviewSessionId: selection.id ?? '',
        reviewCwd: 'C:/work/app',
      },
      React.createElement('form', { className: 'composer' })
    );
  }
  const context = {
    paneWorkspace: { focusLeaf() {} },
    paneSideDocks: { entryFor: () => entry },
    sessionSurfaces: {
      sessionSideSurfaces: new Map(),
      sessionDiffs: new Map(),
      sessionPanelViews: new Map(),
      sessionSurfaceSources: new Map(),
      panelViewFronts: new Set(),
      // An open dock mounts the session's browser and terminal slots; their bodies are not drawn here.
      terminalSurfaces: { prewarm() {}, registerSlot() {}, unregisterSlot() {}, refresh() {} },
      browserSurfaces: { registerSlot() {}, unregisterSlot() {}, refresh() {} },
    },
    workbenchSideLayout: { layout: { left: [], right: [['source-control']] } },
    sideViewDescriptors: new Map([['source-control', { id: 'source-control', label: 'Source Control', icon: Icon }]]),
    paneProjectPathFor: () => '',
    renderRightView: () => null,
    selectWorkbenchSideView() {},
    closePaneRightRegion,
    focusLeaf() {},
  };
  return React.createElement(
    React.Fragment,
    null,
    React.createElement('div', { className: 'workspace-tabs-trailing' }, renderPaneDockStripTrailing(leaf, context)),
    composer && React.createElement(Conversation),
    renderPaneSideDockView(leaf, true, context)
  );
}

test('a dock at the side covering the session panel: the toggle reads Open, and pressing it folds the dock and shows the panel; the island stays throughout', async () => {
  const { setSessionPanelShown, getSessionPanelShown } = await import('./side-panel-preferences.ts');
  const selection = { kind: 'session', id: 's-cover' };
  const toggle = () => document.querySelector('.workspace-tabs-trailing [data-view="session-panel"]');
  const panel = () => Boolean(document.querySelector('.session-rail:not([hidden])'));
  const island = () => Boolean(document.querySelector('.probe-goal'));
  const seen = () => ({
    label: toggle().getAttribute('aria-label'),
    pressed: toggle().getAttribute('aria-pressed'),
    panel: panel(),
    island: island(),
  });
  const SHOWN = { label: 'Close side panel', pressed: 'true', panel: true, island: true };
  const COVERED = { label: 'Open side panel', pressed: 'false', panel: false, island: true };
  for (const stored of [true, false]) {
    const dock = mountResizableDock({ cellWidth: 1400 });
    // The composer island's layout reads the window's media queries.
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    setSessionPanelShown(stored);
    // Source Control open at the pane's side.
    let entry = { ...closed(), open: true };
    let folds = 0;
    const render = () =>
      act(async () =>
        dock.root.render(
          await stripAndPanel(selection, {
            entry,
            composer: true,
            closePaneRightRegion: () => {
              folds++;
              entry = closed();
            },
          })
        )
      );
    try {
      await render();
      assert.deepEqual(seen(), COVERED, `stored ${stored}: covered`);
      await act(async () => toggle().click());
      await render();
      assert.equal(folds, 1, 'the covering dock folds');
      assert.equal(getSessionPanelShown(), true);
      assert.deepEqual(seen(), SHOWN, `stored ${stored}: shown`);
      await act(async () => toggle().click());
      await render();
      assert.equal(getSessionPanelShown(), false);
      assert.deepEqual(seen(), COVERED, 'off: no panel, and the composer draws the island');
      assert.equal(folds, 1, 'hiding folds nothing');
    } finally {
      setSessionPanelShown(true);
      await act(async () => dock.root.unmount());
      dock.restore();
    }
  }
});
