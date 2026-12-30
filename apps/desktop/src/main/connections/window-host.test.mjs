import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWindowHost, registerWindowHost } from './window-host.ts';

function build(overrides = {}) {
  const calls = { open: [], close: [], focus: [], report: [] };
  let release;
  const deps = {
    open: (p) => {
      calls.open.push(p);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    close: (id) => calls.close.push(id),
    focus: (id, sessionId) => calls.focus.push([id, sessionId]),
    report: (method, params) => calls.report.push([method, params]),
    debounceMs: 10,
    ...overrides,
  };
  return { host: createWindowHost(deps), calls, release: (v) => release(v) };
}
const open = { connectionId: 'c1', kind: 'ssh', name: 'box' };

test('an open for a window still being created joins it: one creation, one answer', async () => {
  const { host, calls, release } = build();
  const first = host.handlers['host/window/open'](open);
  const second = host.handlers['host/window/open'](open);
  assert.equal(calls.open.length, 1);
  release(true);
  assert.deepEqual(await first, { opened: true });
  assert.deepEqual(await second, { opened: true });
  const third = host.handlers['host/window/open'](open);
  assert.equal(calls.open.length, 2);
  release(false);
  assert.deepEqual(await third, { opened: false });
});

test('a window that cannot be made answers opened false; bad params are invalid params', async () => {
  const { host } = build({
    open: async () => {
      throw new Error('boom');
    },
  });
  assert.deepEqual(await host.handlers['host/window/open'](open), { opened: false });
  await assert.rejects(host.handlers['host/window/open']({ connectionId: 'c', kind: 'x', name: 'n' }), {
    code: -32602,
  });
  await assert.rejects(host.handlers['host/window/close']({}), { code: -32602 });
});

test('a tokenized window closed after a link drop is still reported closed', async () => {
  const served = new Map();
  const closers = [];
  const connection = { handleRequest: (m, h) => served.set(m, h), onClose: (l) => closers.push(l) };
  const calls = [];
  const host = registerWindowHost(connection, {
    open: async () => ({ opened: true, created: true }),
    close() {},
    focus() {},
    report: (m, p) => calls.push([m, p]),
    debounceMs: 5,
  });
  await served.get('host/window/open')({ ...open, windowToken: 'tok-1' });
  closers.forEach((l) => {
    l();
  });
  host.reconnected();
  host.windowClosed('c1', true, 'tok-1');
  assert.deepEqual(calls, [['host/window/closed', { connectionId: 'c1', byUser: true, windowToken: 'tok-1' }]]);
});

test('a tokenized window closed during a link drop is reported on reconnect, once', async () => {
  const served = new Map();
  const closers = [];
  const connection = { handleRequest: (m, h) => served.set(m, h), onClose: (l) => closers.push(l) };
  const calls = [];
  const host = registerWindowHost(connection, {
    open: async () => ({ opened: true, created: true }),
    close() {},
    focus() {},
    report: (m, p) => calls.push([m, p]),
    debounceMs: 5,
  });
  await served.get('host/window/open')({ ...open, windowToken: 'tok-2' });
  await served.get('host/window/open')({ connectionId: 'c2', kind: 'ssh', name: 'un' });
  closers.forEach((l) => {
    l();
  });
  host.windowClosed('c1', true, 'tok-2');
  host.windowClosed('c1', true, 'tok-2');
  host.windowClosed('c2', true);
  assert.deepEqual(calls, []);
  host.reconnected();
  host.reconnected();
  assert.deepEqual(calls, [['host/window/closed', { connectionId: 'c1', byUser: true, windowToken: 'tok-2' }]]);
});

test('a queued close from a drop is discarded when the same window is opened again', async () => {
  const served = new Map();
  const closers = [];
  const connection = { handleRequest: (m, h) => served.set(m, h), onClose: (l) => closers.push(l) };
  const calls = [];
  const host = registerWindowHost(connection, {
    open: async () => ({ opened: true, created: true }),
    close() {},
    focus() {},
    report: (m, p) => calls.push([m, p]),
    debounceMs: 5,
  });
  await served.get('host/window/open')({ ...open, windowToken: 'tok-old' });
  closers.forEach((l) => {
    l();
  });
  host.windowClosed('c1', true, 'tok-old');
  await served.get('host/window/open')({ ...open, windowToken: 'tok-new' });
  host.reconnected();
  assert.deepEqual(calls, []);
  host.windowClosed('c1', true, 'tok-new');
  assert.deepEqual(calls, [['host/window/closed', { connectionId: 'c1', byUser: true, windowToken: 'tok-new' }]]);
});

