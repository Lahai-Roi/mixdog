import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARD_SESSIONS_LIMIT,
  CARD_VERSIONS_LIMIT,
  NEWEST_CARDS_TABS_LIMIT,
  noteVisualizeCards,
  noteVisualizeTurnCards,
  rememberVisualizeTabTitles,
  resetVisualizeCardMemory,
  sameTarget,
  subscribeVisualizeCards,
  TAB_TITLES_PER_SESSION_LIMIT,
  visualizeCallTabTitle,
  visualizeCardMemoryStats,
  visualizeCardNewest,
  visualizeCardOwnVersion,
  visualizeCardSupersededInTurn,
  visualizeCardTab,
  visualizeTabForTargets,
} from './visualize-card-model.ts';

const openCall = (id, input, result, at) => ({
  id,
  kind: 'tool',
  name: 'visualize',
  args: { action: 'open', input },
  result,
  startedAt: at,
  completedAt: at + 1,
});

test('outside-root exact targets never match a relative lead tab of the same suffix', () => {
  const worktreeTarget = 'D:/worktrees/feat/docs/preview.html';
  assert.equal(sameTarget('docs/preview.html', worktreeTarget, false), true, 'default keeps remote relative matching');
  assert.equal(sameTarget('docs/preview.html', worktreeTarget, true), false, 'exact rejects relative suffix match');
  assert.equal(sameTarget('C:/Project/app/docs/preview.html', worktreeTarget, true), false);
  assert.equal(
    sameTarget('d:\\worktrees\\feat\\docs\\preview.html', worktreeTarget, true),
    true,
    'exact matches the same Windows path regardless of drive case or separators'
  );
  assert.equal(
    sameTarget('.//tmp/report.html', '/tmp/report.html', true),
    false,
    'a relative spelling is never an absolute file'
  );
  assert.equal(
    sameTarget('preview.html', worktreeTarget, true),
    false,
    'the host matches an outside file by its full path only'
  );
  globalThis.window = { mixdogRemoteServer: 'pc' };
  try {
    assert.equal(
      sameTarget('preview.html', worktreeTarget, true),
      true,
      'a remote client sees an outside file by its bare name'
    );
    assert.equal(sameTarget('docs/preview.html', worktreeTarget, true), false, 'never by a folder path of the session');
  } finally {
    delete globalThis.window;
  }

  const leadRelTab = { id: 'v1', label: 'preview.html', revision: 1, panes: [{ target: 'docs/preview.html' }] };
  const leadAbsTab = {
    id: 'v2',
    label: 'preview.html',
    revision: 1,
    panes: [{ target: 'C:/Project/app/docs/preview.html' }],
  };
  const worktreeTab = { id: 'v3', label: 'preview.html', revision: 1, panes: [{ target: worktreeTarget }] };

  const leadOnly = { sessionId: 's1', tabs: [leadRelTab, leadAbsTab], active: 'v1' };
  assert.equal(visualizeTabForTargets(leadOnly, [worktreeTarget], true), null);
  assert.equal(
    visualizeCardTab(leadOnly, {
      id: 'preview:cp:outside',
      pending: false,
      targets: [worktreeTarget],
      exactTargets: true,
      label: 'preview.html',
      tabId: 'v3',
      at: 1,
      preview: true,
    }),
    null,
    'a closed exact-target card never rebinds to a lead tab with the same relative path'
  );

  const withWorktree = { sessionId: 's1', tabs: [leadRelTab, worktreeTab], active: 'v1' };
  assert.equal(visualizeTabForTargets(withWorktree, [worktreeTarget], true)?.id, 'v3');
});

test('newestCards, cardVersions, and tabTitles are bounded by LRU caps', () => {
  resetVisualizeCardMemory();
  const makeCall = (id, tabId = 'v1', at = 1) => ({
    id,
    pending: false,
    targets: ['site/a.html'],
    label: '',
    tabId,
    at,
  });
  const other = (tabId = 'v1') => makeCall('other', tabId, 1);

  // Sessions: the least recently noted or read go first, whatever is still read stays.
  for (let i = 0; i < CARD_SESSIONS_LIMIT + 3; i += 1) {
    noteVisualizeCards(`nc-${i}`, [makeCall(`c-${i}`, 'v1', 10)]);
    visualizeCardNewest('nc-1', other());
  }
  assert.equal(visualizeCardNewest('nc-0', other()), true, 'forgotten: an unknown card reads as the newest');
  assert.equal(visualizeCardNewest('nc-1', other()), false, 'read all along, still known');
  assert.equal(visualizeCardNewest(`nc-${CARD_SESSIONS_LIMIT + 2}`, other()), false);

  // Tabs of one session.
  const tabs = Array.from({ length: NEWEST_CARDS_TABS_LIMIT + 2 }, (_, i) => makeCall(`t-${i}`, `v${i}`, 10));
  noteVisualizeCards('tabs', tabs);
  assert.equal(visualizeCardNewest('tabs', other('v1')), true);
  assert.equal(visualizeCardNewest('tabs', other('v2')), false);

  // Versions, over all sessions.
  for (let i = 0; i < CARD_VERSIONS_LIMIT + 5; i += 1) {
    const call = makeCall(`cv-${i}`, 'v1', 10);
    noteVisualizeCards('cv-sess', [call]);
    visualizeCardOwnVersion('cv-sess', call, i + 1, true);
  }
  assert.equal(visualizeCardOwnVersion('cv-sess', makeCall('cv-0', 'v1', 10), 999, false), 0);
  const last = CARD_VERSIONS_LIMIT + 4;
  assert.equal(visualizeCardOwnVersion('cv-sess', makeCall(`cv-${last}`, 'v1', 10), 999, false), last + 1);

  // Titles: sessions, and tabs of one session.
  const titled = (tab, label) =>
    openCall(`o-${tab}`, { targets: ['a.html'], label }, `Showing a.html as tab ${tab}.`, 1);
  const titleOf = (session, tab) =>
    visualizeCallTabTitle(session, {
      id: 'q',
      kind: 'tool',
      name: 'visualize',
      args: { action: 'check', input: { tab } },
      result: 'ok',
    });
  for (let i = 0; i < CARD_SESSIONS_LIMIT + 3; i += 1) {
    rememberVisualizeTabTitles(`tt-${i}`, [titled('v1', `Label ${i}`)]);
  }
  assert.equal(titleOf('tt-0', 'v1'), '');
  assert.equal(titleOf(`tt-${CARD_SESSIONS_LIMIT + 2}`, 'v1'), `Label ${CARD_SESSIONS_LIMIT + 2}`);
  rememberVisualizeTabTitles(
    'titles',
    Array.from({ length: TAB_TITLES_PER_SESSION_LIMIT + 1 }, (_, i) => titled(`v${i}`, `Page ${i}`))
  );
  assert.equal(titleOf('titles', 'v0'), '');
  assert.equal(titleOf('titles', 'v1'), 'Page 1');
  resetVisualizeCardMemory();
});

test('a card on screen keeps its records however many others come', (t) => {
  resetVisualizeCardMemory();
  t.after(resetVisualizeCardMemory);
  const card = (id, tabId, at) => ({ id, pending: false, targets: ['site/a.html'], label: '', tabId, at });
  const earlier = card('earlier', 'v0', 1);
  const later = card('later', 'v0', 2);
  noteVisualizeCards('s', [earlier]);
  visualizeCardOwnVersion('s', earlier, 1, true);
  noteVisualizeCards('s', [later]);
  noteVisualizeTurnCards('s', 'turn', [later]);
  // What a drawn card reads each time the cards are told of a change.
  const stop = subscribeVisualizeCards(() => {
    visualizeCardNewest('s', earlier);
    visualizeCardSupersededInTurn('s', 'turn', earlier);
  });
  t.after(stop);
  const kept = (after) => {
    assert.equal(visualizeCardNewest('s', earlier), false, `${after}: still folded`);
    assert.equal(visualizeCardOwnVersion('s', earlier, 9, false), 1, `${after}: still version 1`);
    assert.equal(visualizeCardSupersededInTurn('s', 'turn', earlier), true, `${after}: still the later open's`);
  };

  for (let i = 1; i <= NEWEST_CARDS_TABS_LIMIT + 5; i += 1) noteVisualizeCards('s', [card(`t${i}`, `v${i}`, 10)]);
  kept('many tabs');
  for (let i = 0; i < CARD_VERSIONS_LIMIT + 5; i += 1) {
    noteVisualizeTurnCards('s', `turn-${i}`, [card(`n${i}`, 'v9', 20 + i)]);
  }
  kept('many turns');
  // Known cards drawn again and again change no record of theirs, yet each records its version.
  const known = Array.from({ length: 3 }, (_, part) =>
    Array.from({ length: 200 }, (_, i) => card(`k${i}`, `v${i}`, 10)).map((call) => [`known-${part}`, call])
  ).flat();
  for (const [session, call] of known) noteVisualizeCards(session, [call]);
  for (const [session, call] of known) {
    visualizeCardOwnVersion(session, call, 4, true);
    noteVisualizeCards(session, [call]);
  }
  kept('many versions');
  assert.equal(visualizeCardMemoryStats().versions, CARD_VERSIONS_LIMIT);
});
