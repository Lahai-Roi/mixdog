import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join, normalize, resolve as resolvePath } from 'node:path';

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
const PROCESS_VERIFY_TIMEOUT_MS = 3_000;
const PROCESS_START_TOLERANCE_MS = 5_000;
const OS_START_TOLERANCE_MS = 1_500;
const STOP_CONFIRM_POLL_MS = 40;
const STOP_CONFIRM_TIMEOUT_MS = 400;
/** A relay that ends sooner than this after its start, and again after one more start, would go on so (a bad certificate, a taken
 *  port): it is not started a third time. */
const RESTART_MIN_UPTIME_MS = 10_000;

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

function finalizeLocalRelayConfig(
  relayDir: string,
  serverEntry: string,
  cfg: Record<string, string>,
  hasCerts: boolean,
  hasFcm: boolean
): LocalRelayConfig | null {
  if (!hasCerts) return null;
  const portNum = Number.parseInt(cfg.PORT || '9800', 10);
  const port = Number.isInteger(portNum) && portNum > 0 && portNum <= 65535 ? portNum : 9800;
  const dataDir = cfg.DATA_DIR || join(relayDir, '.relay-data');
  const rendererDir = cfg.RENDERER_DIR || join(relayDir, 'renderer');
  const tlsCert = cfg.TLS_CERT || join(dataDir, 'certs', 'relay-localhost.crt');
  const tlsKey = cfg.TLS_KEY || join(dataDir, 'certs', 'relay-localhost.key');
  const fcmCandidate = String(cfg.FCM_SERVICE_ACCOUNT_JSON ?? '').trim();
  const fcmServiceAccountJson = fcmCandidate && hasFcm ? fcmCandidate : '';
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

  const dataDir = cfg.DATA_DIR || join(relayDir, '.relay-data');
  const tlsCert = cfg.TLS_CERT || join(dataDir, 'certs', 'relay-localhost.crt');
  const tlsKey = cfg.TLS_KEY || join(dataDir, 'certs', 'relay-localhost.key');
  const fcmCandidate = String(cfg.FCM_SERVICE_ACCOUNT_JSON ?? '').trim();
  return finalizeLocalRelayConfig(
    relayDir,
    serverEntry,
    cfg,
    fsExists(tlsCert) && fsExists(tlsKey),
    Boolean(fcmCandidate && fsExists(fcmCandidate))
  );
}

async function pathExistsAsync(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveLocalRelayConfigAsync(env: NodeJS.ProcessEnv = process.env): Promise<LocalRelayConfig | null> {
  const relayUrl = String(env.MIXDOG_RELAY_URL ?? '').trim();
  if (!relayUrl || relayUrl.toLowerCase() === 'off') return null;
  const relayDir = String(env.MIXDOG_LOCAL_RELAY_DIR ?? '').trim();
  if (!relayDir) return null;
  const serverEntry = join(relayDir, 'server.mjs');
  if (!(await pathExistsAsync(serverEntry))) return null;

  const envFile = String(env.MIXDOG_LOCAL_RELAY_ENV ?? '').trim();
  let cfg: Record<string, string> = {};
  if (envFile && (await pathExistsAsync(envFile))) {
    try {
      cfg = parseDotEnv(await readFile(envFile, 'utf8'));
    } catch {
      return null;
    }
  }

  const dataDir = cfg.DATA_DIR || join(relayDir, '.relay-data');
  const tlsCert = cfg.TLS_CERT || join(dataDir, 'certs', 'relay-localhost.crt');
  const tlsKey = cfg.TLS_KEY || join(dataDir, 'certs', 'relay-localhost.key');
  const fcmCandidate = String(cfg.FCM_SERVICE_ACCOUNT_JSON ?? '').trim();
  const [hasCert, hasKey, hasFcm] = await Promise.all([
    pathExistsAsync(tlsCert),
    pathExistsAsync(tlsKey),
    fcmCandidate ? pathExistsAsync(fcmCandidate) : Promise.resolve(false),
  ]);
  return finalizeLocalRelayConfig(relayDir, serverEntry, cfg, hasCert && hasKey, hasFcm);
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
  startedAt?: number;
  osStartedAt?: number;
  serverEntry?: string;
}

async function readManagedStateAsync(statePath: string): Promise<ManagedRelayState | null> {
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<ManagedRelayState>;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    const port = typeof parsed.port === 'number' ? parsed.port : 0;
    const startedAt =
      typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt) && parsed.startedAt > 0
        ? parsed.startedAt
        : undefined;
    const osStartedAt =
      typeof parsed.osStartedAt === 'number' && Number.isFinite(parsed.osStartedAt) && parsed.osStartedAt > 0
        ? parsed.osStartedAt
        : undefined;
    const serverEntry = typeof parsed.serverEntry === 'string' && parsed.serverEntry ? parsed.serverEntry : undefined;
    return { pid, port, startedAt, osStartedAt, serverEntry };
  } catch {
    return null;
  }
}

async function writeManagedStateAsync(dataDir: string, state: ManagedRelayState): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, MANAGED_STATE_FILE), `${JSON.stringify(state)}\n`, 'utf8');
  } catch {
    // Best-effort state persistence for release-core handoff.
  }
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function splitCommandTokens(commandLine: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  for (const match of commandLine.matchAll(re)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

export function matchesServerEntry(commandLine: string, serverEntry: string, platform: NodeJS.Platform): boolean {
  if (!serverEntry || !commandLine) return false;
  const fold = (value: string) => (platform === 'win32' ? value.toLowerCase() : value);
  const normEntry = fold(normalize(resolvePath(serverEntry)));
  const rawEntry = fold(normalize(serverEntry));

  for (const token of splitCommandTokens(commandLine)) {
    const normToken = fold(normalize(token));
    if (normToken === normEntry || normToken === rawEntry) return true;
  }

  // POSIX `ps -o args=` strips quotes around paths containing spaces; match with strict argument boundaries.
  const normCmd = fold(normalize(commandLine));
  for (const candidate of normEntry === rawEntry ? [normEntry] : [normEntry, rawEntry]) {
    let idx = normCmd.indexOf(candidate);
    while (idx !== -1) {
      const before = idx === 0 ? '' : normCmd[idx - 1];
      const afterIdx = idx + candidate.length;
      const after = afterIdx >= normCmd.length ? '' : normCmd[afterIdx];
      const leftOk = before === '' || before === ' ' || before === '\t' || before === '"' || before === "'";
      const rightOk = after === '' || after === ' ' || after === '\t' || after === '"' || after === "'";
      if (leftOk && rightOk) return true;
      idx = normCmd.indexOf(candidate, idx + 1);
    }
  }
  return false;
}

export type RelayVerifyOutcome = 'verified' | 'not-ours' | 'dead' | 'inconclusive';

export interface LocalRelayVerifyTarget {
  pid: number;
  port: number;
  serverEntry: string;
  startedAt?: number;
  osStartedAt?: number;
  requirePortOwner?: boolean;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number; env?: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => unknown;

function hasStartTimeEvidence(target: LocalRelayVerifyTarget): boolean {
  return typeof target.osStartedAt === 'number' || typeof target.startedAt === 'number';
}

function checkStartTimeMatch(creationMs: number, target: LocalRelayVerifyTarget): boolean {
  if (typeof target.osStartedAt === 'number') {
    return (
      Number.isFinite(creationMs) &&
      creationMs > 0 &&
      Math.abs(creationMs - target.osStartedAt) <= OS_START_TOLERANCE_MS
    );
  }
  if (typeof target.startedAt === 'number') {
    return (
      Number.isFinite(creationMs) &&
      creationMs > 0 &&
      Math.abs(creationMs - target.startedAt) <= PROCESS_START_TOLERANCE_MS
    );
  }
  return false;
}
export function verifyRelayProcessWithOs(
  target: LocalRelayVerifyTarget,
  options: {
    platform?: NodeJS.Platform;
    execFileImpl?: ExecFileLike;
    isPidAlive?: (pid: number) => boolean;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<RelayVerifyOutcome> {
  const platform = options.platform ?? process.platform;
  const runExecFile = options.execFileImpl ?? (execFile as unknown as ExecFileLike);
  const pidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const baseEnv = options.env ?? process.env;

  if (!Number.isInteger(target.pid) || target.pid <= 0 || !target.serverEntry) {
    return Promise.resolve('not-ours');
  }

  return new Promise((resolve) => {
    if (platform === 'win32') {
      const systemRoot = String(baseEnv.SystemRoot || 'C:\\Windows');
      const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const checkPort = target.requirePortOwner && target.port > 0 ? target.port : 0;
      const script = [
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${target.pid}" -ErrorAction SilentlyContinue`,
        'if ($p) {',
        '  $ms = if ($p.CreationDate) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() } else { 0 }',
        `  $portState = 'skip'`,
        ...(checkPort > 0
          ? [
              `  try {`,
              `    $listeners = @(Get-NetTCPConnection -LocalPort ${checkPort} -State Listen -ErrorAction Stop)`,
              `    $portState = if ($listeners | Where-Object { $_.OwningProcess -eq ${target.pid} }) { 'match' } else { 'mismatch' }`,
              `  } catch {`,
              `    $portState = 'unknown'`,
              `  }`,
            ]
          : []),
        '  [Console]::Out.WriteLine("$ms`t$portState`t$($p.CommandLine)")',
        '}',
      ].join('\n');
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      runExecFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: PROCESS_VERIFY_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            resolve(pidAlive(target.pid) ? 'inconclusive' : 'dead');
            return;
          }
          const line = String(stdout ?? '').replace(/[\r\n]+$/u, '');
          if (!line) {
            resolve(pidAlive(target.pid) ? 'inconclusive' : 'dead');
            return;
          }
          const firstTab = line.indexOf('\t');
          const secondTab = firstTab >= 0 ? line.indexOf('\t', firstTab + 1) : -1;
          if (firstTab < 0 || secondTab < 0) {
            resolve('inconclusive');
            return;
          }
          const creationMs = Number(line.slice(0, firstTab));
          const portState = line.slice(firstTab + 1, secondTab);
          const cmdLine = line.slice(secondTab + 1);
          if (portState === 'mismatch') {
            resolve('not-ours');
            return;
          }
          if (portState === 'unknown') {
            resolve('inconclusive');
            return;
          }
          if (!cmdLine) {
            if (hasStartTimeEvidence(target) && !checkStartTimeMatch(creationMs, target)) {
              resolve('not-ours');
              return;
            }
            resolve('inconclusive');
            return;
          }
          if (!matchesServerEntry(cmdLine, target.serverEntry, platform)) {
            resolve('not-ours');
            return;
          }
          if (!hasStartTimeEvidence(target)) {
            resolve('inconclusive');
            return;
          }
          if (!checkStartTimeMatch(creationMs, target)) {
            resolve('not-ours');
            return;
          }
          resolve('verified');
        }
      );
      return;
    }

    runExecFile(
      'ps',
      ['-p', String(target.pid), '-o', 'lstart=,args='],
      {
        windowsHide: true,
        timeout: PROCESS_VERIFY_TIMEOUT_MS,
        env: { ...baseEnv, LC_ALL: 'C', LANG: 'C' },
      },
      (error, stdout) => {
        if (error) {
          resolve(pidAlive(target.pid) ? 'inconclusive' : 'dead');
          return;
        }
        const line = String(stdout ?? '').trim();
        if (!line) {
          resolve(pidAlive(target.pid) ? 'inconclusive' : 'dead');
          return;
        }
        const match = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/u.exec(line);
        if (!match) {
          resolve('inconclusive');
          return;
        }
        const parsedMs = Date.parse(match[1]);
        const args = match[2];
        if (!matchesServerEntry(args, target.serverEntry, platform)) {
          resolve('not-ours');
          return;
        }
        if (!hasStartTimeEvidence(target)) {
          resolve('inconclusive');
          return;
        }
        if (!checkStartTimeMatch(parsedMs, target)) {
          resolve('not-ours');
          return;
        }
        resolve('verified');
      }
    );
  });
}

type AtomicStopOutcome = 'terminated' | 'dead' | 'not-ours' | 'inconclusive';

function verifyAndTerminateWin32(
  target: LocalRelayVerifyTarget,
  options: {
    execFileImpl?: ExecFileLike;
    isPidAlive?: (pid: number) => boolean;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<AtomicStopOutcome> {
  const runExecFile = options.execFileImpl ?? (execFile as unknown as ExecFileLike);
  const pidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const baseEnv = options.env ?? process.env;
  if (!Number.isInteger(target.pid) || target.pid <= 0 || !target.serverEntry) {
    return Promise.resolve('not-ours');
  }
  if (!hasStartTimeEvidence(target)) {
    return Promise.resolve('inconclusive');
  }
  const expectedStartMs = target.osStartedAt ?? target.startedAt ?? 0;
  const toleranceMs = typeof target.osStartedAt === 'number' ? OS_START_TOLERANCE_MS : PROCESS_START_TOLERANCE_MS;
  const normalizedEntry = target.serverEntry.replaceAll('/', '\\').toLowerCase();
  const checkPort = target.requirePortOwner && target.port > 0 ? target.port : 0;
  const systemRoot = String(baseEnv.SystemRoot || 'C:\\Windows');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${target.pid}" -ErrorAction SilentlyContinue`,
    'if (-not $p) { [Console]::Out.WriteLine("dead"); exit 0 }',
    '$ms = if ($p.CreationDate) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() } else { 0 }',
    ...(checkPort > 0
      ? [
          'try {',
          `  $listeners = @(Get-NetTCPConnection -LocalPort ${checkPort} -State Listen -ErrorAction Stop)`,
          `  if (-not ($listeners | Where-Object { $_.OwningProcess -eq ${target.pid} })) { [Console]::Out.WriteLine("not-ours"); exit 0 }`,
          '} catch {',
          '  [Console]::Out.WriteLine("inconclusive"); exit 0',
          '}',
        ]
      : []),
    `$cmd = if ($p.CommandLine) { $p.CommandLine.Replace('/', '\\').ToLowerInvariant() } else { '' }`,
    `if (-not $cmd) {`,
    `  if ($ms -gt 0 -and [Math]::Abs($ms - ${expectedStartMs}) -gt ${toleranceMs}) { [Console]::Out.WriteLine("not-ours") } else { [Console]::Out.WriteLine("inconclusive") }`,
    '  exit 0',
    '}',
    `$entry = '${normalizedEntry.replaceAll("'", "''")}'`,
    '$idx = $cmd.IndexOf($entry)',
    '$matched = $false',
    'while ($idx -ge 0) {',
    '  $before = if ($idx -eq 0) { " " } else { $cmd[$idx - 1] }',
    '  $after = if ($idx + $entry.Length -ge $cmd.Length) { " " } else { $cmd[$idx + $entry.Length] }',
    '  if (($before -in @(" ", "`t", "`"", "\'", "=")) -and ($after -in @(" ", "`t", "`"", "\'"))) { $matched = $true; break }',
    '  $idx = $cmd.IndexOf($entry, $idx + 1)',
    '}',
    'if (-not $matched) { [Console]::Out.WriteLine("not-ours"); exit 0 }',
    `if ($ms -le 0 -or [Math]::Abs($ms - ${expectedStartMs}) -gt ${toleranceMs}) { [Console]::Out.WriteLine("not-ours"); exit 0 }`,
    '$res = Invoke-CimMethod -InputObject $p -MethodName Terminate -ErrorAction SilentlyContinue',
    'if ($res -and ($res.ReturnValue -eq 0 -or $res.ReturnValue -eq 2)) { [Console]::Out.WriteLine("terminated") } else { [Console]::Out.WriteLine("inconclusive") }',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    runExecFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: PROCESS_VERIFY_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          resolve(pidAlive(target.pid) ? 'inconclusive' : 'dead');
          return;
        }
        const verdict = String(stdout ?? '').trim();
        if (verdict === 'terminated' || verdict === 'dead' || verdict === 'not-ours') {
          resolve(verdict);
          return;
        }
        resolve(pidAlive(target.pid) ? 'inconclusive' : 'dead');
      }
    );
  });
}

function readOsProcessStartMs(
  pid: number,
  options: { platform?: NodeJS.Platform; execFileImpl?: ExecFileLike; env?: NodeJS.ProcessEnv } = {}
): Promise<number | undefined> {
  const platform = options.platform ?? process.platform;
  const runExecFile = options.execFileImpl ?? (execFile as unknown as ExecFileLike);
  const baseEnv = options.env ?? process.env;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(undefined);

  return new Promise((resolve) => {
    if (platform === 'win32') {
      const systemRoot = String(baseEnv.SystemRoot || 'C:\\Windows');
      const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = [
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue`,
        'if ($p -and $p.CreationDate) { [Console]::Out.WriteLine([DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds()) }',
      ].join('\n');
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      runExecFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: PROCESS_VERIFY_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            resolve(undefined);
            return;
          }
          const ms = Number(String(stdout ?? '').trim());
          resolve(Number.isFinite(ms) && ms > 0 ? ms : undefined);
        }
      );
      return;
    }

    runExecFile(
      'ps',
      ['-p', String(pid), '-o', 'lstart='],
      {
        windowsHide: true,
        timeout: PROCESS_VERIFY_TIMEOUT_MS,
        env: { ...baseEnv, LC_ALL: 'C', LANG: 'C' },
      },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        const ms = Date.parse(String(stdout ?? '').trim());
        resolve(Number.isFinite(ms) && ms > 0 ? ms : undefined);
      }
    );
  });
}
async function waitForExit(pid: number, isPidAlive: (pid: number) => boolean): Promise<boolean> {
  const deadline = Date.now() + STOP_CONFIRM_TIMEOUT_MS;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, STOP_CONFIRM_POLL_MS));
  }
  return true;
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
  verifyRelayProcess?: (target: LocalRelayVerifyTarget) => Promise<boolean | RelayVerifyOutcome>;
  isPidAlive?: (pid: number) => boolean;
  onLog?: (message: string) => void;
}

export function createLocalRelayHost(deps: LocalRelayHostDeps = {}): LocalRelayHost {
  const env = deps.env ?? process.env;
  const execPath = deps.execPath ?? process.execPath;
  const checkPort = deps.isPortListening ?? isLocalPortListening;
  const spawnFn = deps.spawnImpl ?? spawn;
  const killFn = deps.killImpl ?? ((pid, signal) => process.kill(pid, signal));
  const rawVerify = deps.verifyRelayProcess;
  const isPidAliveFn = deps.isPidAlive ?? defaultIsPidAlive;
  const log = deps.onLog ?? ((msg) => console.warn(`[mixdog-local-relay] ${msg}`));

  const canProbeOsStartTime = !rawVerify && !deps.spawnImpl;

  let opChain: Promise<void> = Promise.resolve();
  let stateWriteChain: Promise<void> = Promise.resolve();
  let stopGeneration = 0;
  let activeConfig: LocalRelayConfig | null = null;
  let managedPid: number | null = null;
  let managedStartedAt: number | undefined;
  let managedOsStartedAt: number | undefined;
  let managedServerEntry: string | undefined;
  let spawnedChild: ChildProcess | null = null;
  /** The relay before this one ended early and was started again. */
  let endedEarly = false;

  async function verifyRelayOutcome(target: LocalRelayVerifyTarget): Promise<RelayVerifyOutcome> {
    if (!rawVerify) {
      return verifyRelayProcessWithOs(target, { isPidAlive: isPidAliveFn, env });
    }
    try {
      const result = await rawVerify(target);
      if (result === true || result === 'verified') return 'verified';
      if (result === false) return 'not-ours';
      return result;
    } catch {
      return 'inconclusive';
    }
  }

  function enqueueOp<T>(run: () => Promise<T>): Promise<T> {
    const next = opChain.then(run, run);
    opChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function writeStateSerialized(dataDir: string, state: ManagedRelayState): Promise<void> {
    const next = stateWriteChain.then(
      () => writeManagedStateAsync(dataDir, state),
      () => writeManagedStateAsync(dataDir, state)
    );
    stateWriteChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function hasChildExited(child: ChildProcess | null): boolean {
    return Boolean(child && (child.exitCode != null || child.signalCode != null));
  }

  function clearExitedChild(child: ChildProcess, cfg: LocalRelayConfig): void {
    if (spawnedChild !== child) return;
    spawnedChild = null;
    managedPid = null;
    managedStartedAt = undefined;
    managedOsStartedAt = undefined;
    managedServerEntry = undefined;
    void writeStateSerialized(cfg.dataDir, { pid: null, port: cfg.port }).catch(() => undefined);
  }

  const host: LocalRelayHost = {
    start() {
      const startStopGen = stopGeneration;
      return enqueueOp(async () => {
        if (startStopGen !== stopGeneration) {
          return { started: false, adopted: false, pid: null };
        }
        if (managedPid !== null) {
          if (spawnedChild ? !hasChildExited(spawnedChild) : isPidAliveFn(managedPid)) {
            return { started: false, adopted: false, pid: managedPid };
          }
          managedPid = null;
          managedStartedAt = undefined;
          managedOsStartedAt = undefined;
          managedServerEntry = undefined;
          spawnedChild = null;
        }

        const cfg = await resolveLocalRelayConfigAsync(env);
        if (!cfg || startStopGen !== stopGeneration) {
          return { started: false, adopted: false, pid: null };
        }
        activeConfig = cfg;
        const statePath = join(cfg.dataDir, MANAGED_STATE_FILE);

        if (await checkPort(cfg.port)) {
          // Even if stop() arrived while checkPort() was in flight, finish ownership verification
          // so a handed-off relay is adopted and stopped instead of having its record orphaned.
          const previous = await readManagedStateAsync(statePath);
          if (previous?.pid && previous.port === cfg.port) {
            const adoptedServerEntry = previous.serverEntry ?? cfg.serverEntry;
            const outcome = await verifyRelayOutcome({
              pid: previous.pid,
              port: cfg.port,
              serverEntry: adoptedServerEntry,
              startedAt: previous.startedAt,
              osStartedAt: previous.osStartedAt,
              requirePortOwner: true,
            });
            if (outcome === 'verified') {
              managedPid = previous.pid;
              managedStartedAt = previous.startedAt;
              managedOsStartedAt = previous.osStartedAt;
              managedServerEntry = adoptedServerEntry;
              return { started: false, adopted: true, pid: managedPid };
            }
            if (outcome === 'inconclusive') {
              log(`verification inconclusive for local relay pid ${previous.pid}; keeping state record`);
            } else {
              log(`refusing to adopt unverified local relay pid ${previous.pid}`);
              await writeStateSerialized(cfg.dataDir, { pid: null, port: cfg.port });
            }
          }
          return { started: false, adopted: false, pid: null };
        }

        if (startStopGen !== stopGeneration) {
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
          const startedAt = Date.now();
          const child = spawnFn(execPath, [cfg.serverEntry], {
            cwd: cfg.relayDir,
            env: childEnv,
            detached: true,
            windowsHide: true,
            stdio: 'ignore',
          });
          spawnedChild = child;
          managedPid = child.pid ?? null;
          managedStartedAt = managedPid ? startedAt : undefined;
          managedOsStartedAt = undefined;
          managedServerEntry = managedPid ? cfg.serverEntry : undefined;
          child.on?.('error', (error) => {
            log(`local relay process error: ${(error as Error)?.message ?? String(error)}`);
            if (child.pid === undefined || hasChildExited(child)) {
              clearExitedChild(child, cfg);
            }
          });
          child.on?.('exit', (code, signal) => {
            const ours = spawnedChild === child;
            clearExitedChild(child, cfg);
            if (!ours || startStopGen !== stopGeneration) return;
            const early = Date.now() - startedAt < RESTART_MIN_UPTIME_MS;
            if (early && endedEarly) {
              endedEarly = false;
              return;
            }
            endedEarly = early;
            log(`local relay pid ${child.pid} ended (${signal ?? code}); starting it again`);
            void host.start();
          });
          child.unref?.();
          if (managedPid) {
            const spawnedPid = managedPid;
            await writeStateSerialized(cfg.dataDir, {
              pid: spawnedPid,
              port: cfg.port,
              startedAt,
              serverEntry: cfg.serverEntry,
            });
            if (canProbeOsStartTime) {
              void readOsProcessStartMs(spawnedPid, { env }).then((osStartedAt) => {
                if (osStartedAt && managedPid === spawnedPid && spawnedChild === child) {
                  managedOsStartedAt = osStartedAt;
                  void writeStateSerialized(cfg.dataDir, {
                    pid: spawnedPid,
                    port: cfg.port,
                    startedAt,
                    osStartedAt,
                    serverEntry: cfg.serverEntry,
                  });
                }
              });
            }
          } else {
            spawnedChild = null;
          }
          return { started: Boolean(managedPid), adopted: false, pid: managedPid };
        } catch (error) {
          spawnedChild = null;
          managedPid = null;
          managedStartedAt = undefined;
          managedOsStartedAt = undefined;
          managedServerEntry = undefined;
          log(`failed to start local relay: ${(error as Error)?.message ?? String(error)}`);
          return { started: false, adopted: false, pid: null };
        }
      });
    },

    stop(options = {}) {
      stopGeneration += 1;
      endedEarly = false;
      if (options.preserve) {
        return enqueueOp(async () => {});
      }
      return enqueueOp(async () => {
        const cfg = activeConfig ?? (await resolveLocalRelayConfigAsync(env));
        if (cfg && !activeConfig) activeConfig = cfg;

        let pid = managedPid ?? spawnedChild?.pid ?? null;
        let child = spawnedChild;
        let startedAt = managedStartedAt;
        let osStartedAt = managedOsStartedAt;
        let serverEntry = managedServerEntry ?? cfg?.serverEntry ?? '';
        let recoveredFromDisk = false;

        if (!pid && cfg) {
          const previous = await readManagedStateAsync(join(cfg.dataDir, MANAGED_STATE_FILE));
          if (previous?.pid && previous.port === cfg.port) {
            pid = previous.pid;
            child = null;
            startedAt = previous.startedAt;
            osStartedAt = previous.osStartedAt;
            serverEntry = previous.serverEntry ?? serverEntry;
            recoveredFromDisk = true;
          }
        }

        if (!pid) {
          if (cfg && !(await checkPort(cfg.port))) {
            await writeStateSerialized(cfg.dataDir, { pid: null, port: cfg.port });
          } else {
            await stateWriteChain;
          }
          return;
        }

        const clearManaged = async (): Promise<void> => {
          managedPid = null;
          managedStartedAt = undefined;
          managedOsStartedAt = undefined;
          managedServerEntry = undefined;
          spawnedChild = null;
          if (cfg) await writeStateSerialized(cfg.dataDir, { pid: null, port: cfg.port });
          else await stateWriteChain;
        };

        if (hasChildExited(child)) {
          await clearManaged();
          return;
        }

        const verifyTarget: LocalRelayVerifyTarget = {
          pid,
          port: cfg?.port ?? 0,
          serverEntry,
          startedAt,
          osStartedAt,
          requirePortOwner: recoveredFromDisk || !child,
        };

        // When holding our own ChildProcess handle with no injected test killer, kill through the handle directly
        // after verification so OS handle ownership prevents signaling any recycled PID.
        const useChildHandleKill =
          !deps.killImpl && Boolean(child && typeof child.kill === 'function' && child.pid === pid);
        const useAtomicWin32Stop =
          !deps.killImpl && !rawVerify && !useChildHandleKill && process.platform === 'win32';

        let killEsrch = false;
        if (useAtomicWin32Stop) {
          const stopOutcome = await verifyAndTerminateWin32(verifyTarget, { isPidAlive: isPidAliveFn, env });
          if (stopOutcome === 'inconclusive') {
            log(`verification inconclusive for local relay pid ${pid}; keeping state record`);
            await stateWriteChain;
            return;
          }
          if (stopOutcome === 'dead' || stopOutcome === 'not-ours') {
            if (stopOutcome === 'not-ours') {
              log(`refusing to stop unverified local relay pid ${pid}`);
            }
            await clearManaged();
            return;
          }
        } else {
          if (recoveredFromDisk && !rawVerify && !hasStartTimeEvidence(verifyTarget)) {
            log(`missing start-time evidence for disk relay pid ${pid}; keeping state record`);
            await stateWriteChain;
            return;
          }
          const outcome = await verifyRelayOutcome(verifyTarget);
          if (outcome === 'inconclusive') {
            log(`verification inconclusive for local relay pid ${pid}; keeping state record`);
            await stateWriteChain;
            return;
          }
          if (outcome === 'dead' || outcome === 'not-ours') {
            if (outcome === 'not-ours') {
              log(`refusing to stop unverified local relay pid ${pid}`);
            }
            await clearManaged();
            return;
          }
          try {
            if (useChildHandleKill && child) {
              child.kill('SIGTERM');
            } else {
              killFn(pid, 'SIGTERM');
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') {
              killEsrch = true;
            } else {
              log(`failed to stop local relay pid ${pid}: ${(error as Error)?.message ?? String(error)}`);
            }
          }
        }

        const terminated = killEsrch || hasChildExited(child) || (await waitForExit(pid, isPidAliveFn));
        if (!terminated) {
          log(`local relay pid ${pid} did not exit after SIGTERM; keeping state record`);
          await stateWriteChain;
          return;
        }

        await clearManaged();
      });
    },
  };
  return host;
}
