import { useSyncExternalStore } from 'react';
import type { VisualizeInlineKind } from '../shared/visualize-light';
import type { TranscriptItem } from './desktop-types';
import { t } from './i18n';
import { asRecord } from './text-format';
import {
  desktopToolActivitySurface,
  desktopToolDisplayIdentity,
  flattenedToolActivityItems,
} from './transcript-tool-core';
import type { VisualizeCardCall } from './visualize-card-model';

export interface VisualizeOpener {
  callId: string;
  tabs: readonly { id: string; target: string }[];
  launchCallId: string;
  ownerTurnId: string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The opener of a row a conversation keeps of another session's open; null for any other row. */
export function workerOpenOf(item: TranscriptItem | undefined): VisualizeOpener | null {
  const by = item?.kind === 'tool' ? asRecord(item.openedBy) : null;
  if (!by) return null;
  const tabs = (Array.isArray(by.tabs) ? by.tabs : []).flatMap((tab) => {
    const id = text(asRecord(tab)?.id);
    return id ? [{ id, target: text(asRecord(tab)?.target) }] : [];
  });
  return { callId: text(by.callId), tabs, launchCallId: text(by.launchCallId), ownerTurnId: text(by.ownerTurnId) };
}

/** When a turn's tool rounds last ran (ms): the time of its preview tiles. */
export function visualizeTurnEndAt(items: readonly TranscriptItem[]): number {
  let at = 0;
  for (const item of flattenedToolActivityItems(items)) {
    at = Math.max(at, Number(item.completedAt ?? item.at ?? item.startedAt) || 0);
  }
  return at;
}

/** What an inline content is called on the tool row when it has no title. */
export function visualizeInlineKindLabel(kind: VisualizeInlineKind): string {
  switch (kind) {
    case 'mermaid':
      return t('Mermaid diagram');
    case 'chart':
      return t('Chart');
    case 'svg':
      return 'SVG';
    case 'html':
      return 'HTML';
    case 'markdown':
      return 'Markdown';
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

/** An object, or the JSON text of one (models may send either). */
function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return asRecord(value);
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

export function callArgs(item: TranscriptItem): { action: string; input: Record<string, unknown> } {
  const root = jsonRecord(desktopToolDisplayIdentity(item.name, item.args).args);
  const surface = desktopToolActivitySurface(item.name, item.args);
  return {
    action: String(root?.action ?? surface.args.action ?? ''),
    input: jsonRecord(root?.input) ?? surface.args,
  };
}

type VisualizeCardBridgeImpl = {
  withWorkerOpens(toolItems: readonly TranscriptItem[], items: readonly TranscriptItem[]): readonly TranscriptItem[];
  visualizeCardCalls(items: readonly TranscriptItem[]): readonly VisualizeCardCall[];
  visualizedTargets(items: readonly TranscriptItem[]): string[];
  rememberVisualizeTabTitles(sessionId: string, items: readonly TranscriptItem[]): void;
  visualizeCallTabTitle(sessionId: string, item: TranscriptItem): string;
};

let impl: VisualizeCardBridgeImpl | null = null;
let loading = false;
let version = 0;
const listeners = new Set<() => void>();

export function registerVisualizeCardBridge(next: VisualizeCardBridgeImpl): void {
  impl = next;
  version += 1;
  for (const listener of [...listeners]) listener();
}

function ensureVisualizeCardModel(): void {
  if (impl || loading) return;
  loading = true;
  void import('./visualize-card-model').catch(() => {
    loading = false;
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders callers once `visualize-card-model` loads on demand. */
export function useVisualizeCardBridgeVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => 0
  );
}

function isVisualizeRelatedItem(item: TranscriptItem | undefined): boolean {
  if (!item) return false;
  if (item.kind === 'tool' && asRecord(item.openedBy)) return true;
  return desktopToolActivitySurface(item.name, item.args).normalizedName === 'visualize';
}

function hasVisualizeRelatedItems(items: readonly TranscriptItem[]): boolean {
  for (const item of items) {
    if (isVisualizeRelatedItem(item)) return true;
    if (item.kind === 'toolgroup' && Array.isArray(item.items)) {
      for (const child of flattenedToolActivityItems([item])) {
        if (isVisualizeRelatedItem(child)) return true;
      }
    }
  }
  return false;
}

const EMPTY_CALLS: readonly VisualizeCardCall[] = [];
const EMPTY_TARGETS: string[] = [];

export function withWorkerOpens(
  toolItems: readonly TranscriptItem[],
  items: readonly TranscriptItem[]
): readonly TranscriptItem[] {
  if (impl) return impl.withWorkerOpens(toolItems, items);
  if (hasVisualizeRelatedItems(items)) ensureVisualizeCardModel();
  return toolItems;
}

export function visualizeCardCalls(items: readonly TranscriptItem[]): readonly VisualizeCardCall[] {
  if (impl) return impl.visualizeCardCalls(items);
  if (hasVisualizeRelatedItems(items)) ensureVisualizeCardModel();
  return EMPTY_CALLS;
}

export function visualizedTargets(items: readonly TranscriptItem[]): string[] {
  if (impl) return impl.visualizedTargets(items);
  if (hasVisualizeRelatedItems(items)) ensureVisualizeCardModel();
  return EMPTY_TARGETS;
}

export function rememberVisualizeTabTitles(sessionId: string, items: readonly TranscriptItem[]): void {
  if (impl) {
    impl.rememberVisualizeTabTitles(sessionId, items);
    return;
  }
  if (hasVisualizeRelatedItems(items)) ensureVisualizeCardModel();
}

export function visualizeCallTabTitle(sessionId: string, item: TranscriptItem): string {
  if (impl) return impl.visualizeCallTabTitle(sessionId, item);
  if (isVisualizeRelatedItem(item)) ensureVisualizeCardModel();
  return '';
}
