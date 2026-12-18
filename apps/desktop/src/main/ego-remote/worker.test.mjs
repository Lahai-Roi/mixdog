import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';

import { egoBrowserBinaryPath } from './binary.ts';
import { startEgoWorkerBridge } from './worker-bridge.ts';
import { buildEgoWorkerScript, EGO_WORKER_CDP_METHODS } from './worker-script.ts';

/** What `ego-browser nodejs` provides to the worker script: a TaskSpace with one tab and an echoing CDP. */
const STUB_EGO = `
globalThis.ego = {
  calls: [],
  sendCDPMessage(json) {
    const message = JSON.parse(json);
    ego.calls.push(message);
    if (message.method === 'Target.closeTarget') ego.gone = true;
    if (message.method === 'Page.stopLoading') ego.moved = true;
    setImmediate(() => {
      if (message.method === 'Target.attachToTarget') return ego.onCDPMessage(JSON.stringify({ id: message.id, result: { sessionId: 'S1' } }));
      ego.onCDPMessage(JSON.stringify({ id: message.id, result: { echoed: message.method, session: message.sessionId } }));
      if (message.method === 'Page.startScreencast') {
        ego.onCDPMessage(JSON.stringify({ method: 'Page.screencastFrame', sessionId: 'S1', params: { data: 'AAAA', sessionId: 4 } }));
        ego.onCDPMessage(JSON.stringify({ method: 'Page.frameNavigated', sessionId: 'OTHER', params: {} }));
      }
      if (message.method === 'Page.stopLoading') {
        ego.onCDPMessage(JSON.stringify({ method: 'Page.screencastFrame', sessionId: 'S1', params: { data: 'LEAKED', sessionId: 5 } }));
      }
    });
  },
  async listTaskSpaces() { return { taskSpaces: [{ id: 3, name: 'Somebody Else' }, { id: 9, name: 'Freedog Remote' }] }; },
  async createTaskSpace() { throw new Error('the existing space is reused'); },
  async useTaskSpace() {},
  async listTabs() { return { tabs: ego.gone || ego.moved ? [] : [{ targetId: 'T1', title: 'One', url: 'https://one.test/', active: true }] }; },
  async createTab(url) { return { targetId: 'T2' }; },
};
`;

function launch(script) {
  const child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
  child.stdin.end(STUB_EGO + script);
  return child;
}

const request = (port, { method = 'POST', path = '/rpc', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

test('the worker refuses a request with an Origin, a foreign Host or no token, and serves the owner', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'ego-worker-test-'));
  const readyPath = join(directory, 'ready.json');
  const token = 'test-token-1234567890';
  const child = launch(buildEgoWorkerScript({ token, readyPath, parentPid: process.pid }));
  try {
    let port = 0;
    for (let attempt = 0; attempt < 100 && !port; attempt += 1) {
      port = await readFile(readyPath, 'utf8').then(
        (text) => JSON.parse(text).port,
        () => new Promise((resolve) => setTimeout(() => resolve(0), 50))
      );
    }
    assert.ok(port > 0, 'the worker listens');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const rpc = (headers, body = { op: 'status' }) => request(port, { headers, body });

    assert.equal((await rpc({ 'Content-Type': 'application/json' })).status, 401, 'no token');
    assert.equal((await rpc({ ...auth, Authorization: 'Bearer wrong' })).status, 401, 'a wrong token');
    assert.deepEqual(await rpc({ ...auth, Origin: 'https://evil.test' }), {
      status: 403,
      body: { error: 'origin_forbidden' },
    });
    assert.deepEqual(await rpc({ ...auth, Host: 'evil.test' }), { status: 403, body: { error: 'host_forbidden' } });
    assert.deepEqual(await rpc({ ...auth, Host: `localhost:${port}` }), {
      status: 403,
      body: { error: 'host_forbidden' },
    });
    assert.equal((await request(port, { method: 'GET', path: '/events', headers: {} })).status, 401);

    // The owner: only the worker's own TaskSpace is used, and an existing one is reused.
    assert.deepEqual(await rpc(auth), { status: 200, body: { spaceId: 9 } });
    const tabs = await rpc(auth, { op: 'tabs' });
    assert.deepEqual(tabs.body.tabs, [{ targetId: 'T1', title: 'One', url: 'https://one.test/', active: true }]);
    assert.deepEqual((await rpc(auth, { op: 'createTab', url: 'about:blank' })).body, { targetId: 'T2' });
    assert.equal((await rpc(auth, { op: 'nonsense' })).status, 404);

    // CDP: an allowed method on a tab of the space; a forbidden method, and a target outside the space, are refused.
    const cdp = (targetId, method) => rpc(auth, { op: 'cdp', targetId, method, params: {} });
    assert.deepEqual((await cdp('T1', 'Page.reload')).body, { result: { echoed: 'Page.reload', session: 'S1' } });
    assert.equal((await cdp('T1', 'Runtime.evaluate')).status, 403);
    assert.equal((await cdp('Tother', 'Page.reload')).status, 404);
    for (const method of EGO_WORKER_CDP_METHODS) assert.ok(!/^(Runtime|Network|Storage|Browser)\./u.test(method));

    // A tab that has left the space after it was attached loses its session: no command reaches it any more.
    assert.equal((await cdp('T1', 'Page.reload')).status, 200);
    assert.equal((await rpc(auth, { op: 'closeTab', targetId: 'T1' })).status, 200);
    assert.equal((await cdp('T1', 'Page.reload')).status, 404, 'a cached session is not trusted');
    assert.equal((await rpc(auth, { op: 'closeTab', targetId: 'T1' })).status, 404);
  } finally {
    child.kill();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the bridge runs the fixed command with no shell and no window, relays events, and cleans up', async () => {
  const spawned = [];
  const bridge = await startEgoWorkerBridge({
    command: 'ego-browser-stand-in',
    spawnImpl: (command, args, options) => {
      spawned.push([command, args, options]);
      const child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
      return {
        stdin: { on: () => undefined, end: (script) => child.stdin.end(STUB_EGO + script) },
        get exitCode() {
          return child.exitCode;
        },
        on: (event, listener) => child.on(event, listener),
        kill: () => child.kill(),
      };
    },
  });
  assert.equal(spawned.length, 1);
  const [command, args, options] = spawned[0];
  assert.equal(command, 'ego-browser-stand-in');
  assert.deepEqual(args, ['nodejs']);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.ok(!Object.keys(options.env).some((key) => /token|secret|key/iu.test(key)), 'a minimal environment');

  assert.deepEqual(await bridge.request('status'), { spaceId: 9 });
  const events = [];
  bridge.onEvent((event) => events.push(event));
  await bridge.request('cdp', { targetId: 'T1', method: 'Page.startScreencast', params: {} });
  const deadline = Date.now() + 5_000;
  while (!events.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, [
    { targetId: 'T1', method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 4 } },
  ]);
  // If the streaming tab moves out of Freedog Remote without detaching S1, cdp commands detect it, evict S1, and subsequent frames are dropped.
  await bridge.request('cdp', { targetId: 'T1', method: 'Page.stopLoading', params: {} });
  await assert.rejects(
    bridge.request('cdp', { targetId: 'T1', method: 'Page.screencastFrameAck', params: { sessionId: 5 } }),
    /target_not_in_space/
  );
  const afterEvict = events.length;
  await bridge.request('tabs');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(events.length, afterEvict, 'frames after eviction must never be forwarded');
  await bridge.dispose();
  await assert.rejects(bridge.request('status'), /not running/);
});

test('a worker that never answers is given up on, and its process is ended', async () => {
  let killed = false;
  await assert.rejects(
    startEgoWorkerBridge({
      command: 'ego-browser-stand-in',
      readyTimeoutMs: 150,
      spawnImpl: () => ({
        stdin: { on: () => undefined, end: () => undefined },
        exitCode: null,
        on: () => undefined,
        kill: () => {
          killed = true;
          return true;
        },
      }),
    }),
    /did not become ready/
  );
  assert.equal(killed, true);
});

test('the only binary is the one under the user’s Ego install directory', () => {
  assert.equal(
    egoBrowserBinaryPath('/home/u', 'linux').replaceAll('\\', '/'),
    '/home/u/.local/share/ego/active_version_dir/ego-browser'
  );
  assert.equal(
    egoBrowserBinaryPath('C:\\Users\\u', 'win32')
      .replaceAll('\\', '/')
      .endsWith('.local/share/ego/active_version_dir/ego-browser.exe'),
    true
  );
});

test('dispose sets disposed immediately, aborts hung shutdown quickly, kills child, and never fires onExit', async () => {
  const { writeFile } = await import('node:fs/promises');
  const { EventEmitter } = await import('node:events');
  let killed = 0;
  let exitEvents = 0;
  const started = Date.now();
  const bridge = await startEgoWorkerBridge({
    command: 'ego-browser-stand-in',
    spawnImpl: () => {
      const ee = new EventEmitter();
      return Object.assign(ee, {
        stdin: {
          on: () => undefined,
          end: (script) => {
            const match = /"readyPath":"([^"]+)"/.exec(script);
            if (match) {
              const readyPath = JSON.parse(`"${match[1]}"`);
              void writeFile(readyPath, JSON.stringify({ port: 43210, pid: process.pid }));
            }
          },
        },
        exitCode: null,
        kill: () => {
          killed += 1;
          ee.emit('exit');
          return true;
        },
      });
    },
    fetchImpl: (_url, init = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  bridge.onExit(() => {
    exitEvents += 1;
  });
  await Promise.all([bridge.dispose(), bridge.dispose()]);
  const elapsed = Date.now() - started;
  assert.equal(killed, 1);
  assert.equal(exitEvents, 0);
  assert.ok(elapsed < 800, `dispose took too long: ${elapsed}ms`);
});

test('worker filters CDP events by allowlist, avoids listTabs per event, and emits Ego.sessionInvalidated', async () => {
  const customStub = `
    globalThis.ego = {
      listTabsCalls: 0,
      failListTabs: false,
      sendCDPMessage(json) {
        const msg = JSON.parse(json);
        setImmediate(() => {
          if (msg.method === 'Target.attachToTarget') {
            return ego.onCDPMessage(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
          }
          ego.onCDPMessage(JSON.stringify({ id: msg.id, result: {} }));
          if (msg.method === 'Page.startScreencast') {
            ego.onCDPMessage(JSON.stringify({ method: 'Network.requestWillBeSent', sessionId: 'S1', params: { requestId: '1' } }));
            ego.onCDPMessage(JSON.stringify({ method: 'Page.lifecycleEvent', sessionId: 'S1', params: { name: 'load' } }));
            ego.onCDPMessage(JSON.stringify({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'hi' } }));
            ego.onCDPMessage(JSON.stringify({ method: 'Page.screencastFrame', sessionId: 'S1', params: { data: 'BBBB', sessionId: 1 } }));
          }
          if (msg.method === 'Page.reload') {
            ego.failListTabs = true;
          }
        });
      },
      async listTaskSpaces() { return { taskSpaces: [{ id: 9, name: 'Freedog Remote' }] }; },
      async createTaskSpace() { return { id: 9 }; },
      async useTaskSpace() {},
      async listTabs() {
        ego.listTabsCalls += 1;
        if (ego.failListTabs) throw new Error('transient');
        return { tabs: [{ targetId: 'T1', title: 'One', url: 'https://one.test/', active: true }] };
      },
      async createTab() { return { targetId: 'T2' }; },
    };
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
  const bridge = await startEgoWorkerBridge({
    command: 'stub',
    spawnImpl: () => ({
      stdin: { on: () => undefined, end: (script) => child.stdin.end(customStub + script) },
      get exitCode() {
        return child.exitCode;
      },
      on: (event, listener) => child.on(event, listener),
      kill: () => child.kill(),
    }),
  });
  try {
    const events = [];
    bridge.onEvent((event) => events.push(event));
    await bridge.request('cdp', { targetId: 'T1', method: 'Page.startScreencast', params: {} });
    const deadline = Date.now() + 3000;
    while (events.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      events.map((e) => e.method),
      ['Page.javascriptDialogOpening', 'Page.screencastFrame']
    );
    await bridge.request('cdp', { targetId: 'T1', method: 'Page.reload', params: {} });
    await assert.rejects(bridge.request('tabs'), /ego_unavailable/);
    const invDeadline = Date.now() + 3000;
    while (!events.some((e) => e.method === 'Ego.sessionInvalidated') && Date.now() < invDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(events.some((e) => e.method === 'Ego.sessionInvalidated' && e.targetId === 'T1'), true);
  } finally {
    await bridge.dispose();
  }
});

test('worker exits cleanly with code 1 when globalThis.ego is missing', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'ego-missing-api-'));
  const readyPath = join(directory, 'ready.json');
  const child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  child.stdin.end(buildEgoWorkerScript({ token: 't', readyPath, parentPid: process.pid }));
  const [code] = await new Promise((resolve) => child.once('exit', (...args) => resolve(args)));
  await rm(directory, { recursive: true, force: true });
  assert.equal(code, 1);
  assert.match(stderr, /ego worker: ego API missing/);
  assert.doesNotMatch(stderr, /ReferenceError/);
});
