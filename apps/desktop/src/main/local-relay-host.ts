import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

export interface LocalRelayConfig {
  relayDir: string;
  serverEntry: string;
  port: number;
  dataDir: string;
  rendererDir: string;
  tlsCert: string;
  tlsKey: string;
  fcmServiceAccountJson: string;
}

const MANAGED_STATE_FILE = 'managed-relay.json';

export function parseDotEnv(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const lineRaw of raw.split(/\r?\n/u)) {
    const line = lineRaw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx < 1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    map[key] = value;
  }
  return map;
}

export function resolveLocalRelayConfig(
  env: NodeJS.ProcessEnv = process.env,
  fsExists: (p: string) => boolean = existsSync,
  fsRead: (p: string) => string = (p) => readFileSync(p, 'utf8')
): LocalRelayConfig | null {
  const relayUrl = String(env.MIXDOG_RELAY_URL ?? '').trim();
  if (!relayUrl || relayUrl.toLowerCase() === 'off') return null;
  const relayDir = String(env.MIXDOG_LOCAL_RELAY_DIR ?? '').trim();
  if (!relayDir) return null;
  const serverEntry = join(relayDir, 'server.mjs');
  if (!fsExists(serverEntry)) return null;

  const envFile = String(env.MIXDOG_LOCAL_RELAY_ENV ?? '').trim();
  let cfg: Record<string, string> = {};
  if (envFile && fsExists(envFile)) {
    try {
      cfg = parseDotEnv(fsRead(envFile));
    } catch {
      return null;
    }
  }

  const portNum = Number.parseInt(cfg.PORT || '9800', 10);
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 9800;
  const dataDir = cfg.DATA_DIR || join(relayDir, '.relay-data');
  const rendererDir = cfg.RENDERER_DIR || join(relayDir, 'renderer');
  const tlsCert = cfg.TLS_CERT || join(dataDir, 'certs', 'relay-localhost.crt');
  const tlsKey = cfg.TLS_KEY || join(dataDir, 'certs', 'relay-localhost.key');
  if (!fsExists(tlsCert) || !fsExists(tlsKey)) return null;

  const fcmCandidate = String(cfg.FCM_SERVICE_ACCOUNT_JSON ?? '').trim();
  const fcmServiceAccountJson = fcmCandidate && fsExists(fcmCandidate) ? fcmCandidate : '';

  return {
    relayDir,
    serverEntry,
    port,
    dataDir,
    rendererDir,
    tlsCert,
    tlsKey,
    fcmServiceAccountJson,
  };
}

export function isLocalPortListening(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

interface ManagedRelayState {
  pid: number | null;
  port: number;
}

function readManagedState(statePath: string): ManagedRelayState | null {
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<ManagedRelayState>;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    const port = typeof parsed.port === 'number' ? parsed.port : 0;
    return { pid, port };
  } catch {
    return null;
  }
}

function writeManagedState(dataDir: string, state: ManagedRelayState): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, MANAGED_STATE_FILE), `${JSON.stringify(state)}\n`, 'utf8');
  } catch {
    // Best-effort state persistence for release-core handoff.
  }
}

export interface LocalRelayHost {
  start(): Promise<{ started: boolean; adopted: boolean; pid: number | null }>;
  stop(options?: { preserve?: boolean }): Promise<void>;
}

export interface LocalRelayHostDeps {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  isPortListening?: (port: number) => Promise<boolean>;
  spawnImpl?: typeof spawn;
  killImpl?: (pid: number, signal?: NodeJS.Signals | number) => void;
  onLog?: (message: string) => void;
}

export function createLocalRelayHost(deps: LocalRelayHostDeps = {}): LocalRelayHost {
  const env = deps.env ?? process.env;
  const execPath = deps.execPath ?? process.execPath;
  const checkPort = deps.isPortListening ?? isLocalPortListening;
  const spawnFn = deps.spawnImpl ?? spawn;
  const killFn = deps.killImpl ?? ((pid, signal) => process.kill(pid, signal));
  const log = deps.onLog ?? ((msg) => console.warn(`[mixdog-local-relay] ${msg}`));

  let activeConfig: LocalRelayConfig | null = null;
  let managedPid: number | null = null;
  let spawnedChild: ChildProcess | null = null;

  return {
    async start() {
      const cfg = resolveLocalRelayConfig(env);
      if (!cfg) return { started: false, adopted: false, pid: null };
      activeConfig = cfg;
      const statePath = join(cfg.dataDir, MANAGED_STATE_FILE);

      if (await checkPort(cfg.port)) {
        const previous = readManagedState(statePath);
        if (previous?.pid && previous.port === cfg.port) {
          managedPid = previous.pid;
          return { started: false, adopted: true, pid: managedPid };
        }
        return { started: false, adopted: false, pid: null };
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        ELECTRON_RUN_AS_NODE: '1',
        PORT: String(cfg.port),
        DATA_DIR: cfg.dataDir,
        RENDERER_DIR: cfg.rendererDir,
        TLS_CERT: cfg.tlsCert,
        TLS_KEY: cfg.tlsKey,
      };
      if (cfg.fcmServiceAccountJson) {
        childEnv.FCM_SERVICE_ACCOUNT_JSON = cfg.fcmServiceAccountJson;
      } else {
        delete childEnv.FCM_SERVICE_ACCOUNT_JSON;
      }

      try {
        const child = spawnFn(execPath, [cfg.serverEntry], {
          cwd: cfg.relayDir,
          env: childEnv,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
        child.unref();
        spawnedChild = child;
        managedPid = child.pid ?? null;
        if (managedPid) {
          writeManagedState(cfg.dataDir, { pid: managedPid, port: cfg.port });
        }
        return { started: Boolean(managedPid), adopted: false, pid: managedPid };
      } catch (error) {
        log(`failed to start local relay: ${(error as Error)?.message ?? String(error)}`);
        return { started: false, adopted: false, pid: null };
      }
    },

    async stop(options = {}) {
      if (options.preserve) return;
      const pid = managedPid ?? spawnedChild?.pid ?? null;
      const cfg = activeConfig;
      managedPid = null;
      spawnedChild = null;
      if (cfg) {
        writeManagedState(cfg.dataDir, { pid: null, port: cfg.port });
      }
      if (!pid) return;
      try {
        killFn(pid, 'SIGTERM');
      } catch {
        // Process already exited.
      }
    },
  };
}
