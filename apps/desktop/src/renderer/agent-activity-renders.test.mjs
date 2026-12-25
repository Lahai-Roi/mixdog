import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';

test('S6: unaffected AgentActivityGroup, AgentLeadRowItem, AgentKindFold, and AgentContactRow skip re-renders when another session changes', async (t) => {
  const now = Date.now();
  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'localStorage'],
  });
  window.mixdogDesktop = {
    sections: {
      snapshot: async () => ({ status: 'ready', entries: [] }),
      subscribe: () => () => {},
    },
  };

  const { AgentActivityGroup } = await import('./agent-activity-groups.tsx');
  const { AgentContactRow } = await import('./AgentActivityPane.tsx');
  const { AgentLeadRows } = await import('./agent-lead-rows.tsx');
  const { AgentGroupList } = await import('./island-agent-list.tsx');
  const { islandAgentRows } = await import('./agent-activity-model.ts');
  const { agentChatTimeLabel } = await import('./agent-chat-summary.ts');
  const { defaultAgentAvatar } = await import('../shared/core-src/runtime/shared/agent-avatar.mjs');

  const host = document.getElementById('root');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  const noop = () => {};
  // leadRowA.settledAt is read uncached on every AgentActivityGroup render by clearableAgentTreeRows
  // (agent-dismiss.ts:46), and never read by sameAgentActivityGroupProps.
  let groupASettledAtReads = 0;
  const leadRowA = {
    sessionId: 'lead-a',
    ownerSessionId: 'lead-a',
    agent: 'lead',
    status: 'running',
    stage: 'running',
    createdAt: now - 1000,
    startedAt: now - 1000,
  };
  Object.defineProperty(leadRowA, 'settledAt', {
    enumerable: false,
    get() {
      groupASettledAtReads += 1;
      return 0;
    },
  });
  const subRowA = {
    sessionId: 'sub-a1',
    ownerSessionId: 'lead-a',
    parentSessionId: 'lead-a',
    tag: 'worker-a',
    agent: 'worker',
    title: 'Alpha worker',
    status: 'running',
    stage: 'running',
    createdAt: now - 900,
    startedAt: now - 900,
  };

  // avatar.kind is read by AgentAvatar inside AgentContactRow's render body, never by
  // sameAvatar when the avatar object reference is shared across renders.
  let contactAvatarKindReads = 0;
  const baseAvatar = defaultAgentAvatar('alpha');
  const sharedAvatar = {
    ...baseAvatar,
    get kind() {
      contactAvatarKindReads += 1;
      return baseAvatar.kind;
    },
  };

  let reviewerRouteReads = 0;
  const revRow = {
    sessionId: 'rev-1',
    ownerSessionId: 'sess-x',
    parentSessionId: 'sess-x',
    tag: 'reviewer-1',
    agent: 'reviewer',
    get model() {
      reviewerRouteReads += 1;
      return 'gpt-5';
    },
    status: 'running',
    stage: 'running',
    createdAt: 100,
    startedAt: 100,
  };

  const expanded0 = new Set(['lead-a', 'lead-b']);
  const expanded1 = new Set(['lead-a']);
  const unread0 = new Set(['lead-b']);
  const unread1 = new Set();

  let collapsedNextTitleReads = 0;
  const contactTimeLabel = agentChatTimeLabel(now - 500, now);

  const renderHarness = async (step) => {
    const freshGroupA = {
      ownerId: 'lead-a',
      session: { id: 'lead-a', title: 'Lead Alpha', provider: 'openai' },
      agents: [leadRowA, subRowA],
      nodes: [
        {
          agent: leadRowA,
          sessionId: 'lead-a',
          parentSessionId: '',
          depth: 0,
          posInSet: 1,
          setSize: 1,
          children: [
            {
              agent: subRowA,
              sessionId: 'sub-a1',
              parentSessionId: 'lead-a',
              depth: 1,
              posInSet: 1,
              setSize: 1,
              children: [],
            },
          ],
        },
      ],
    };
    const freshContact = {
      agentId: 'alpha',
      name: 'Alpha Bot',
      mixy: false,
      session: { id: 'agent-home-alpha', title: 'Alpha Bot' },
      preview: 'Ready',
      at: now - 500,
      unread: false,
      approvals: 0,
      asking: false,
      disabled: false,
      avatar: sharedAvatar,
      indicator: null,
    };
    // Fresh clone each render with non-enumerable getter (avoids React dev prop diffing):
    // sameLeadRow reads next.row.title once (5 total), while an unmemoized render body reads it 3x/step (15+).
    const collapsedLeadA = {
      sessionId: 'lead-a',
      provider: 'openai',
      preview: 'Alpha preview',
      at: now - 1000,
      kind: 'running',
      pinned: false,
      hasSubAgents: true,
      expiresAt: Number.POSITIVE_INFINITY,
    };
    Object.defineProperty(collapsedLeadA, 'title', {
      enumerable: false,
      get() {
        if (step > 0) collapsedNextTitleReads += 1;
        return 'Lead Alpha';
      },
    });
    const leadRows = [
      collapsedLeadA,
      {
        sessionId: 'lead-b',
        title: `Lead Beta ${step}`,
        provider: 'openai',
        preview: `Beta preview ${step}`,
        at: now - 500 + step,
        kind: 'running',
        pinned: false,
        hasSubAgents: false,
        expiresAt: Number.POSITIVE_INFINITY,
      },
    ];
    const workerRow = {
      sessionId: 'wrk-1',
      ownerSessionId: 'sess-x',
      parentSessionId: 'sess-x',
      tag: 'worker-1',
      agent: 'worker',
      title: `Work ${step}`,
      status: 'running',
      stage: 'running',
      createdAt: 200,
      startedAt: 200,
    };
    const islandRows = islandAgentRows([revRow, workerRow], 'sess-x', true);
    const routeReadsBeforeRender = reviewerRouteReads;
    const usage = { agentRowTokens: new Map(), agentRowFloors: new Set() };
    await act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(AgentActivityGroup, {
            group: freshGroupA,
            expandedSessionIds: step % 2 === 0 ? expanded0 : expanded1,
            unreadSessionIds: step % 2 === 0 ? unread0 : unread1,
            setSessionExpanded: noop,
            hideGroup: noop,
            onOpenMenu: noop,
            onOpenLeadSession: noop,
            onOpenSession: noop,
          }),
          React.createElement(
            'ul',
            null,
            React.createElement(AgentContactRow, {
              contact: freshContact,
              timeLabel: contactTimeLabel,
              selected: false,
              reorderProps: { draggable: true },
              orderToken: 'mixy\0alpha',
              onReorderKey: noop,
              onOpen: noop,
              onOpenMenu: noop,
              onProfile: noop,
            })
          ),
          React.createElement(AgentLeadRows, {
            rows: leadRows,
            asking: step % 2 === 0 ? new Set(['lead-b']) : new Set(),
            onOpen: noop,
            onOpenMenu: noop,
            expandedIds: new Set(),
            onToggleExpanded: noop,
          }),
          React.createElement(AgentGroupList, {
            sessionId: 'sess-x',
            agents: islandRows,
            usage,
            className: 'test-list',
            sizer: null,
            onOpenSession: noop,
          })
        )
      )
    );
    return reviewerRouteReads - routeReadsBeforeRender;
  };

  await renderHarness(0);
  assert.ok(document.querySelector('[data-agent-contact="alpha"]'), 'AgentContactRow mounted');
  assert.ok(document.querySelector('[data-agent-lead="lead-a"]'), 'collapsed lead-a mounted');
  assert.ok(groupASettledAtReads > 0, 'initial AgentActivityGroup read leadRowA.settledAt');
  assert.ok(contactAvatarKindReads > 0, 'initial AgentContactRow read avatar.kind');

  groupASettledAtReads = 0;
  contactAvatarKindReads = 0;
  collapsedNextTitleReads = 0;
  const foldsBefore = [...document.querySelectorAll('.composer-island-agent-fold')].map((el) => el.dataset.fold);
  assert.deepEqual(foldsBefore, ['agents:Reviewer', 'agents:Worker']);

  let foldRenderRouteReads = 0;
  for (let step = 1; step <= 5; step += 1) {
    foldRenderRouteReads += await renderHarness(step);
  }
  assert.equal(
    groupASettledAtReads,
    0,
    `unaffected AgentActivityGroup re-rendered (${groupASettledAtReads} leadRowA.settledAt reads) across 5 unrelated updates`
  );
  assert.equal(
    contactAvatarKindReads,
    0,
    `unaffected AgentContactRow re-rendered (${contactAvatarKindReads} avatar.kind reads) across 5 unrelated updates`
  );
  assert.equal(
    collapsedNextTitleReads,
    5,
    `collapsed AgentLeadRowItem should read next.row.title only in comparator (5 reads), got ${collapsedNextTitleReads}`
  );
  assert.equal(
    foldRenderRouteReads,
    0,
    `unaffected Reviewer AgentKindFold/row re-rendered (${foldRenderRouteReads} model reads) across 5 Worker updates`
  );
});

test('S6 item 3: expanded Lead row and its inner AgentActivityTree/rows skip re-renders through AgentActivityPane when another session updates, and stay fresh on own sub-agent change', async (t) => {
  const now = Date.now();
  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'localStorage'],
  });
  let pushPool = null;
  const leadRowC = {
    sessionId: 'lead-c',
    ownerSessionId: 'lead-c',
    agent: 'lead',
    status: 'running',
    stage: 'running',
    provider: 'openai',
    model: 'gpt-5',
    createdAt: now - 1200,
    startedAt: now - 1200,
  };
  let subCModelReads = 0;
  const subRowC = {
    sessionId: 'sub-c1',
    ownerSessionId: 'lead-c',
    parentSessionId: 'lead-c',
    tag: 'worker-c-v1',
    agent: 'worker',
    title: 'Gamma worker v1',
    status: 'running',
    stage: 'running',
    provider: 'openai',
    get model() {
      subCModelReads += 1;
      return 'gpt-5';
    },
    createdAt: now - 1100,
    startedAt: now - 1100,
  };
  const makeLeadRowB = (step) => ({
    sessionId: 'lead-b',
    ownerSessionId: 'lead-b',
    agent: 'lead',
    title: `Lead Beta ${step}`,
    status: 'running',
    stage: 'running',
    provider: 'openai',
    model: 'gpt-5',
    createdAt: now - 800,
    startedAt: now - 800,
  });

  let currentPool = [leadRowC, subRowC, makeLeadRowB(0)];
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.mixdogDesktop = {
    listAgentPool: async () => currentPool,
    subscribeAgentPool: (listener) => {
      pushPool = (rows) => {
        currentPool = rows;
        listener(rows);
      };
      return () => {
        pushPool = null;
      };
    },
    invokeCapability: async ({ capability }) => {
      if (capability === 'listAgents') {
        return {
          value: [
            { id: 'mixy', custom: true, kind: 'bot', representative: true, label: 'Mixy', route: { provider: 'openai', model: 'gpt-5' } },
          ],
        };
      }
      if (capability === 'getBotOrder') return { value: { order: ['shown:agents'] } };
      return { value: null };
    },
  };

  const { AgentActivityPane } = await import('./AgentActivityPane.tsx');
  const host = document.getElementById('root');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  const noop = () => {};
  const makeSessions = (step) => [
    {
      id: 'lead-c',
      title: 'Lead Gamma',
      preview: 'Gamma preview',
      updatedAt: now - 1200,
      activityAt: now - 1200,
      messageCount: 3,
      readMessageCount: 3,
      cwd: '/work',
      provider: 'openai',
      model: 'gpt-5',
      working: true,
      archived: false,
    },
    {
      id: 'lead-b',
      title: `Lead Beta ${step}`,
      preview: `Beta preview ${step}`,
      updatedAt: now - 500 + step,
      activityAt: now - 500 + step,
      messageCount: 3,
      readMessageCount: 3,
      cwd: '/work',
      provider: 'openai',
      model: 'gpt-5',
      working: true,
      archived: false,
    },
  ];

  const renderPane = (step) =>
    act(async () =>
      root.render(
        React.createElement(AgentActivityPane, {
          active: true,
          sessions: makeSessions(step),
          sessionsReady: true,
          selectedSessionId: '',
          unreadSessionIds: step % 2 === 0 ? new Set(['lead-b']) : new Set(),
          onOpenSession: noop,
          onOpenLeadSession: noop,
        })
      )
    );

  await renderPane(0);
  await act(async () => {
    pushPool?.(currentPool);
  });
  await renderPane(0);

  const leadCLi = document.querySelector('[data-agent-lead="lead-c"]');
  assert.ok(leadCLi, 'lead-c row mounted inside AgentActivityPane');
  const toggleBtn = leadCLi.querySelector('button[aria-expanded]');
  assert.ok(toggleBtn, 'lead-c subtree toggle button present');

  await act(async () => {
    toggleBtn.click();
  });
  const subtreeLi = document.querySelector('[data-agent-subtree="lead-c"]');
  assert.ok(subtreeLi, 'expanded lead-c subtree mounted through AgentActivityPane');
  assert.match(subtreeLi.textContent ?? '', /worker-c-v1/);

  const readLeadCOnClick = () => {
    const mainBtn = document.querySelector('[data-agent-lead="lead-c"] .agent-chat-row-main');
    const propsKey = Object.keys(mainBtn).find((key) => key.startsWith('__reactProps$'));
    assert.ok(propsKey, 'React props handle found on lead-c button');
    return mainBtn[propsKey].onClick;
  };
  const readLeadCTreeOnKeyDown = () => {
    const treeEl = document.querySelector('[data-agent-subtree="lead-c"] [role="tree"]');
    const propsKey = Object.keys(treeEl).find((key) => key.startsWith('__reactProps$'));
    assert.ok(propsKey, 'React props handle found on lead-c AgentActivityTree');
    return treeEl[propsKey].onKeyDown;
  };

  let prevLeadCOnClick = readLeadCOnClick();
  let prevLeadCTreeOnKeyDown = readLeadCTreeOnKeyDown();
  let expandedLeadItemRenders = 0;
  let innerTreeRenders = 0;
  subCModelReads = 0;

  for (let step = 1; step <= 5; step += 1) {
    await act(async () => {
      pushPool?.([leadRowC, subRowC, makeLeadRowB(step)]);
    });
    await renderPane(step);
    const nextOnClick = readLeadCOnClick();
    if (nextOnClick !== prevLeadCOnClick) {
      expandedLeadItemRenders += 1;
      prevLeadCOnClick = nextOnClick;
    }
    const nextTreeOnKeyDown = readLeadCTreeOnKeyDown();
    if (nextTreeOnKeyDown !== prevLeadCTreeOnKeyDown) {
      innerTreeRenders += 1;
      prevLeadCTreeOnKeyDown = nextTreeOnKeyDown;
    }
  }

  assert.equal(
    expandedLeadItemRenders,
    0,
    `expanded lead-c AgentLeadRowItem re-rendered ${expandedLeadItemRenders} times across 5 unrelated lead-b updates`
  );
  // Note: the thin AgentSubtree wrapper still runs on AgentLeadRows renders, while the memoized
  // inner AgentActivityTree and its AgentPoolRow children skip re-renders.
  assert.equal(
    innerTreeRenders,
    0,
    `expanded lead-c inner AgentActivityTree re-rendered ${innerTreeRenders} times across 5 unrelated lead-b updates`
  );
  assert.equal(
    subCModelReads,
    0,
    `expanded lead-c inner AgentPoolRow re-rendered (${subCModelReads} subRowC.model reads) across 5 unrelated lead-b updates`
  );

  // Now update lead-c's own sub-agent: subtree must update immediately (never go stale).
  const updatedSubRowC = {
    sessionId: 'sub-c1',
    ownerSessionId: 'lead-c',
    parentSessionId: 'lead-c',
    tag: 'worker-c-v2',
    agent: 'worker',
    title: 'Gamma worker v2',
    status: 'running',
    stage: 'running',
    provider: 'openai',
    model: 'gpt-5',
    createdAt: now - 1100,
    startedAt: now - 1100,
  };
  await act(async () => {
    pushPool?.([leadRowC, updatedSubRowC, makeLeadRowB(5)]);
  });
  await renderPane(5);
  assert.match(
    document.querySelector('[data-agent-subtree="lead-c"]')?.textContent ?? '',
    /worker-c-v2/,
    'expanded lead-c subtree reflects updated sub-agent immediately'
  );
  assert.equal(readLeadCOnClick(), prevLeadCOnClick, 'lead-c row itself still did not re-render for sub-agent title update');
});

test('S6 items 4 & second-review 4: bot, Lead, and room time labels turn over at local midnight and on return from hidden', async (t) => {
  const startNow = new Date(2026, 11, 25, 23, 59, 30, 0).getTime();
  const messageAt = new Date(2026, 11, 25, 14, 15, 0, 0).getTime();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startNow });

  const { window, document, restore } = installTestDom(null, {
    jsdom: { url: 'https://mixdog.test/' },
    expose: ['HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'localStorage'],
  });
  let visState = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visState });

  const agents = [
    { id: 'translator', custom: true, kind: 'bot', label: 'Translator', route: { provider: 'openai', model: 'gpt-5' } },
  ];
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.mixdogDesktop = {
    listAgentPool: async () => [],
    subscribeAgentPool: () => () => {},
    invokeCapability: async ({ capability }) => {
      if (capability === 'listAgents') return { value: agents };
      if (capability === 'getBotOrder') return { value: { order: ['shown:agents'] } };
      return { value: null };
    },
  };

  const { AgentActivityPane } = await import('./AgentActivityPane.tsx');
  const { AgentLeadRows } = await import('./agent-lead-rows.tsx');
  const { agentChatTimeLabel } = await import('./agent-chat-summary.ts');

  const host = document.getElementById('root');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });

  const sessions = [
    {
      id: 'sess_home_translator',
      title: 'Translator',
      preview: 'Hello today',
      updatedAt: messageAt,
      activityAt: messageAt,
      messageCount: 2,
      readMessageCount: 2,
      cwd: '/tasks',
      classification: 'task',
      projectPath: null,
      agentHome: 'translator',
      working: false,
      archived: false,
    },
    {
      id: 'sess_room_midnight',
      title: 'Midnight Room',
      preview: 'Room hello',
      updatedAt: messageAt,
      activityAt: messageAt,
      messageCount: 2,
      readMessageCount: 2,
      cwd: '/tasks',
      classification: 'task',
      projectPath: null,
      agentRoom: {
        id: 'room-midnight',
        name: 'Midnight Room',
        members: ['translator', 'mixy'],
        lastSpeaker: 'translator',
        lastPreview: 'Room hello',
        running: false,
      },
      working: false,
      archived: false,
    },
  ];
  const leadRows = [
    {
      sessionId: 'lead-midnight',
      title: 'Midnight Lead',
      provider: 'openai',
      preview: 'Working on it',
      at: messageAt,
      kind: 'running',
      pinned: false,
      hasSubAgents: false,
      expiresAt: Number.POSITIVE_INFINITY,
    },
  ];
  const noop = () => {};
  const renderBoth = () =>
    act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(AgentActivityPane, {
            active: true,
            sessions,
            selectedSessionId: '',
            onOpenSession: noop,
            onOpenLeadSession: noop,
          }),
          React.createElement(AgentLeadRows, {
            rows: leadRows,
            onOpen: noop,
          })
        )
      )
    );
  await renderBoth();
  await renderBoth();

  const botTime = () => document.querySelector('[data-agent-contact="translator"] .agent-chat-time')?.textContent ?? '';
  const leadTime = () => document.querySelector('[data-agent-lead="lead-midnight"] .agent-chat-time')?.textContent ?? '';
  const roomTime = () => document.querySelector('[data-agent-room="room-midnight"] .agent-chat-time')?.textContent ?? '';

  const expectedToday = agentChatTimeLabel(messageAt, startNow);
  assert.equal(botTime(), expectedToday, 'bot row initially shows today clock time');
  assert.equal(leadTime(), expectedToday, 'lead row initially shows today clock time');
  assert.equal(roomTime(), expectedToday, 'room row initially shows today clock time');

  // Cross local midnight with zero session/pool updates.
  await act(async () => {
    t.mock.timers.tick(60_000);
  });
  const afterMidnight = Date.now();
  const expectedYesterday = agentChatTimeLabel(messageAt, afterMidnight);
  assert.notEqual(expectedYesterday, expectedToday);
  assert.equal(botTime(), expectedYesterday, 'bot row turns over to Yesterday at midnight');
  assert.equal(leadTime(), expectedYesterday, 'lead row turns over to Yesterday at midnight');
  assert.equal(roomTime(), expectedYesterday, 'room row turns over to Yesterday at midnight');

  // Hide across the next midnight, then return visible: labels catch up immediately without any prop change.
  visState = 'hidden';
  await act(async () => {
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  t.mock.timers.setTime(afterMidnight + 86_400_000);
  visState = 'visible';
  await act(async () => {
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  const expectedOlder = agentChatTimeLabel(messageAt, Date.now());
  assert.notEqual(expectedOlder, expectedYesterday);
  assert.equal(botTime(), expectedOlder, 'bot row catches up on return after next midnight');
  assert.equal(leadTime(), expectedOlder, 'lead row catches up on return after next midnight');
  assert.equal(roomTime(), expectedOlder, 'room row catches up on return after next midnight');
});

