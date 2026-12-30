import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { historyPositionOf } from '../../../../packages/protocol-client/src/rows.ts';
import type {
  DesktopPendingUndoState,
  DesktopUndoAttentionJob,
  DesktopUndoAttentionReason,
  DesktopUndoCutPosition,
  DesktopUndoForce,
  DesktopUndoMode,
  DesktopUndoPreview,
  DesktopUndoRefusal,
} from '../shared/contract';
import { useAgentChatSession } from './agent-chat-mode';
import { deferredModule, useDeferredModule } from './deferred-module';
import { showErrorToast } from './desktop-toast-emit';
import type { RecordValue, Snapshot, TranscriptItem } from './desktop-types';
import { errorMessageText } from './ErrorNotice';
import { t } from './i18n';
import { defaultSessionLaneStore, useSessionLane } from './session-lane-store';
import { SteerContext, type SteerContextValue } from './steer-actions';

const undoDialogModule = deferredModule(() => import('./MessageUndoDialog'));

type UndoOpsModule = typeof import('./message-undo');
let registeredUndoOps: UndoOpsModule | null = null;
const undoOpsModule = deferredModule<UndoOpsModule>(() => import('./message-undo'));

export function registerUndoOps(mod: UndoOpsModule): void {
  registeredUndoOps = mod;
}

const loadUndoOps = (): Promise<UndoOpsModule> =>
  registeredUndoOps ? Promise.resolve(registeredUndoOps) : undoOpsModule.load();

/** Runs `run` on the undo operations, in this call when they are there. A reader's request they could not be loaded for
 *  is told, never dropped, and the next one loads them again. */
function withUndoOps(run: (ops: UndoOpsModule) => void, failed?: () => void): void {
  if (registeredUndoOps) {
    run(registeredUndoOps);
    return;
  }
  undoOpsModule.load().then(run, (error: unknown) => {
    failed?.();
    showErrorToast(t('Something went wrong.'), error);
  });
}

export type UndoTarget = { position: string; text: string };

export type UndoAttention = {
  reason?: DesktopUndoAttentionReason;
  paths: string[];
  refusals?: DesktopUndoRefusal[];
  jobs: DesktopUndoAttentionJob[];
  detail?: string;
};

/** A prompt handed back that the composer could not take without touching its draft. */
export type UndoOffer = { opId: string; record: RecordValue };

/** Why the last undo did not happen: one line in the reader's language, and what it names behind details. `info`:
 *  the reader asked for it (cancelled), not a failure. */
export type UndoFailure = {
  line: string;
  details?: string[];
  tone?: 'info';
  /** A second plain line: what the undo never recorded. */
  note?: string;
  /** The operation whose forced files Reapply puts back. */
  reapplyOpId?: string;
  /** False when only the forced-file recovery way back remains after the receipt line was dismissed. */
  dismissible?: boolean;
};

export type SessionUndoState = {
  /** The operation this device confirmed or retried: a retry or a cancel names it again. */
  opId?: string;
  running?: boolean;
  /** A `thread/undo/abandon` is out. */
  abandoning?: boolean;
  /** Why the last cancel was refused, in the reader's language. */
  abandonError?: string;
  /** A request that failed here (it left no receipt), or a scope that changed with no dialog to reopen. */
  failure?: UndoFailure;
  offer?: UndoOffer;
  /** Reapply of a forced undo's hand edits is out, or why it did not put them all back. */
  reapplying?: boolean;
  reapplyError?: string;
};

/** How an operation delivers its prompt and handles a scope conflict (supplied by the pane that started it). */
export type UndoHandlers = {
  /** Put the restored prompt into the composer; false when the composer already holds one. */
  offer(record: RecordValue): boolean;
  scopeChanged(): void;
};

const sessionStates = new Map<string, SessionUndoState>();
const sessionListeners = new Set<() => void>();
const NO_UNDO: SessionUndoState = {};

export function sessionUndoState(sessionId: string): SessionUndoState {
  return sessionStates.get(sessionId) ?? NO_UNDO;
}

export function updateSessionUndo(sessionId: string, patch: SessionUndoState): void {
  sessionStates.set(sessionId, { ...sessionUndoState(sessionId), ...patch });
  for (const listener of [...sessionListeners]) listener();
}

function subscribeSessionUndo(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function useSessionUndo(sessionId: string): SessionUndoState {
  const read = useCallback(() => sessionUndoState(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeSessionUndo, read, read);
}

/** An undo runs or waits on the reader: the conversation is read-only and nothing changes its draft or files. */
export function useUndoLocked(sessionId: string, pendingUndo: DesktopPendingUndoState | null | undefined): boolean {
  const local = useSessionUndo(sessionId);
  const pending = pendingUndo ?? null;
  return Boolean(pending && (!pending.receipt || pending.phase === 'needsAttention')) || local.running === true;
}

/** A human, turn-starting prompt: not a steer into a running turn, a message still queued, a room or bot message, or a
 *  routine's wake. */
export function isTurnPromptItem(item: TranscriptItem): boolean {
  return (
    item.kind === 'user' &&
    item.pending !== true &&
    !item.steer &&
    item.steered !== true &&
    !item.room &&
    !item.fromAgent &&
    !item.sender &&
    !item.routineTrigger
  );
}

/** A committed such prompt. One that compaction archived is offered too: its preview says whether it can go. */
export function isUndoTarget(item: TranscriptItem): boolean {
  return isTurnPromptItem(item) && Boolean(historyPositionOf(item));
}

/** Where a fork ends: before a prompt, or through a reply. */
export type ForkPoint = { beforePosition: string } | { throughPosition: string };

/** A prompt a fork can stop ahead of: any that opened a turn, whoever sent it. */
export function isForkTarget(item: TranscriptItem): boolean {
  return (
    item.kind === 'user' &&
    item.pending !== true &&
    !item.steer &&
    item.steered !== true &&
    !item.room &&
    Boolean(historyPositionOf(item))
  );
}

/** Where a committed undo cut the conversation, from the thread's durable receipt: every device sees it, after a
 *  reload too, until the next turn starts and the core clears it. */
export function undoCutOf(pending: DesktopPendingUndoState | null | undefined): DesktopUndoCutPosition | undefined {
  const receipt = pending?.receipt;
  return receipt?.outcome.kind === 'committed' ? receipt.cutPosition : undefined;
}

type ReleaseSessionUndoHook = (sessionId: string, state: SessionUndoState | undefined) => void;
let releaseSessionUndoHook: ReleaseSessionUndoHook | null = null;

export function registerReleaseSessionUndoHook(hook: ReleaseSessionUndoHook): void {
  releaseSessionUndoHook = hook;
}

/** A session was deleted for good: what this device kept of its undo goes (a handed-back prompt with its images, the
 *  forced files of its last operation, the operations it knows). */
export function releaseSessionUndo(sessionId: string): void {
  const state = sessionStates.get(sessionId);
  releaseSessionUndoHook?.(sessionId, state);
  if (!sessionStates.delete(sessionId)) return;
  for (const listener of [...sessionListeners]) listener();
}

export type MessageUndo = {
  sessionId: string;
  /** Undo can be asked for now: a session whose host offers it, none in flight. */
  available: boolean;
  /** An undo runs or waits on the reader: the conversation is read-only. */
  locked: boolean;
  pending: DesktopPendingUndoState | null;
  open(target: UndoTarget, anchor: HTMLElement | null): void;
  /** Fork a new session: before a prompt (`restore`: it goes to the new session's composer), or through a reply. Absent
   *  where the host cannot. */
  fork?(at: ForkPoint, restore?: boolean): void;
  /** Quote a reply into this pane's composer, as its selection menu quotes a passage. Absent where the pane has none. */
  quote?(text: string): void;
  retry(): void;
  /** Give up the pending undo before the conversation is cut (`thread/undo/abandon`). */
  abandon(): void;
};

const MessageUndoContext = createContext<MessageUndo | null>(null);

export function useMessageUndo(): MessageUndo | null {
  return useContext(MessageUndoContext);
}

/** Where a dialog was asked from: the control, and the pane it stands in. */
type UndoPlace = { anchor: HTMLElement | null; pane: HTMLElement | null };

/** The control a dialog was asked from, or, when the row hid it while the undo ran, that prompt's control now. */
function liveAnchor(place: UndoPlace, position: string): HTMLElement | null {
  if (place.anchor?.isConnected) return place.anchor;
  const scope = place.pane?.isConnected ? place.pane : document;
  const control = [...scope.querySelectorAll<HTMLElement>('[data-undo-position]')].find(
    (entry) => entry.dataset.undoPosition === position
  );
  const button = control?.matches('button') ? control : control?.querySelector<HTMLElement>('.row-overflow-trigger');
  return button ?? (place.pane?.isConnected ? place.pane : null);
}

type DialogState = {
  sessionId: string;
  target: UndoTarget;
  place: UndoPlace;
  preview?: DesktopUndoPreview;
  error?: UndoFailure;
  /** Opened again because the conversation changed after the last preview. */
  changed?: boolean;
};

const sameUndoScope = (left: Snapshot, right: Snapshot): boolean => left.undoScope === right.undoScope;

/** A conversation pane's session actions: its steering context (null on a read-only view) and its undo. */
export function MessageUndoProvider({
  steer,
  sessionId,
  pendingUndo,
  enabled,
  children,
}: {
  steer: SteerContextValue | null;
  sessionId: string;
  pendingUndo?: DesktopPendingUndoState | null;
  /** A pane that may change its session (not a read-only view or a new task's draft). */
  enabled: boolean;
  children: ReactNode;
}) {
  const steerRef = useRef(steer);
  steerRef.current = steer;
  const shownSession = useRef(sessionId);
  shownSession.current = sessionId;
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const UndoDialog = useDeferredModule(undoDialogModule, { load: false })?.MessageUndoDialog;
  const asked = useRef(0);
  const local = useSessionUndo(sessionId);
  const pending = pendingUndo ?? null;
  const locked = useUndoLocked(sessionId, pending);
  const host = window.mixdogDesktop;
  const available = enabled && Boolean(sessionId && host?.previewUndo && host.undoToPoint) && !locked;

  // A fork only reads this session, so neither a running turn nor a pending undo holds it back.
  // A bot has one chat: none of it continues in another.
  const botChat = useAgentChatSession(sessionId);
  const forkable = enabled && !botChat && Boolean(sessionId && host?.inheritSession);
  const fork = useCallback(
    (at: ForkPoint, restore = false) => withUndoOps((ops) => void ops.forkConversation(sessionId, at, restore)),
    [sessionId]
  );
  const quotable = enabled && Boolean(sessionId);
  const quote = useCallback((text: string) => withUndoOps((ops) => void ops.quoteReply(sessionId, text)), [sessionId]);

  /** A fresh preview for the open dialog; it replaces what the dialog shows only when no later one was asked. */
  const askPreview = useCallback((session: string, target: UndoTarget) => {
    const ask = ++asked.current;
    const preview = window.mixdogDesktop?.previewUndo;
    void (preview ? preview(session, target.position) : Promise.reject(new Error('previewUndo')))
      .then(
        (result) => ({ preview: result, error: undefined }),
        async (error: unknown) => {
          const ops = await loadUndoOps().catch(() => null);
          const failure = ops?.undoFailureOf(error) ?? {
            line: t('Something went wrong.'),
            details: [errorMessageText(error)],
          };
          return { preview: undefined, error: failure };
        }
      )
      .then((loaded) => {
        if (ask !== asked.current) return;
        setDialog((current) => (current && current.target === target ? { ...current, ...loaded } : current));
      });
  }, []);

  const open = useCallback(
    (target: UndoTarget, place: UndoPlace, changed = false) => {
      if (!sessionId) return;
      void loadUndoOps().catch(() => undefined);
      setDialog({ sessionId, target, place, changed });
      undoDialogModule.load().catch((error: unknown) => {
        setDialog((current) => (current?.target === target ? null : current));
        showErrorToast(t('Something went wrong.'), error);
      });
      askPreview(sessionId, target);
    },
    [sessionId, askPreview]
  );

  // An open dialog's preview follows the thread's undo scope: a confirm sends the token of the conversation as it is now.
  const shownTarget = dialog && dialog.sessionId === sessionId ? dialog.target : null;
  const scope = useSessionLane(sessionId, defaultSessionLaneStore, sameUndoScope, shownTarget !== null)?.undoScope;
  const previewedScope = useRef<{ target: UndoTarget; scope: string | undefined } | null>(null);
  useEffect(() => {
    const previewed = previewedScope.current;
    previewedScope.current = shownTarget ? { target: shownTarget, scope } : null;
    if (shownTarget && previewed?.target === shownTarget && previewed.scope !== scope)
      askPreview(sessionId, shownTarget);
  }, [shownTarget, scope, sessionId, askPreview]);
  const openRef = useRef(open);
  openRef.current = open;

  /** Where an operation's outcome goes: a reopened dialog needs the prompt and the control it was asked from. */
  const handlersFor = useCallback(
    (session: string, target: UndoTarget | null, place: UndoPlace | null): UndoHandlers => ({
      offer: (record) =>
        shownSession.current === session &&
        steerRef.current?.draft.current?.restore(record, {
          ifEmpty: true,
          notice: typeof record.notice === 'string' ? record.notice : undefined,
        }) === true,
      scopeChanged: () => {
        if (target && place && shownSession.current === session) openRef.current(target, place, true);
        else updateSessionUndo(session, { failure: { line: t('The conversation changed, so nothing was undone.') } });
      },
    }),
    []
  );

  const cancel = () => {
    asked.current += 1;
    setDialog(null);
    if (dialog) liveAnchor(dialog.place, dialog.target.position)?.focus();
  };

  const confirm = (mode: DesktopUndoMode, force?: DesktopUndoForce) => {
    if (!dialog?.preview) return;
    const { preview, sessionId: targetSessionId, target, place } = dialog;
    asked.current += 1;
    setDialog(null);
    steerRef.current?.draft.current?.focus?.();
    const handlers = handlersFor(targetSessionId, target, place);
    withUndoOps(
      (ops) => void ops.confirmUndo(targetSessionId, preview, mode, force, handlers),
      // Nothing was undone: the dialog is back as it was confirmed.
      () => {
        if (shownSession.current === targetSessionId) setDialog((current) => current ?? dialog);
      }
    );
  };

  /** The pending operation, or the one this device confirmed: a retry or a cancel names it. */
  const pendingOpId = useCallback(
    (): string | undefined => pending?.opId ?? sessionUndoState(sessionId).opId,
    [sessionId, pending]
  );

  const retry = useCallback(() => {
    const opId = pendingOpId();
    if (!opId) return;
    const handlers = handlersFor(sessionId, null, null);
    withUndoOps((ops) => void ops.retryUndoOp(sessionId, opId, handlers));
  }, [sessionId, pendingOpId, handlersFor]);

  const abandon = useCallback(() => {
    const opId = pendingOpId();
    if (!opId) return;
    const handlers = handlersFor(sessionId, null, null);
    withUndoOps((ops) => void ops.abandonUndoOp(sessionId, opId, handlers));
  }, [sessionId, pendingOpId, handlersFor]);

  // A reply lost to a restart or a reconnect: the outcome arrives only as the receipt on the thread's state.
  const receipt = pending?.receipt;
  const replyAwaited = local.running === true && local.opId === pending?.opId;
  const offeredOpId = local.offer?.opId;
  // A receipt is taken up by the operations' own module; one that could not be loaded is asked for again.
  const deferredOps = useDeferredModule(undoOpsModule, { retry: true, load: Boolean(receipt) && !registeredUndoOps });
  const ops = registeredUndoOps ?? deferredOps;
  useEffect(() => {
    if (!ops || !pending || !receipt || replyAwaited) return;
    ops.reconcileUndoReceipt(sessionId, pending, receipt, offeredOpId, handlersFor(sessionId, null, null));
  }, [ops, pending, receipt, replyAwaited, sessionId, offeredOpId, handlersFor]);

  const forcedFiles =
    receipt?.outcome.kind === 'committed' || receipt?.outcome.kind === 'abandoned' ? receipt.forcedFiles : undefined;
  const forcedOpId = forcedFiles?.length ? pending?.opId : undefined;
  const forcedKey = forcedFiles?.map((entry) => `${entry.path}:${(entry.checkpoints ?? []).join(',')}`).join('|') ?? '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: forcedKey fingerprints forcedFiles so probes rerun only when the receipt's forced files change
  useEffect(() => {
    if (!ops || !sessionId || !forcedOpId || !forcedFiles?.length) return undefined;
    return ops.watchForcedUndoFiles(sessionId, forcedOpId, forcedFiles);
  }, [ops, sessionId, forcedOpId, forcedKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId is the reset trigger; a dialog belongs to the session that opened it
  useEffect(() => {
    asked.current += 1;
    setDialog(null);
  }, [sessionId]);

  const value = useMemo<MessageUndo>(
    () => ({
      sessionId,
      available,
      locked,
      pending,
      open: (target, anchor) => open(target, { anchor, pane: anchor?.closest<HTMLElement>('.pane-cell') ?? null }),
      fork: forkable ? fork : undefined,
      quote: quotable ? quote : undefined,
      retry,
      abandon,
    }),
    [sessionId, available, locked, pending, open, forkable, fork, quotable, quote, retry, abandon]
  );
  return (
    <SteerContext.Provider value={steer}>
      <MessageUndoContext.Provider value={value}>
        {children}
        {dialog && UndoDialog && dialog.sessionId === sessionId && (
          <UndoDialog
            anchor={liveAnchor(dialog.place, dialog.target.position)}
            preview={dialog.preview}
            error={dialog.error}
            changed={dialog.changed === true}
            onCancel={cancel}
            onConfirm={confirm}
          />
        )}
      </MessageUndoContext.Provider>
    </SteerContext.Provider>
  );
}
