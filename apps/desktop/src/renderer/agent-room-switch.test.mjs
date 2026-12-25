import assert from 'node:assert/strict';
import test from 'node:test';

import React, { act } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const { dom } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/', pretendToBeVisual: true },
  expose: ['HTMLElement', 'Event', 'MouseEvent'],
});
globalThis.React = React;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import('react-dom/client');
const { AgentRoomPanel } = await import('./AgentRoomPanel.tsx');
const { publishAgentRooms } = await import('./agent-room-store.ts');

test("AgentRoomPanel shareTools switch clears its optimistic state when the room broadcast lands before act resolves", async (t) => {
  const baseRoom = {
    id: 'r1',
    name: 'Standup',
    members: ['a', 'b'],
    maxRounds: 3,
    maxMessages: 8,
    shareTools: false,
  };
  let resolveAction;
  const previousDesktop = window.mixdogDesktop;
  window.mixdogDesktop = {
    agentRoomAction: () =>
      new Promise((resolve) => {
        resolveAction = resolve;
      }),
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    publishAgentRooms([]);
    window.mixdogDesktop = previousDesktop;
  });

  publishAgentRooms([{ id: 's1', agentRoom: baseRoom }]);
  await act(async () => root.render(React.createElement(AgentRoomPanel, { sessionId: 's1', active: true })));
  const toggle = () => host.querySelector('input[aria-label="See each other\'s work"]');
  assert.equal(toggle().checked, false);

  await act(async () => toggle().click());
  assert.equal(toggle().checked, true, 'shows optimistic ON while updating');

  // Room broadcast arrives before agentRoomAction resolves, with shareTools still false.
  await act(async () => publishAgentRooms([{ id: 's1', agentRoom: { ...baseRoom, maxRounds: 4, shareTools: false } }]));
  await act(async () => resolveAction());
  await act(async () => {});
  assert.equal(toggle().checked, false, 'switch must return to stored OFF instead of waiting forever');
});
