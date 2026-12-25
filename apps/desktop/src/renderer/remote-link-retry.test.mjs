import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { harness } from './initial-surfaces-fixtures.mjs';

const {
  REMOTE_WAKE_EVENT,
  clearRemoteConnectionState,
  markRemoteDesktopOffline,
  markRemoteUnanswered,
  reportRemoteConnectionIssue,
  setRemoteConnectionState,
} = await import('./remote-connection-state.ts');

async function remoteStart(t) {
  const view = harness(t);
  window.mixdogRemoteServer = 'https://mixdog.test';
  const { DesktopBootGate } = await import('./PaneSurfaceGate.tsx');
  const { RemoteConnectionBanner } = await import('./RemoteConnectionBanner.tsx');
  const { RemotePcCard } = await import('./RemotePcSwitcher.tsx');
  const { _resetBootMetricsForTest } = await import('./boot-metrics.ts');
  _resetBootMetricsForTest();
  t.after(() => _resetBootMetricsForTest());
  clearRemoteConnectionState();
  let wakes = 0;
  window.addEventListener(REMOTE_WAKE_EVENT, () => {
    wakes += 1;
  });
  await view.settle(() => setRemoteConnectionState('connecting'));
  await view.render(
    React.createElement(
      DesktopBootGate,
      { ready: true },
      React.createElement(RemoteConnectionBanner),
      React.createElement(RemotePcCard, { drawerOpen: true })
    )
  );
  const cover = () => view.host.querySelector('.desktop-boot-cover');
  return {
    view,
    cover,
    retry: () => cover()?.querySelector('button') ?? null,
    line: () => view.host.querySelector('.remote-link-retry'),
    tap: (button) => act(async () => button.click()),
    wakes: () => wakes,
  };
}

for (const [told, tell] of [
  ['the relay says the PC is offline', markRemoteDesktopOffline],
  ['nobody answers the dials', () => markRemoteUnanswered(true)],
]) {
  test(`the start cover says the PC is out of reach and offers a redial when ${told}`, async (t) => {
    const start = await remoteStart(t);
    await start.view.settle(tell);
    await start.view.advance(9_900);
    assert.equal(start.retry(), null, 'a short gap at a start says nothing');
    await start.view.advance(100);
    assert.match(start.cover().textContent, /Cannot reach your PC/);
    await start.tap(start.retry());
    await start.tap(start.retry());
    assert.equal(start.wakes(), 1);
    assert.equal(start.retry().disabled, true, 'until the dial of that tap has ended');
    await start.view.settle(tell);
    assert.equal(start.retry().disabled, false);
    // The PC is back.
    await start.view.settle(() => setRemoteConnectionState('connected'));
    await start.view.advance(200);
    assert.equal(start.cover(), null, 'the connection opens the app');
  });

  test(`the open app says so under the PC name when ${told}`, async (t) => {
    const start = await remoteStart(t);
    await start.view.settle(() => setRemoteConnectionState('connected'));
    await start.view.advance(3_000);
    assert.equal(start.cover(), null);
    await start.view.settle(() => {
      setRemoteConnectionState('reconnecting');
      tell();
    });
    await start.view.advance(9_900);
    assert.equal(start.line(), null, 'a short gap says nothing');
    await start.view.advance(100);
    assert.match(start.line().textContent, /Cannot reach your PC/);
    await start.tap(start.line().querySelector('button'));
    await start.tap(start.line().querySelector('button'));
    assert.equal(start.wakes(), 1);
    assert.equal(start.cover(), null, 'the open app keeps its screen');
    await start.view.settle(() => setRemoteConnectionState('connected'));
    assert.equal(start.line(), null);
  });
}

test('a first dial that only takes its time shows no message, nor does a PC missed for a moment', async (t) => {
  const start = await remoteStart(t);
  await start.view.advance(11_000);
  assert.equal(start.retry(), null, 'no dial has failed');
  await start.view.settle(() => markRemoteUnanswered(true));
  assert.ok(start.retry());
  await start.view.settle(() => markRemoteUnanswered(false));
  assert.equal(start.retry(), null, 'the relay answered');
  await start.view.settle(() => setRemoteConnectionState('syncing'));
  await start.view.advance(20_000);
  assert.equal(start.retry(), null);
});

test('a phone that knows it has no network says that instead', async (t) => {
  const start = await remoteStart(t);
  const online = (value) => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value });
    window.dispatchEvent(new window.Event(value ? 'online' : 'offline'));
  };
  await start.view.settle(() => markRemoteUnanswered(true));
  await start.view.advance(10_000);
  await start.view.settle(() => online(false));
  assert.match(start.cover().textContent, /not connected to the internet/);
  assert.doesNotMatch(start.cover().textContent, /your PC/i);
  await start.view.settle(() => online(true));
  assert.match(start.cover().textContent, /Cannot reach your PC/);
});

test('a busy PC whose view syncs fail on a live link is never called out of reach', async (t) => {
  for (const open of [true, false]) {
    await t.test(open ? 'open app' : 'start', async (sub) => {
      const start = await remoteStart(sub);
      if (open) {
        await start.view.settle(() => setRemoteConnectionState('connected'));
        await start.view.advance(3_000);
      }
      await start.view.settle(() => {
        setRemoteConnectionState('syncing');
        reportRemoteConnectionIssue('sync-failed');
      });
      await start.view.advance(10_000);
      await start.view.advance(40_000);
      assert.equal(start.retry(), null);
      assert.equal(start.line(), null);
      // The link goes down for real: now it is.
      await start.view.settle(() => {
        setRemoteConnectionState('reconnecting');
        markRemoteUnanswered(true);
      });
      await start.view.advance(10_000);
      assert.ok(open ? start.line() : start.retry());
    });
  }
});
