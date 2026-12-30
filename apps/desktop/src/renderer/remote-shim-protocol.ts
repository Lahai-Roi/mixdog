import type { CallOptions, ProtocolClient, SessionFold } from '../../../../packages/protocol-client/src/index.ts';
import { methodInfo } from '../../../../packages/protocol-client/src/method-table.ts';
import { armCallWatch, liveClock, type SendAttempt, type SendLink } from './remote-shim-call-watch';
import { firstFrame, scopeClient } from '../../../mobile/src/phone-send-scope';
import { remoteConnectionInterruptedError } from './remote-connection-state';
import { endsWithItsCaller, replacesAttach, runQueued } from './remote-protocol-queue';
import type { RemoteShimContext } from './remote-shim-state';

/** What an adapter reaches the core through. */
export interface PhoneProtocolHost {
  readonly ctx: RemoteShimContext;
  /** The connected client; present once the first connection is up (calls wait for it). */
  client(): ProtocolClient<SessionFold>;
  /** A chunk was accepted: refresh only this call's deadline, or stop if it already timed out. */
  transferProgress?(): void;
  /** Aborts when the caller cancels this call (for example Esc during dictation). */
  readonly signal?: AbortSignal;
  /** The scoped feeds a push lane reads (terminal, files, editor, visualize): opened while the page uses the lane. */
  declareLane(lane: string, feedIds: readonly string[]): void;
  /** Calls `listener` with the client that is up and with each client that replaces it (a re-pairing dials a new one in the same page);
   *  an adapter that reads a client's events wires them per client here. Returns the unsubscribe. */
  onClient?(listener: (client: ProtocolClient<SessionFold>) => void): () => void;
  onCatchUp?(listener: (holding: boolean, threadId?: string) => void): () => void;
  onPairingReset?(listener: () => void): () => void;
}

export type NodeCall = (params: unknown[], host: PhoneProtocolHost) => unknown;

/** One feature group's answers, keyed by the Node method name the DesktopApi table calls. */
export interface PhoneProtocolAdapter {
  readonly group: string;
  /** Calls that answer. */
  readonly calls?: Readonly<Record<string, NodeCall>>;
  /** Calls the page does not wait for; a method only in `calls` is also accepted here. */
  readonly fires?: Readonly<Record<string, (params: unknown[], host: PhoneProtocolHost) => void | Promise<void>>>;
  /** `invokeCapability` calls this group answers, keyed by the capability the request names (`params[0].capability`); a request
   *  naming any other capability goes to the group whose `calls` hold `invokeCapability`. */
  readonly capabilities?: Readonly<Record<string, NodeCall>>;
  /** Wires the group's pushed events into the context's listener sets (`ctx.fanOut(ctx.termListeners, ...)`); returns its teardown. */
  install?(host: PhoneProtocolHost): (() => void) | undefined;
}

/** A Node method name no adapter owns yet. */
export class UnclaimedNodeMethodError extends Error {
  constructor(readonly method: string) {
    super(`phone: Node method '${method}' has no protocol adapter`);
    this.name = 'UnclaimedNodeMethodError';
  }
}

/** Calls that must reach a running turn now: they do not wait for the first sync. */
const UNGATED_CALLS = new Set([
  'abortSession',
  'takeOverTurn',
  'resolveToolApprovalForSession',
  'answerApprovalNotification',
  'provideSecretInput',
  'answerShellPrompt',
  'actOnShellPrompt',
]);
/** Calls that need only the app feed attached: the conversation list does not wait for the open threads' transcripts. */
const APP_GATED_CALLS = new Set(['listSessions']);

export interface ProtocolRouter {
  /** `attempt`: the call is one attempt of a send (`SendAttempt`). */
  call<T = unknown>(method: string, params: unknown[], attempt?: SendAttempt, signal?: AbortSignal): Promise<T>;
  /** Starts the reads the app makes as it mounts, once the client is usable; the app's first identical read takes each answer. */
  prefetch(reads: ReadonlyArray<readonly [string, unknown[]]>): void;
  fire(method: string, params: unknown[]): void;
  install(): void;
}

/** Desk-side state reads with no side effect: only these are prefetched or share a queued request (Node's COALESCED_READS and
 *  COALESCED_CAPABILITY_READS, remote-shim-calls.ts:32-60 at b6f10295a). */
const COALESCED_READS = new Set([
  'getSnapshot',
  'getUpdaterState',
  'listProjects',
  'readActivityRailPins',
  'readCapabilities',
  'readHostDisplayPreferences',
  'readSettings',
  'viewerDevice',
  'getTaskWorkspace',
]);
const COALESCED_CAPABILITY_READS = new Set([
  'getBotOrder',
  'getOrchestrationMode',
  'getConfiguredOrchestrationMode',
  'getProviderSetup',
  'getVoiceStatus',
  'getWorktreeSettings',
  'listWorkflows',
  'skillsStatus',
]);
/** Keyed by the page's own arguments, as Node's was; `JSON.stringify` writes them as it writes their relayed form, so one key either way. */
const coalescedReadKey = (method: string, params: unknown[]): string => {
  if (method === 'invokeCapability') {
    const capability = (params[0] as { capability?: unknown } | undefined)?.capability;
    if (typeof capability !== 'string' || !COALESCED_CAPABILITY_READS.has(capability)) return '';
  } else if (!COALESCED_READS.has(method)) return '';
  return `${method}\0${JSON.stringify(params)}`;
};
const OMIT = Symbol('json-omit');

function cloneJsonValue(value: unknown, key: string, seen: Set<object>): unknown {
  if (value !== null && typeof value === 'object') {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      value = toJson.call(value, key);
    }
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
  if (typeof value === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (typeof value !== 'object') return OMIT;
  if (value instanceof Number) {
    const n = value.valueOf();
    return Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : null;
  }
  if (value instanceof String || value instanceof Boolean) return value.valueOf();
  if (seen.has(value)) throw new TypeError('Converting circular structure to JSON');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const cloned = cloneJsonValue(value[i], String(i), seen);
        out[i] = cloned === OMIT ? null : cloned;
      }
      return out;
    }
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(source)) {
      const cloned = cloneJsonValue(source[k], k, seen);
      if (cloned !== OMIT) {
        if (k === '__proto__') {
          Object.defineProperty(out, k, { value: cloned, enumerable: true, writable: true, configurable: true });
        } else {
          out[k] = cloned;
        }
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** The arguments in their JSON form (same normalization and cycle/BigInt errors as JSON.parse(JSON.stringify(params))),
 *  cloned structurally so large strings are passed by reference instead of serialized and re-parsed. */
const relayed = (params: unknown[]): unknown[] => cloneJsonValue(params, '', new Set()) as unknown[];
/** Boot reads of state the view sync owns: they still wait for it, so their answer can never be older than the baseline the sync installs. */
const SYNC_ORDERED_BOOT_READS = new Set(['getSnapshot', 'listProjects']);
/** Whatever the app has not asked for when this window closes is dropped, so no later read is ever served from boot. */
const BOOT_READ_WINDOW_MS = 10_000;

/** Whether a request changes something on the PC, so that it must not run once its call was reported as failed, nor be reported
 *  as failed while it runs. The start of the connection's shared control thread changes nothing the user asked for. A
 *  transcription changes nothing either, and says that it goes on (`voice/transcription/progress`): its silence is a failure. */
const isChange = (method: string, params: unknown): boolean =>
  methodInfo(method)?.mutation === true &&
  method !== 'voice/transcribeAudio' &&
  !(method === 'thread/start' && (params as { kind?: unknown } | null)?.kind === 'control');

/** The client one call writes through. The client writes a request on a ready link at once, so each is checked there, after any
 *  wait for the link to come back: one of a call given up on (`abandoned`) is never written, and `changing` is told before each
 *  change the client is given. `over` ends the wait with the call. */
function callClient(
  client: ProtocolClient<SessionFold>,
  over: AbortSignal,
  abandoned: () => boolean,
  changing: () => void
): ProtocolClient<SessionFold> {
  const linkBack = (): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        off();
        over.removeEventListener('abort', done);
        resolve();
      };
      const off = client.on((event) => {
        if (event.type === 'status' && event.status.state !== 'reconnecting') done();
      });
      over.addEventListener('abort', done);
    });
  const write = (method: string, params: unknown, options?: CallOptions): Promise<unknown> => {
    if (abandoned()) return Promise.reject(remoteConnectionInterruptedError());
    if (isChange(method, params)) changing();
    return client.call(method as never, params as never, options);
  };
  return new Proxy(client, {
    get(target, key) {
      if (key === 'call')
        return (method: string, params: unknown, options?: CallOptions) =>
          target.status.state === 'reconnecting' && !over.aborted
            ? linkBack().then(() => write(method, params, options))
            : write(method, params, options);
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A name claimed by two adapters is a defect: it throws here, at start, naming both. */
export function createProtocolRouter(
  adapters: readonly PhoneProtocolAdapter[],
  link: {
    host: PhoneProtocolHost;
    /** Resolves once the client is up (the first connect). */
    started(): Promise<unknown>;
    /** Resolves once the connection that is up is synced (the first connect included). */
    synced(): Promise<void>;
    /** Resolves once the connection that is up has attached the app feed. */
    appSynced(): Promise<void>;
    /** Probe a connection whose call is overdue (Node's wakeProbe). */
    probe(): void;
    /** Nothing has arrived since `since` and no probe is out: a call sent then is worth a probe. */
    silentSince(since: number): boolean;
    /** Whether anything carries the session now; without it every deadline runs on the page's clock. */
    leg?: Pick<SendLink, 'live' | 'onChange'>;
  }
): ProtocolRouter {
  const owners = new Map<string, string>();
  const calls = new Map<string, NodeCall>();
  const fires = new Map<string, (params: unknown[], host: PhoneProtocolHost) => void | Promise<void>>();
  const capabilities = new Map<string, NodeCall>();
  for (const adapter of adapters) {
    const names = [
      ...Object.keys(adapter.calls ?? {}),
      ...Object.keys(adapter.fires ?? {}),
      ...Object.keys(adapter.capabilities ?? {}).map((capability) => `invokeCapability:${capability}`),
    ];
    for (const name of new Set(names)) {
      const owner = owners.get(name);
      if (owner !== undefined)
        throw new Error(`phone: Node method '${name}' is claimed by both '${owner}' and '${adapter.group}'`);
      owners.set(name, adapter.group);
    }
    for (const [name, handler] of Object.entries(adapter.calls ?? {})) calls.set(name, handler);
    for (const [name, handler] of Object.entries(adapter.fires ?? {})) fires.set(name, handler);
    for (const [name, handler] of Object.entries(adapter.capabilities ?? {})) capabilities.set(name, handler);
  }
  /** The handler of a call: a capability call by the capability it names, when a group claims that capability. */
  const handlerOf = (method: string, params: unknown[]): NodeCall | undefined => {
    if (method === 'invokeCapability') {
      const capability = (params[0] as { capability?: unknown } | null | undefined)?.capability;
      const claimed = typeof capability === 'string' ? capabilities.get(capability) : undefined;
      if (claimed) return claimed;
    }
    return calls.get(method);
  };
  const waiting = new Map<number, true>();
  let nextId = 1;
  const bootReads = new Map<string, Promise<unknown>>();
  /** Identical state reads still waiting for the connection or the view sync. A read already sent is never joined, so a re-read after a change
   *  always gets an answer of its own (Node: queuedReads, remote-shim-calls.ts:306-333). */
  const queuedReads = new Map<string, Promise<unknown>>();
  // What the library says of a lost connection is what the page knows as an interrupted call.
  const interrupted = (error: unknown): unknown => {
    const kind = (error as { detail?: { kind?: string } } | null)?.detail?.kind;
    return kind === 'connectionLost' || kind === 'clientClosed' ? remoteConnectionInterruptedError() : error;
  };

  const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

  const dispatch = <T>(
    method: string,
    params: unknown[],
    gated: boolean,
    onGate?: () => void,
    attempt?: SendAttempt,
    signal?: AbortSignal
  ): Promise<T> => {
    const handler = handlerOf(method, params);
    if (!handler) return Promise.reject(new UnclaimedNodeMethodError(method));
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
      // What the queue and the adapter read is what Node's PC read: the arguments after the relay's JSON (a failure rejects the call).
      const args = relayed(params);
      // Node's send(): the call waits for the connection and the view sync first (remote-shim-calls.ts:298-303). Its deadline starts when its
      // place in the queue does: no wait before that is a failure, and a call reported as failed is not waiting to run.
      let settle = (): void => undefined;
      // The queue's hold on a call that can be stopped, let go when the caller stops it or its deadline does.
      const change = endsWithItsCaller(method);
      const slot = signal || change ? new AbortController() : undefined;
      const onAbort = (): void => {
        settle();
        reject(abortError());
        slot?.abort();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        settle();
      };
      const run = (left: () => void): unknown => {
        const id = nextId++;
        waiting.set(id, true);
        // A deadline counts only while an answer can arrive: a kept session's call is answered over the next leg.
        const carrier = attempt?.link ?? link.leg;
        const clock = carrier ? liveClock(carrier.live, carrier.onChange) : undefined;
        const over = new AbortController();
        // An attempt's call is over with its send, or with its own deadline.
        const sendOver = (): void => over.abort();
        attempt?.over.addEventListener('abort', sendOver, { once: true });
        let expired = false;
        let changes = false;
        // The deadline of this call alone; an overdue call first probes the connection. A change the PC has ends with its answer or its link,
        // however long it takes: the clock then only asks again whether the link still carries it. An attempt of a send ends with the clock:
        // its repeat is the same message. So does a call that ends with its caller, which would hold every later one.
        const overdue = (error: Error): void => {
          if (changes && !change) {
            waiting.set(id, true);
            watch.progressed();
            return;
          }
          expired = true;
          cleanup();
          reject(error);
          slot?.abort(error);
        };
        const watch = armCallWatch(waiting, id, overdue, link.probe, link.silentSince, clock, clock?.now);
        settle = (): void => {
          watch.cancel();
          clock?.stop();
          waiting.delete(id);
          attempt?.over.removeEventListener('abort', sendOver);
          over.abort();
        };
        // Node restarts the deadline and starts measuring silence when this call's own frame has left, not when the call began (:258-268):
        // the client the handler reaches hands that frame to this call's claim. A call that fails before sending claims nothing.
        const own = firstFrame((sent) => void sent.then(watch.transmitted, () => undefined));
        const claim = (sent: Promise<void>): void => {
          own(sent);
          // The place of a compaction or a fork in the queue ends once the change itself has left, whatever was read before it.
          if (changes) void sent.then(left, () => undefined);
        };
        const transferProgress = (): void => {
          if (!waiting.has(id)) throw remoteConnectionInterruptedError();
          watch.progressed();
        };
        // An attempt given up on (its prompt may be back in the composer, its pairing replaced) is not sent: not when its slot
        // opens, so the client it would take then is never that of a pairing it was not made for, and no mutation of it after.
        const abandoned = (): boolean => slot?.signal.aborted === true || expired || attempt?.withdrawn() === true;
        const changing = (): void => {
          if (attempt) attempt.written();
          else changes = true;
        };
        const host: PhoneProtocolHost = {
          ...link.host,
          client: () =>
            scopeClient(callClient(link.host.client(), over.signal, abandoned, changing), claim, transferProgress),
          transferProgress,
          signal,
        };
        if (abandoned()) throw signal?.aborted ? abortError() : remoteConnectionInterruptedError();
        return handler(args, host);
      };
      // The gate is the phone's (Node's send() waits before the frame leaves), the queue is the desktop's (remote-relay-client-calls.ts:481
      // enqueues a frame on receipt): a call waiting for its gate holds no lane slot, so the ungated boot reads leave beside the sync.
      (async () => {
        // The view sync waits for the visible threads' attaches: a Retry of one of them cannot wait for the sync it unblocks.
        if (!gated || UNGATED_CALLS.has(method) || replacesAttach(method, args)) await link.started();
        else if (APP_GATED_CALLS.has(method)) await link.appSynced();
        else await link.synced();
        if (signal?.aborted) throw abortError();
        onGate?.();
        let leave!: () => void;
        const left = new Promise<void>((resolveLeft) => (leave = resolveLeft));
        return runQueued(link.host.ctx, method, args, () => run(leave), slot?.signal, left);
      })().then(
        (value) => {
          cleanup();
          resolve(value as T);
        },
        (error: unknown) => {
          cleanup();
          reject(interrupted(error));
        }
      );
    });
  };

  const queuedRead = <T>(key: string, method: string, params: unknown[]): Promise<T> => {
    const queued = queuedReads.get(key);
    if (queued) return queued as Promise<T>;
    const drop = (): void => {
      if (queuedReads.get(key) === read) queuedReads.delete(key);
    };
    const read: Promise<T> = dispatch<T>(method, params, true, drop);
    read.catch(drop);
    queuedReads.set(key, read);
    return read;
  };

  return {
    // The first identical read takes a prefetched answer before any gate: one use, and a failed read was never kept.
    call<T>(method: string, params: unknown[], attempt?: SendAttempt, signal?: AbortSignal): Promise<T> {
      const key = coalescedReadKey(method, params);
      if (!key || signal) return dispatch<T>(method, params, true, undefined, attempt, signal);
      const booted = bootReads.get(key);
      if (booted) {
        bootReads.delete(key);
        return booted as Promise<T>;
      }
      return queuedRead<T>(key, method, params);
    },
    prefetch(reads) {
      for (const [method, params] of reads) {
        const key = coalescedReadKey(method, params);
        if (!key || bootReads.has(key)) continue;
        // Everything but the sync-ordered reads leaves as soon as the client is up, beside the sync instead of behind it.
        const read = SYNC_ORDERED_BOOT_READS.has(method)
          ? queuedRead(key, method, params)
          : dispatch(method, params, false);
        read.catch(() => {
          if (bootReads.get(key) === read) bootReads.delete(key);
        });
        bootReads.set(key, read);
      }
      setTimeout(() => bootReads.clear(), BOOT_READ_WINDOW_MS);
    },
    fire(method: string, params: unknown[]): void {
      // A call the page does not wait for is still one call of the connection's queue, as in Node. Node's fire() waits for the connection,
      // not for the sync (remote-shim-calls.ts:354-359), and a failure is nobody's to hear.
      const handler = fires.get(method) ?? handlerOf(method, params);
      if (!handler) throw new UnclaimedNodeMethodError(method);
      let args: unknown[];
      try {
        args = relayed(params);
      } catch {
        // Node's fire dropped a frame it could not write (`.catch(() => {})`).
        return;
      }
      void link
        .started()
        .then(() => runQueued(link.host.ctx, method, args, () => handler(args, link.host)))
        .catch(() => undefined);
    },
    install(): void {
      for (const adapter of adapters) adapter.install?.(link.host);
    },
  };
}
