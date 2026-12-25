import assert from 'node:assert/strict';
import test from 'node:test';
import React, { useState } from 'react';
import { harness } from './initial-surfaces-fixtures.mjs';
import { TRANSCRIPT_READ_TIMEOUT_MS } from '../shared/transcript-read-policy.ts';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

test('notice proof pure state machine follows boot-rules.md transitions', async () => {
  const { initialNoticeProof, isBootNoticeUsable, stepNoticeProof } = await import('./use-boot-conversation-hold.ts');
  assert.equal(initialNoticeProof(true), 'proven');
  assert.equal(initialNoticeProof(false), 'open');
  assert.equal(stepNoticeProof('proven', { type: 'remote-return' }), 'open');
  assert.equal(stepNoticeProof('open', { type: 'remote-return' }), 'open');
  assert.equal(stepNoticeProof('asked', { type: 'remote-return' }), 'asked');
  assert.equal(stepNoticeProof('open', { type: 'ask' }), 'asked');
  assert.equal(stepNoticeProof('proven', { type: 'ask' }), 'proven');
  assert.equal(stepNoticeProof('asked', { type: 'notice-cleared' }), 'proven');
  assert.equal(stepNoticeProof('open', { type: 'notice-cleared' }), 'open');
  assert.equal(
    isBootNoticeUsable({ linkReady: true, ended: false, attemptNotice: true, proof: 'proven' }),
    true
  );
  assert.equal(
    isBootNoticeUsable({ linkReady: true, ended: false, attemptNotice: true, proof: 'open' }),
    false
  );
  assert.equal(
    isBootNoticeUsable({ linkReady: true, ended: false, attemptNotice: true, proof: 'asked' }),
    false
  );
  assert.equal(
    isBootNoticeUsable({ linkReady: false, ended: true, attemptNotice: false, proof: 'proven' }),
    false
  );
  assert.equal(
    isBootNoticeUsable({ linkReady: true, ended: true, attemptNotice: false, proof: 'open' }),
    true
  );
});

const pendingRead = () => new Promise(() => {});

/** The hook alone under a boot barrier; `show(null)` takes the conversation away. */
async function holdProbe(t) {
  const view = harness(t);
  const { _resetBootMetricsForTest, createBootSurfaceBarrier, holdBootSurface } = await import('./boot-metrics.ts');
  const { useBootConversationHold } = await import('./use-boot-conversation-hold.ts');
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    _resetBootMetricsForTest();
  });
  function Conversation(props) {
    useBootConversationHold({
      bootKey: props.sessionId || 'new-task',
      visit: 0,
      hidden: false,
      surfaceReady: false,
      readUnavailable: false,
      entryStalled: false,
      ended: false,
      ask() {},
      ...props,
    });
    return null;
  }
  return {
    view,
    barrier,
    holdBootSurface,
    show: (props) => view.render(props && React.createElement(Conversation, props)),
    conversations: () => barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:')).length,
  };
}

test('a conversation that painted holds the cover again when a later visit of it loads', async (t) => {
  const { view, barrier, holdBootSurface, show, conversations } = await holdProbe(t);
  const releaseTerminal = holdBootSurface('terminal', 'still-loading');
  await show({ sessionId: 's-a', visit: 1, surfaceReady: true });
  await view.advance(48);
  assert.equal(conversations(), 0, 'A painted');
  assert.equal(barrier.getSnapshot().pending, 1, 'the cover still waits on the terminal');
  await show({ sessionId: 's-b', visit: 2 });
  assert.equal(conversations(), 1, 'B holds');
  await show({ sessionId: 's-a', visit: 3 });
  assert.equal(conversations(), 1, 'A loading again holds, B no more');
  releaseTerminal();
  assert.equal(barrier.getSnapshot().pending, 1);
  await show({ sessionId: 's-a', visit: 3, surfaceReady: true });
  await view.advance(48);
  assert.equal(barrier.getSnapshot().pending, 0);
});

test('a conversation whose pane let it go and mounts it again holds the cover, though its visit number comes again', async (t) => {
  const { installPhonePaneDom } = await import('./test-support/phone-pane-dom.mjs');
  const pane = await installPhonePaneDom(t, { mobile: true });
  const { PaneWorkspace } = await import('./PaneWorkspace.tsx');
  const { createPaneLeaf } = await import('./pane-layout.ts');
  const { usePanePresentation } = await import('./pane-presentation.ts');
  const { useBootConversationHold } = await import('./use-boot-conversation-hold.ts');
  const { _resetBootMetricsForTest, createBootSurfaceBarrier } = await import('./boot-metrics.ts');
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  t.after(() => {
    barrier.dispose();
    _resetBootMetricsForTest();
  });
  const mounted = [];
  function Conversation({ sessionId, surfaceReady }) {
    const presentation = usePanePresentation();
    const { visit } = presentation;
    React.useLayoutEffect(() => presentation.ready(), [presentation]);
    React.useEffect(() => {
      const entry = { sessionId, visit };
      mounted.push(entry);
      return () => void mounted.splice(mounted.indexOf(entry), 1);
    }, [sessionId, visit]);
    useBootConversationHold({
      bootKey: sessionId,
      sessionId,
      visit,
      hidden: false,
      surfaceReady,
      readUnavailable: false,
      entryStalled: false,
      ended: false,
      ask() {},
    });
    return null;
  }
  const tabs = ['s-start', 's-a', 's-b', 's-c'].map((id) => ({ kind: 'session', id, title: id }));
  const noop = () => {};
  const open = async (id, surfaceReady) => {
    const activeIndex = tabs.findIndex((tab) => tab.id === id);
    const leaf = { ...createPaneLeaf(tabs[activeIndex], 'leaf-main'), tabs, activeIndex };
    const workspace = {
      layout: leaf,
      leaves: [leaf],
      restoredFromStorage: true,
      focusedLeaf: leaf,
      focusedLeafId: leaf.id,
      focusLeaf: noop,
      activateTab: noop,
      setRatio: noop,
    };
    await React.act(async () =>
      pane.root.render(
        React.createElement(PaneWorkspace, {
          workspace,
          renderActive: () => null,
          renderConversation: (selection) =>
            React.createElement(Conversation, {
              sessionId: selection.id,
              surfaceReady: surfaceReady && selection.id === id,
            }),
          onFocusSelection: noop,
        })
      )
    );
    for (let round = 0; round < 4; round += 1) {
      await React.act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [frame, callback] of [...pane.frames]) {
          pane.frames.delete(frame);
          callback(performance.now());
        }
      });
    }
  };
  const conversations = () => barrier.getSnapshot().pendingKeys.filter((key) => key.startsWith('conversation:')).length;
  const visitOfA = () => mounted.find((entry) => entry.sessionId === 's-a')?.visit;
  await open('s-start', false);
  await open('s-a', true);
  const painted = visitOfA();
  assert.equal(conversations(), 0, 'A painted');
  await open('s-b', false);
  await open('s-c', false);
  assert.equal(visitOfA(), undefined, 'the pane let A go');
  await open('s-a', false);
  assert.equal(visitOfA(), painted, 'its visits are counted anew');
  assert.equal(conversations(), 1, 'A loads again and holds the cover');
});
test('after the reveal a session is reported once, whatever its visits', async (t) => {
  const { view, barrier, show } = await holdProbe(t);
  barrier.seal();
  for (const visit of [1, 2, 3]) {
    await show({ sessionId: 's-a', visit });
    await show({ sessionId: 's-a', visit, surfaceReady: true });
    await view.advance(48);
  }
  assert.deepEqual(
    window.__mixdogBootMetrics.filter((entry) => entry.surface === 'conversation').map((entry) => entry.stage),
    ['request', 'data', 'dom', 'paint', 'ready']
  );
});

test('an ended conversation with its rows ready that leaves before its paint leaves nothing pending', async (t) => {
  const { view, show, conversations } = await holdProbe(t);
  await show({ sessionId: 's-a', ended: true, surfaceReady: true });
  assert.equal(conversations(), 1, 'its paint is waited for');
  await show(null);
  await view.advance(48);
  assert.equal(conversations(), 0);
});

test('generated sequences of link loss/return, sync, notice, data, pane switch and split change open the cover only on rows or a proven notice, and always open it on a ready link', async () => {
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  const {
    clearRemoteConnectionState,
    isRemoteConnectionReady,
    markRemoteLegLost,
    setRemoteConnectionState,
    subscribeRemoteReturn,
  } = await import('./remote-connection-state.ts');
  const { SurfaceActiveContext } = await import('./surface-activity.ts');
  const { EntryOnScreenContext } = await import('./use-session-entry-trace.ts');
  const { useSessionLaneRead } = await import('./use-session-lane-read.ts');
  const { useBootConversationHold } = await import('./use-boot-conversation-hold.ts');

  let openedOnNotice = 0;
  for (let seed = 1; seed <= 48; seed += 1) {
    const cleanups = [];
    const subT = { after: (fn) => cleanups.push(fn) };
    const rand = mulberry32(seed * 7919);
    const view = harness(subT);
    try {
      window.mixdogRemoteServer = 'https://mixdog.test';
      window.matchMedia = (query) => ({
        matches: /prefers-reduced-motion/.test(String(query)),
        addEventListener() {},
        removeEventListener() {},
      });
      _resetBootMetricsForTest();
      clearRemoteConnectionState();

      // Two panes: pane A (restored session) and pane B (second session / split sibling).
      const model = {
        gateReady: true,
        singlePane: rand() < 0.5,
        focused: 'A',
        panes: {
          A: {
            sessionId: 's-a',
            visit: 1,
            retained: false,
            hasLane: false,
            surfaceReady: false,
            entryStalled: false,
            ended: false,
          },
          B: {
            sessionId: 's-b',
            visit: 1,
            retained: false,
            hasLane: false,
            surfaceReady: false,
            entryStalled: false,
            ended: false,
          },
        },
      };
      const setModelListeners = new Set();
      const publishModel = () => {
        for (const listener of setModelListeners) listener();
      };
      // The test's own account of each pane's attempt: whether its notice is up, and whether the attempt began on a ready link
      // that has not come back from an outage since.
      const attempts = { A: { notice: false, sound: false }, B: { notice: false, sound: false } };
      const beginAttempt = (id) => {
        attempts[id] = { notice: false, sound: isRemoteConnectionReady() };
      };

      function SimConversation({ id }) {
        const [, bump] = useState(0);
        React.useEffect(() => {
          const listener = () => bump((n) => n + 1);
          setModelListeners.add(listener);
          return () => setModelListeners.delete(listener);
        }, []);
        const pane = model.panes[id];
        const { readUnavailable, retryRead } = useSessionLaneRead({
          sessionId: pane.sessionId,
          visit: pane.visit,
          hasLane: pane.hasLane,
          hidden: false,
          reconcileOnMount: true,
          read: pendingRead,
        });
        const [stallCleared, setStallCleared] = useState(0);
        React.useEffect(() => {
          if (!pane.entryStalled || stallCleared === 0 || pane.surfaceReady) return undefined;
          const timer = window.setTimeout(() => setStallCleared(0), TRANSCRIPT_READ_TIMEOUT_MS);
          return () => window.clearTimeout(timer);
        }, [pane.entryStalled, pane.surfaceReady, stallCleared]);
        const entryStalled = pane.entryStalled && stallCleared === 0 && !pane.surfaceReady;
        attempts[id].notice = readUnavailable || entryStalled;
        useBootConversationHold({
          bootKey: pane.sessionId,
          sessionId: pane.sessionId,
          visit: pane.visit,
          hidden: false,
          surfaceReady: pane.surfaceReady,
          readUnavailable,
          entryStalled,
          ended: pane.ended,
          ask: () => {
            beginAttempt(id);
            if (readUnavailable) retryRead();
            if (entryStalled) setStallCleared((n) => n + 1);
          },
        });
        return React.createElement('div', { 'data-pane': id });
      }

      function Shell() {
        const [, bump] = useState(0);
        React.useEffect(() => {
          const listener = () => bump((n) => n + 1);
          setModelListeners.add(listener);
          return () => setModelListeners.delete(listener);
        }, []);
        const renderPane = (id) => {
          const pane = model.panes[id];
          const onScreen = !model.singlePane || model.focused === id;
          return React.createElement(
            SurfaceActiveContext.Provider,
            { key: id, value: !pane.retained },
            React.createElement(
              EntryOnScreenContext.Provider,
              { value: onScreen },
              React.createElement(SimConversation, { id })
            )
          );
        };
        return React.createElement(
          DesktopBootGate,
          { ready: model.gateReady },
          renderPane('A'),
          renderPane('B')
        );
      }

      const startState = rand() < 0.5 ? 'connecting' : 'connected';
      await view.settle(() => setRemoteConnectionState(startState));
      for (const id of ['A', 'B']) beginAttempt(id);
      cleanups.push(
        subscribeRemoteReturn(() => {
          for (const id of ['A', 'B']) attempts[id].sound = false;
        })
      );
      await view.render(React.createElement(Shell));

      let openedAtStep = -1;
      const checkNoEarlyOpen = (stepLabel) => {
        const gate = view.host.querySelector('.desktop-boot-gate');
        const isOpen = gate.dataset.ready === 'true';
        if (isOpen && openedAtStep === -1) {
          openedAtStep = stepLabel;
          // At the moment the cover opens, the link MUST be ready and every wanted pane must show its rows or a usable notice.
          assert.equal(
            isRemoteConnectionReady(),
            true,
            `seed=${seed} step=${stepLabel}: cover opened while remote link was not ready`
          );
          for (const id of ['A', 'B']) {
            const pane = model.panes[id];
            const wants = !pane.retained && (!model.singlePane || model.focused === id);
            if (!wants || pane.surfaceReady || pane.ended) continue;
            assert.ok(attempts[id].notice, `seed=${seed} step=${stepLabel}: cover opened over loading pane ${id}`);
            assert.ok(attempts[id].sound, `seed=${seed} step=${stepLabel}: cover opened on an unproven notice in ${id}`);
            openedOnNotice += 1;
          }
        }
      };

      const actions = [
        'leg-lost',
        'leg-return',
        'reconnecting',
        'connected',
        'plain-sync',
        'tick-half',
        'tick-watch',
        'entry-stalled',
        'ended',
        'revisit',
        'data-ready',
        'switch-focus',
        'toggle-retain',
        'toggle-split',
      ];

      for (let step = 0; step < 12; step += 1) {
        const action = actions[Math.floor(rand() * actions.length)];
        const targetId = rand() < 0.5 ? 'A' : 'B';
        const pane = model.panes[targetId];
        if (action === 'leg-lost') {
          await view.settle(() => markRemoteLegLost(true));
        } else if (action === 'leg-return') {
          await view.settle(() => markRemoteLegLost(false));
        } else if (action === 'reconnecting') {
          await view.settle(() => setRemoteConnectionState('reconnecting'));
        } else if (action === 'connected') {
          await view.settle(() => {
            markRemoteLegLost(false);
            setRemoteConnectionState('connected');
          });
        } else if (action === 'plain-sync') {
          await view.settle(() => setRemoteConnectionState('syncing'));
          await view.advance(50);
          checkNoEarlyOpen(`${step}:syncing`);
          await view.settle(() => setRemoteConnectionState('connected'));
        } else if (action === 'tick-half') {
          await view.advance(TRANSCRIPT_READ_TIMEOUT_MS / 2);
        } else if (action === 'tick-watch') {
          await view.advance(TRANSCRIPT_READ_TIMEOUT_MS + 50);
        } else if (action === 'entry-stalled') {
          pane.entryStalled = true;
          await view.settle(publishModel);
        } else if (action === 'ended') {
          pane.ended = true;
          await view.settle(publishModel);
        } else if (action === 'revisit') {
          Object.assign(pane, { visit: pane.visit + 1, hasLane: false, surfaceReady: false, entryStalled: false });
          beginAttempt(targetId);
          await view.settle(publishModel);
        } else if (action === 'data-ready') {
          pane.hasLane = true;
          pane.surfaceReady = true;
          await view.settle(publishModel);
        } else if (action === 'switch-focus') {
          model.focused = model.focused === 'A' ? 'B' : 'A';
          await view.settle(publishModel);
        } else if (action === 'toggle-retain') {
          pane.retained = !pane.retained;
          await view.settle(publishModel);
        } else if (action === 'toggle-split') {
          model.singlePane = !model.singlePane;
          await view.settle(publishModel);
        }
        await view.advance(32);
        checkNoEarlyOpen(step);
      }

      // Invariant 2: on a link that stays ready, the cover must open within two 15 s watches.
      await view.settle(() => {
        markRemoteLegLost(false);
        setRemoteConnectionState('connected');
      });
      await view.advance(TRANSCRIPT_READ_TIMEOUT_MS + 100);
      await view.advance(TRANSCRIPT_READ_TIMEOUT_MS + 100);
      await view.advance(200);
      const gate = view.host.querySelector('.desktop-boot-gate');
      assert.equal(
        gate.dataset.ready,
        'true',
        `seed=${seed}: cover failed to open within two watches on a link that stayed ready`
      );
    } finally {
      for (const fn of cleanups.reverse()) await fn();
      clearRemoteConnectionState();
      _resetBootMetricsForTest();
    }
  }
  assert.ok(openedOnNotice > 0, 'some sequence opens the cover on a notice');
});
