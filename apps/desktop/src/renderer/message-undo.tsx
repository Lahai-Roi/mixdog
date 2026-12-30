// Undo of a conversation from one prompt on: which prompts it reaches, the preview dialog a pane opens for one, and the operation it confirms.
// What an operation leaves behind for this device (a request that failed, a prompt handed back) is kept per session
// outside any pane, so a pane that switched sessions meanwhile still finds it when it comes back. Its outcome (needing
// attention, abandoned, where it cut) is read from the thread's durable receipt, on every device and after a reload.
import { uuidv7 } from '../../../../packages/protocol-client/src/client.ts';
import type {
  DesktopPendingUndoState,
  DesktopUndoAbandonReason,
  DesktopUndoAttentionReason,
  DesktopUndoErrorCode,
  DesktopUndoErrorDetail,
  DesktopUndoForce,
  DesktopUndoIneligibleCode,
  DesktopUndoMode,
  DesktopUndoOutcome,
  DesktopUndoPreview,
  DesktopUndoPromptOffer,
  DesktopUndoRefusal,
  DesktopUndoRequest,
  DesktopUndoResult,
} from '../shared/contract';
import type { RecordValue } from './desktop-types';
import { t } from './i18n';
import { fileReasonText, notCoveredLines } from './message-undo-text';
import { publishReviewInvalidation, subscribeReviewInvalidation } from './review-invalidation';
import { invokeTurnChanges, normalizeChangePath, REAPPLY_TURN_CHANGES_CAPABILITY } from './turn-changes-model';
import { turnChangesRefusal } from './turn-changes-refusal';
import { isOutcomeUnknown } from '../shared/outcome-unknown';
import { announceStatus } from './status-announcer';
import { foldAttachmentTokens, restoreAttachmentsFromRecord } from './composer-attachment-restore';
import { stashComposerAttachments, stashComposerDraft } from './composer-draft';
import { reselectComposerSkill, sentSkill } from './composer-skill';
import { OPEN_IMPORTED_SESSION_EVENT, type OpenImportedSessionDetail } from './import-conversation-events';
import { markdownPlainText } from './markdown-plain-text';
import { addReplyQuote, focusQuotedComposer } from './reply-quotes';
import {
  registerReleaseSessionUndoHook,
  registerUndoOps,
  updateSessionUndo,
  type SessionUndoState,
  type UndoAttention,
  type UndoFailure,
  type UndoHandlers,
} from './message-undo-context';

export {
  isTurnPromptItem,
  isUndoTarget,
  MessageUndoProvider,
  releaseSessionUndo,
  sessionUndoState,
  undoCutOf,
  updateSessionUndo,
  useMessageUndo,
  useSessionUndo,
  useUndoLocked,
  type MessageUndo,
  type SessionUndoState,
  type UndoAttention,
  type UndoFailure,
  type UndoHandlers,
  type UndoOffer,
  type UndoTarget,
} from './message-undo-context';
const UNAVAILABLE_CODES = new Set(['notImplemented', 'methodNotFound', 'capabilityUnavailable']);

/** Why the core refused an undo request, after "Couldn’t undo ·"; a cancelled request has no line, the abandon's own
 *  reply tells the outcome. */
const UNDO_ERROR_REASON: Record<Exclude<DesktopUndoErrorCode, 'undoCancelled'>, string> = {
  undoPending: 'another undo is running',
  undoNotPending: 'it already ended',
  undoAlreadyCut: 'the conversation was already cut',
};

/** Why a message cannot be undone to, after "Can’t undo to this message ·", where the shared line alone would mislead. */
const INELIGIBLE_REASON: Partial<Record<DesktopUndoIneligibleCode, string>> = {
  pendingQueue: 'it is still queued',
  midTurnSteer: 'it was sent during a turn',
  agentAuthored: 'an agent wrote it',
};

/** Why the core abandoned an undo, after "Couldn’t undo ·"; a cancel the reader asked for has its own line. */
const ABANDONED_REASON: Record<Exclude<DesktopUndoAbandonReason, 'userAbandoned'>, string> = {
  interruptedBeforeApply: 'interrupted before it was applied',
  interruptedRolledBack: 'interrupted, files put back',
  noFileChanges: 'no files changed',
  noRevertableFiles: 'no file can be reverted',
  fileChanged: 'a file changed in the meantime',
  unsafeReplacement: 'a file would overwrite other content',
  unsupportedFilesystem: 'this filesystem doesn’t support safe file restore',
  filesNotRevertable: 'some files can’t be reverted',
};

/** Why an undo needs the reader, after "Couldn’t finish the undo ·"; an operational error says nothing more there. */
const ATTENTION_REASON: Record<DesktopUndoAttentionReason, string> = {
  backgroundWorkNotStopped: 'background work didn’t stop',
  fileConflict: 'a file conflicts',
  unsafeReplacement: 'a file would overwrite other content',
  unsupportedFilesystem: 'this filesystem doesn’t support safe file restore',
  filesNotRevertable: 'some files can’t be reverted',
  rollbackConflict: 'files couldn’t be put back',
  unexpectedFileState: 'a file is not as expected',
  rootChanged: 'the project folder changed',
  manifestMissing: 'its record is missing',
  manifestCorrupt: 'its record is damaged',
  operationalError: '',
};

/** Every refusal behind details: each file it names with why, or why alone, then the core's own detail. */
function refusalDetails(refusals: readonly DesktopUndoRefusal[]): string[] {
  return refusals.flatMap((refusal) => [
    ...(refusal.paths.length
      ? refusal.paths.map((path) => `${path} · ${fileReasonText(refusal.reason)}`)
      : [fileReasonText(refusal.reason)]),
    ...(refusal.detail ? [refusal.detail] : []),
  ]);
}

/** The paths no refusal already names. */
function unrefusedPaths(paths: readonly string[], refusals: readonly DesktopUndoRefusal[]): string[] {
  const named = new Set(refusals.flatMap((refusal) => refusal.paths));
  return paths.filter((path) => !named.has(path));
}

/** The line a needs-attention undo shows, and what it names behind details: refused files with why, the other files,
 *  then the work by its label. */
export function attentionText(attention: UndoAttention): { line: string; details: string[] } {
  const reason = attention.reason ? ATTENTION_REASON[attention.reason] : '';
  const refusals = attention.refusals ?? [];
  return {
    line: reason ? `${t('Couldn’t finish the undo')} · ${t(reason)}` : t('Couldn’t finish the undo'),
    details: [
      ...refusalDetails(refusals),
      ...unrefusedPaths(attention.paths, refusals).map((path) => t('File {{path}}', { path })),
      ...attention.jobs.map((job) => t('Job {{name}}', { name: job.label || job.id })),
      // Work that did not stop is named by its jobs above; the core's detail for it names them by id.
      ...(attention.detail && attention.reason !== 'backgroundWorkNotStopped' ? [attention.detail] : []),
    ],
  };
}

type CodedError = { code?: unknown; message?: unknown; detail?: { data?: { reason?: unknown } } } | null;

function errorCode(error: unknown): string {
  const typed = (error as CodedError)?.code ?? (error as CodedError)?.detail?.data?.reason;
  return typeof typed === 'string' ? typed : '';
}

function errorMessage(error: unknown): string[] {
  const message = (error as CodedError)?.message;
  return typeof message === 'string' && message ? [message] : [];
}

function errorDetail(error: unknown): string[] {
  const message = errorMessage(error);
  const code = errorCode(error);
  return message.length ? message : code ? [code] : [];
}

function couldNotUndo(reason?: string, details: string[] = []): UndoFailure {
  return {
    line: reason ? `${t('Couldn’t undo')} · ${t(reason)}` : t('Couldn’t undo'),
    ...(details.length ? { details } : {}),
  };
}

/** The closed cause the core refused an undo request with (core-error.ts `undoRefusal`). */
function undoRefusalOf(error: unknown): DesktopUndoErrorDetail | undefined {
  const detail = (error as { detail?: { kind?: unknown } } | null)?.detail;
  return detail?.kind === 'undoError' || detail?.kind === 'undoIneligible'
    ? (detail as DesktopUndoErrorDetail)
    : undefined;
}

function undoErrorReason(error: unknown): DesktopUndoErrorCode | undefined {
  const refused = undoRefusalOf(error);
  return refused?.kind === 'undoError' ? refused.reason : undefined;
}

/** A failed undo request as the reader is told it: one short line, the raw cause behind details. */
export function undoFailureOf(error: unknown): UndoFailure {
  const code = errorCode(error);
  if (UNAVAILABLE_CODES.has(code)) return { line: t('Undo is not available yet.') };
  const refused = undoRefusalOf(error);
  if (refused?.kind === 'undoIneligible') {
    const why = INELIGIBLE_REASON[refused.reason];
    const line = why ? `${t('Can’t undo to this message')} · ${t(why)}` : t('Can’t undo to this message');
    const details = errorMessage(error);
    return { line, ...(details.length ? { details } : {}) };
  }
  if (refused && refused.reason !== 'undoCancelled') {
    return couldNotUndo(UNDO_ERROR_REASON[refused.reason], errorMessage(error));
  }
  if (isOutcomeUnknown(error)) return couldNotUndo('connection lost', errorDetail(error));
  return couldNotUndo(undefined, errorDetail(error));
}

/** An abandoned undo's line, and behind details every refusal, the other files it names, and the core's detail. An
 *  explicit cancel names the files it left as they are (changed by the reader, or not verified restored): not a
 *  failure. */
function abandonedFailure(outcome: Extract<DesktopUndoOutcome, { kind: 'abandoned' }>): UndoFailure {
  const refusals = outcome.refusals ?? [];
  const paths = outcome.paths ?? [];
  const details = [
    ...refusalDetails(refusals),
    ...unrefusedPaths(paths, refusals),
    ...(outcome.detail ? [outcome.detail] : []),
  ];
  if (outcome.reason !== 'userAbandoned') return couldNotUndo(ABANDONED_REASON[outcome.reason], details);
  return {
    tone: 'info',
    line: paths.length ? `${t('Undo cancelled')} · ${t('some files were left as they are')}` : t('Undo cancelled'),
    ...(details.length ? { details } : {}),
  };
}

/** A refused `thread/undo/abandon`: past the cut only a retry finishes it, or the retry already running does; an undo
 *  that already ended has nothing to cancel. */
function abandonErrorText(error: unknown): string {
  const reason = undoErrorReason(error);
  if (reason === 'undoAlreadyCut') return t('It can’t be cancelled now. Retry to finish it.');
  if (reason === 'undoPending') return t('It can’t be cancelled now.');
  if (reason === 'undoNotPending') return `${t('Couldn’t cancel the undo')} · ${t(UNDO_ERROR_REASON.undoNotPending)}`;
  return t('Couldn’t cancel the undo');
}

/** What a committed undo removed, as the line at its cut says it. */
export function undoCutText(receipt: DesktopUndoResult): string {
  const turns = t('{{count}} conversation turns', { count: receipt.removedTurns });
  const files = receipt.filesStateUnknown
    ? t('file state unknown')
    : receipt.revertedFiles
      ? t('{{count}} files', { count: receipt.revertedFiles })
      : t('files unchanged');
  return `${t('Undone to here')} · ${turns}, ${files}`;
}

/** A handed-back prompt as the composer restores one: text and skill, pasted texts and images, and its file parts. */
function offerRecord(offer: DesktopUndoPromptOffer): RecordValue {
  return {
    ...sentSkill(offer.text),
    pastedTexts: offer.pastedTexts,
    pastedImages: offer.pastedImages,
    content: offer.attachments,
    ...(offer.notice ? { notice: offer.notice } : {}),
  };
}

/** What this device knows of an operation across reloads: it confirmed it, its terminal outcome was acted on (prompt
 *  offered, a changed scope reopened, the commit announced), its prompt was taken, the reader closed its outcome line.
 *  The reply and the thread's receipt carry the same outcome, and the receipt outlives a reload. */
type UndoOpRecord = {
  mine?: true;
  settled?: true;
  delivered?: true;
  dismissed?: true;
};

type ForcedFile = NonNullable<DesktopUndoResult['forcedFiles']>[number];
type ForcedStatus = 'available' | 'reapplied' | 'unavailable';

const forcedRecords = new Map<string, readonly ForcedFile[]>();
const forcedStatuses = new Map<string, ForcedStatus>();
const reappliedHere = new Set<string>();
/** The operation whose forced files each session's receipt names: a later one supersedes it, and its receipt with it. */
const forcedOpOf = new Map<string, string>();

function retireForcedOp(opId: string): void {
  forcedRecords.delete(opId);
  forcedStatuses.delete(opId);
  reappliedHere.delete(opId);
}

function forcedFilesOf(pending: DesktopPendingUndoState | null | undefined): readonly ForcedFile[] {
  if (!pending) return [];
  const kind = pending.receipt?.outcome.kind;
  if (kind !== 'committed' && kind !== 'abandoned') return [];
  return pending.receipt?.forcedFiles ?? [];
}

/** A rename's row is listed under its new path, and reverting it also changes what sits at the old one. */
function touchesPath(file: { path: string; oldPath?: string }, normPath: string): boolean {
  return (
    normalizeChangePath(file.path) === normPath ||
    (file.oldPath !== undefined && normalizeChangePath(file.oldPath) === normPath)
  );
}

type TurnChangesReply = Awaited<ReturnType<typeof invokeTurnChanges>>;

/** Where one forced file's hand edits stand across its checkpoints' replies: reverted on one of them (Reapply can put
 *  them back), applied on all, unknown for now, or out of reach. */
function forcedFileState(
  entry: ForcedFile,
  replies: ReadonlyMap<string, TurnChangesReply>
): 'reverted' | 'applied' | 'indeterminate' | 'unavailable' {
  const cps = (entry.checkpoints ?? []).filter(Boolean);
  if (cps.length === 0) return 'unavailable';
  const normPath = normalizeChangePath(entry.path);
  let reverted = false;
  let allApplied = true;
  for (const checkpointId of cps) {
    const reply = replies.get(checkpointId);
    if (!reply) return 'indeterminate';
    if (reply.status === 'missing' || reply.status === 'none') return 'unavailable';
    if (reply.status !== 'ready') return 'indeterminate';
    const file = reply.files.find((item) => touchesPath(item, normPath));
    if (!file || file.state === 'unknown') return 'unavailable';
    if (file.state === 'reverted') reverted = true;
    if (file.state !== 'applied') allApplied = false;
  }
  if (reverted) return 'reverted';
  return allApplied ? 'applied' : 'unavailable';
}

async function probeForcedStatus(sessionId: string, files: readonly ForcedFile[]): Promise<ForcedStatus | undefined> {
  if (!window.mixdogDesktop?.invokeCapability || files.length === 0) return undefined;
  const checkpoints: string[] = [];
  for (const entry of files) {
    for (const cp of entry.checkpoints ?? []) {
      if (cp && !checkpoints.includes(cp)) checkpoints.push(cp);
    }
  }
  if (checkpoints.length === 0) return 'unavailable';
  const replies = new Map<string, TurnChangesReply>();
  try {
    for (const checkpointId of checkpoints) {
      replies.set(checkpointId, await invokeTurnChanges('getTurnChanges', [{ checkpointId }], sessionId));
    }
  } catch {
    return undefined;
  }
  const states = files.map((entry) => forcedFileState(entry, replies));
  if (states.includes('reverted')) return 'available';
  if (states.includes('indeterminate')) return undefined;
  return states.every((state) => state === 'applied') ? 'reapplied' : 'unavailable';
}

const UNDO_OPS_KEY = 'mixdog:undo-ops';
const UNDO_OPS_KEPT = 50;

function undoOps(): Array<[string, UndoOpRecord]> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(UNDO_OPS_KEY) ?? '[]');
    return Array.isArray(stored)
      ? stored.filter(
          (entry): entry is [string, UndoOpRecord] =>
            Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'object' && entry[1] !== null
        )
      : [];
  } catch {
    return [];
  }
}

function undoOp(opId: string): UndoOpRecord {
  return undoOps().find(([id]) => id === opId)?.[1] ?? {};
}

function markUndoOp(opId: string, patch: UndoOpRecord): void {
  const ops = undoOps();
  const known = ops.find(([id]) => id === opId)?.[1];
  const next: Array<[string, UndoOpRecord]> = [...ops.filter(([id]) => id !== opId), [opId, { ...known, ...patch }]];
  window.localStorage.setItem(UNDO_OPS_KEY, JSON.stringify(next.slice(-UNDO_OPS_KEPT)));
}

registerReleaseSessionUndoHook((sessionId: string, state: SessionUndoState | undefined) => {
  const forcedOp = forcedOpOf.get(sessionId);
  if (forcedOp) retireForcedOp(forcedOp);
  forcedOpOf.delete(sessionId);
  const ops = new Set([state?.opId, state?.offer?.opId, forcedOp].filter((id): id is string => Boolean(id)));
  const stored = undoOps();
  if (stored.some(([id]) => ops.has(id))) {
    window.localStorage.setItem(UNDO_OPS_KEY, JSON.stringify(stored.filter(([id]) => !ops.has(id))));
  }
  sessionHolds.delete(sessionId);
});

/** One mark per session with a request out; its release drops the mark. */
const sessionHolds = new Map<string, object>();

/** For a request about to go out: whether its session is still the one it was sent for when the reply comes (not
 *  released meanwhile). */
function holdSession(sessionId: string): () => boolean {
  let hold = sessionHolds.get(sessionId);
  if (!hold) {
    hold = {};
    sessionHolds.set(sessionId, hold);
  }
  const mine = hold;
  return () => sessionHolds.get(sessionId) === mine;
}

/** Into an empty composer, else onto the band; it counts as delivered only once the composer took it. */
function offerPrompt(sessionId: string, offer: DesktopUndoPromptOffer, handlers: UndoHandlers): void {
  if (undoOp(offer.opId).delivered) return;
  const record = offerRecord(offer);
  if (handlers.offer(record)) markUndoOp(offer.opId, { delivered: true });
  else updateSessionUndo(sessionId, { offer: { opId: offer.opId, record } });
}

/** The prompt a new session was forked ahead of, into that session's composer before it opens. */
function stashForkedPrompt(sessionId: string, record: RecordValue): void {
  const ids = { reservedIds: new Set<number>(), sequence: { current: 1 } };
  const { text, skill } = sentSkill(String(record.text || ''));
  const restored = restoreAttachmentsFromRecord(record, text, ids);
  const prompt = foldAttachmentTokens(restored.text, restored.attachments);
  stashComposerDraft(sessionId, prompt.text);
  stashComposerAttachments(sessionId, prompt.attachments);
  reselectComposerSkill(sessionId, skill);
  if (typeof record.notice === 'string')
    updateSessionUndo(sessionId, { failure: { tone: 'info', line: record.notice } });
}

/** The band's prompt went into the composer, or the reader dismissed it: no reload offers it again. */
export function settleUndoOffer(sessionId: string, opId: string): void {
  markUndoOp(opId, { delivered: true });
  updateSessionUndo(sessionId, { offer: undefined });
}

/** The attention a needs-attention outcome asks for. */
export function attentionOf(outcome: DesktopUndoOutcome): UndoAttention | undefined {
  if (outcome.kind !== 'needsAttention') return undefined;
  return {
    reason: outcome.reason,
    paths: outcome.paths,
    refusals: outcome.refusals,
    jobs: outcome.jobs,
    detail: outcome.detail,
  };
}

/** The line an abandoned undo, or a committed one that left files as they are, leaves above the composer, each such
 *  file with why when the receipt says, read from the thread's receipt until the reader closes it. Force-restored hand
 *  edits stay recoverable from the receipt's checkpoints on any device for as long as the core keeps them. */
export function receiptFailure(pending: DesktopPendingUndoState | null | undefined): UndoFailure | undefined {
  if (!pending) return undefined;
  const outcome = pending.receipt?.outcome;
  if (!outcome) return undefined;
  const dismissed = undoOp(pending.opId).dismissed === true;
  if (outcome.kind !== 'committed' && outcome.kind !== 'abandoned') return undefined;
  const forcedFiles = forcedFilesOf(pending);
  const status = forcedStatuses.get(pending.opId);
  const hasRecoverableForced = forcedFiles.length > 0 && status !== 'reapplied' && status !== 'unavailable';
  const showReappliedHere = forcedFiles.length > 0 && status === 'reapplied' && reappliedHere.has(pending.opId);
  if (dismissed) {
    if (hasRecoverableForced) {
      return {
        tone: 'info',
        line: t('Files changed by hand were restored'),
        details: forcedFiles.map((entry) => `${entry.path} · ${t('restored over your edits')}`),
        reapplyOpId: pending.opId,
        dismissible: false,
      };
    }
    if (showReappliedHere) {
      return {
        tone: 'info',
        line:
          outcome.kind === 'committed'
            ? `${t('Conversation undone')} · ${t('your edits were reapplied')}`
            : t('your edits were reapplied'),
        details: forcedFiles.map((entry) => `${entry.path} · ${t('your edits were reapplied')}`),
      };
    }
    return undefined;
  }
  if (outcome.kind === 'abandoned') {
    const base = abandonedFailure(outcome);
    return hasRecoverableForced ? { ...base, reapplyOpId: pending.opId } : base;
  }
  const unreverted = pending.receipt?.unrevertedPaths ?? [];
  const refusals = pending.receipt?.unrevertedRefusals ?? [];
  const filesStateUnknown = pending.receipt?.filesStateUnknown === true;
  const forced = hasRecoverableForced || showReappliedHere ? forcedFiles.map((entry) => entry.path) : [];
  const forcedReapplied = showReappliedHere && !hasRecoverableForced;
  const forcedFact = forcedReapplied ? 'your edits were reapplied' : 'files changed by hand were restored';
  const note = notCoveredLines(pending.receipt?.notCoveredScopes).join(' ');
  if (!filesStateUnknown && unreverted.length === 0 && forced.length === 0 && !note) return undefined;
  const details = [
    ...unreverted.map((path) => {
      const reasons = refusals.filter((refusal) => refusal.paths.includes(path)).map((r) => fileReasonText(r.reason));
      return reasons.length ? `${path} · ${reasons.join(' · ')}` : path;
    }),
    ...forced.map(
      (path) => `${path} · ${t(forcedReapplied ? 'your edits were reapplied' : 'restored over your edits')}`
    ),
  ];
  const fact = filesStateUnknown
    ? 'file state could not be verified'
    : unreverted.length > 0
      ? 'some files were left as they are'
      : forced.length > 0
        ? forcedFact
        : '';
  const hasDismissibleReceipt = filesStateUnknown || unreverted.length > 0 || Boolean(note) || forcedReapplied;
  return {
    tone: 'info',
    line: fact ? `${t('Conversation undone')} · ${t(fact)}` : t('Conversation undone'),
    ...(details.length ? { details } : {}),
    ...(note ? { note } : {}),
    ...(hasRecoverableForced ? { reapplyOpId: pending.opId } : {}),
    ...(hasRecoverableForced && !hasDismissibleReceipt ? { dismissible: false } : {}),
  };
}

const LEFT_UNTOUCHED = /^left_untouched_/;

/** Puts back the hand edits a forced undo restored over: each removed turn that changed such a file reapplies it,
 *  oldest first (`reapplyTurnChanges`), from the checkpoints recorded on the thread's undo receipt. */
export async function reapplyForcedFiles(sessionId: string, opId: string): Promise<void> {
  const forcedFiles = forcedRecords.get(opId);
  if (!forcedFiles?.length) return;
  const expectedByPath = new Map<string, string[]>();
  const verifiedByPath = new Map<string, Set<string>>();
  const missed = new Set<string>();
  const entries: Array<{ normPath: string; cps: string[] }> = [];
  for (const entry of forcedFiles) {
    const normPath = normalizeChangePath(entry.path);
    const cps = (entry.checkpoints ?? []).filter(Boolean);
    expectedByPath.set(normPath, cps);
    verifiedByPath.set(normPath, new Set());
    entries.push({ normPath, cps });
    if (cps.length === 0) missed.add(normPath);
  }
  const replies = new Map<string, TurnChangesReply>();
  const live = holdSession(sessionId);
  updateSessionUndo(sessionId, { reapplying: true, reapplyError: undefined });
  try {
    for (const { normPath, cps } of entries) {
      for (const checkpointId of cps) {
        if (missed.has(normPath)) break;
        let reply = replies.get(checkpointId);
        if (!reply) {
          reply = await invokeTurnChanges('getTurnChanges', [{ checkpointId }], sessionId);
          if (!live()) return;
          replies.set(checkpointId, reply);
        }
        if (reply.status !== 'ready') {
          missed.add(normPath);
          break;
        }
        const file = reply.files.find((entry) => touchesPath(entry, normPath));
        if (!file) {
          missed.add(normPath);
          break;
        }
        if (file.state === 'applied') {
          verifiedByPath.get(normPath)?.add(checkpointId);
          continue;
        }
        if (file.state !== 'reverted') {
          missed.add(normPath);
          break;
        }
        reply = await invokeTurnChanges(
          REAPPLY_TURN_CHANGES_CAPABILITY,
          [checkpointId, file.path, reply.revision],
          sessionId
        );
        if (!live()) return;
        replies.set(checkpointId, reply);
        const rowPath = normalizeChangePath(file.path);
        const left = reply.undoResult?.outcomes.some(
          (outcome) => normalizeChangePath(outcome.path) === rowPath && LEFT_UNTOUCHED.test(outcome.status)
        );
        const updated = reply.files.find((entry) => normalizeChangePath(entry.path) === rowPath);
        if (left || (updated && updated.state !== 'applied')) {
          missed.add(normPath);
          break;
        }
        verifiedByPath.get(normPath)?.add(checkpointId);
      }
    }
  } catch (error) {
    if (!live()) return;
    const notice = turnChangesRefusal(error, true);
    const line = typeof notice === 'string' ? notice : (notice.summary ?? t('Couldn’t reapply'));
    updateSessionUndo(sessionId, { reapplying: false, reapplyError: line });
    return;
  } finally {
    // The worktree moved: every Git surface re-reads. A released session's reply publishes nothing.
    if (live()) {
      window.dispatchEvent(new Event('mixdog:git-changed'));
      publishReviewInvalidation(sessionId);
    }
  }
  if (!live()) return;
  const incomplete = [...expectedByPath.entries()].some(
    ([normPath, cps]) =>
      missed.has(normPath) || cps.length === 0 || cps.some((cp) => !verifiedByPath.get(normPath)?.has(cp))
  );
  if (incomplete) {
    updateSessionUndo(sessionId, {
      reapplying: false,
      reapplyError: `${t('Couldn’t reapply')} · ${t('some files were left as they are')}`,
    });
    return;
  }
  // A superseded operation's records are gone: nothing is kept for it again.
  if (forcedRecords.has(opId)) {
    forcedStatuses.set(opId, 'reapplied');
    reappliedHere.add(opId);
  }
  updateSessionUndo(sessionId, { reapplying: false });
}

/** The reader closed the receipt's outcome line: no reload shows it again on this device (unreapplied forced files
 *  remain recoverable while the core keeps them). */
export function dismissUndoOutcome(sessionId: string, opId: string): void {
  reappliedHere.delete(opId);
  markUndoOp(opId, { dismissed: true });
  updateSessionUndo(sessionId, { reapplyError: undefined });
}

/** An operation's reply, or its receipt when the reply was lost. Only a terminal outcome (committed, abandoned, scope
 *  changed) settles it: needing attention waits for the retry or cancel whose outcome follows. What it shows comes from
 *  the receipt (`attentionOf`, `receiptFailure`, `undoCutOf`); here a commit is announced once and hands its prompt
 *  back, and a changed scope reopens the dialog. */
function settleUndo(sessionId: string, opId: string, result: DesktopUndoResult, handlers: UndoHandlers): void {
  if (undoOp(opId).settled) return;
  const { outcome } = result;
  // Still needing attention is no news: what a refused retry or cancel just told stays up.
  if (outcome.kind === 'needsAttention') {
    updateSessionUndo(sessionId, { running: false, abandoning: false });
    return;
  }
  updateSessionUndo(sessionId, { running: false, abandoning: false, abandonError: undefined, failure: undefined });
  markUndoOp(opId, { settled: true });
  if (outcome.kind === 'committed') {
    announceStatus(undoCutText(result));
    if (result.restoredPrompt) offerPrompt(sessionId, result.restoredPrompt, handlers);
  } else if (outcome.kind === 'scopeChanged') {
    handlers.scopeChanged();
  }
}

async function runUndo(sessionId: string, opId: string, request: DesktopUndoRequest, handlers: UndoHandlers) {
  const undo = window.mixdogDesktop?.undoToPoint;
  if (!undo) return;
  const live = holdSession(sessionId);
  markUndoOp(opId, { mine: true });
  updateSessionUndo(sessionId, {
    opId,
    running: true,
    abandonError: undefined,
    failure: undefined,
    offer: undefined,
    reapplyError: undefined,
  });
  let result: DesktopUndoResult;
  try {
    result = await undo(sessionId, request);
  } catch (error) {
    if (!live()) return;
    const cancelled = undoErrorReason(error) === 'undoCancelled';
    updateSessionUndo(sessionId, { running: false, ...(cancelled ? {} : { failure: undoFailureOf(error) }) });
    return;
  }
  if (!live()) return;
  updateSessionUndo(sessionId, { running: false });
  settleUndo(sessionId, opId, result, handlers);
}

async function abandonUndo(sessionId: string, opId: string, handlers: UndoHandlers) {
  const abandon = window.mixdogDesktop?.abandonUndo;
  if (!abandon) return;
  const live = holdSession(sessionId);
  updateSessionUndo(sessionId, { abandoning: true, abandonError: undefined });
  let result: DesktopUndoResult;
  try {
    result = await abandon(sessionId, opId);
  } catch (error) {
    if (!live()) return;
    updateSessionUndo(sessionId, { abandoning: false, abandonError: abandonErrorText(error) });
    return;
  }
  if (!live()) return;
  settleUndo(sessionId, opId, result, handlers);
  updateSessionUndo(sessionId, { abandoning: false });
}

export function confirmUndo(
  sessionId: string,
  preview: DesktopUndoPreview,
  mode: DesktopUndoMode,
  force: DesktopUndoForce | undefined,
  handlers: UndoHandlers
): Promise<void> {
  const opId = uuidv7(Date.now());
  return runUndo(
    sessionId,
    opId,
    { position: preview.position, previewToken: preview.previewToken, mode, opId, ...force },
    handlers
  );
}

export function retryUndoOp(sessionId: string, opId: string, handlers: UndoHandlers): Promise<void> {
  return runUndo(sessionId, opId, { opId }, handlers);
}

export function abandonUndoOp(sessionId: string, opId: string, handlers: UndoHandlers): Promise<void> {
  return abandonUndo(sessionId, opId, handlers);
}

export function reconcileUndoReceipt(
  sessionId: string,
  pending: DesktopPendingUndoState,
  receipt: DesktopUndoResult,
  offeredOpId: string | undefined,
  handlers: UndoHandlers
): void {
  const op = undoOp(pending.opId);
  const prompt = receipt.restoredPrompt;
  if (!op.mine && !prompt) return;
  if (!op.settled) settleUndo(sessionId, pending.opId, receipt, handlers);
  else if (prompt && offeredOpId !== prompt.opId) offerPrompt(sessionId, prompt, handlers);
}

export function watchForcedUndoFiles(
  sessionId: string,
  forcedOpId: string,
  forcedFiles: readonly ForcedFile[]
): () => void {
  const superseded = forcedOpOf.get(sessionId);
  if (superseded && superseded !== forcedOpId) retireForcedOp(superseded);
  forcedOpOf.set(sessionId, forcedOpId);
  forcedRecords.set(forcedOpId, forcedFiles);
  let cancelled = false;
  const probe = () => {
    void probeForcedStatus(sessionId, forcedFiles).then((status) => {
      // A retired operation (superseded, or its session released) keeps no status.
      if (cancelled || !status || !forcedRecords.has(forcedOpId) || forcedStatuses.get(forcedOpId) === status) return;
      forcedStatuses.set(forcedOpId, status);
      if (status !== 'reapplied') reappliedHere.delete(forcedOpId);
      updateSessionUndo(sessionId, {});
    });
  };
  probe();
  const unsub = subscribeReviewInvalidation(sessionId, probe);
  return () => {
    cancelled = true;
    unsub();
  };
}

/** Where a fork ends: before a prompt, or through a reply. */
export type ForkPoint = { beforePosition: string } | { throughPosition: string };

const forkingSessions = new Set<string>();

/** Opens a new session holding the conversation up to the pressed message; `restore` puts the prompt forked before in
 *  its composer. */
export async function forkConversation(sessionId: string, at: ForkPoint, restore = false): Promise<void> {
  const inherit = window.mixdogDesktop?.inheritSession;
  if (!sessionId || !inherit || forkingSessions.has(sessionId)) return;
  forkingSessions.add(sessionId);
  updateSessionUndo(sessionId, { failure: undefined });
  try {
    const result = await inherit(sessionId, null, at);
    if (restore && result.restoredPrompt) stashForkedPrompt(result.sessionId, result.restoredPrompt);
    // Refreshes the session list, then opens: the new session is not in it yet.
    window.dispatchEvent(
      new CustomEvent<OpenImportedSessionDetail>(OPEN_IMPORTED_SESSION_EVENT, {
        detail: { sessionId: result.sessionId },
      })
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    updateSessionUndo(sessionId, { failure: { line: `${t('Could not fork from this message.')} ${reason}` } });
  } finally {
    forkingSessions.delete(sessionId);
  }
}

/** Quotes a whole reply into the session's composer, as its selection menu quotes a passage. */
export async function quoteReply(sessionId: string, text: string): Promise<void> {
  const words = await markdownPlainText(text);
  if (addReplyQuote(sessionId, text, words)) focusQuotedComposer(sessionId);
}

registerUndoOps({
  undoFailureOf,
  confirmUndo,
  retryUndoOp,
  abandonUndoOp,
  reconcileUndoReceipt,
  watchForcedUndoFiles,
  forkConversation,
  quoteReply,
} as typeof import('./message-undo'));
