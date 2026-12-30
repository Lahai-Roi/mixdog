// The phone's Retry of a transcript that did not arrive, through the layers a call crosses on the phone: the shim's router and its
// gate (the real view sync), the connection's call queue, then the chat adapter's handler over the real protocol client.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { connect, sessionReducer } from '../../../../packages/protocol-client/src/index.ts';
import { MockNetwork } from '../../../../packages/protocol-client/src/mock.ts';
import { createViewManager } from '../../../mobile/src/phone-view.ts';
import { phoneChatAdapter } from './remote-protocol-chat.ts';
import { createRemoteSessionInbox } from './remote-session-inbox.ts';
import { createProtocolRouter } from './remote-shim-protocol.ts';

const protocolOptions = JSON.parse(
  readFileSync(new URL('../../../../packages/protocol-client/conformance/options.json', import.meta.url), 'utf8')
);

// The router arms a per-call deadline on the page's window timers: this window never fires one.
globalThis.window = { setTimeout: () => 0, clearTimeout() {} };

const until = async (what, reached) => {
  for (let i = 0; i < 300; i += 1) {
    if (reached()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const row = (id) => ({
  id,
  preview: '',
  title: '',
  updatedAt: 1,
  messageCount: 0,
  cwd: '/w',
  classification: {},
  projectPath: null,
});

test("Retry opens the thread again while the view sync and a queued prefetch still wait for the visible thread's unanswered resume", async (t) => {
  const net = new MockNetwork();
  const connecting = connect({
    target: { id: 'local' },
    connector: net,
    clientInfo: protocolOptions.clientInfo,
    capabilities: protocolOptions.capabilities,
    threadReducer: sessionReducer,
    clock: { sleep: () => Promise.resolve() },
    random: () => 0,
  });
  const conn = await net.accept();
  const init = JSON.parse(await conn.nextSent());
  conn.serverSend({ id: init.id, result: { ...protocolOptions.initializeResult, serverInstanceId: 's1' } });
  await conn.nextSent();
  const client = await connecting;

  // The core: every request is answered but a `thread/resume` while `silent`.
  const resumes = [];
  let silent = true;
  let subscriptions = 0;
  const attach = (request) => {
    const epoch = `e${++subscriptions}`;
    const { threadId } = request.params;
    conn.serverSend({
      id: request.id,
      result: {
        thread: row(threadId),
        subscription: { id: `s${subscriptions}`, mode: 'snapshot', epoch, startSeq: 1 },
      },
    });
    conn.serverSend({
      method: 'thread/snapshot',
      params: { thread: row(threadId), items: [], state: { title: 'T' }, hasOlder: false },
      feed: { id: threadId, epoch, seq: 1 },
    });
  };
  void (async () => {
    for (;;) {
      const request = JSON.parse(await conn.nextSent());
      if (request.method === 'thread/resume') {
        resumes.push(request);
        if (!silent) attach(request);
      } else if (request.method === 'app/subscribe') {
        conn.serverSend({ id: request.id, result: { subscription: { mode: 'snapshot', epoch: 'a1', startSeq: 1 } } });
      } else if (request.id !== undefined) conn.serverSend({ id: request.id, result: {} });
    }
  })();

  // The phone's view shows `t1`: its sync attaches the thread, and gates the page's calls until it has.
  const view = createViewManager(client, {
    restored: [],
    wanted: ['t1'],
    onSynced() {},
    syncing() {},
    error() {},
    recycle() {},
    gone() {},
    probe() {},
    silentSince: () => false,
  });
  t.after(async () => {
    view.stop();
    await client.close();
  });
  const ctx = {
    sessionsCatalog: { publish() {} },
    sessionInbox: createRemoteSessionInbox({ onGap() {} }),
    viewSettledListeners: new Set(),
    phone: { start: () => new Promise(() => undefined) },
  };
  const router = createProtocolRouter([phoneChatAdapter()], {
    host: {
      ctx,
      client: () => client,
      declareLane() {},
      onClient: (listener) => {
        listener(client);
        return () => undefined;
      },
    },
    started: async () => undefined,
    synced: () => view.synced(),
    appSynced: () => view.appSynced(),
    probe() {},
    silentSince: () => false,
  });

  await until("the view sync's resume of the visible thread", () => resumes.length === 1);
  // One prefetch holds the queue's exclusive slot, waiting on that resume; another waits for the view sync.
  router.fire('prefetchSession', ['t1']);
  let ordinary;
  const waitingForSync = router.call('prefetchSession', ['t1']).then((value) => (ordinary = value));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(resumes.length, 1, 'neither sends a second attach');

  // The arguments the shim hands the router for the pane's Retry (remote-shim-api.ts).
  const retried = router.call('prefetchSession', ['t1', undefined, undefined, { retry: true }]);
  await until('the open the Retry makes', () => resumes.length === 2);
  const [stalled, fresh] = resumes;
  assert.notEqual(fresh.id, stalled.id);
  assert.equal(fresh.params.threadId, 't1');
  assert.equal(fresh.params.resumeFrom, undefined, 'an ordinary open with no cursor');
  assert.equal(ordinary, undefined, 'the ordinary prefetch is still behind the view sync');

  silent = false;
  attach(fresh);
  assert.equal(await retried, true);
  assert.equal(client.threadSubscription('t1').followed, true, 'the thread follows the new open');
  // The sync that lost its attach to the Retry is tried again and joins the new one; what it gated goes on.
  await waitingForSync;
  assert.equal(ordinary, true);
});

/** The phone's view (`t1` and `t2` shown), router and chat adapter over the real client; the core refuses the threads in `damaged`,
 *  each `refusalMs` after it was asked. */
async function phone(t, damaged, refusalMs = 0) {
  const net = new MockNetwork();
  const released = [];
  let subscriptions = 0;
  const serve = (conn, attached, request) => {
    if (request.id === undefined) return;
    const { method, params, id } = request;
    if (method === 'thread/unsubscribe') released.push(params.threadId);
    if (method === 'app/subscribe') {
      attached.set('app', 'a1');
      conn.serverSend({ id, result: { subscription: { mode: 'snapshot', epoch: 'a1', startSeq: 1 } } });
      conn.serverSend({ method: 'app/snapshot', params: { sections: [] }, feed: { id: 'app', epoch: 'a1', seq: 1 } });
    } else if (method === 'feed/heads') {
      const positions = [...attached.values()].map((epoch) => ({ epoch, seq: 1 }));
      conn.serverSend({ id, result: { feedIds: [...attached.keys()], positions } });
    } else if (method !== 'thread/resume') conn.serverSend({ id, result: {} });
    else if (damaged.has(params.threadId)) {
      const data = { reason: 'storeDamaged', threadId: params.threadId, fileNo: 1, offset: 8 };
      setTimeout(() => conn.serverSend({ id, error: { code: -32600, message: 'storeDamaged', data } }), refusalMs);
    } else {
      const epoch = `e${++subscriptions}`;
      attached.set(params.threadId, epoch);
      const subscription = { id: `s${subscriptions}`, mode: 'snapshot', epoch, startSeq: 1 };
      conn.serverSend({ id, result: { thread: row(params.threadId), subscription } });
      conn.serverSend({
        method: 'thread/snapshot',
        params: { thread: row(params.threadId), items: [], state: { title: 'T' }, hasOlder: false },
        feed: { id: params.threadId, epoch, seq: 1 },
      });
    }
  };
  const accept = async () => {
    const conn = await net.accept();
    const init = JSON.parse(await conn.nextSent());
    conn.serverSend({ id: init.id, result: { ...protocolOptions.initializeResult, serverInstanceId: 's1' } });
    await conn.nextSent();
    const attached = new Map();
    void (async () => {
      for (;;) serve(conn, attached, JSON.parse(await conn.nextSent()));
    })();
    return conn;
  };
  const connecting = connect({
    target: { id: 'local' },
    connector: net,
    clientInfo: protocolOptions.clientInfo,
    capabilities: protocolOptions.capabilities,
    threadReducer: sessionReducer,
    clock: { sleep: () => Promise.resolve() },
    random: () => 0,
  });
  let conn = await accept();
  const client = await connecting;
  const failures = [];
  let syncs = 0;
  const view = createViewManager(client, {
    restored: [],
    wanted: ['t1', 't2'],
    onSynced: () => (syncs += 1),
    syncing() {},
    error: (error) => failures.push(error),
    recycle() {},
    probe() {},
    silentSince: () => false,
  });
  const ctx = {
    sessionsCatalog: { publish() {} },
    sessionInbox: createRemoteSessionInbox({ onGap() {} }),
    viewSettledListeners: new Set(),
    sessionDeletedListeners: new Set(),
    phone: { start: () => new Promise(() => undefined) },
  };
  const router = createProtocolRouter([phoneChatAdapter()], {
    host: {
      ctx,
      client: () => client,
      declareLane() {},
      onClient: (listener) => {
        listener(client);
        return () => undefined;
      },
    },
    started: async () => undefined,
    synced: () => view.synced(),
    appSynced: () => view.appSynced(),
    probe() {},
    silentSince: () => false,
  });
  router.install();
  t.after(async () => {
    view.stop();
    await client.close();
  });
  const shown = [];
  ctx.sessionInbox.subscribe((update) => update.sessionId === 't1' && shown.push(update));
  const retry = () => router.call('prefetchSession', ['t1', undefined, undefined, { retry: true }]);

  await until('the first sync', () => syncs === 1);
  /** The connection ends and the next one has synced. */
  const reconnect = async () => {
    const before = syncs;
    conn.serverClose(1006);
    conn = await accept();
    await until('the sync of the next connection', () => syncs > before);
  };
  return { client, view, router, retry, reconnect, released, shown, failures };
}

test('a thread the PC refuses for good leaves the link synced; its own read fails, and Retry opens it once the PC can, before and after a reconnect', async (t) => {
  const damaged = new Set(['t1']);
  const { client, view, router, retry, reconnect, released, shown, failures } = await phone(t, damaged);
  await assert.rejects(router.call('prefetchSession', ['t1']), /storeDamaged/);
  await assert.rejects(retry(), /storeDamaged/);
  assert.equal(client.threadSubscription('t2').followed, true);
  damaged.clear();
  assert.equal(await retry(), true);
  await until("the thread's first state", () => shown.at(-1)?.snapshot);

  await view.set(['t1']);
  damaged.add('t1');
  await reconnect();
  assert.equal(shown.at(-1).laneEnd, 'gone', 'the page is told that the state it shows has ended');
  damaged.clear();
  assert.equal(await retry(), true);
  await until('the state Retry brings', () => shown.at(-1).snapshot);
  assert.equal(shown.at(-1).frameSource, 'live');

  // The next sync's resume is refused while the client follows the thread by Retry: its pane's end still lets it go.
  damaged.add('t1');
  await view.set(['t1', 't2']);
  assert.equal(client.threadSubscription('t1').followed, true);
  released.length = 0;
  await view.set(['t2']);
  assert.deepEqual(released, ['t1']);
  assert.deepEqual(failures, []);
});

test('a thread only Retry had opened, refused as the client restores it: the wake check of that connection passes, and the next connection syncs', async (t) => {
  const damaged = new Set(['t1']);
  // The view's sync joins the client's restore: every other feed is back before the refusal comes, and the window the client
  // restores holds the one the view asks for.
  const { client, view, router, reconnect, failures } = await phone(t, damaged, 50);
  damaged.clear();
  assert.equal(await router.call('prefetchSession', ['t1', 64, undefined, { retry: true }]), true);
  damaged.add('t1');
  await reconnect();
  assert.equal(client.threadSubscription('t1').followed, false);
  assert.equal(await view.wake(), true, 'the view counts no thread the client gave up');
  await reconnect();
  damaged.clear();
  await reconnect();
  assert.equal(client.threadSubscription('t1').followed, true);
  assert.deepEqual(failures, []);
});

for (const [how, letGo] of [
  ['a Retry the PC refused', ({ retry }) => assert.rejects(retry(), /storeDamaged/)],
  ['an unsubscribe outside the view', ({ client }) => client.unsubscribeThread('t1')],
]) {
  test(`a thread the view opened and the client let go of by ${how}: every later connection syncs, and opens it once the PC can`, async (t) => {
    const damaged = new Set();
    const rig = await phone(t, damaged);
    damaged.add('t1');
    await letGo(rig);
    assert.equal(rig.client.threadSubscription('t1').followed, false);
    await rig.reconnect();
    await rig.reconnect();
    damaged.clear();
    await rig.reconnect();
    assert.equal(rig.client.threadSubscription('t1').followed, true);
    assert.deepEqual(rig.failures, []);
  });
}
