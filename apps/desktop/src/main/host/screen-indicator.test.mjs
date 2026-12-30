import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HOST_SCREEN_INDICATOR, HOST_SCREEN_INDICATOR_STOP, registerScreenIndicatorHost } from './screen-indicator.ts';

function rig() {
  const handlers = new Map();
  const notified = [];
  const closers = [];
  const shown = [];
  const connection = {
    handleRequest: (method, handler) => handlers.set(method, handler),
    notify: (method, params) => notified.push([method, params]),
    onClose: (listener) => closers.push(listener),
  };
  const closeAll = registerScreenIndicatorHost(connection, (options) => {
    const entry = { options, labels: [], closed: 0 };
    shown.push(entry);
    return { update: (label) => entry.labels.push(label), close: () => (entry.closed += 1) };
  });
  const call = (params) => handlers.get(HOST_SCREEN_INDICATOR)(params, new AbortController().signal);
  return { call, notified, closers, shown, closeAll };
}

test('the pill Stop is reported to the core once for the session it belongs to', async () => {
  const { call, shown, notified } = rig();
  await call({ state: 'show', screenId: '1', clientLabel: 'A' });
  await call({ state: 'show', screenId: '2', clientLabel: 'B' });
  shown[0].options.onStop();
  shown[1].options.onStop();
  assert.deepEqual(notified, [
    [HOST_SCREEN_INDICATOR_STOP, { screenId: '1' }],
    [HOST_SCREEN_INDICATOR_STOP, { screenId: '2' }],
  ]);
});

test('show answers only after handle.ready settles; hide during load closes it immediately', async () => {
  const handlers = new Map();
  const connection = {
    handleRequest: (method, handler) => handlers.set(method, handler),
    notify: () => {},
    onClose: () => {},
  };
  const call = (params) => handlers.get(HOST_SCREEN_INDICATOR)(params, new AbortController().signal);
  const entries = [];
  registerScreenIndicatorHost(connection, (options) => {
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const entry = {
      options,
      labels: [],
      closed: 0,
      resolveReady,
      rejectReady,
    };
    entries.push(entry);
    return {
      ready,
      update: (label) => entry.labels.push(label),
      close: () => {
        entry.closed += 1;
        resolveReady();
      },
    };
  });

  // Still loading: show does not answer until ready resolves.
  let answered = false;
  const first = call({ state: 'show', screenId: '1', clientLabel: 'A' }).then(() => {
    answered = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, false);
  await call({ state: 'update', screenId: '1', clientLabel: 'A2' });
  assert.deepEqual(entries[0].labels, ['A2']);
  entries[0].resolveReady();
  await first;
  assert.equal(answered, true);

  // Stalled show followed by hide: hide closes the handle at once.
  const second = call({ state: 'show', screenId: '2', clientLabel: 'B' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(entries[1].closed, 0);
  await call({ state: 'hide', screenId: '2' });
  assert.equal(entries[1].closed, 1);
  await second;

  // Ready rejecting fails the show RPC and closes the handle.
  const third = call({ state: 'show', screenId: '3', clientLabel: 'C' });
  await new Promise((resolve) => setImmediate(resolve));
  entries[2].rejectReady(new Error('pill died'));
  await assert.rejects(third, /pill died/);
  assert.equal(entries[2].closed, 1);
});
