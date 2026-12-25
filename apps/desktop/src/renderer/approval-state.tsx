import { createContext, type ComponentProps } from 'react';
import type { TranscriptItem } from './desktop-types';
import { deferredModule, useDeferredLoad } from './deferred-module';
import { t } from './i18n';
import { carriedLatest } from './list-carry';
import { LoadFailureNotice } from './load-failure';
import type * as ApprovalCardModule from './ApprovalCard';
import type * as QuestionCardModule from './QuestionCard';

/** Opens a sub-agent's session from the card ("세션 열기"); provided by the dock. */
export const ApprovalOpenSessionContext = createContext<((sessionId: string) => void) | null>(null);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const controlReadyIds = new Set<string>();
export const approvalOwners = new Map<string, string>();

export function noteApprovalOwner(id: string, ownerSessionId: string): void {
  if (!id || !ownerSessionId) return;
  approvalOwners.set(id, ownerSessionId);
}

/** The request was decided: what its card remembered for a remount goes. */
export function releaseApprovalCardState(id: string): void {
  if (!id) return;
  controlReadyIds.delete(id);
  approvalOwners.delete(id);
}

export const heldSettled = new Map<string, ReadonlyMap<string, string>>();
const heldReaders = new Map<string, number>();
const heldListeners = new Set<() => void>();

export const subscribeHeld = (listener: () => void) => {
  heldListeners.add(listener);
  return () => heldListeners.delete(listener);
};

const notifyHeld = () => {
  for (const listener of heldListeners) listener();
};

/** Releases every approval card remount state and held-request settlement belonging to `sessionId`. */
export function releaseApprovalSessionState(sessionId: string): void {
  if (!sessionId) return;
  for (const [id, owner] of [...approvalOwners]) {
    if (owner === sessionId) releaseApprovalCardState(id);
  }
  if (heldSettled.delete(sessionId)) notifyHeld();
}

/** Retains `sessionId`'s held-settlement table while a conversation pane shows it; drops it when the last pane leaves. */
export function retainHeldSettlements(sessionId: string): () => void {
  if (!sessionId) return () => {};
  heldReaders.set(sessionId, (heldReaders.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (heldReaders.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      heldReaders.set(sessionId, remaining);
      return;
    }
    heldReaders.delete(sessionId);
    if (heldSettled.delete(sessionId)) notifyHeld();
  };
}

const NO_SETTLEMENTS: ReadonlyMap<string, string> = new Map();
const heldSettlementsOf = carriedLatest((item: TranscriptItem) => {
  const held = asRecord(item?.heldRequest);
  if (!held?.id || held.status === 'pending') return undefined;
  return [String(held.id), `${held.status}|${String(held.device || '')}`] as const;
});

/** Record the settled held requests of `sessionId`'s transcript (`status|device`). */
export function publishHeldSettlements(sessionId: string, items: readonly TranscriptItem[]): void {
  const next = heldSettlementsOf(items);
  const previous = heldSettled.get(sessionId) ?? NO_SETTLEMENTS;
  if (previous === next) return;
  if (previous.size === next.size && [...next].every(([key, value]) => previous.get(key) === value)) return;
  if (next.size) heldSettled.set(sessionId, next);
  else heldSettled.delete(sessionId);
  notifyHeld();
}

type ApprovalCardExports = Pick<
  typeof ApprovalCardModule,
  'ApprovalCard' | 'HeldRequestCard' | 'approvalCardModel' | 'approvalRecordLabel'
>;

let registeredApprovalCard: ApprovalCardExports | null = null;
const approvalCardModule = deferredModule<ApprovalCardExports>(() => import('./ApprovalCard'));
const questionCardModule = deferredModule<Pick<typeof QuestionCardModule, 'QuestionCard'>>(
  () => import('./QuestionCard')
);

/** Both request cards in hand before a turn can ask: one that arrives takes the room it replaces at once. */
export function preloadRequestCards(): Promise<unknown> {
  return Promise.all([questionCardModule.load(), registeredApprovalCard ?? approvalCardModule.load()]);
}

export function registerApprovalCardModule(exports: ApprovalCardExports): void {
  registeredApprovalCard = exports;
}

export function loadedApprovalCardExports(): ApprovalCardExports | null {
  return registeredApprovalCard ?? approvalCardModule.peek();
}

export function LazyApprovalCard(props: ComponentProps<typeof ApprovalCardModule.ApprovalCard>) {
  const load = useDeferredLoad(approvalCardModule, { load: !registeredApprovalCard });
  const mod = registeredApprovalCard ?? load.loaded;
  if (!mod) return <LoadFailureNotice title={t('Waiting for approval')} load={load} />;
  const Component = mod.ApprovalCard;
  return <Component {...props} />;
}

export function LazyHeldRequestCard(props: ComponentProps<typeof ApprovalCardModule.HeldRequestCard>) {
  const load = useDeferredLoad(approvalCardModule, { load: !registeredApprovalCard });
  const mod = registeredApprovalCard ?? load.loaded;
  if (!mod) return <LoadFailureNotice title={t('Waiting for approval')} load={load} />;
  const Component = mod.HeldRequestCard;
  return <Component {...props} />;
}

export function LazyQuestionCard(props: ComponentProps<typeof QuestionCardModule.QuestionCard>) {
  const load = useDeferredLoad(questionCardModule);
  if (!load.loaded) return <LoadFailureNotice title={t('Waiting for your answer')} load={load} />;
  const Component = load.loaded.QuestionCard;
  return <Component {...props} />;
}
