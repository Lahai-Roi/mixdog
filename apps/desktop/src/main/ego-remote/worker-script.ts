import { FOCUS_COMMANDS } from '../browser/remote-field';

export interface EgoWorkerConfig {
  /** Bearer secret of this launch; it travels only inside the script piped to the worker's stdin. */
  token: string;
  /** Where the worker writes `{port, pid}` once it listens. */
  readyPath: string;
  /** The desktop's pid: the worker exits when it is gone. */
  parentPid: number;
}

/** The TaskSpace this desktop owns inside Ego Lite. The spaces agents work in are listed beside it, never resized or
 *  closed; every other space (the PC user's own) is neither listed nor entered. */
export const EGO_REMOTE_SPACE_NAME = 'Freedog Remote';

/** The CDP methods the worker relays, beside the focused field's read (`FOCUS_COMMANDS`). */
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

/** What the worker relays to an agent's tab without looking its space up again: a frame's ack and plain reads, on a
 *  session a full check opened and every tab poll re-checks. */
export const EGO_WORKER_CDP_LIGHT_METHODS = [
  'Page.screencastFrameAck',
  'Page.stopScreencast',
  'Page.getNavigationHistory',
  'Page.getFrameTree',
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
const LIGHT_CDP = new Set(CONFIG.cdpLightMethods);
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
/** targetId -> {sessionId, space}: the space a session was attached through is the one its messages name. */
const sessionByTarget = new Map();
/** sessionId -> {targetId, space} */
const targetBySession = new Map();
const clients = new Set();

function broadcast(event) {
  const line = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const client of clients) {
    try { client.write(line); } catch {}
  }
}

function forgetSession(sessionId) {
  const held = targetBySession.get(sessionId);
  targetBySession.delete(sessionId);
  if (held !== undefined && sessionByTarget.get(held.targetId)?.sessionId === sessionId) {
    sessionByTarget.delete(held.targetId);
  }
  return held;
}

/** How an event names its tab: an agent's with its space. */
const eventAddress = ({ targetId, space }) => (space === spaceId ? { targetId } : { targetId, space });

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
    const held = forgetSession(String(message.params.sessionId || ''));
    if (held !== undefined) broadcast({ ...eventAddress(held), method: 'Ego.sessionInvalidated', params: {} });
    return;
  }
  if (!ALLOWED_CDP_EVENTS.has(message.method)) return;
  const held = targetBySession.get(message.sessionId);
  if (held === undefined) return;
  broadcast({ ...eventAddress(held), method: message.method, params: message.params || {} });
};
ego.onSendCDPMessageError = () => {};

/** Whether a message can name its space: without that an agent's tab cannot be addressed, and none is listed. */
const addressesSpaces = ego.sendCDPMessage.length !== 1;

function sendCDP(method, params, sessionId, space = spaceId) {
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
      if (addressesSpaces) ego.sendCDPMessage(space, json);
      else ego.sendCDPMessage(json);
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

async function fetchTaskSpaces() {
  let listed;
  try {
    listed = await ego.listTaskSpaces();
  } catch {
    throw new WorkerError('ego_unavailable', 502);
  }
  return listed && Array.isArray(listed.taskSpaces) ? listed.taskSpaces : [];
}

/** The own space, looked up anew each time: the PC user can take it over at any moment, and it is then not entered. */
async function ensureSpace(spaces) {
  const all = spaces ?? (await fetchTaskSpaces());
  // A space the PC user made, or has taken over, is theirs, whatever its name.
  const ours = all.filter(
    (space) =>
      space && space.createdBy !== 'user' && (space.ownership === undefined || space.ownership === 'agent')
  );
  if (spaceId !== null) {
    if (ours.some((space) => Number(space.id) === spaceId)) return spaceId;
    for (const [targetId, { sessionId, space }] of [...sessionByTarget]) {
      if (space !== spaceId) continue;
      broadcast({ targetId, method: 'Ego.sessionInvalidated', params: {} });
      evict(targetId, space);
    }
    spaceId = null;
  }
  const found = ours.find((space) => String(space.name) === CONFIG.spaceName);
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

/** The tabs of one space. Runs inside exclusive(): the space in use is one state of the whole connection. */
async function tabsOfSpace(space) {
  await ego.useTaskSpace(space);
  const result = await ego.listTabs();
  const list = Array.isArray(result) ? result : result && Array.isArray(result.tabs) ? result.tabs : null;
  // A refusal comes back as {error}, not as a throw: for an agent's space it is no answer, never "no tabs".
  if (!list && space !== spaceId) throw new WorkerError('space_unavailable', 502);
  return (list || [])
    .map((tab) => ({
      targetId: String((tab && tab.targetId) || ''),
      title: String((tab && tab.title) || ''),
      url: String((tab && tab.url) || ''),
      active: Boolean(tab && tab.active),
    }))
    .filter((tab) => tab.targetId);
}

async function listOwnTabs() {
  let spaces;
  let id;
  let mapped;
  try {
    spaces = await fetchTaskSpaces();
    id = await ensureSpace(spaces);
    mapped = await tabsOfSpace(id);
  } catch (error) {
    const invalidated = [...targetBySession.values()].map(eventAddress);
    spaceId = null;
    sessionByTarget.clear();
    targetBySession.clear();
    for (const address of invalidated) broadcast({ ...address, method: 'Ego.sessionInvalidated', params: {} });
    throw error instanceof WorkerError ? error : new WorkerError('ego_unavailable', 502);
  }
  const liveIds = new Set(mapped.map((tab) => tab.targetId));
  for (const targetId of [...sessionByTarget.keys()]) {
    if (!liveIds.has(targetId)) evict(targetId, id);
  }
  return { tabs: mapped, spaces };
}

/** The spaces an agent made and works in. One it handed to the user at the PC takes no one else's commands, and one not
 *  known to be an agent's is not ours to show: both are left out. */
function filterAgentSpaces(spaces) {
  if (!addressesSpaces) return [];
  return spaces.filter(
    (space) =>
      space &&
      Number.isSafeInteger(space.id) &&
      space.id > 0 &&
      space.id !== spaceId &&
      space.createdBy === 'agent' &&
      space.ownership === 'agent'
  );
}

async function agentSpaces() {
  if (!addressesSpaces) return [];
  return filterAgentSpaces(await fetchTaskSpaces());
}

/** The own tabs, then the agents'. A space that did not answer is named in unanswered: its tabs and sessions stand
 *  as last listed. */
async function listAllTabs() {
  const { tabs, spaces: allSpaces } = await listOwnTabs();
  const spaces = filterAgentSpaces(allSpaces);
  const unanswered = [];
  const seen = new Map();
  for (const space of spaces) {
    try {
      for (const tab of await tabsOfSpace(space.id)) {
        seen.set(tab.targetId, space.id);
        tabs.push({ ...tab, agent: { spaceId: space.id, name: String(space.name || '') } });
      }
    } catch {
      unanswered.push(space.id);
    }
  }
  for (const [targetId, { space }] of [...sessionByTarget]) {
    if (space === spaceId || unanswered.includes(space) || seen.get(targetId) === space) continue;
    evict(targetId, space);
  }
  return { tabs, unanswered };
}

/** A tab that has left this space loses the session it had through it. */
function evict(targetId, space) {
  const session = sessionByTarget.get(targetId);
  if (session === undefined || session.space !== space) return;
  forgetSession(session.sessionId);
  sendCDP('Target.detachFromTarget', { sessionId: session.sessionId }, undefined, session.space).catch(() => {});
}

async function attach(targetId, space) {
  const cached = sessionByTarget.get(targetId);
  if (cached && cached.space === space) return cached;
  if (cached) evict(targetId, cached.space);
  const attached = await sendCDP('Target.attachToTarget', { targetId, flatten: true }, undefined, space);
  const sessionId = attached && attached.sessionId ? String(attached.sessionId) : '';
  if (!sessionId) throw new WorkerError('attach_failed', 502);
  const session = { sessionId, space };
  sessionByTarget.set(targetId, session);
  targetBySession.set(sessionId, { targetId, space });
  await sendCDP('Page.enable', {}, sessionId, space).catch(() => {});
  return session;
}

/** An agent's page gets a session of ours only by the start of its picture: whatever comes after a view has ended
 *  finds none. */
async function agentSession(targetId, space, method) {
  if (!LIGHT_CDP.has(method)) {
    const eligible = (await agentSpaces()).some((entry) => entry.id === space);
    if (!eligible || !(await tabsOfSpace(space)).some((tab) => tab.targetId === targetId)) {
      evict(targetId, space);
      throw new WorkerError('target_not_in_space', 404);
    }
    if (method === 'Page.startScreencast') return attach(targetId, space);
  }
  const cached = sessionByTarget.get(targetId);
  if (cached && cached.space === space) return cached;
  throw new WorkerError('no_session', 409);
}

async function ownSession(targetId, method) {
  if (method === 'Page.stopScreencast') {
    const cached = sessionByTarget.get(targetId);
    if (cached && cached.space === spaceId) return cached;
    throw new WorkerError('no_session', 409);
  }
  const { tabs } = await listOwnTabs();
  if (!tabs.some((tab) => tab.targetId === targetId)) {
    evict(targetId, spaceId);
    throw new WorkerError('target_not_in_space', 404);
  }
  return attach(targetId, spaceId);
}

/** Sends on the tab's session in the order the requests came, each while its tab is known to be in the space the
 *  request names (none: the own space). The answer is awaited outside: a page may hold it back. */
async function onSession({ targetId, space }, method, send) {
  if (typeof targetId !== 'string' || !targetId) throw new WorkerError('invalid_target', 400);
  const { answer } = await exclusive(async () => {
    const session = await (space === undefined ? ownSession(targetId, method) : agentSession(targetId, space, method));
    const answer = send(session);
    answer.catch(() => {});
    return { answer };
  });
  return answer;
}

/** Whether a command only reads which field has the focus: a script it runs is the desktop's own, word for word. */
function readsFocus({ method, params }) {
  if (typeof method !== 'string' || !Object.hasOwn(CONFIG.focusCommands, method)) return false;
  const runs = CONFIG.focusCommands[method];
  return runs === null || (params !== null && typeof params === 'object' && params[runs.param] === runs.script);
}

const OPS = {
  status: () => exclusive(async () => ({ spaceId: await ensureSpace() })),
  tabs: () => exclusive(listAllTabs),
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
    // The own space's tabs only, checked as it is closed: a tab that moved to an agent is not found there.
    if (body.space !== undefined) throw new WorkerError('agent_tab_protected', 403);
    await onSession(body, 'Target.closeTarget', () => sendCDP('Target.closeTarget', { targetId: body.targetId }));
    return {};
  },
  cdp: async (body) => {
    if (!ALLOWED_CDP.has(body.method) && !readsFocus(body)) throw new WorkerError('cdp_method_forbidden', 403);
    if (body.space !== undefined && body.method.startsWith('Emulation.')) {
      throw new WorkerError('agent_tab_protected', 403);
    }
    const result = await onSession(body, body.method, ({ sessionId, space }) =>
      sendCDP(body.method, body.params, sessionId, space)
    );
    return { result: result === undefined ? null : result };
  },
  /** Nobody views this tab any more: no session of ours stays on it. */
  detach: (body) =>
    exclusive(async () => {
      evict(body.targetId, body.space === undefined ? spaceId : body.space);
      return {};
    }),
  shutdown: async () => {
    for (const [targetId, { space }] of [...sessionByTarget]) evict(targetId, space);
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
    cdpLightMethods: [...EGO_WORKER_CDP_LIGHT_METHODS, ...Object.keys(FOCUS_COMMANDS)],
    focusCommands: FOCUS_COMMANDS,
    cdpEvents: EGO_WORKER_CDP_EVENTS,
  };
  return `const CONFIG = ${JSON.stringify(settings)};\n${WORKER_BODY}`;
}
