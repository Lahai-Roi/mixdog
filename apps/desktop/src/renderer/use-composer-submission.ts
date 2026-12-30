import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type {
  DesktopAbortOptions,
  DesktopPastedText,
  DesktopPromptAttachment,
  DesktopPromptContent,
  DesktopRendererComposerActionDiagnostic,
  DesktopSubmitOptions,
} from '../shared/contract';
import { foldAttachmentTokens, restoreAttachmentsFromRecord } from './composer-attachment-restore';
import {
  attachmentContextNotice,
  awaitWhileAttached,
  cancelPendingPageCount,
  claimOriginalUploadError,
} from './composer-attachment-policy';
import { reportComposerAction } from './composer-diagnostics';
import { finishComposerComposition } from './use-composer-ime';
import { scheduleComposerAutoFocus } from './use-composer-focus';
import { skillTitle, withSelectedSkill } from './composer-skill';
import type { RecordValue } from './desktop-types';
import { replyRestoreApplied } from './use-composer-prompt-restore';
import { asRecord } from './text-format';
import { hasSendablePromptContent, shouldBlockPromptSubmit } from './renderer-logic.mjs';
import { registerSentAttachments, sentAttachmentData } from './attachment-menu';
import { t } from './i18n';
import { composerSubmitErrorText, refusedWithoutModel } from './composer-submit-error';
import type { useComposerMediaRefusal } from './composer-media-model';
import { mediaErrorCode } from '../shared/media-error-codes';
import { type SendWay, sendWayOptions, submitsAsSlashCommand } from './composer-send-way';
import { requestOpenModelPicker } from './model-picker-event';
import { consumeReplyQuotes, draftWithReplyQuotes, replyQuotesFor, restoreReplyQuotes } from './reply-quotes';
import { registerSentImages } from './transcript-metrics';
import { MAX_SUBMIT_TEXT_LENGTH, attachmentUnread, isFileKind, type ComposerAttachment } from './composer-support';
import {
  consumeVisualizeFeedback,
  visualizeFeedbackFor,
  visualizeFeedbackPending,
  visualizeFeedbackPrompt,
} from './visualize-feedback-bridge';
import {
  nextComposerSubmissionId,
  promptRestoreOwner,
  rejectComposerSubmissionRecovery,
  resolveComposerSubmissionRecovery,
  composerScopeLent,
  retainComposerSubmissionRecovery,
  type SubmissionRetry,
  submissionRetryKey,
  takeSubmissionId,
  textRetryKey,
  wasSubmittedHere,
} from './composer-draft';
import { settledFromChip, withOriginalUpload, withPageCount } from './use-composer-attachments';
import { leavePromptHistory, type PromptHistoryNavigation } from './use-composer-history';

/** A Stop reply that hands the prompt back names it with the id the session state's `promptRestore` would carry
 *  (`restoreId`). It is registered with the composer's restore dedup (`replyRestoreApplied`): true when that id was already
 *  applied here (the notification came first), so the reply inserts nothing; a later notification with the id is then
 *  skipped. A reply whose submissions this composer never sent cannot be matched, and is applied as before. */
export function restoreAlreadyApplied(
  result: RecordValue,
  sessionId: string,
  applied?: Parameters<typeof replyRestoreApplied>[2]
): boolean {
  const id = typeof result.restoreId === 'string' ? result.restoreId : '';
  const ids = Array.isArray(result.restoredSubmissionIds)
    ? result.restoredSubmissionIds.map(String).filter(Boolean)
    : [];
  if (!id || !ids.some(wasSubmittedHere)) return false;
  return replyRestoreApplied(id, sessionId, applied, ids);
}

/** A voice take's words joined to the editor's draft, sent without passing through the editor. `settle(true)` runs in
 *  the run that clears the editor for the send; where the send does not go out, the caller lands the words.
 *  `cancelled()`: the user cancelled the take while its send waited, so nothing goes out. */
export type SubmittedDraft = { draft: string; settle(sent: boolean): void; cancelled(): boolean };

let parkedSequence = 0;

/** A prompt or command that left the editor of `identity`: refused, it comes back there. */
function holdComposerPrompt(
  scope: string,
  text: string,
  attachments: ComposerAttachment[],
  identity?: string,
  submission?: SubmissionRetry
): string {
  // Unlike any of an earlier page: storage keeps a prompt that waits.
  const id = `parked-${Date.now()}-${++parkedSequence}`;
  retainComposerSubmissionRecovery({ id, scope, identity, text, attachments, submission });
  return id;
}

/** The one road back to a composer: the prompt waits for the conversation it was typed in (`identity`), as a refused send
 *  does, and joins its draft at once when a composer shows it, else when one opens it again. */
export function parkComposerRecovery(
  scope: string,
  text: string,
  attachments: ComposerAttachment[],
  identity?: string,
  submissionId?: string
): void {
  if (!text.trim() && !attachments.length) return;
  const submission = submissionId ? returnedSubmission(submissionId, text, attachments) : undefined;
  rejectComposerSubmissionRecovery(holdComposerPrompt(scope, text, attachments, identity, submission));
}

/** The core's code for a submission a user Stop ended before it ran (`TURN_STOPPED`, session/actor.rs). */
const TURN_STOPPED = 'ETURNSTOPPED';

/** A submission that ended because a user Stop stopped it: as in Node 1.4.5, where the submission had been accepted and
 *  only the Stop's hand-back brought the prompt back, the Stop owns its prompt. Decided by the rejection's typed code. */
export function stoppedSubmission(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === TURN_STOPPED;
}

function base64Bytes(data: string): number {
  let padding = 0;
  if (data.endsWith('==')) padding = 2;
  else if (data.endsWith('=')) padding = 1;
  return Math.floor((data.length * 3) / 4) - padding;
}

const sourceOf = ({ sourcePath }: ComposerAttachment): { sourcePath?: string } => (sourcePath ? { sourcePath } : {});

/** Expands chip-only tokens, keeps the attachments the text references and
 *  builds the wire content plus the pasted-item side tables. */
export function buildSubmissionContent(submittedDraft: string, submittedAttachments: ComposerAttachment[]) {
  const chipOnlyTextTokens = submittedAttachments
    .filter(
      (attachment) => attachment.chipOnly === true && attachment.token && !submittedDraft.includes(attachment.token)
    )
    .map((attachment) => attachment.token);
  const expandedText = chipOnlyTextTokens.length
    ? [submittedDraft.trim(), ...chipOnlyTextTokens].filter(Boolean).join('\n')
    : submittedDraft;
  const used = submittedAttachments.filter((attachment) => expandedText.includes(attachment.token));
  const pastedImages: Record<string, DesktopPromptAttachment> = {};
  const pastedTexts: Record<string, DesktopPastedText> = {};
  for (const attachment of used) {
    if (attachment.kind === 'text') {
      pastedTexts[String(attachment.id)] = {
        id: attachment.id,
        text: attachment.data,
        filename: attachment.name,
        mimeType: attachment.mimeType,
        source: attachment.source || 'file',
        ...sourceOf(attachment),
      };
    } else if (attachment.kind === 'image') {
      pastedImages[String(attachment.id)] = {
        id: attachment.id,
        type: 'image',
        sizeBytes: base64Bytes(attachment.data),
        mediaType: attachment.mimeType,
        filename: attachment.name,
        ...(attachment.originalRef
          ? { originalRef: attachment.originalRef, originalMediaType: attachment.originalMimeType }
          : {}),
        ...sourceOf(attachment),
        ...(attachment.metadataText ? { metadataText: attachment.metadataText } : {}),
      };
    }
  }
  const imageAttachments = used.filter((attachment) => attachment.kind === 'image');
  const fileAttachments = used.filter((attachment) => isFileKind(attachment.kind));
  const contentParts: Exclude<DesktopPromptContent, string> = [];
  if (expandedText) contentParts.push({ type: 'text', text: expandedText });
  for (const attachment of imageAttachments) {
    if (attachment.metadataText) contentParts.push({ type: 'text', text: attachment.metadataText });
    contentParts.push({
      type: 'image',
      data: attachment.data,
      mimeType: attachment.mimeType,
      pasteId: attachment.id,
      ...sourceOf(attachment),
    });
  }
  for (const attachment of fileAttachments) {
    contentParts.push({
      type: 'file',
      data: attachment.data,
      mimeType: attachment.mimeType,
      filename: attachment.name,
      ...sourceOf(attachment),
    });
  }
  const content: DesktopPromptContent = imageAttachments.length || fileAttachments.length ? contentParts : expandedText;
  return { expandedText, used, pastedImages, pastedTexts, imageAttachments, content };
}

/** A message sent under `id` as it comes back: in the editor with its attachments as cards, and the key of sending that
 *  again. `sent`: its text with the reply quotes, which go back to their blocks. */
function returnedSubmission(
  id: string,
  text: string,
  attachments: ComposerAttachment[],
  { sent = text, skill = '', feedback = '' }: { sent?: string; skill?: string; feedback?: string } = {}
): SubmissionRetry {
  const shown = (value: string) =>
    attachments.length ? foldAttachmentTokens(value, attachments) : { text: value, attachments };
  const again = shown(sent);
  const { expandedText, used } = buildSubmissionContent(again.text, again.attachments);
  const texts = feedback ? [skill, expandedText, feedback] : [skill, expandedText];
  return {
    id,
    text: shown(text).text,
    chips: attachments.length,
    key: used.length ? submissionRetryKey(texts, used) : textRetryKey(texts),
  };
}

/** The visualize feedback block goes right after the user's own text. */
function withFeedbackText(content: DesktopPromptContent, expandedText: string, text: string): DesktopPromptContent {
  if (!text) return content;
  if (typeof content === 'string') return [content, text].filter(Boolean).join('\n\n');
  const parts = [...content];
  parts.splice(expandedText ? 1 : 0, 0, { type: 'text', text });
  return parts;
}

function attachmentDataUrl(attachment: ComposerAttachment): string {
  return `data:${attachment.mimeType};base64,${attachment.data}`;
}

/** The chip once its upload and page count settled while it stayed attached; null once it left. A failed upload's error
 *  goes to `originalErrors`. */
async function settlePendingChip(
  attachment: ComposerAttachment,
  stillAttached: () => boolean,
  originalErrors: string[]
): Promise<ComposerAttachment | null> {
  let next = attachment;
  if (next.pendingOriginal) {
    const pending = next.pendingOriginal;
    const outcome = await awaitWhileAttached(pending, stillAttached);
    if (outcome.removed) return null;
    const result = outcome.value;
    next = withOriginalUpload(next, result);
    if (result.error && stillAttached() && claimOriginalUploadError(pending)) originalErrors.push(result.error);
  }
  if (next.pendingPageCount) {
    const outcome = await awaitWhileAttached(next.pendingPageCount, stillAttached);
    if (outcome.removed) return null;
    next = withPageCount(next, outcome.value);
  }
  return stillAttached() ? next : null;
}

/** The content of a non-slash send: the draft and attachments with the
 *  session's visualize feedback folded in. */
function prepareMessageSubmission(
  submittedDraft: string,
  submittedAttachments: ComposerAttachment[],
  feedback: ReturnType<typeof visualizeFeedbackFor>,
  hasFeedback: boolean
) {
  // Crops become image attachments numbered past the composer's own.
  const visualizePrompt = hasFeedback
    ? visualizeFeedbackPrompt(
        feedback,
        submittedAttachments.reduce((max, attachment) => Math.max(max, attachment.id), 0) + 1
      )
    : null;
  const feedbackImages: ComposerAttachment[] = visualizePrompt?.images ?? [];
  const feedbackImageIds = new Set(feedbackImages.map((attachment) => attachment.id));
  const built = buildSubmissionContent(submittedDraft, [...submittedAttachments, ...feedbackImages]);
  const feedbackText = visualizePrompt?.text ?? '';
  return {
    expandedText: built.expandedText,
    pastedImages: built.pastedImages,
    pastedTexts: built.pastedTexts,
    imageAttachments: built.imageAttachments,
    content: withFeedbackText(built.content, built.expandedText, feedbackText),
    visualizePrompt,
    feedbackText,
    // The crops stay with the feedback store (kept there on a failed send),
    // never in the composer's own recovery or history.
    committedAttachments: built.used.filter((attachment) => !feedbackImageIds.has(attachment.id)),
  };
}

/** The message an Enter press asked for: everything `send` builds the outgoing message from, as it stood at the press.
 *  It is taken once and carried through every wait (the session's lane, attachment loads); the wait's send goes only
 *  while it still holds (`pressedStillHolds`). */
export type PressedMessage = {
  slash: string;
  way: SendWay;
  /** The editor's text, and the words sent (a voice take's, not in the editor yet; else the editor's). */
  editor: string;
  words: string;
  /** The draft as the last load to write into it left it, at the press. */
  landed: string | null;
  attachments: readonly ComposerAttachment[];
  chipEdits: number;
  /** Passages quoted from replies and the session's visualize feedback; none ride with a slash command. */
  quotes: readonly string[] | null;
  feedback: ReturnType<typeof visualizeFeedbackFor> | null;
  skill: string;
  /** Room members tagged to answer it. */
  tagged: readonly string[];
};

const NO_TAGS: readonly string[] = [];

interface ComposerSubmissionOptions {
  turnBusy: boolean;
  commandBusy: boolean;
  draftMode?: boolean;
  queued?: unknown[];
  recoveryScope: string;
  textarea: RefObject<HTMLTextAreaElement | null>;
  draftRef: RefObject<string>;
  attachmentsRef: RefObject<ComposerAttachment[]>;
  /** Attachment loads still in flight for this composer. */
  pendingLoads: RefObject<number>;
  /** A message send met attachments still loading: the composer sends it again once they have landed, while it is still
   *  the message pressed. */
  deferUntilLoaded(
    slashOverride: string,
    source: DesktopRendererComposerActionDiagnostic['source'],
    way: SendWay,
    pressed: PressedMessage
  ): void;
  /** Chip edits made so far (`useComposerAttachments`), the draft a load last wrote and the room members tagged: with
   *  the draft, chips, quotes, feedback and skill they make up a pressed message. */
  chipEdits?: RefObject<number>;
  landedDraft?: RefObject<string | null>;
  tagged?: RefObject<readonly string[]>;
  transitioningRef: RefObject<boolean>;
  composingRef: RefObject<boolean>;
  /** Set while a send works out what it takes from the editor; `onSendPrepared` runs as it ends. */
  preparingSendRef?: RefObject<boolean>;
  onSendPrepared?(): void;
  submittingRef: RefObject<boolean>;
  mountedRef: RefObject<boolean>;
  historyNavigation: RefObject<PromptHistoryNavigation>;
  setDraft: Dispatch<SetStateAction<string>>;
  setSubmitting: Dispatch<SetStateAction<boolean>>;
  setSubmissionRecoveryVersion: Dispatch<SetStateAction<number>>;
  clearNotice(): void;
  /** The composer's inline notice (a Stop that stopped nothing says so here). */
  showNotice(message: string, tone?: 'info' | 'error', options?: { headline?: boolean; details?: string }): void;
  setAttachmentError(message: string): void;
  removeAttachments(ids: Set<number>): void;
  executeSlash(raw: string): Promise<boolean>;
  rememberPrompt(value: string, submittedAttachments?: ComposerAttachment[]): void;
  submit(content: DesktopPromptContent, options?: DesktopSubmitOptions): Promise<unknown>;
  abort(options?: DesktopAbortOptions): Promise<unknown>;
  onQueuedRestored?(ids: string[]): void;
  selectedSkill?: string;
  onSkillSubmitted?(name: string): void;
  /** Called right after submission clears input-tray items (`attachments` for React state, `store` for external
   *  stores) or the draft (`draft`) so the tray or field snaps closed in the matching commit rather than easing. */
  onTrayCleared?(kind: 'attachments' | 'store' | 'draft'): void;
  /** The pane's session: its queued visualize feedback rides with the send. */
  sessionId?: string;
  /** The conversation the composer shows (`draft:<id>` for a new-task draft,
   *  the route for a session): two drafts share an empty session id and a
   *  recovery scope, never this. */
  identityScope?: string;
  /** Agent mode: a leading `/` is text, except the room's /compact and /clear. */
  plainText?: boolean;
  /** The composer's route has no model: a message send opens the model picker. */
  modelMissing?: boolean;
  /** The attached audio or video held back: a message send says why and keeps the draft. */
  mediaBlock?: Pick<ReturnType<typeof useComposerMediaRefusal>, 'refusal' | 'tell' | 'refuse'>;
}

export function useComposerSubmission({
  turnBusy,
  commandBusy,
  draftMode,
  queued,
  recoveryScope,
  textarea,
  draftRef,
  attachmentsRef,
  pendingLoads,
  deferUntilLoaded,
  transitioningRef,
  composingRef,
  preparingSendRef,
  onSendPrepared,
  submittingRef,
  mountedRef,
  historyNavigation,
  setDraft,
  setSubmitting,
  setSubmissionRecoveryVersion,
  clearNotice,
  showNotice,
  setAttachmentError,
  removeAttachments,
  executeSlash,
  rememberPrompt,
  submit,
  abort,
  onQueuedRestored,
  selectedSkill = '',
  onSkillSubmitted,
  onTrayCleared,
  sessionId,
  identityScope = '',
  plainText = false,
  modelMissing = false,
  mediaBlock,
  chipEdits,
  landedDraft,
  tagged,
}: ComposerSubmissionOptions) {
  const { refusal: mediaRefusal, tell: tellMediaRefusal, refuse: refuseMedia } = mediaBlock ?? {};
  // A send is working out its retry key (it awaits chip digests).
  const ownKeyingRef = useRef(false);
  const keyingRef = preparingSendRef ?? ownKeyingRef;
  // The conversation this composer sends into now: the one it shows, its
  // pane and its session.
  const routeRef = useRef('');
  routeRef.current = `${identityScope}\u0000${recoveryScope}\u0000${sessionId ?? ''}`;
  // Whether a turn runs when a send that awaited uploads or digests goes out: a "later" whose turn ended meanwhile is
  // an ordinary message, never one held for a turn that is gone.
  const turnBusyRef = useRef(turnBusy);
  turnBusyRef.current = turnBusy;
  const pressMessage = useCallback(
    (slashOverride: string, way: SendWay, submitted?: SubmittedDraft): PressedMessage => {
      const editor = textarea.current?.value ?? draftRef.current;
      const words = submitted?.draft ?? editor;
      const slashCommand = submitsAsSlashCommand((slashOverride || words).trim(), plainText);
      return {
        slash: slashOverride,
        way,
        editor,
        words,
        landed: landedDraft?.current ?? null,
        attachments: [...attachmentsRef.current],
        chipEdits: chipEdits?.current ?? 0,
        quotes: slashCommand ? null : replyQuotesFor(sessionId),
        feedback: slashCommand ? null : visualizeFeedbackFor(sessionId),
        skill: selectedSkill,
        tagged: tagged?.current ?? NO_TAGS,
      };
    },
    [attachmentsRef, chipEdits, draftRef, landedDraft, plainText, selectedSkill, sessionId, tagged, textarea]
  );
  /** Whether the send would still build `pressed`: nothing changed since but a parked payload read back or a load that
   *  was running at the press landing (its chip, or the path it wrote into the draft). */
  const pressedStillHolds = useCallback(
    (pressed: PressedMessage): boolean => {
      const editor = textarea.current?.value ?? draftRef.current;
      const landed = landedDraft?.current ?? null;
      const live = attachmentsRef.current;
      const slashCommand = pressed.quotes === null;
      return (
        (editor === pressed.editor || editor === pressed.words || (landed !== pressed.landed && editor === landed)) &&
        (chipEdits?.current ?? 0) === pressed.chipEdits &&
        pressed.attachments.every((chip) => live.some((entry) => settledFromChip(entry, chip))) &&
        (slashCommand ? null : replyQuotesFor(sessionId)) === pressed.quotes &&
        (slashCommand ? null : visualizeFeedbackFor(sessionId)) === pressed.feedback &&
        selectedSkill === pressed.skill &&
        (tagged?.current ?? NO_TAGS) === pressed.tagged
      );
    },
    [attachmentsRef, chipEdits, draftRef, landedDraft, selectedSkill, sessionId, tagged, textarea]
  );
  const stillHoldsRef = useRef(pressedStillHolds);
  stillHoldsRef.current = pressedStillHolds;
  const sendSlash = useCallback(
    async (
      text: string,
      submittedDraft: string,
      editorDraft: string,
      submittedAttachments: ComposerAttachment[],
      cleared?: () => void
    ) => {
      if (commandBusy) {
        setAttachmentError(t('Wait for the current command to finish. Your command is still in the editor.'));
        return;
      }
      if (editorDraft && draftRef.current === editorDraft) onTrayCleared?.('draft');
      setDraft((current) => (current === editorDraft ? '' : current));
      const removedAttachments = new Set(submittedAttachments.map((attachment) => attachment.id));
      removeAttachments(removedAttachments);
      if (removedAttachments.size > 0) onTrayCleared?.('attachments');
      cleared?.();
      leavePromptHistory(historyNavigation, attachmentsRef.current);
      const running = holdComposerPrompt(recoveryScope, submittedDraft, submittedAttachments, identityScope);
      let accepted: boolean;
      try {
        accepted = await executeSlash(text);
      } catch (error) {
        rejectComposerSubmissionRecovery(running);
        throw error;
      }
      if (!accepted) {
        rejectComposerSubmissionRecovery(running);
        return;
      }
      for (const attachment of submittedAttachments) {
        if (attachment.pendingPageCount) cancelPendingPageCount(attachment.pendingPageCount);
      }
      // The accepted command took the chips with it.
      resolveComposerSubmissionRecovery(running);
      rememberPrompt(text);
    },
    [
      attachmentsRef,
      commandBusy,
      draftRef,
      executeSlash,
      historyNavigation,
      identityScope,
      recoveryScope,
      rememberPrompt,
      onTrayCleared,
      removeAttachments,
      setAttachmentError,
      setDraft,
    ]
  );
  /** `submitted`: what is sent when the editor does not hold it (a voice take's words joined to its draft); the editor's
   *  own draft is what the send clears. */
  const send = useCallback(
    async (
      slashOverride = '',
      source: DesktopRendererComposerActionDiagnostic['source'] = 'form-submit',
      submitted?: SubmittedDraft,
      way: SendWay = 'now',
      pressed?: PressedMessage
    ) => {
      const origin = routeRef.current;
      const editorDraft = textarea.current?.value ?? draftRef.current;
      const typedDraft = submitted?.draft ?? editorDraft;
      const submittedAttachments = [...attachmentsRef.current];
      const typed = (slashOverride || typedDraft).trim();
      const slashCommand = submitsAsSlashCommand(typed, plainText);
      // Passages quoted from a reply lead the message that answers them (never a slash command).
      const quotes = slashCommand ? [] : replyQuotesFor(sessionId);
      const submittedDraft = draftWithReplyQuotes(quotes, typedDraft);
      const text = slashCommand ? typed : submittedDraft.trim();
      // An attachment still reading would be left out of the message: the
      // composer presses send again once the loads have landed. Words not in the
      // editor yet land there.
      // A slash command waits only for chips being read back from the parked-payload store.
      if (
        pendingLoads.current > 0 &&
        !transitioningRef.current &&
        (!slashCommand || submittedAttachments.some(attachmentUnread))
      ) {
        submitted?.settle(false);
        deferUntilLoaded(slashOverride, source, way, pressed ?? pressMessage(slashOverride, way, submitted));
        return;
      }
      // Pins and picks from the session's visualize panel ride along with a
      // message (never with a slash command), and alone make one sendable.
      const feedback = visualizeFeedbackFor(slashCommand ? undefined : sessionId);
      const hasFeedback = visualizeFeedbackPending(feedback);
      const showsSubmitProgress = Boolean(draftMode || slashCommand);
      if (
        (!hasFeedback && !hasSendablePromptContent({ text, attachments: submittedAttachments })) ||
        transitioningRef.current ||
        shouldBlockPromptSubmit({
          submitting: submittingRef.current,
          slashCommand,
        })
      )
        return;
      // A chip whose parked payload could not be read back has no bytes to send: the draft stays as it is.
      const unread = submittedAttachments.find(attachmentUnread);
      if (unread) {
        setAttachmentError(t('{{name}} could not be read back. Remove it and attach it again.', { name: unread.name }));
        return;
      }
      // No model is never auto-picked: open the model picker and keep the
      // draft. An unanswered request (no picker on this surface) falls through
      // so the runtime's model-required error surfaces.
      if (!slashCommand && modelMissing && requestOpenModelPicker()) return;
      if (!slashCommand && mediaRefusal) {
        tellMediaRefusal?.();
        return;
      }
      reportComposerAction({
        kind: 'composer-action',
        action: 'submit',
        source,
        turnBusy,
        queueCount: Array.isArray(queued) ? queued.length : 0,
        draftLength: text.length,
        composing: composingRef.current,
        uptimeMs: performance.now(),
      });
      finishComposerComposition(textarea.current);
      if (showsSubmitProgress) {
        submittingRef.current = true;
        setSubmitting(true);
      }
      try {
        clearNotice();
        if (slashCommand) {
          await sendSlash(text, submittedDraft, editorDraft, submittedAttachments, () => submitted?.settle(true));
          return;
        }
        setAttachmentError('');
        // A send waits for any in-flight browser original upload or PDF page
        // count (and then chip digests) before committing; a second send of the
        // same draft meanwhile is dropped.
        const stillAttached = (chip: ComposerAttachment) =>
          attachmentsRef.current.some((live) => live.id === chip.id && live.data === chip.data);
        const hasPendingAttachments = submittedAttachments.some(
          (attachment) => attachment.pendingOriginal || attachment.pendingPageCount
        );
        if (keyingRef.current) return;
        const message = pressed ?? pressMessage(slashOverride, way, submitted);
        let resolvedAttachments = submittedAttachments;
        if (hasPendingAttachments) {
          keyingRef.current = true;
          try {
            const preNotice = attachmentContextNotice(submittedAttachments);
            const originalErrors: string[] = [];
            const settled = await Promise.all(
              submittedAttachments.map((attachment) =>
                settlePendingChip(attachment, () => stillAttached(attachment), originalErrors)
              )
            );
            if (!mountedRef.current || routeRef.current !== origin || submitted?.cancelled()) return;
            resolvedAttachments = settled.filter(
              (item): item is ComposerAttachment => item !== null && stillAttached(item)
            );
            if (originalErrors.length) setAttachmentError(originalErrors.join('\n'));
            if (!hasFeedback && !hasSendablePromptContent({ text, attachments: resolvedAttachments })) return;
            const resolvedNotice = attachmentContextNotice(resolvedAttachments);
            if (resolvedNotice && resolvedNotice !== preNotice) showNotice(resolvedNotice, 'info');
          } finally {
            keyingRef.current = false;
            onSendPrepared?.();
          }
        }
        let prepared: ReturnType<typeof prepareMessageSubmission>;
        let retryKey: string;
        for (;;) {
          prepared = prepareMessageSubmission(submittedDraft, resolvedAttachments, feedback, hasFeedback);
          const { expandedText, feedbackText, committedAttachments } = prepared;
          if (expandedText.length + feedbackText.length > MAX_SUBMIT_TEXT_LENGTH) {
            setAttachmentError(t('This prompt is too large to send. Remove or shorten an inline text attachment.'));
            return;
          }
          // The key waits for any chip digest still being worked out; a second
          // send of the same draft meanwhile is dropped. Without chips there is
          // nothing to wait for: the draft clears in the commit the message is sent in.
          const keyTexts = feedbackText ? [selectedSkill, expandedText, feedbackText] : [selectedSkill, expandedText];
          if (committedAttachments.length === 0) {
            retryKey = textRetryKey(keyTexts);
            break;
          }
          keyingRef.current = true;
          try {
            retryKey = await submissionRetryKey(keyTexts, committedAttachments);
          } finally {
            keyingRef.current = false;
            onSendPrepared?.();
          }
          // The composer moved to another conversation (or went away) while the
          // key was worked out: this message belongs to the one it was typed in.
          // Nothing is sent and nothing is cleared — it stays that draft.
          if (!mountedRef.current || routeRef.current !== origin || submitted?.cancelled()) return;
          if (committedAttachments.every(stillAttached)) break;
          // A chip taken off meanwhile leaves the message: what goes out is made again without it.
          resolvedAttachments = resolvedAttachments.filter(stillAttached);
          if (!hasFeedback && !hasSendablePromptContent({ text, attachments: resolvedAttachments })) return;
        }
        const {
          expandedText,
          pastedImages,
          pastedTexts,
          imageAttachments,
          content,
          visualizePrompt,
          feedbackText,
          committedAttachments,
        } = prepared;
        // A message whose words or chips were edited since the press is not sent; a chip taken off meanwhile only leaves it,
        // and one added stays in the editor.
        const live = new Set(attachmentsRef.current.map(({ id }) => id));
        const kept = {
          ...message,
          attachments: message.attachments.filter(({ id }) => live.has(id)),
          chipEdits: chipEdits?.current ?? 0,
        };
        if ((textarea.current?.value ?? draftRef.current) !== editorDraft || !stillHoldsRef.current(kept)) return;
        // The conversation left for another window with this draft: it is sent from there.
        if (sessionId && composerScopeLent(sessionId)) return;
        const submittedDisplayText = [
          [selectedSkill ? `[${skillTitle(selectedSkill)}]` : '', expandedText.trim()].filter(Boolean).join(' '),
          visualizePrompt?.display ?? '',
        ]
          .filter(Boolean)
          .join('\n');
        const submissionId = takeSubmissionId(recoveryScope, identityScope, retryKey) ?? nextComposerSubmissionId();
        // Keyed by this submission, unique across chats: attachment ids restart at 1. Before the submit, whose bubble and
        // row can be drawn (and are not drawn again) before the host's answer is back.
        registerSentImages(
          submissionId,
          imageAttachments.map((attachment) => ({
            id: attachment.id,
            bytes: base64Bytes(attachment.data),
            dataUrl: attachmentDataUrl(attachment),
          }))
        );
        registerSentAttachments(submissionId, sentAttachmentData(committedAttachments));
        retainComposerSubmissionRecovery(
          {
            id: submissionId,
            scope: recoveryScope,
            identity: identityScope,
            // The quotes go back to their blocks on a failed send, never into the text.
            text: typedDraft,
            attachments: committedAttachments,
            submission: returnedSubmission(submissionId, typedDraft, committedAttachments, {
              sent: submittedDraft,
              skill: selectedSkill,
              feedback: feedbackText,
            }),
            beside: { quotes, feedback, skill: selectedSkill },
          },
          sessionId
        );
        if (editorDraft && draftRef.current === editorDraft) onTrayCleared?.('draft');
        setDraft((current) => (current === editorDraft ? '' : current));
        if (quotes.length && sessionId) {
          const beforeCount = replyQuotesFor(sessionId).length;
          consumeReplyQuotes(sessionId, quotes);
          if (replyQuotesFor(sessionId).length !== beforeCount) onTrayCleared?.('store');
        }
        // Only the chips that went out: same id and the same content as was
        // sent (one edited meanwhile stays in the editor).
        const sentContent = new Map(committedAttachments.map((sent) => [sent.id, sent.data]));
        const removedAttachments = new Set(
          attachmentsRef.current
            .filter((live) => sentContent.has(live.id) && live.data === sentContent.get(live.id))
            .map((live) => live.id)
        );
        removeAttachments(removedAttachments);
        if (removedAttachments.size > 0) onTrayCleared?.('attachments');
        submitted?.settle(true);
        leavePromptHistory(historyNavigation, attachmentsRef.current);
        const restoreSubmitted = () => {
          if (!rejectComposerSubmissionRecovery(submissionId)) return;
          if (quotes.length && sessionId) restoreReplyQuotes(sessionId, quotes);
          if (mountedRef.current) setSubmissionRecoveryVersion((current) => current + 1);
        };
        let accepted: unknown;
        try {
          accepted = await submit(withSelectedSkill(content, selectedSkill), {
            id: submissionId,
            ...(submittedDisplayText ? { displayText: submittedDisplayText } : {}),
            ...(Object.keys(pastedImages).length ? { pastedImages } : {}),
            ...(Object.keys(pastedTexts).length ? { pastedTexts } : {}),
            ...sendWayOptions(way, turnBusyRef.current),
          });
        } catch (error) {
          // Stopped: the Stop's hand-back is its one restoration path, so the failed-submission recovery does not run, no
          // error shows, and a resend mints a new id (the stopped one never runs again).
          if (stoppedSubmission(error)) {
            resolveComposerSubmissionRecovery(submissionId);
            return;
          }
          restoreSubmitted();
          throw error;
        }
        if (accepted === true) {
          // Sent: the chips go, and the pages drop their markers.
          if (hasFeedback && sessionId) {
            const countOf = (value: ReturnType<typeof visualizeFeedbackFor>) =>
              value.pins.length + value.choices.length + value.tweaks.length;
            const beforeCount = countOf(visualizeFeedbackFor(sessionId));
            consumeVisualizeFeedback(sessionId, feedback);
            if (routeRef.current === origin && countOf(visualizeFeedbackFor(sessionId)) !== beforeCount) {
              onTrayCleared?.('store');
            }
          }
          if (selectedSkill) onSkillSubmitted?.(selectedSkill);
          resolveComposerSubmissionRecovery(submissionId);
          rememberPrompt(expandedText, committedAttachments);
        } else {
          // Refused: the draft comes back and the visualize chips stay; say
          // so, rather than leave an emptied composer and no message.
          restoreSubmitted();
          if (routeRef.current === origin) {
            setAttachmentError(t('The message was not sent. It has been kept for retry.'));
          }
        }
      } catch (error) {
        // A send that failed after the composer moved on is not reported here: it waits with the conversation it left.
        if (routeRef.current !== origin) return;
        if (refusedWithoutModel(error) && requestOpenModelPicker()) return;
        if (refuseMedia && mediaErrorCode(error)) refuseMedia(error, submittedAttachments);
        else setAttachmentError(composerSubmitErrorText(error));
      } finally {
        if (showsSubmitProgress) {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }
    },
    [
      attachmentsRef,
      chipEdits,
      clearNotice,
      composingRef,
      draftMode,
      draftRef,
      historyNavigation,
      identityScope,
      keyingRef,
      mountedRef,
      onSendPrepared,
      pendingLoads,
      deferUntilLoaded,
      pressMessage,
      queued,
      recoveryScope,
      rememberPrompt,
      removeAttachments,
      sendSlash,
      setAttachmentError,
      setDraft,
      setSubmissionRecoveryVersion,
      setSubmitting,
      showNotice,
      submit,
      submittingRef,
      textarea,
      transitioningRef,
      turnBusy,
      selectedSkill,
      onSkillSubmitted,
      onTrayCleared,
      sessionId,
      plainText,
      modelMissing,
      mediaRefusal,
      tellMediaRefusal,
      refuseMedia,
    ]
  );

  const stop = useCallback(
    async (
      preserveDraft = false,
      submissionId = '',
      source: DesktopRendererComposerActionDiagnostic['source'] = 'stop-button'
    ) => {
      const origin = routeRef.current;
      const restorePrompt = submissionId ? !preserveDraft : false;
      const report = (answer: Partial<DesktopRendererComposerActionDiagnostic>) =>
        reportComposerAction({
          kind: 'composer-action',
          action: 'stop',
          source,
          turnBusy,
          queueCount: Array.isArray(queued) ? queued.length : 0,
          draftLength: draftRef.current.length,
          composing: composingRef.current,
          uptimeMs: performance.now(),
          ...(submissionId ? { targeted: true } : {}),
          ...answer,
        });
      let result: RecordValue | null;
      try {
        result = asRecord(
          await abort({
            restorePrompt,
            ...(submissionId ? { submissionId } : {}),
          })
        );
      } catch (error) {
        report({ stopOutcome: 'failed', stopReason: error instanceof Error ? error.message : String(error) });
        if (routeRef.current === origin) showNotice(t('The turn could not be stopped.'), 'error');
        return;
      }
      const restoredSubmissions =
        Array.isArray(result?.restoredSubmissionIds) && result.restoredSubmissionIds.length > 0;
      const reason = typeof result?.reason === 'string' ? result.reason : '';
      // A prompt of pictures alone comes back with no text.
      const handedBack =
        Boolean(result?.restoreText) || (restoredSubmissions && Boolean(asRecord(result?.pastedImages)));
      const restored = handedBack || restoredSubmissions;
      const stopOutcome = result?.aborted === true ? 'stopped' : restored ? 'restored' : 'nothing';
      report({
        stopOutcome,
        aborted: result?.aborted === true,
        ...(reason ? { stopReason: reason } : {}),
      });
      // Node's `aborted: false` carries no reason: nothing was running. A `reason` (`could-not-stop`) is the core saying
      // something was under way that it could not stop.
      if (stopOutcome === 'nothing' && routeRef.current === origin) {
        showNotice(reason ? t('The turn could not be stopped.') : t('Nothing was running to stop.'));
      }
      if (submissionId && (result?.aborted === true || handedBack)) {
        const restoredIds = Array.isArray(result?.restoredSubmissionIds)
          ? result.restoredSubmissionIds.map(String).filter(Boolean)
          : [submissionId];
        onQueuedRestored?.(restoredIds.length ? restoredIds : [submissionId]);
      }
      // A hand-back that already reached this composer as the session state's `promptRestore` (one id on both paths) is
      // not inserted twice.
      const owner = promptRestoreOwner(sessionId || '', identityScope);
      if (result && handedBack && !restoreAlreadyApplied(result, owner)) {
        const returned = restoreAttachmentsFromRecord(result, String(result.restoreText || ''), {
          reservedIds: new Set(),
          sequence: { current: 1 },
        });
        parkComposerRecovery(recoveryScope, returned.text, returned.attachments, identityScope);
        if (!mountedRef.current || routeRef.current !== origin) return;
        scheduleComposerAutoFocus(textarea, true);
      }
    },
    [
      abort,
      composingRef,
      draftRef,
      identityScope,
      mountedRef,
      onQueuedRestored,
      queued,
      recoveryScope,
      sessionId,
      showNotice,
      textarea,
      turnBusy,
    ]
  );

  return { send, stop, pressMessage, pressedStillHolds };
}
