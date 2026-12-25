import type { ProtocolClient, SessionFold } from '../../../../packages/protocol-client/src/index.ts';
import { codedErrorParams } from '../shared/coded-error';
import { coreFailure } from '../shared/core-error';
import { concat, rangeBytes } from './remote-file-range';
import type { NodeCall, PhoneProtocolAdapter, PhoneProtocolHost } from './remote-shim-protocol';
import { phoneTransferCall } from './remote-transfer-call';

type Client = ProtocolClient<SessionFold>;
type Params = Record<string, unknown>;

const DESKTOP_UNAVAILABLE = 'The desktop app is unavailable on this connection.';
const FILE_CHANGED = 'File changed on disk. Reload or keep your edits before saving.';

export function failure(error: unknown): unknown {
  const data = (error as { detail?: { data?: Record<string, unknown> } } | null)?.detail?.data;
  if (!data) return error;
  if (data.reason === 'capabilityUnavailable' && data.capability === 'desktopHost')
    return new TypeError(DESKTOP_UNAVAILABLE);
  if (data.reason === 'invalidParams' && typeof data.expected === 'string' && data.expected)
    return new TypeError(data.expected, { cause: error });
  if (data.reason === 'preconditionFailed') return new Error(FILE_CHANGED);
  if (data.reason !== 'domainError') return error;
  const text = data.message;
  if (typeof text !== 'string' || !text) return error;
  if (data.code === 'pathMissing')
    return Object.assign(new Error(`ENOENT: no such file or directory, realpath '${text}'`), { code: 'ENOENT' });
  const rebuilt: Error & { code?: string } = new Error(text);
  const plainInNode =
    data.code === 'NO_PREVIEW_FOR_TYPE' ||
    data.code === 'NOT_A_FILE' ||
    data.code === 'PATH_OUTSIDE_PROJECT' ||
    data.code === 'HOST_COMMAND_FAILED';
  if (!plainInNode && typeof data.code === 'string' && /^([A-Z][A-Z0-9_]+|file-download:[a-z-]+)$/.test(data.code))
    rebuilt.code = data.code;
  return rebuilt;
}

export const rpcClient = async (client: Client, method: string, params: Params): Promise<unknown> => {
  try {
    return await phoneTransferCall(
      client,
      method,
      method.startsWith('projectFs/') ? { ...params, nodeErrors: true } : params
    );
  } catch (error) {
    throw failure(error);
  }
};

export const rpc = async (host: PhoneProtocolHost, method: string, params: Params): Promise<unknown> =>
  rpcClient(host.client(), method, params);

export const joinPages = (pages: Array<string | Uint8Array>): string | Uint8Array =>
  pages.every((page) => typeof page === 'string') ? pages.join('') : concat(pages.map(rangeBytes));

const NODE_CODE = /^(git-reset-dirty-worktree|EGITTIMEOUT|EMAXBUFFER|UNKNOWN|E[A-Z0-9]{3,})$/;

const CORE_CODE_AS_NODE: Readonly<Record<string, string>> = {
  GIT_TIMEOUT: 'EGITTIMEOUT',
  OUTPUT_TOO_LARGE: 'EMAXBUFFER',
};

function spawnFailure(error: unknown): Error | undefined {
  const data = (error as { detail?: { kind?: unknown; data?: { reason?: unknown; capability?: unknown } } } | null)
    ?.detail;
  if (data?.kind !== 'rpc' || data.data?.reason !== 'capabilityUnavailable' || typeof data.data.capability !== 'string')
    return undefined;
  return Object.assign(new Error(`spawn ${data.data.capability} ENOENT`), { code: 'ENOENT' });
}

export function phoneCallError(error: unknown): unknown {
  const ended = (error as { detail?: { kind?: string } } | null)?.detail?.kind;
  if (ended === 'connectionLost' || ended === 'clientClosed') return error;
  const err = spawnFailure(error) ?? coreFailure(error);
  if (!(err instanceof Error)) return err;
  const given = (err as { code?: unknown }).code;
  const named = typeof given === 'string' ? (CORE_CODE_AS_NODE[given] ?? given) : undefined;
  const code = named !== undefined && NODE_CODE.test(named) ? named : undefined;
  const params = codedErrorParams(code, (err as { details?: unknown }).details);
  const rebuilt: Error & { code?: string; details?: unknown; detail?: unknown } = new Error(
    err.message || 'remote call failed.'
  );
  if (typeof code === 'string' && code) rebuilt.code = code;
  if (params) rebuilt.details = params;
  const detail = (error as { detail?: unknown } | null)?.detail;
  if (detail !== undefined) rebuilt.detail = detail;
  return rebuilt;
}

/** One shared import: read synchronously once it has landed; a failed one is forgotten, so the next use asks again. */
export interface LazyModule<T> {
  peek(): T | null;
  load(): Promise<T>;
}

export function lazyModule<T>(load: () => Promise<T>): LazyModule<T> {
  let loaded: T | null = null;
  let pending: Promise<T> | null = null;
  return {
    peek: () => loaded,
    load() {
      pending ??= load().then(
        (module) => {
          loaded = module;
          return module;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        }
      );
      return pending;
    },
  };
}

/** A table whose handlers import their adapter module on first use. */
function lazyTable(
  table: 'calls' | 'capabilities',
  load: () => Promise<{ adapter: PhoneProtocolAdapter }>,
  names: readonly string[]
): Record<string, NodeCall> {
  const module = lazyModule(load);
  return Object.fromEntries(
    names.map((name) => [
      name,
      (async (params, host) => {
        const { adapter } = await module.load();
        const handler = adapter[table]?.[name];
        if (!handler) throw new Error(`phone: lazy adapter '${adapter.group}' missing ${table} '${name}'`);
        return await handler(params, host);
      }) satisfies NodeCall,
    ])
  );
}

export const lazyCalls = (load: () => Promise<{ adapter: PhoneProtocolAdapter }>, names: readonly string[]) =>
  lazyTable('calls', load, names);

export const lazyCapabilities = (load: () => Promise<{ adapter: PhoneProtocolAdapter }>, names: readonly string[]) =>
  lazyTable('capabilities', load, names);
