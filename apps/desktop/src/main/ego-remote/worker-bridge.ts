import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildEgoWorkerScript } from './worker-script';

/** A CDP event of a tab the worker holds a session on. */
export interface EgoWorkerEvent {
  targetId: string;
  /** The agent's space the session was opened through; absent for the worker's own. */
  space?: number;
  method: string;
  params: Record<string, unknown>;
}

export interface EgoWorkerBridge {
  request(op: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
  onEvent(listener: (event: EgoWorkerEvent) => void): () => void;
  /** The worker process or its event stream ended; not called by `dispose`. */
  onExit(listener: () => void): () => void;
  dispose(): Promise<void>;
}

export interface EgoWorkerChild {
  stdin: { on(event: 'error', listener: () => void): unknown; end(data: string): unknown } | null;
  exitCode: number | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: () => void): unknown;
  kill(): boolean;
}

export interface EgoWorkerBridgeOptions {
  /** The fixed Ego Lite binary (binary.ts). */
  command: string;
  spawnImpl?: (command: string, args: string[], options: Record<string, unknown>) => EgoWorkerChild;
  fetchImpl?: typeof fetch;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
}

const READY_POLL_MS = 100;
const READY_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 300;
const ENV_KEYS = new Set(
  ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT', 'COMSPEC'].map(
    (key) => key.toUpperCase()
  )
);

/** The worker needs Ego's own variables and the basics; nothing else of this process's environment. */
function workerEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (ENV_KEYS.has(key.toUpperCase()) || key.toUpperCase().startsWith('EGO_'))) {
      env[key] = value;
    }
  }
  return env;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts `ego-browser nodejs` with the worker script on its stdin (shell: false, no window) and resolves once it listens. */
export async function startEgoWorkerBridge(options: EgoWorkerBridgeOptions): Promise<EgoWorkerBridge> {
  const spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
  const fetchImpl = options.fetchImpl ?? fetch;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'freedog-ego-'));
  const readyPath = path.join(directory, 'ready.json');
  const token = randomBytes(24).toString('hex');
  const abort = new AbortController();
  const eventListeners = new Set<(event: EgoWorkerEvent) => void>();
  const exitListeners = new Set<() => void>();
  let disposed = false;
  let disposing: Promise<void> | null = null;
  let exited = false;
  const cleanup = () => void rm(directory, { recursive: true, force: true }).catch(() => undefined);
  const notifyExit = () => {
    if (exited) return;
    exited = true;
    abort.abort();
    cleanup();
    if (!disposed) for (const listener of [...exitListeners]) listener();
  };

  const child = spawnImpl(options.command, ['nodejs'], {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: workerEnvironment(process.env),
  });
  child.on('error', notifyExit);
  child.on('exit', notifyExit);
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(buildEgoWorkerScript({ token, readyPath, parentPid: process.pid }));

  const kill = () => {
    if (exited) return;
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  };
  const failStart = (error: Error): never => {
    disposed = true;
    abort.abort();
    kill();
    cleanup();
    throw error;
  };

  let port = 0;
  const deadline = Date.now() + (options.readyTimeoutMs ?? READY_TIMEOUT_MS);
  while (!port) {
    if (exited) return failStart(new Error('ego-browser exited before it was ready'));
    try {
      const ready = JSON.parse(await readFile(readyPath, 'utf8')) as { port?: unknown };
      if (Number.isSafeInteger(ready.port) && Number(ready.port) > 0) port = Number(ready.port);
    } catch {
      // Not written yet, or caught mid-rename.
    }
    if (port) break;
    if (Date.now() > deadline) return failStart(new Error('ego-browser did not become ready'));
    await pause(READY_POLL_MS);
  }

  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}` };

  async function sendRpc(
    op: string,
    body: Record<string, unknown> = {},
    timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    const response = await fetchImpl(`${base}/rpc`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, op }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`);
    return parsed;
  }

  async function request(op: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (disposed || exited) throw new Error('Ego Lite worker is not running.');
    return sendRpc(op, body);
  }

  void (async () => {
    try {
      const response = await fetchImpl(`${base}/events`, { headers, signal: abort.signal });
      if (!response.ok || !response.body) throw new Error(`events HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (let boundary = buffer.indexOf('\n\n'); boundary !== -1; boundary = buffer.indexOf('\n\n')) {
          const part = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of part.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(line.slice(6)) as EgoWorkerEvent;
              for (const listener of [...eventListeners]) listener(event);
            } catch {
              // A malformed line is dropped.
            }
          }
        }
      }
    } catch {
      // Ended by dispose, or the worker went away: either way the exit below decides.
    }
    kill();
    notifyExit();
  })();

  return {
    request,
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    dispose() {
      if (disposing) return disposing;
      disposed = true;
      disposing = (async () => {
        let timer: NodeJS.Timeout | undefined;
        try {
          if (!exited) {
            await Promise.race([
              sendRpc('shutdown', {}, SHUTDOWN_TIMEOUT_MS),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
                timer.unref?.();
              }),
            ]).catch(() => undefined);
          }
        } finally {
          if (timer) clearTimeout(timer);
          abort.abort();
          kill();
          cleanup();
        }
      })();
      return disposing;
    },
  };
}
