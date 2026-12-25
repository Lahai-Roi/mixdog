import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { WebContents } from 'electron';

import type { DesktopBrowserDownload, DesktopBrowserDownloadAct } from '../../shared/contract';
import { boundedInteger } from './host-types';
import { redactBrowserText, redactBrowserUrl } from './redaction';

export interface TrackedBrowserDownload {
  id: string;
  file: string;
  path: string;
  url: string;
  mimeType: string;
  state: string;
  received: number;
  total: number;
  startedAt: number;
  completedAt?: number;
  /** The agent's last action started it: what a wait without an id is for. */
  fromLastAction?: boolean;
}

interface BrowserDownloadsHost {
  /** Newest first, isolated to the addressed browser session. */
  downloads(sessionId: string): TrackedBrowserDownload[];
  pause(ms: number, signal?: AbortSignal): Promise<void>;
  /** Above this a file is reported by path instead of attached. */
  attachMaxBytes: number;
}

const DEFAULT_WAIT_MS = 10_000;
const MAX_WAIT_MS = 30_000;
const MIN_WAIT_MS = 500;
const WAIT_POLL_MS = 100;
export const MAX_BROWSER_DOWNLOAD_BYTES = 500 * 1024 * 1024;
export const MAX_BROWSER_SESSION_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export function browserDownloadExceedsLimit(received: number, total: number, sessionReceived = 0): boolean {
  return (
    received > MAX_BROWSER_DOWNLOAD_BYTES ||
    total > MAX_BROWSER_DOWNLOAD_BYTES ||
    sessionReceived > MAX_BROWSER_SESSION_DOWNLOAD_BYTES
  );
}

export function safeBrowserDownloadName(suggested: string): string {
  const leaf = basename(String(suggested || '').replace(/\\/g, '/')).trim();
  let safe = leaf
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are invalid in file names and are replaced
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 180);
  if (!safe || safe === '.' || safe === '..') safe = 'download';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
  return safe;
}

export function browserDownloadSavePath(
  directory: string,
  suggested: string,
  options: {
    exists?: (path: string) => boolean;
    now?: () => number;
  } = {}
): { file: string; path: string } {
  const file = safeBrowserDownloadName(suggested);
  const exists = options.exists || existsSync;
  const initial = join(directory, file);
  if (!exists(initial)) return { file, path: initial };
  const stamp = (options.now || Date.now)().toString(36);
  for (let index = 0; index < 1_000; index += 1) {
    const prefix = index ? `${stamp}-${index}` : stamp;
    const candidate = join(directory, `${prefix}-${file}`);
    if (!exists(candidate)) return { file, path: candidate };
  }
  throw new Error('could not allocate a unique browser download path');
}

/** Extension-derived type; the reported type is the fallback for unknown extensions. */
export function downloadMimeType(path: string, fallback: string): string {
  const extension = path.split('.').pop()?.toLowerCase() || '';
  const types: Record<string, string> = {
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    pdf: 'application/pdf',
    html: 'text/html',
    htm: 'text/html',
    xml: 'application/xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    zip: 'application/zip',
  };
  return types[extension] || fallback || 'application/octet-stream';
}

async function readDownloadForAttachment(
  selected: TrackedBrowserDownload,
  attachMaxBytes: number,
  signal?: AbortSignal
): Promise<Buffer> {
  const handle = await open(selected.path, 'r');
  try {
    signal?.throwIfAborted();
    const info = await handle.stat();
    signal?.throwIfAborted();
    if (!info.isFile()) throw new Error(`download ${selected.id} is not a readable file`);
    if (info.size > attachMaxBytes) {
      throw new Error(
        `download ${selected.id} is ${info.size} bytes; inline attachment limit is ${attachMaxBytes} bytes. Use read with path ${selected.path}`
      );
    }
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    const after = await handle.stat();
    signal?.throwIfAborted();
    if (after.size !== info.size || offset !== info.size) {
      throw new Error(`download ${selected.id} changed while it was being attached; retry`);
    }
    return data;
  } finally {
    await handle.close();
  }
}

export function createBrowserDownloads(host: BrowserDownloadsHost) {
  const { downloads, pause, attachMaxBytes } = host;

  async function waitForDownload(
    sessionId: string,
    downloadId: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    let selectedId = downloadId;
    const startedAt = Date.now();
    for (;;) {
      signal?.throwIfAborted();
      const entries = downloads(sessionId);
      selectedId ||= entries.find((entry) => entry.fromLastAction)?.id;
      const selected = entries.find((entry) => entry.id === selectedId);
      if (selected && selected.state !== 'in_progress') {
        if (selected.state !== 'completed') {
          throw new Error(`download ${selected.id} ended as ${selected.state}`);
        }
        return selected.id;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        const newest = entries[0];
        if (!selectedId && newest) {
          throw new Error(
            `no download started within ${timeoutMs}ms of the wait. The newest one, ${newest.id} ${redactBrowserText(newest.file)} (${newest.state}), ` +
              'was not started by the last action: name it with downloadId if it is the one'
          );
        }
        throw new Error(`download ${selectedId || '(not started)'} did not complete within ${timeoutMs}ms`);
      }
      await pause(WAIT_POLL_MS, signal);
    }
  }

  async function listDownloads(
    sessionId: string,
    command: {
      downloadId?: string;
      wait?: boolean;
      attach?: boolean;
      timeoutMs?: number;
    } = {},
    signal?: AbortSignal
  ): Promise<{ text: string; file?: { mimeType: string; data: string; name: string } }> {
    signal?.throwIfAborted();
    let selectedId = command.downloadId;
    if (command.wait) {
      const timeoutMs = boundedInteger(command.timeoutMs, DEFAULT_WAIT_MS, MIN_WAIT_MS, MAX_WAIT_MS);
      selectedId = await waitForDownload(sessionId, selectedId, timeoutMs, signal);
    }
    const recorded = downloads(sessionId);
    if (recorded.length === 0) return { text: 'No downloads this session.' };
    const lines = recorded.map((entry) => {
      const bytes = entry.total > 0 ? entry.total : entry.received;
      return (
        `- [${entry.id}] ${redactBrowserText(entry.file)} — ${entry.state}, ${Math.max(1, Math.round(bytes / 1024))} KB, ${entry.mimeType} → ${entry.path}\n` +
        `  from ${redactBrowserUrl(entry.url)}`
      );
    });
    const result: { text: string; file?: { mimeType: string; data: string; name: string } } = {
      text: `Downloads this session (newest first):\n${lines.join('\n')}`,
    };
    if (!command.attach) return result;
    const selected = selectedId
      ? recorded.find((download) => download.id === selectedId)
      : recorded.find((download) => download.state === 'completed');
    if (!selected) throw new Error('no completed download is available to attach');
    if (selected.state !== 'completed') {
      throw new Error(`download ${selected.id} is ${selected.state}; wait for completion before attaching`);
    }
    const data = await readDownloadForAttachment(selected, attachMaxBytes, signal);
    signal?.throwIfAborted();
    result.text += `\n\nAttached download ${selected.id} as ${selected.file}.`;
    result.file = {
      mimeType: downloadMimeType(selected.file, selected.mimeType),
      data: data.toString('base64'),
      name: selected.file,
    };
    return result;
  }

  return { listDownloads };
}

interface BrowserDownloadLedgerHost {
  /** Where files land; downloads auto-save here with no dialog. */
  downloadsDirectory(): string;
  /** The conversation session that owns a guest, if it is registered. */
  sessionIdForGuest(guest: WebContents): string | undefined;
  defaultSessionId: string;
  /** The agent's action that brought the page where it is; none when a person did, whose downloads are his own. */
  agentAction(guest: WebContents): number | undefined;
}

/** A download a person started, as their pane shows it until it is dismissed. */
interface ShownDownload {
  entry: TrackedBrowserDownload;
  item: Electron.DownloadItem;
  /** The transfer broke off and can be taken up again. */
  interrupted: boolean;
}

function shownState({ entry, interrupted }: ShownDownload): DesktopBrowserDownload['state'] {
  if (entry.state === 'completed') return 'done';
  if (entry.state !== 'in_progress') return 'failed';
  return interrupted ? 'stopped' : 'running';
}

/** The per-session download record the `downloads` action reports, the size
 *  guard that cancels an agent's file before it exhausts the session's budget,
 *  and what the pane shows of a person's own, which run to their end. */
export function createBrowserDownloadLedger(host: BrowserDownloadLedgerHost) {
  const { downloadsDirectory, sessionIdForGuest, defaultSessionId } = host;
  const downloadsBySession = new Map<string, TrackedBrowserDownload[]>();
  const downloadedBytesBySession = new Map<string, number>();
  // Transfers still running, kept apart from the history, which is capped.
  const activeBySession = new Map<string, Set<TrackedBrowserDownload>>();
  const shownBySession = new Map<string, Map<string, ShownDownload>>();
  // The last action of each session's agent. A page an earlier one opened keeps that one's number.
  const lastAction = new Map<string, number>();
  let nextDownloadId = 0;

  const shown = {
    /** Newest first. */
    list(sessionId: string): DesktopBrowserDownload[] {
      return [...(shownBySession.get(sessionId)?.values() ?? [])].reverse().map((download) => ({
        id: download.entry.id,
        name: download.entry.file,
        folder: dirname(download.entry.path),
        state: shownState(download),
        received: download.entry.received,
        total: Math.max(0, download.entry.total),
      }));
    },
    act(sessionId: string, id: string, act: DesktopBrowserDownloadAct): void {
      const downloads = shownBySession.get(sessionId);
      const download = downloads?.get(id);
      if (!downloads || !download) return;
      const over = download.entry.state !== 'in_progress';
      if (act === 'dismiss' && over) downloads.delete(id);
      else if (act === 'cancel' && !over) {
        downloads.delete(id);
        download.item.cancel();
      } else if (act === 'resume' && download.interrupted) download.item.resume();
    },
  };

  /** The agent is about to do something the page can answer with a download. */
  function agentActs(guest: WebContents, action: number): void {
    const sessionId = sessionIdForGuest(guest) ?? defaultSessionId;
    for (const entry of downloadsForSession(sessionId)) entry.fromLastAction = false;
    lastAction.set(sessionId, action);
  }

  function hasActiveDownload(sessionId: string): boolean {
    return (activeBySession.get(sessionId)?.size ?? 0) > 0;
  }

  function downloadsForSession(sessionId: string): TrackedBrowserDownload[] {
    return downloadsBySession.get(sessionId) ?? [];
  }

  function onWillDownload(_event: Electron.Event, item: Electron.DownloadItem, webContents?: WebContents): void {
    const ownerSessionId = webContents ? (sessionIdForGuest(webContents) ?? defaultSessionId) : defaultSessionId;
    const agentAction = webContents && host.agentAction(webContents);
    const destination = browserDownloadSavePath(downloadsDirectory(), item.getFilename());
    item.setSavePath(destination.path);
    const entry: TrackedBrowserDownload = {
      id: `d${++nextDownloadId}`,
      file: destination.file,
      path: destination.path,
      url: item.getURL(),
      mimeType: item.getMimeType() || 'application/octet-stream',
      state: 'in_progress',
      received: 0,
      total: item.getTotalBytes(),
      startedAt: Date.now(),
      fromLastAction: agentAction !== undefined && agentAction === lastAction.get(ownerSessionId),
    };
    const downloads = downloadsForSession(ownerSessionId);
    downloads.unshift(entry);
    if (downloads.length > 20) downloads.length = 20;
    downloadsBySession.set(ownerSessionId, downloads);
    const active = activeBySession.get(ownerSessionId) ?? new Set();
    active.add(entry);
    activeBySession.set(ownerSessionId, active);
    const limited = agentAction !== undefined;
    const own: ShownDownload | undefined = limited ? undefined : { entry, item, interrupted: false };
    if (own) {
      const visible = shownBySession.get(ownerSessionId) ?? new Map<string, ShownDownload>();
      visible.set(entry.id, own);
      shownBySession.set(ownerSessionId, visible);
    }
    // Every download of the agent contributes to the same live session total. A per-item
    // copy would overwrite bytes reported by concurrent downloads.
    function recordReceived(received: number): number {
      const current = limited && downloadsBySession.get(ownerSessionId) === downloads;
      const sessionReceived = current
        ? (downloadedBytesBySession.get(ownerSessionId) ?? 0) + Math.max(0, received - entry.received)
        : 0;
      if (current) downloadedBytesBySession.set(ownerSessionId, sessionReceived);
      entry.received = received;
      return sessionReceived;
    }
    let sizeLimitExceeded =
      limited &&
      browserDownloadExceedsLimit(entry.received, entry.total, downloadedBytesBySession.get(ownerSessionId) ?? 0);
    item.on('updated', (_updatedEvent, state) => {
      const received = item.getReceivedBytes();
      const sessionDownloadedBytes = recordReceived(received);
      entry.total = item.getTotalBytes();
      if (own) own.interrupted = state === 'interrupted';
      else if (!sizeLimitExceeded && browserDownloadExceedsLimit(entry.received, entry.total, sessionDownloadedBytes)) {
        sizeLimitExceeded = true;
        item.cancel();
      }
    });
    item.once('done', (_doneEvent, state) => {
      const received = item.getReceivedBytes();
      const sessionDownloadedBytes = recordReceived(received);
      sizeLimitExceeded ||= limited && browserDownloadExceedsLimit(received, entry.total, sessionDownloadedBytes);
      entry.state = sizeLimitExceeded ? 'cancelled_size_limit' : state;
      entry.completedAt = Date.now();
      active.delete(entry);
    });
    if (sizeLimitExceeded) item.cancel();
  }

  function release(sessionId: string): void {
    downloadsBySession.delete(sessionId);
    downloadedBytesBySession.delete(sessionId);
    activeBySession.delete(sessionId);
    shownBySession.delete(sessionId);
    lastAction.delete(sessionId);
  }

  return { agentActs, downloadsForSession, hasActiveDownload, onWillDownload, release, shown };
}
