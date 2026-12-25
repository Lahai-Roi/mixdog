// The phone's visualize adapter as the page starts with it: the lane is on from the first connection, what it says is read later.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as reader from './remote-protocol-visualize.ts';
import { createLazyVisualizeAdapter } from './remote-shim-boot-adapters.ts';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function phone() {
  const listeners = new Set();
  const fanned = [];
  const sent = [];
  const client = {
    status: { state: 'ready' },
    on: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    call: async (_method, params) => {
      sent.push(params.action);
      return params.action === 'state' ? [] : null;
    },
    store: { subscribe: () => () => undefined, appLive: () => true },
  };
  let resyncs = 0;
  const host = {
    ctx: {
      requestResync: () => (resyncs += 1),
      visualizeListeners: {},
      fanOut: (_set, event) => fanned.push(event),
      phone: { start: () => Promise.resolve() },
    },
    client: () => client,
    declareLane() {},
    onClient: (listener) => {
      listener(client);
      return () => undefined;
    },
  };
  return {
    host,
    fanned,
    sent,
    resyncs: () => resyncs,
    notify: (params) => {
      for (const listener of listeners)
        listener({ type: 'notification', notification: { method: 'visualize/changed', params } });
    },
  };
}

const opened = (sessionId) => ({ sessionId, state: { sessionId, active: 't1', tabs: [] }, reveal: true, tab: 't1' });

test('the first change reaches the page whole and in order, though its reader failed to load once', async () => {
  let loads = 0;
  const adapter = createLazyVisualizeAdapter(async () => {
    loads += 1;
    if (loads === 1) throw new Error('Failed to fetch dynamically imported module');
    return reader;
  });
  const { host, fanned, sent, resyncs, notify } = phone();
  const stop = adapter.install(host);
  await settled();
  assert.deepEqual(sent, ['lane'], 'the lane is on with the connection, not with the first call');
  assert.equal(resyncs(), 1, 'what changed before it was on is read');
  assert.equal(loads, 0);

  notify({ sessionId: 's1', openUrl: 'http://localhost:3000/' });
  await settled();
  assert.equal(loads, 1);
  assert.deepEqual(fanned, []);
  notify(opened('s2'));
  await settled();
  assert.equal(loads, 2);
  assert.deepEqual(
    fanned.map((event) => [event.sessionId, event.openUrl, event.reveal, event.tab]),
    [
      ['s1', 'http://localhost:3000/', undefined, undefined],
      ['s2', undefined, true, 't1'],
    ]
  );
  notify(opened('s3'));
  assert.equal(fanned.length, 3, 'loaded, it reads in the turn that hears');
  stop();
  notify(opened('s4'));
  assert.equal(fanned.length, 3);
});

test('a desktop with nothing on the panel loads no reader for the first read', async () => {
  const adapter = createLazyVisualizeAdapter(async () => assert.fail('nothing to read'));
  const { host } = phone();
  assert.deepEqual(await adapter.calls.visualizeState([{}], host), []);
});

test('a connection another took the place of says nothing more, whatever it was still loading or asking for', async () => {
  let load;
  const adapter = createLazyVisualizeAdapter(() => new Promise((resolve) => (load = resolve)));
  const first = phone();
  const second = phone();
  let connect;
  first.host.onClient = (listener) => {
    connect = listener;
    return () => undefined;
  };
  let registered;
  const old = first.host.client();
  old.call = () => new Promise((resolve) => (registered = resolve));
  const stop = adapter.install(first.host);
  connect(old);
  first.notify({ sessionId: 'old', openUrl: 'http://localhost:3000/' });
  await settled();
  connect(second.host.client());
  await settled();
  assert.equal(first.resyncs(), 1, 'the new connection registered');
  registered(null);
  await settled();
  assert.equal(first.resyncs(), 1, 'a registration of the old one that lands late reads nothing');
  second.notify(opened('new'));
  load(reader);
  await settled();
  assert.deepEqual(
    first.fanned.map((event) => event.sessionId),
    ['new'],
    'the change the old one still held is not shown'
  );
  second.notify(opened('last'));
  stop();
  assert.equal(first.fanned.length, 2);
  connect(old);
  first.notify(opened('stopped'));
  assert.equal(first.fanned.length, 2, 'nor is a connection wired after the end');
});

test('a pairing that ended says nothing more, before any connection has replaced it', async () => {
  let load;
  const adapter = createLazyVisualizeAdapter(() => new Promise((resolve) => (load = resolve)));
  const { host, fanned, resyncs, notify } = phone();
  const resets = new Set();
  host.onPairingReset = (listener) => {
    resets.add(listener);
    return () => resets.delete(listener);
  };
  let connect;
  host.onClient = (listener) => {
    connect = listener;
    return () => undefined;
  };
  const stop = adapter.install(host);
  let registered;
  const old = host.client();
  old.call = () => new Promise((resolve) => (registered = resolve));
  connect(old);
  notify({ sessionId: 'old', openUrl: 'http://localhost:3000/' });
  await settled();
  for (const listener of resets) listener();
  load(reader);
  registered(null);
  await settled();
  notify(opened('old'));
  assert.deepEqual(fanned, [], 'neither the change it held nor a later one is shown');
  assert.equal(resyncs(), 0, 'its registration that lands late reads nothing');

  const next = phone();
  connect(next.host.client());
  next.notify(opened('new'));
  assert.deepEqual(
    fanned.map((event) => event.sessionId),
    ['new'],
    'the next pairing is heard'
  );
  stop();
  assert.equal(resets.size, 0);
});
