import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';

import { FOCUS_COMMANDS } from '../browser/remote-field.ts';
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
    // The focused field's read: its own scripts run, word for word, and no other.
    for (const [method, runs] of Object.entries(FOCUS_COMMANDS)) {
      const read = (params, targetId = 'T1') => rpc(auth, { op: 'cdp', targetId, method, params });
      assert.equal((await read(runs ? { [runs.param]: runs.script } : {})).status, 200, method);
      assert.equal((await read(runs ? { [runs.param]: runs.script } : {}, 'Tother')).status, 404, method);
      if (!runs) continue;
      for (const params of [{}, null, { [runs.param]: 'document.cookie' }, { [runs.param]: `${runs.script};1` }]) {
        assert.equal((await read(params)).status, 403, method);
      }
    }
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

/** An Ego Lite with several TaskSpaces; `Page.reload` on T1 makes the agent's space the user's, `Page.stopLoading`
 *  makes it stop answering, `Page.handleJavaScriptDialog` hands the own space to the user, `Page.getFrameTree` answers what was called so far. As the real one, `sendCDPMessage` declares no
 *  parameters and takes the space first. */
const SPACES_EGO = `
  const spaces = [
    { id: 0, name: '', createdBy: 'user', ownership: 'user' },
    { id: 2, name: 'kept by the user', createdBy: 'agent', ownership: 'user' },
    { id: 3, name: 'opened by the user', createdBy: 'user', ownership: 'agent' },
    { id: 4, name: 'copyedit', createdBy: 'agent', ownership: 'agent' },
    { id: 5, name: 'research', createdBy: 'agent', ownership: 'agent' },
    { id: 7, name: 'handed to the user', createdBy: 'agent', ownership: 'agentDelegatedToUser' },
    { id: 6, name: 'unknown', createdBy: 'agent', ownership: 'somethingNew' },
    { id: 1, name: 'Freedog Remote', createdBy: 'user', ownership: 'agent' },
    { id: 8, name: 'Freedog Remote', createdBy: 'agent', ownership: 'agentDelegatedToUser' },
    { id: 9, name: 'Freedog Remote', createdBy: 'agent', ownership: 'agent' },
  ];
  const tabsBySpace = { 0: 'P0', 2: 'P2', 3: 'P3', 4: 'A4', 5: 'A5', 6: 'P6', 7: 'P7', 9: 'T1', 10: 'T10' };
  let used = null, silent = null, serial = 0;
  const entered = new Set(), sent = [];
  globalThis.ego = {
    sendCDPMessage(...args) {
      const [space, json] = args;
      const message = JSON.parse(json);
      sent.push([space, message.method, message.params.targetId ?? message.sessionId ?? '']);
      if (message.method === 'Page.reload') spaces.find((entry) => entry.id === 4).ownership = 'user';
      if (message.method === 'Page.stopLoading') silent = 4;
      if (message.method === 'Page.handleJavaScriptDialog') {
        spaces.find((entry) => entry.id === 9).ownership = 'agentDelegatedToUser';
        entered.clear();
      }
      const result = message.method === 'Target.attachToTarget' ? { sessionId: 'S' + ++serial }
        : message.method === 'Page.getFrameTree' ? { entered: [...entered], sent: [...sent] } : {};
      setImmediate(() => {
        ego.onCDPMessage(JSON.stringify({ id: message.id, result }));
        if (message.method !== 'Page.startScreencast') return;
        ego.onCDPMessage(JSON.stringify({ method: 'Page.screencastFrame', sessionId: message.sessionId, params: {} }));
      });
    },
    async listTaskSpaces() { return { taskSpaces: spaces.map((entry) => ({ ...entry })) }; },
    async createTaskSpace(name) {
      if (spaces.some((entry) => entry.name === name && entry.createdBy === 'agent' && entry.ownership === 'agent')) throw new Error('the existing space is reused');
      spaces.push({ id: 10, name, createdBy: 'agent', ownership: 'agent' });
      return { id: 10 };
    },
    async useTaskSpace(id) { entered.add(id); used = id; },
    async listTabs() { return used === silent ? { error: 'manual_takeover' } : { tabs: [{ targetId: tabsBySpace[used], title: 't' + used, url: 'https://s' + used + '.test/', active: true }] }; },
    async createTab() { return { targetId: 'T2' }; },
  };
`;

async function spacesBridge() {
  const child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const bridge = await startEgoWorkerBridge({
    command: 'stub',
    spawnImpl: () => ({
      stdin: { on: () => undefined, end: (script) => child.stdin.end(SPACES_EGO + script) },
      get exitCode() {
        return child.exitCode;
      },
      on: (event, listener) => child.on(event, listener),
      kill: () => child.kill(),
    }),
  });
  const cdp = async (targetId, method, space) =>
    (await bridge.request('cdp', { targetId, space, method, params: {} })).result;
  return { bridge, cdp, seen: () => cdp('T1', 'Page.getFrameTree') };
}

test('only the spaces agents work in are listed beside the own one; the user’s are never entered', async () => {
  const { bridge, cdp, seen } = await spacesBridge();
  try {
    const { tabs, unanswered } = await bridge.request('tabs');
    assert.deepEqual(
      tabs.map((tab) => [tab.targetId, tab.agent]),
      [
        ['T1', undefined],
        ['A4', { spaceId: 4, name: 'copyedit' }],
        ['A5', { spaceId: 5, name: 'research' }],
      ]
    );
    assert.deepEqual(unanswered, []);
    for (const target of ['P0', 'P2', 'P3', 'P6', 'P7']) {
      await assert.rejects(cdp(target, 'Page.startScreencast'), /target_not_in_space/);
      const space = Number(target.slice(1));
      await assert.rejects(cdp(target, 'Page.startScreencast', space), /target_not_in_space/);
    }
    assert.deepEqual((await seen()).entered.sort(), [4, 5, 9]);
  } finally {
    await bridge.dispose();
  }
});

test('an agent tab is addressed through its own space, never closed or resized, and let go on detach', async () => {
  const { bridge, cdp, seen } = await spacesBridge();
  try {
    // Before the tabs were ever listed: the space a request names, not what was listed, decides.
    await assert.rejects(cdp('A4', 'Page.startScreencast'), /target_not_in_space/, 'not a tab of the own space');
    await assert.rejects(cdp('A4', 'Emulation.setDeviceMetricsOverride'), /target_not_in_space/);
    await assert.rejects(bridge.request('closeTab', { targetId: 'A4' }), /target_not_in_space/);
    await assert.rejects(cdp('A4', 'Page.startScreencast', 5), /target_not_in_space/, 'nor of another agent’s');
    // Only the start of a picture opens a session: input that comes after a view has ended does not.
    for (const method of ['Page.screencastFrameAck', 'Input.dispatchMouseEvent', 'Page.navigate']) {
      await assert.rejects(cdp('A4', method, 4), /no_session/, method);
    }
    await cdp('A4', 'Page.startScreencast', 4);
    await assert.rejects(cdp('A4', 'Emulation.setDeviceMetricsOverride', 4), /agent_tab_protected/);
    await assert.rejects(cdp('A4', 'Emulation.clearDeviceMetricsOverride', 4), /agent_tab_protected/);
    await assert.rejects(bridge.request('closeTab', { targetId: 'A4', space: 4 }), /agent_tab_protected/);
    await cdp('A4', 'Page.screencastFrameAck', 4);
    await bridge.request('detach', { targetId: 'A4', space: 5 });
    await cdp('A4', 'Input.dispatchMouseEvent', 4);
    await bridge.request('detach', { targetId: 'A4', space: 4 });
    const { sent } = await seen();
    assert.deepEqual(
      sent.filter(([space, method]) => space === 4 && method !== 'Page.enable').map(([, method]) => method),
      [
        'Target.attachToTarget',
        'Page.startScreencast',
        'Page.screencastFrameAck',
        'Input.dispatchMouseEvent',
        'Target.detachFromTarget',
      ]
    );
    assert.ok(!sent.some(([, method]) => method === 'Target.closeTarget' || method.startsWith('Emulation.')));
  } finally {
    await bridge.dispose();
  }
});

test('an agent space that stops answering keeps its session; one that became the user’s loses it at once', async () => {
  const { bridge, cdp, seen } = await spacesBridge();
  try {
    await cdp('A4', 'Page.startScreencast', 4);
    await cdp('T1', 'Page.stopLoading');
    const { tabs, unanswered } = await bridge.request('tabs');
    assert.deepEqual([tabs.map((tab) => tab.targetId), unanswered], [['T1', 'A5'], [4]]);
    await cdp('A4', 'Page.screencastFrameAck', 4);
    await cdp('T1', 'Page.reload');
    const before = (await seen()).sent.length;
    await assert.rejects(cdp('A4', 'Input.insertText', 4), /target_not_in_space/);
    const after = (await seen()).sent.slice(before).filter(([space]) => space === 4);
    assert.deepEqual(
      after.map(([, method]) => method),
      ['Target.detachFromTarget']
    );
  } finally {
    await bridge.dispose();
  }
});

test('the own space is not entered again once the PC user has taken it over', async () => {
  for (const next of ['createTab', 'tabs', 'cdp']) {
    const { bridge, cdp } = await spacesBridge();
    try {
      const events = [];
      bridge.onEvent(({ targetId, space, method }) => events.push([targetId, space, method]));
      await cdp('T1', 'Page.handleJavaScriptDialog');
      if (next === 'cdp') await assert.rejects(cdp('T1', 'Input.insertText'), /target_not_in_space/);
      else await bridge.request(next);
      const { tabs } = await bridge.request('tabs');
      assert.deepEqual(
        tabs.map((tab) => tab.targetId),
        ['T10', 'A4', 'A5'],
        next
      );
      const { entered, sent } = await cdp('T10', 'Page.getFrameTree');
      assert.ok(entered.includes(10) && !entered.includes(9), next);
      assert.deepEqual(
        sent.filter(([space]) => space === 9).map(([, method]) => method),
        ['Target.attachToTarget', 'Page.enable', 'Page.handleJavaScriptDialog', 'Target.detachFromTarget']
      );
      const deadline = Date.now() + 3_000;
      while (!events.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(events, [['T1', undefined, 'Ego.sessionInvalidated']]);
    } finally {
      await bridge.dispose();
    }
  }
});

test('an event of an agent’s page names its space, one of an own page none', async () => {
  const { bridge, cdp } = await spacesBridge();
  try {
    const events = [];
    bridge.onEvent(({ targetId, space, method }) => events.push([targetId, space, method]));
    await cdp('T1', 'Page.startScreencast');
    await cdp('A4', 'Page.startScreencast', 4);
    const deadline = Date.now() + 3_000;
    while (events.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(events, [
      ['T1', undefined, 'Page.screencastFrame'],
      ['A4', 4, 'Page.screencastFrame'],
    ]);
  } finally {
    await bridge.dispose();
  }
});

test('B7/B1/B6: tabs poll lists spaces once, own tabs keep only Page.stopScreencast light, and key/cancelKey ops are removed', async () => {
  const COUNTING_EGO = `
    const spaces = [
      { id: 4, name: 'copyedit', createdBy: 'agent', ownership: 'agent' },
      { id: 9, name: 'Freedog Remote', createdBy: 'agent', ownership: 'agent' },
    ];
    const counts = { listTaskSpaces: 0, useTaskSpace: 0, listTabs: 0 };
    const sent = [];
    let used = null, serial = 0, releaseHold = null;
    globalThis.ego = {
      sendCDPMessage(...args) {
        const [space, json] = args;
        const message = JSON.parse(json);
        sent.push([space, message.method, message.params]);
        const reply = (result = {}) => ego.onCDPMessage(JSON.stringify({ id: message.id, result }));
        if (message.method === 'Target.attachToTarget') {
          setImmediate(() => reply({ sessionId: 'S' + ++serial }));
          return;
        }
        if (message.method === 'Page.getFrameTree') {
          setImmediate(() => reply({ counts: { ...counts }, sent: [...sent] }));
          return;
        }
        if (message.method === 'Page.stopLoading') {
          spaces.find((s) => s.id === 9).ownership = 'agentDelegatedToUser';
          setImmediate(() => reply({}));
          return;
        }
        if (message.method === 'Input.dispatchKeyEvent' && message.params?.type === 'rawKeyDown' && message.params?.key === 'Hold') {
          releaseHold = () => reply({});
          return;
        }
        if (message.method === 'Page.reload' && releaseHold) {
          const fn = releaseHold;
          releaseHold = null;
          setImmediate(() => { fn(); reply({}); });
          return;
        }
        setImmediate(() => reply({}));
      },
      async listTaskSpaces() {
        counts.listTaskSpaces += 1;
        return { taskSpaces: spaces.map((s) => ({ ...s })) };
      },
      async createTaskSpace(name) {
        spaces.push({ id: 10, name, createdBy: 'agent', ownership: 'agent' });
        return { id: 10 };
      },
      async useTaskSpace(id) {
        counts.useTaskSpace += 1;
        used = id;
      },
      async listTabs() {
        counts.listTabs += 1;
        return { tabs: [{ targetId: used === 4 ? 'A4' : used === 9 ? 'T1' : 'T10', title: 't', url: 'https://x.test/', active: true }] };
      },
      async createTab() { return { targetId: 'T2' }; },
    };
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const bridge = await startEgoWorkerBridge({
    command: 'stub',
    spawnImpl: () => ({
      stdin: { on: () => undefined, end: (script) => child.stdin.end(COUNTING_EGO + script) },
      get exitCode() {
        return child.exitCode;
      },
      on: (event, listener) => child.on(event, listener),
      kill: () => child.kill(),
    }),
  });
  try {
    const stats = async () => (await bridge.request('cdp', { targetId: 'T1', method: 'Page.getFrameTree', params: {} })).result;
    // B7: one tabs poll calls listTaskSpaces once, not twice (stats() itself adds 1 full own-tab check).
    await bridge.request('tabs');
    await bridge.request('cdp', { targetId: 'T1', method: 'Page.startScreencast', params: {} });
    const beforePoll = (await stats()).counts;
    await bridge.request('tabs');
    const afterPoll = (await stats()).counts;
    assert.equal(afterPoll.listTaskSpaces - beforePoll.listTaskSpaces, 2, 'B7: one listTaskSpaces for tabs poll (+1 for stats)');

    // B1 (item 6): on own tabs only Page.stopScreencast stays light; acks, focus reads, history and frame-tree all re-check ownership.
    const beforeStop = (await stats()).counts;
    await bridge.request('cdp', { targetId: 'T1', method: 'Page.stopScreencast', params: {} });
    const afterStop = (await stats()).counts;
    // Reading stats() itself calls Page.getFrameTree (1 full check); Page.stopScreencast added 0 of its own.
    assert.equal(afterStop.listTaskSpaces - beforeStop.listTaskSpaces, 1, 'Page.stopScreencast is light on own tab');
    assert.equal(afterStop.listTabs - beforeStop.listTabs, 1, 'Page.stopScreencast skips listTabs on own tab');

    // B6 (item 7): batched key / cancelKey ops are removed; every key event goes via cdp with its own check.
    await assert.rejects(
      bridge.request('key', { targetId: 'T1', events: [{ type: 'rawKeyDown', key: 'a' }] }),
      /unknown_op/
    );
    await assert.rejects(bridge.request('cancelKey', { keyId: 1 }), /unknown_op/);

    // B1 (item 6): the moment the PC user takes over the own space, ack, focus read, history and frame-tree are refused at once without waiting for tabs poll.
    const evalSpec = FOCUS_COMMANDS['Runtime.evaluate'];
    await bridge.request('cdp', { targetId: 'T1', method: 'Page.stopLoading', params: {} });
    for (const req of [
      { targetId: 'T1', method: 'Page.screencastFrameAck', params: { sessionId: 9 } },
      { targetId: 'T1', method: 'Runtime.evaluate', params: { [evalSpec.param]: evalSpec.script } },
      { targetId: 'T1', method: 'Page.getNavigationHistory', params: {} },
      { targetId: 'T1', method: 'Page.getFrameTree', params: {} },
    ]) {
      await assert.rejects(bridge.request('cdp', req), /target_not_in_space/, `${req.method} refused immediately`);
    }
  } finally {
    await bridge.dispose();
  }
});
