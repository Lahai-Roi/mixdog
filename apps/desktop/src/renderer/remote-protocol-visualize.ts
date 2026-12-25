import {
  type DesktopVisualizeEvent,
  type VisualizeHostEvent,
  type VisualizeHostState,
  type VisualizeRemoteExport,
  VISUALIZE_EXPORT_ID_PREFIX,
  remoteVisualizeState,
  withDeferredInline,
} from '../shared/visualize';
import { rpc } from './remote-rpc-helpers';
import { record } from './record-utils';
import type { NodeCall, PhoneProtocolAdapter, PhoneProtocolHost } from './remote-shim-protocol';
import { installVisualizeLane } from './remote-visualize-lane';

const read = (host: PhoneProtocolHost, action: string, input: Record<string, unknown> = {}): Promise<unknown> =>
  rpc(host, 'visualize/command', { action, input });

const hostState = (value: unknown): VisualizeHostState | null => {
  const state = record(value);
  return typeof state.sessionId === 'string' && state.sessionId && Array.isArray(state.tabs)
    ? (state as unknown as VisualizeHostState)
    : null;
};

/** `mirror.apply`: one change of the desktop's, as the client-safe event (null when it names no session and no URL to open). */
export function remoteVisualizeEvent(value: unknown): DesktopVisualizeEvent | null {
  const event = record(value) as Partial<VisualizeHostEvent>;
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : '';
  if (!sessionId) return null;
  const state = event.state === undefined ? null : hostState(event.state);
  const openUrl = typeof event.openUrl === 'string' && event.openUrl ? event.openUrl : '';
  if (!state && !openUrl) return null;
  return {
    sessionId,
    ...(state ? { state: remoteVisualizeState({ ...state, sessionId }) } : {}),
    ...(event.reveal === true ? { reveal: true } : {}),
    ...(event.reveal === true && typeof event.tab === 'string' && event.tab ? { tab: event.tab } : {}),
    ...(state && typeof event.updated === 'string' && event.updated ? { updated: event.updated } : {}),
    ...(state && event.held === true ? { held: true } : {}),
    ...(state && event.held === true && Number.isFinite(event.heldSince) ? { heldSince: event.heldSince } : {}),
    ...(state && event.held === true && Array.isArray(event.heldCalls) && event.heldCalls.length
      ? { heldCalls: event.heldCalls.map(String).filter(Boolean) }
      : {}),
    ...(openUrl ? { openUrl } : {}),
  };
}

/** `visualizeExport`'s argument checks (`requiredVisualizeTabCommand` for an export): png or pdf, the pane optional. */
function exportRequest(
  tabId: unknown,
  format: unknown,
  pane: unknown
): { tabId: string; format: 'png' | 'pdf'; pane?: number } {
  if (format !== 'png' && format !== 'pdf') throw new TypeError('export format is invalid.');
  if (typeof tabId !== 'string' || !tabId.trim() || tabId.trim().length > 64)
    throw new TypeError('visualize tab id is invalid.');
  if (
    pane !== undefined &&
    pane !== null &&
    (typeof pane !== 'number' || !Number.isInteger(pane) || pane < 0 || pane > 15)
  ) {
    throw new TypeError('visualize pane index is invalid.');
  }
  return { tabId: tabId.trim(), format, ...(typeof pane === 'number' ? { pane } : {}) };
}

/** The host's snapshot as the client-safe one. */
export function remoteVisualizeStates(snapshot: readonly VisualizeHostState[], options: unknown) {
  const states = snapshot.map(remoteVisualizeState);
  // A client that reads inline sources on open asks for the snapshot without them.
  return record(options).deferInline === true ? states.map(withDeferredInline) : states;
}

const calls: Record<string, NodeCall> = {
  visualizeState: async ([options], host) =>
    remoteVisualizeStates((await read(host, 'state')) as VisualizeHostState[], options),
  visualizePaneInline: ([sessionId, tabId, index], host) => read(host, 'paneInline', { sessionId, tabId, pane: index }),
  visualizeCommand: async ([command], host) => {
    const { action, ...input } = record(command);
    return (await read(host, typeof action === 'string' ? action : '', input)) ?? null;
  },
  // `options`: the page too, unless it is the `known` one. An older host answers the file alone.
  visualizePaneFile: ([sessionId, tabId, index, options], host) =>
    read(host, 'paneFile', { sessionId, tabId, pane: index, ...record(options) }),
  visualizePaneAssets: ([sessionId, tabId, index, assets, room], host) =>
    read(host, 'paneAssets', { sessionId, tabId, pane: index, assets, room }),
  visualizePaneRange: ([sessionId, tabId, rel, offset, length, index], host) =>
    read(host, 'paneRange', {
      sessionId,
      tabId,
      rel,
      offset,
      length,
      ...(index === undefined || index === null ? {} : { pane: index }),
    }),
  visualizePanePages: ([sessionId, tabId, index, options], host) =>
    read(host, 'panePages', { sessionId, tabId, pane: index, options: record(options) }),
  visualizeExport: ([sessionId, tabId, format, pane]): VisualizeRemoteExport => {
    const request = exportRequest(tabId, format, pane);
    return {
      source: {
        kind: 'export',
        sessionId: String(sessionId),
        exportId: `${VISUALIZE_EXPORT_ID_PREFIX}${JSON.stringify(request)}`,
      },
      name: `visualize.${request.format}`,
    };
  },
};

type EventPart = { id: number; index: number; count: number; text: string };

/** An event too large for one frame arrives as ordered `part`s queued together to a connection. Returns the whole event once its last
 *  part is in, and null while parts are pending or when the sequence was lost (a sequence that does not start at part 0, a gap, or
 *  unparsable text), which asks the page to read the state again. */
function createEventAssembler(resync: () => void) {
  let assembling: { id: number; count: number; next: number; text: string } | null = null;
  return (params: unknown): unknown => {
    const part = record(record(params).part);
    if (!Object.keys(part).length) return params;
    const { id, index, count, text } = part as EventPart;
    if (index === 0 && assembling) resync();
    if (index === 0) assembling = { id, count, next: 0, text: '' };
    if (!assembling || assembling.id !== id || assembling.next !== index || typeof text !== 'string') {
      assembling = null;
      resync();
      return null;
    }
    assembling.text += text;
    assembling.next += 1;
    if (assembling.next < assembling.count) return null;
    const whole = assembling.text;
    assembling = null;
    try {
      return JSON.parse(whole);
    } catch {
      resync();
      return null;
    }
  };
}

/** Reads the notifications of one connection, in order: the event each completes, or null. */
export function createVisualizeEventReader(resync: () => void): (params: unknown) => DesktopVisualizeEvent | null {
  const assemble = createEventAssembler(resync);
  return (params) => remoteVisualizeEvent(assemble(params));
}

const reader = { peek: () => createVisualizeEventReader, load: async () => createVisualizeEventReader };

export const adapter: PhoneProtocolAdapter = {
  group: 'visualize',
  calls,
  install: (host) => installVisualizeLane(host, reader),
};
