// The visualize panel's and the feedback queue's stand-ins, which the page starts with: what reached them before the stores loaded
// is there once they have.
import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { onBrowserPageRevealRequested } from './browser-page-request.ts';
import { SurfaceActiveContext } from './surface-activity.ts';
import { saveReplyStyle } from './reply-style-store.ts';
import { refuseImports } from './test-support/lazy-import.mjs';
import { installTestDom } from './test-support/test-dom.mjs';
import { waitFor } from './test-support/wait-for.mjs';
import { useVisualizeFeedback, visualizeFeedbackFor } from './visualize-feedback-bridge.ts';
import {
  onVisualizeRevealRequested,
  releaseVisualizeSession,
  suppressVisualizeReveal,
  useVisualizeState,
  VISUALIZE_PANEL_MEMORY_KEY,
} from './visualize-store-bridge.ts';

const h = React.createElement;
const state = (sessionId, id = 'v1') => ({
  sessionId,
  active: id,
  tabs: [{ id, label: 'Page', revision: 0, panes: [] }],
});

test('a turn shown before the model of its visualize calls has loaded is read again once it has', async (t) => {
  const model = refuseImports(t, 'visualize-card-model.ts');
  const { window, document, root } = installTestDom(t, { expose: ['HTMLElement', 'Node'], rootId: 'root' });
  const project = 'C:/Project/app';
  const file = (path) => ({ path, status: 'A', additions: 1, deletions: 0, state: 'applied', revertable: true });
  const files = [file('site/opened.html'), file('src/app.ts'), file('src/other.ts')];
  window.mixdogDesktop = {
    invokeCapability: async () => ({
      value: {
        status: 'ready',
        checkpointId: 'cp',
        revision: 1,
        root: project,
        files,
        canUndo: true,
        canReapply: false,
      },
    }),
  };
  const [{ PreviewedTurnChangesCard, TurnChangesContext }, { useTranscriptRows }, { visualizeCardCalls }] =
    await Promise.all([
      import('./TurnChangesCard.tsx'),
      import('./use-conversation-rows.ts'),
      import('./visualize-card-bridge.ts'),
    ]);
  const open = {
    id: 'o1',
    kind: 'tool',
    name: 'visualize',
    args: { action: 'open', input: { targets: [`${project}/site/opened.html`] } },
    result: `Showing ${project}/site/opened.html (html) in the side panel as tab v1.`,
    status: 'done',
    startedAt: 5,
    completedAt: 6,
  };
  const items = [
    { id: 'u1', kind: 'user', text: 'Make it' },
    open,
    { id: 'a1', kind: 'assistant', text: 'See [page](site/opened.html).' },
    { id: 'd1', kind: 'turndone', status: 'complete', finalAssistantId: 'a1' },
  ];
  // A report woke the second turn, which shows a page and says nothing; the third leaves it among the rows folded before.
  const wokenItems = [
    { id: 'u1', kind: 'user', text: 'Hand it over' },
    { id: 'a1', kind: 'assistant', text: 'Handed over.' },
    { id: 'd1', kind: 'turndone', status: 'completed', finalAssistantId: 'a1' },
    {
      id: 'r1',
      kind: 'tool',
      name: 'agent',
      args: { type: 'result', status: 'completed', task_id: 'r1', surface: 'agent' },
      result: 'done',
      completedCount: 1,
      startedAt: 3,
      completedAt: 4,
    },
    open,
    { id: 'a2', kind: 'assistant', text: '.' },
    { id: 'd2', kind: 'turndone', status: 'completed', finalAssistantId: 'a2' },
    { id: 'u3', kind: 'user', text: 'Thanks' },
    { id: 'a3', kind: 'assistant', text: 'Any time.' },
    { id: 'd3', kind: 'turndone', status: 'completed', finalAssistantId: 'a3' },
  ];
  // Each turn as one line of work over its answer: the style in which a turn that says nothing leaves no row.
  window.mixdogDesktop.writeReplyStyle = async (style) => style;
  await act(() => saveReplyStyle('concise'));
  let wokenRows;
  let reads = 0;
  const rowsOf = (identity, items) =>
    useTranscriptRows({
      identity,
      sessionKey: identity,
      settledItems: items,
      settledRowItems: items,
      failedTurnKeys: [],
      precomputedTurnKeys: null,
      pendingItems: [],
      steerItems: [],
      liveItem: null,
      busy: false,
      commandBusy: false,
      commandActivityVisible: false,
      optimisticActivityStartedAt: 0,
      footerFollowsCards: true,
    }).transcriptRows;
  function Rows() {
    reads += 1;
    rowsOf('s1', items);
    return null;
  }
  function WokenRows() {
    wokenRows = rowsOf('s2', wokenItems);
    return null;
  }
  const wokenReply = () => wokenRows.find((row) => row._tag === 'AssistantPart' && row.item.id === 'a2');
  const surface = { sessionId: 's1', busy: false, turnRunning: false, onOpenSessionDiff() {}, onOpenFile() {} };
  await act(async () =>
    root.render(
      h(
        TurnChangesContext.Provider,
        { value: surface },
        h(PreviewedTurnChangesCard, {
          turnChanges: { checkpointId: 'cp', boundary: 'd1', trailing: false },
          previewContext: { sessionId: 's1', toolItems: [open], replyText: items[2].text },
        }),
        h(Rows),
        h(WokenRows)
      )
    )
  );
  await act(async () => {
    await waitFor(() => document.body.textContent.includes('app.ts') && model.refused() > 0);
  });
  assert.ok(!document.body.textContent.includes('opened.html'), 'a linked page nobody is known to have opened');
  assert.equal(wokenReply(), undefined, 'a turn that says nothing, and is not known to have opened a page');
  const before = reads;
  model.allow();
  await act(async () => {
    visualizeCardCalls([open]);
    await waitFor(() => visualizeCardCalls([open]).length > 0);
  });
  assert.ok(document.body.textContent.includes('opened.html'), 'its open has a card of its own to leave it out');
  assert.ok(reads > before, 'the rows look for the cards of the turn again');
  assert.equal(wokenReply()?.completion?.id, 'd2', 'the end of the woken turn is there for its card');
});

test('feedback queued before a reload is back in the composer without the panel opening', async (t) => {
  const queued = {
    pins: [],
    choices: [{ tabId: 'v1', tabLabel: 'Page', pane: 0, paneLabel: 'index.html', group: 'color', value: 'blue' }],
    tweaks: [],
  };
  const { window, root } = installTestDom(t, { expose: ['sessionStorage', 'localStorage'], rootId: 'root' });
  window.sessionStorage.setItem('mixdog:visualize-feedback:v1', JSON.stringify([['s1', queued]]));
  const page = new Proxy(window, {
    get(target, key) {
      if (key === 'location') return { pathname: '/', protocol: 'file:', origin: 'null' };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  globalThis.window = page;
  let shown;
  function Composer() {
    shown = useVisualizeFeedback('s1');
    return null;
  }
  assert.equal(visualizeFeedbackFor('s1').choices.length, 0, 'its store is not loaded yet');
  await act(async () => root.render(h(Composer)));
  await act(async () => {
    await waitFor(() => visualizeFeedbackFor('s1').choices.length === 1);
  });
  assert.equal(shown.choices[0].value, 'blue');
});

test('the first change of the desktop reaches the panel, whose store failed to load once', async (t) => {
  const store = refuseImports(t, 'visualize-store.ts');
  const { window, root } = installTestDom(t, { expose: ['localStorage'], rootId: 'root' });
  let push;
  let states = [];
  let reads = 0;
  window.mixdogDesktop = {
    onVisualizeChanged: (listener) => {
      push = listener;
      return () => undefined;
    },
    visualizeState: async () => {
      reads += 1;
      return states;
    },
  };
  // A session closed and one deleted while the store is away.
  window.localStorage.setItem(VISUALIZE_PANEL_MEMORY_KEY, JSON.stringify({ open: ['gone', 'kept'], closed: [] }));
  releaseVisualizeSession('gone');
  suppressVisualizeReveal('kept');
  assert.deepEqual(JSON.parse(window.localStorage.getItem(VISUALIZE_PANEL_MEMORY_KEY)), { open: [], closed: ['kept'] });

  const revealed = [];
  const pages = [];
  const stopReveal = onVisualizeRevealRequested((sessionId) => revealed.push(sessionId));
  const stopPages = onBrowserPageRevealRequested((request) => pages.push(request));
  t.after(() => {
    stopReveal();
    stopPages();
  });
  let shown;
  function Outputs() {
    shown = useVisualizeState('s2');
    return null;
  }
  await act(async () => root.render(h(SurfaceActiveContext.Provider, { value: true }, h(Outputs))));
  assert.equal(reads, 1);
  assert.equal(store.refused(), 0, 'nothing to show loads nothing');

  push({ sessionId: 's1', openUrl: 'http://localhost:3000/' });
  push({ sessionId: 's1', state: state('s1'), reveal: true, tab: 'v1' });
  await waitFor(() => store.refused() > 0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([revealed, pages], [[], []]);

  store.allow();
  states = [state('s1'), state('s2', 'v2')];
  await act(async () => {
    window.dispatchEvent(new window.Event('mixdog:remote-state-gap'));
    await waitFor(() => revealed.length > 0 && shown.tabs.length > 0);
  });
  assert.equal(revealed[0], 's1');
  assert.deepEqual(
    pages.map((page) => [page.sessionId, page.url]),
    [['s1', 'http://localhost:3000/']]
  );
  assert.equal(shown.active, 'v2', 'the read after the gap is on screen too');
  // The section subscribed before the store came: it follows the store from then on.
  await act(async () => push({ sessionId: 's2', state: state('s2', 'v3') }));
  assert.equal(shown.tabs[0].id, 'v3');
});
