export interface EgoWorkerConfig {
  /** Bearer secret of this launch; it travels only inside the script piped to the worker's stdin. */
  token: string;
  /** Where the worker writes `{port, pid}` once it listens. */
  readyPath: string;
  /** The desktop's pid: the worker exits when it is gone. */
  parentPid: number;
}

/** The TaskSpace this desktop owns inside Ego Lite; no other space is listed, taken over or closed. */
export const EGO_REMOTE_SPACE_NAME = 'Freedog Remote';

/** The only CDP methods the worker relays. */
export const EGO_WORKER_CDP_METHODS = [
  'Page.enable',
  'Page.startScreencast',
  'Page.stopScreencast',
  'Page.screencastFrameAck',
  'Page.navigate',
  'Page.reload',
  'Page.stopLoading',
  'Page.getNavigationHistory',
  'Page.getFrameTree',
  'Page.navigateToHistoryEntry',
  'Page.handleJavaScriptDialog',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Input.imeSetComposition',
] as const;

/** The only CDP events the worker forwards to the host. */
export const EGO_WORKER_CDP_EVENTS = [
  'Page.screencastFrame',
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Page.frameStartedLoading',
  'Page.frameStoppedLoading',
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
] as const;

const WORKER_BODY = String.raw`
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const HOST = '127.0.0.1';
const CDP_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 262144;
const ALLOWED_CDP = new Set(CONFIG.cdpMethods);
const ALLOWED_CDP_EVENTS = new Set(CONFIG.cdpEvents);
const ego = globalThis.ego;
if (!ego || typeof ego.sendCDPMessage !== 'function') {
  process.stderr.write('ego worker: ego API missing\n');
  process.exit(1);
}
class WorkerError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status || 500;
  }
}

let spaceId = null;
let nextId = 1;
const pending = new Map();
const sessionByTarget = new Map();
const targetBySession = new Map();
const clients = new Set();

function broadcast(event) {
  const line = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const client of clients) {
    try { client.write(line); } catch {}
  }
}

function forgetSession(sessionId) {
  const targetId = targetBySession.get(sessionId);
  targetBySession.delete(sessionId);
  if (targetId !== undefined && sessionByTarget.get(targetId) === sessionId) sessionByTarget.delete(targetId);
  return targetId;
}

ego.onCDPMessage = (raw) => {
  let message;
  try { message = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return; }
  if (!message || typeof message !== 'object') return;
  if (typeof message.id === 'number' && pending.has(message.id)) {
    const entry = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(String((message.error && message.error.message) || 'cdp_error')));
    else entry.resolve(message.result);
    return;
  }
  if (typeof message.method !== 'string') return;
  if (message.method === 'Target.detachedFromTarget' && message.params) {
    const targetId = forgetSession(String(message.params.sessionId || ''));
    if (targetId !== undefined) broadcast({ targetId, method: 'Ego.sessionInvalidated', params: {} });
    return;
  }
  if (!ALLOWED_CDP_EVENTS.has(message.method)) return;
  const sessionId = message.sessionId;
  const targetId = targetBySession.get(sessionId);
  if (targetId === undefined) return;
  broadcast({ targetId, method: message.method, params: message.params || {} });
};
ego.onSendCDPMessageError = () => {};

function sendCDP(method, params, sessionId) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('cdp_timeout'));
    }, CDP_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    const message = { id, method, params: params || {} };
    if (sessionId) message.sessionId = sessionId;
    const json = JSON.stringify(message);
    try {
      if (ego.sendCDPMessage.length === 1) ego.sendCDPMessage(json);
      else ego.sendCDPMessage(spaceId, json);
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}

let chain = Promise.resolve();
function exclusive(work) {
  const run = chain.then(work, work);
  chain = run.catch(() => {});
  return run;
}

async function ensureSpace() {
  if (spaceId !== null) return spaceId;
  let listed;
  try {
    listed = await ego.listTaskSpaces();
  } catch {
    throw new WorkerError('ego_unavailable', 502);
  }
  const spaces = listed && Array.isArray(listed.taskSpaces) ? listed.taskSpaces : [];
  const found = spaces.find((space) => space && String(space.name) === CONFIG.spaceName);
  let id = found ? Number(found.id) : NaN;
  if (!Number.isSafeInteger(id)) {
    let created;
    try {
      created = await ego.createTaskSpace(CONFIG.spaceName);
    } catch {
      throw new WorkerError('ego_unavailable', 502);
    }
    id = Number(created && (created.id !== undefined ? created.id : created.spaceId));
  }
  if (!Number.isSafeInteger(id)) throw new WorkerError('space_unavailable', 502);
  spaceId = id;
  return id;
}

async function listTabsUnlocked() {
  const id = await ensureSpace();
  let result;
  try {
    await ego.useTaskSpace(id);
    result = await ego.listTabs();
  } catch {
    const invalidated = [...sessionByTarget.keys()];
    spaceId = null;
    sessionByTarget.clear();
    targetBySession.clear();
    for (const targetId of invalidated) broadcast({ targetId, method: 'Ego.sessionInvalidated', params: {} });
    throw new WorkerError('ego_unavailable', 502);
  }
  const list = Array.isArray(result) ? result : result && Array.isArray(result.tabs) ? result.tabs : [];
  const mapped = list
    .map((tab) => ({
      targetId: String((tab && tab.targetId) || ''),
      title: String((tab && tab.title) || ''),
      url: String((tab && tab.url) || ''),
      active: Boolean(tab && tab.active),
    }))
    .filter((tab) => tab.targetId);
  const liveIds = new Set(mapped.map((tab) => tab.targetId));
  for (const targetId of [...sessionByTarget.keys()]) {
    if (!liveIds.has(targetId)) evict(targetId);
  }
  return mapped;
}

/** The worker's own tabs only: a tab that has left the TaskSpace loses its session at its next command. */
function evict(targetId) {
  const sessionId = sessionByTarget.get(targetId);
  if (sessionId === undefined) return;
  forgetSession(sessionId);
  sendCDP('Target.detachFromTarget', { sessionId }).catch(() => {});
}

function ensureSession(targetId) {
  if (typeof targetId !== 'string' || !targetId) throw new WorkerError('invalid_target', 400);
  return exclusive(async () => {
    const tabs = await listTabsUnlocked();
    if (!tabs.some((tab) => tab.targetId === targetId)) {
      evict(targetId);
      throw new WorkerError('target_not_in_space', 404);
    }
    const cached = sessionByTarget.get(targetId);
    if (cached) return cached;
    const attached = await sendCDP('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = attached && attached.sessionId ? String(attached.sessionId) : '';
    if (!sessionId) throw new WorkerError('attach_failed', 502);
    sessionByTarget.set(targetId, sessionId);
    targetBySession.set(sessionId, targetId);
    await sendCDP('Page.enable', {}, sessionId).catch(() => {});
    return sessionId;
  });
}

const OPS = {
  status: async () => ({ spaceId: await ensureSpace() }),
  tabs: async () => ({ tabs: await exclusive(listTabsUnlocked) }),
  createTab: (body) =>
    exclusive(async () => {
      const id = await ensureSpace();
      let result;
      try {
        await ego.useTaskSpace(id);
        result = typeof body.url === 'string' ? await ego.createTab(body.url) : await ego.createTab();
      } catch {
        throw new WorkerError('ego_unavailable', 502);
      }
      const targetId = String((result && result.targetId) || '');
      if (!targetId) throw new WorkerError('create_failed', 502);
      return { targetId };
    }),
  closeTab: async (body) => {
    await ensureSession(body.targetId);
    await sendCDP('Target.closeTarget', { targetId: body.targetId });
    return {};
  },
  cdp: async (body) => {
    if (!ALLOWED_CDP.has(body.method)) throw new WorkerError('cdp_method_forbidden', 403);
    const sessionId = await ensureSession(body.targetId);
    const result = await sendCDP(body.method, body.params, sessionId);
    return { result: result === undefined ? null : result };
  },
  shutdown: async () => {
    setTimeout(() => process.exit(0), 50).unref();
    return {};
  },
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function authorized(header) {
  if (typeof header !== 'string') return false;
  const actual = Buffer.from(header, 'utf8');
  const expected = Buffer.from('Bearer ' + CONFIG.token, 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new WorkerError('payload_too_large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const value = text ? JSON.parse(text) : {};
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('shape');
        resolve(value);
      } catch {
        reject(new WorkerError('invalid_json', 400));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'origin_forbidden' });
    if (req.headers.host !== HOST + ':' + server.address().port) return sendJson(res, 403, { error: 'host_forbidden' });
    if (!authorized(req.headers.authorization)) return sendJson(res, 401, { error: 'unauthorized' });
    const pathname = new URL(req.url || '/', 'http://' + HOST).pathname;
    if (req.method === 'GET' && pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return undefined;
    }
    if (req.method === 'POST' && pathname === '/rpc') {
      const body = await readJson(req);
      const op = typeof body.op === 'string' && Object.hasOwn(OPS, body.op) ? OPS[body.op] : null;
      if (!op) return sendJson(res, 404, { error: 'unknown_op' });
      return sendJson(res, 200, await op(body));
    }
    return sendJson(res, 404, { error: 'not_found' });
  } catch (error) {
    const status = error instanceof WorkerError ? error.status : 500;
    const code = error instanceof WorkerError ? error.code : String((error && error.message) || error);
    try { sendJson(res, status, { error: code }); } catch {}
    return undefined;
  }
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, HOST, resolve);
});

const ready = CONFIG.readyPath + '.' + crypto.randomUUID() + '.tmp';
fs.writeFileSync(ready, JSON.stringify({ port: server.address().port, pid: process.pid }), { mode: 0o600 });
fs.renameSync(ready, CONFIG.readyPath);

setInterval(() => {
  for (const client of clients) {
    try { client.write(': ping\n\n'); } catch {}
  }
  try {
    process.kill(CONFIG.parentPid, 0);
  } catch (error) {
    if (error && error.code === 'ESRCH') process.exit(0);
  }
}, 5000);
`;

/** The ES module `ego-browser nodejs` runs: a loopback JSON-RPC and event bridge to the worker-owned TaskSpace. */
export function buildEgoWorkerScript(config: EgoWorkerConfig): string {
  const settings = {
    ...config,
    spaceName: EGO_REMOTE_SPACE_NAME,
    cdpMethods: EGO_WORKER_CDP_METHODS,
    cdpEvents: EGO_WORKER_CDP_EVENTS,
  };
  return `const CONFIG = ${JSON.stringify(settings)};\n${WORKER_BODY}`;
}
