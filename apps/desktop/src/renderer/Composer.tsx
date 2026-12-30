import React, {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type {
  DesktopAbortOptions,
  DesktopModelSelection,
  DesktopPromptContent,
  DesktopRendererComposerActionDiagnostic,
  DesktopSubmitOptions,
  SessionSnapshot,
} from '../shared/contract';
import { effortAutoField } from './route-auto-effort';
import { t } from './i18n';
import { useConversationReleaseHold } from './conversation-release';
import { hasSendablePromptContent, shouldStopComposerGeneration } from './renderer-logic.mjs';
import type { CommandSurface as CommandSurfaceName, SettingsSection } from './slash-commands';
import { touchPrimaryPointer } from './surface-input-focus';
import { useSuggestionSwipe } from './composer-suggestion-swipe';

import { COMPOSER_PLACEHOLDERS, attachmentUnread } from './composer-support';
import { useComposerMediaRefusal } from './composer-media-model';
import type { PendingPromptItem } from './conversation-prompt-items';
const LazyComposerPastedTextDialog = lazyComponent(() =>
  import('./ComposerPastedTextDialog').then((module) => module.ComposerPastedTextDialog)
);
import type { RouteSessionChoice } from './route-editor-panes';
import { SteerContext } from './steer-actions';
import { type SendWay, sendWayOffered, submitsAsSlashCommand } from './composer-send-way';
import { ComposerQueueTray } from './composer-queue-tray';
import { syncTranscriptWidths } from './transcript-list-resize-patch';
import { useMessageUndo } from './message-undo-context';
import { LazyMessageUndoBand as MessageUndoBand } from './message-undo-lazy';
import {
  adoptSubmissionId,
  dropComposerDraft,
  heldSubmissionId,
  noteComposerContent,
  noteDraftTyped,
  openDraftScope,
  stashComposerAttachments,
  stashComposerTags,
  stashedComposerDraft,
  setParkedPayloadStore,
  storedPayloadIds,
} from './composer-draft';
import { useComposerDictation, withTranscript } from './use-composer-dictation';
import { useComposerAttachments } from './use-composer-attachments';
import { useComposerCapability } from './use-composer-capability';
import { useComposerExternalDraft } from './use-composer-external-draft';
import { composerSubmitErrorText } from './composer-submit-error';
import { useComposerPromptRestore } from './use-composer-prompt-restore';
import {
  parkComposerRecovery,
  type PressedMessage,
  type SubmittedDraft,
  useComposerSubmission,
} from './use-composer-submission';
import { useComposerKeyboard } from './use-composer-keyboard';
import { useComposerFocus } from './use-composer-focus';
import { useRemoteSendBlocked } from './RemoteConnectionBanner';
import { useComposerHandover } from './composer-handover';
import { draftToPark, leavePromptHistory, resumeWalkedDraft, useComposerHistory } from './use-composer-history';
import { useComposerIme } from './use-composer-ime';
import { useComposerMessageSelector } from './use-composer-message-selector';
import { useComposerNotice } from './use-composer-notice';
import { useComposerPalettes } from './use-composer-palettes';
import { attachmentContextNotice } from './composer-attachment-policy';
import { backfillAgentChatRoute } from './agent-chat-route';
import { useBtwCard } from './btw-card-hook';
import type { BtwCard as BtwCardComponent } from './BtwCard';

const btwCardModule = deferredModule(() => import('./BtwCard'));

function LazyBtwCard(props: React.ComponentProps<typeof BtwCardComponent>) {
  const mod = useDeferredModule(btwCardModule, { retry: true });
  if (!mod) return null;
  const Card = mod.BtwCard;
  return <Card {...props} />;
}
import { useNextMessageSuggestion } from './next-message-suggestion';
import { readCachedModelCatalog } from './model-catalog-cache';
import { useAgentRoute } from './acp-agent-status';
import { modelOffersUltrafast } from './model-route-utils';
import type { RouteEffortState } from './persistent-effort';
import { ConversationRouteEffort } from './route-effort';
import { composerPlaceholder } from './composer-controls';
import { deferredModule, useDeferredModule, lazyComponent } from './deferred-module';

const composerSurfacesModule = deferredModule(() => import('./composer-surfaces'));
import {
  disabledMentionedSkills,
  useComposerSkillHighlight,
  useMirroredTextareaLayer,
  useSkillCatalog,
} from './composer-skill-mentions';
import { ComposerBanners } from './ComposerBanners';
import {
  type ComposerModelControlProps,
  ComposerFooter,
  ComposerModelControls,
  ComposerModelLine,
} from './ComposerFooter';
import {
  ComposerIslandItems,
  type ComposerPickers,
  ComposerUnseenModel,
  ComposerZone,
  type ComposerZoneSource,
} from './ComposerZone';
import { ComposerContextChips } from './composer-context-chips';
import { useKeptRoom } from './composer-kept-room';
import { placeOf, type Zone } from './composer-layout';
import { useCloseComposerPanel } from './composer-island-state';
import { ComposerPanelContent } from './composer-panels/host';
import { type ComposerSurface, panelPicks, zoneDraws, zoneHolds } from './composer-surface-layout';
import { useComposerLayout, useComposerView } from './composer-zones';
import { useMobileRemoteSurface } from './mobile-surface';
import { ComposerTray, EASED_BOX_STYLE, typedInput, useEasedHeight } from './ComposerTray';
import { useSurfaceActive } from './surface-activity';
import { useNativeImagePaste } from './native-image-paste';
import { CapabilityIcon } from './CapabilityIcon';
import { shouldRemoveSelectedSkill, skillTitle, useComposerSkill } from './composer-skill';
const LazyVisualizeFeedbackCards = lazyComponent(() =>
  import('./VisualizeFeedbackCards').then((module) => module.VisualizeFeedbackCards)
);
import {
  RoomAskChip,
  RoomAskPalette,
  RoomMentionChip,
  draftAskingMore,
  roomAskCandidates,
  roomAskTargets,
  roomRecipients,
  useComposerRoomMembers,
} from './composer-room-ask';
import { useComposerRoomTags } from './use-composer-room-tags';
import { useVisualizeFeedback, visualizeFeedbackPending } from './visualize-feedback-bridge';
import { ReplyQuoteBlocks } from './ReplyQuoteBlocks';
import { onSideChatRequest, useReplyQuotes } from './reply-quotes';
import { defaultParkedPayloadStore } from './composer-parked-payloads';
import { handleComposerPaste } from './composer-paste';
import {
  liveDraftText,
  parkComposerDraft,
  switchComposerIdentity,
  useLateDraft,
  usePersistDraftOnHide,
} from './composer-identity-switch';
import { useComposerSteerHandoff } from './use-composer-steer-handoff';
import { useLaneLanding } from './use-composer-lane-landing';

// Chips of a conversation not shown keep their payloads in this window's store (memory on the remote surface).
setParkedPayloadStore(defaultParkedPayloadStore(storedPayloadIds));

// Perf diagnostics (MIXDOG_DESKTOP_PERF=1): keystroke→paint latency, logged
// only when a frame is actually slow.
function sampleKeystrokePaint(pending: MutableRefObject<boolean>) {
  if (!window.mixdogDesktop?.perfLog || pending.current) return;
  pending.current = true;
  const inputAt = performance.now();
  window.requestAnimationFrame(() =>
    window.requestAnimationFrame(() => {
      pending.current = false;
      const ms = performance.now() - inputAt;
      if (ms >= 25) window.mixdogDesktop?.perfLog?.(`composer-keystroke paint=${ms.toFixed(0)}ms`);
    })
  );
}

export type ComposerProps = {
  /** Opens a staged attachment in the editor pane (the transcript's file opener). */
  onOpenFile?: (project: string, rel: string, line?: number, accessToken?: string) => void;
  turnBusy: boolean;
  commandBusy: boolean;
  transitioning: boolean;
  /** The session this composer belongs to is not loaded yet (the pane was just pointed at it): a send or a goal started
   *  now waits for its lane, and runs with that session's own state once the lane lands. */
  held?: boolean;
  /** The held session's lane cannot be read: what waits for it is dropped, and the draft stays as it is. */
  laneUnavailable?: boolean;
  focusRequest: number;
  historyScope: string;
  /** Which conversation this composer paints — the session id, or
   *  `draft:<draftId>` for a New Task pane. State resets key on THIS, not on
   *  historyScope: staging a project on the SAME draft keeps the in-flight
   *  text, while pressing New task mints a new identity that opens clean. */
  identityScope: string;
  recoveryScope: string;
  projectScope: string;
  /** This pane's session, so route changes address it instead of whatever the
   *  window happens to be focused on. */
  sessionId?: string;
  hasConversation: boolean;
  promptHistoryList?: unknown[];
  provider: string;
  model: string;
  effort: string;
  turnEffort?: string;
  fast: boolean;
  fastCapable: boolean;
  /** Explicit per-route Auto reasoning choice (`true` = Auto, `false` = manual level). */
  effortAuto?: boolean;
  /** The provider account the route is pinned to. */
  account?: string | null;
  modelParameters?: Record<string, string>;
  contextPercent?: number;
  contextTokens?: number;
  draftMode?: boolean;
  onDraftModelSelection?: (selection: DesktopModelSelection) => void;
  onRoutePreferenceApplied?: (selection: DesktopModelSelection, options?: { modelChoice?: boolean }) => void;
  /** A conversation's workflow / delegation rows in the model menu. */
  sessionChoices?: RouteSessionChoice[];
  /** Session readout seated right after the model trigger — the context
   *  gauge. */
  modelAside?: ReactNode;
  /** The line under the card's right end: the session's total tokens, output
   *  speed and cache hit, all cumulative (the running turn's live speed while
   *  one runs). */
  usageReadout?: ReactNode;
  /** Before the first message: the project, route and branch pickers. A PC's stand where the user's layout has those
   *  elements; a phone shows them in a line of their own above the card. */
  pickers?: ComposerPickers;
  /** The session's project and branch, at the left of the line under the field. */
  sessionContext?: ReactNode;
  /** What decides which of the user's elements the conversation has. */
  surface?: ComposerSurface;
  /** The name of the project `projectScope` names. */
  projectLabel?: string;
  /** Messages sent while the turn runs that the model has not read yet. */
  steerItems?: PendingPromptItem[];
  /** Messages held for the running turn's end, in the order they run: the queue tray rides on the card. */
  heldItems?: PendingPromptItem[];
  /** Increments when a held message leaves the tray by promotion into the transcript so the tray snaps instead of easing. */
  heldTraySnap?: number;
  pendingSubmissionIds?: Array<string | number>;
  onQueuedRestored?: (ids: string[]) => void;
  /** A slash command sent mid-turn that the session holds for the turn's end. */
  onSlashHeld?: (text: string) => void;
  /** A prompt another device cancelled, handed back to the device that sent it. */
  promptRestore?: { id: string; ids: string[]; text: string; device: string; at: number } | null;
  /** Rewindable user prompts (oldest → newest) for the Esc-Esc selector. */
  userMessages?: Array<{ id: string; text: string }>;
  submit: (content: DesktopPromptContent, options?: DesktopSubmitOptions) => Promise<unknown>;
  abort: (options?: DesktopAbortOptions) => Promise<unknown>;
  invokeResult: <T>(action: () => T | Promise<T>) => Promise<T | undefined>;
  applySnapshot: (snapshot: SessionSnapshot | null) => void;
  onNewTask: () => void;
  /** Session-pane /clear · /new: close this session's tab and open a New
   *  Task in its place with the session's settings inherited. */
  onClearToNewTask?: () => void;
  onResumeSession: (id: string) => void;
  onOpenSessions: () => void;
  onOpenProjects: () => void;
  onOpenSettings: (section?: SettingsSection | null) => void;
  onOpenCommandSurface: (surface: CommandSurfaceName) => void;
  /** /inherit carries this session into a new one in place. */
  onInherit?: () => Promise<boolean>;
  dropTargetRef: React.RefObject<HTMLElement | null>;
  /** This pane is the focused, visible one. A payload shared into the app from
   *  outside (share sheet) may only land in a composer the user can see. */
  paneActive?: boolean;
  /** Replaces the rotating placeholder (a pending question: sending answers it). */
  placeholderOverride?: string;
  /** The session panel beside the pane answers model picker requests (requestOpenModelPicker), so this composer's
   *  picker does not open for them too. */
  modelPickerElsewhere?: boolean;
  /** Agent mode: a one-line messenger bar with the agent's route shown
   *  read-only under it; `/` and `$` are plain text, and `@` tags the room
   *  member who answers. */
  agentMode?: boolean;
};

/** Whether a press sends anything: words (a voice take's too), a slash command, chips, quoted passages or feedback. */
function pressedCarriesMessage(pressed: PressedMessage): boolean {
  return (
    Boolean((pressed.slash || pressed.words).trim()) ||
    pressed.attachments.length > 0 ||
    Boolean(pressed.quotes?.length) ||
    (pressed.feedback !== null && visualizeFeedbackPending(pressed.feedback))
  );
}

export const Composer = memo(function Composer(props: ComposerProps) {
  const {
    onOpenFile,
    turnBusy,
    commandBusy,
    transitioning,
    held = false,
    laneUnavailable = false,
    focusRequest,
    historyScope,
    identityScope,
    recoveryScope,
    projectScope,
    sessionId,
    hasConversation,
    promptHistoryList,
    provider,
    model,
    effort,
    turnEffort,
    fast,
    fastCapable,
    effortAuto,
    account,
    modelParameters,
    contextPercent,
    contextTokens,
    draftMode,
    onDraftModelSelection,
    onRoutePreferenceApplied,
    sessionChoices,
    modelAside,
    usageReadout,
    pickers,
    sessionContext,
    surface,
    projectLabel = '',
    steerItems,
    heldItems,
    heldTraySnap,
    pendingSubmissionIds,
    onQueuedRestored,
    onSlashHeld,
    promptRestore,
    userMessages,
    submit,
    abort,
    invokeResult,
    applySnapshot,
    onOpenSettings,
    dropTargetRef,
    paneActive = true,
    placeholderOverride,
    agentMode = false,
    modelPickerElsewhere = false,
  } = props;
  // A page reloaded or relaunched while a prompt was half-typed opens with it.
  const [draft, setDraft] = useState(() => {
    openDraftScope(identityScope);
    return stashedComposerDraft(identityScope);
  });
  const [submitting, setSubmitting] = useState(false);
  const [submissionRecoveryVersion, setSubmissionRecoveryVersion] = useState(0);
  const [attachmentTraySnap, setAttachmentTraySnap] = useState(0);
  // External-store clears (quotes, visualize feedback) can flush in a sync lane ahead of React state updates.
  const storeTraySnapRef = useRef(0);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const { showNotice: showComposerNotice, clearNotice } = useComposerNotice();
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [composerFocused, setComposerFocused] = useState(false);
  const activeIdentityScope = useRef(identityScope);
  const recoveryScopeRef = useRef(recoveryScope);
  recoveryScopeRef.current = recoveryScope;
  const skillSelection = useComposerSkill(identityScope);
  const textarea = useRef<HTMLTextAreaElement>(null);
  // A pasted block or a restored draft eases the field, and the dock with it; a keystroke's line and a sent draft's
  // clear land at once, so the transcript pinned above the dock does not ride the clear.
  const followTyping = useEasedHeight(textarea, identityScope);
  const onTrayCleared = useCallback(
    (kind: 'attachments' | 'store' | 'draft') => {
      if (kind === 'attachments') setAttachmentTraySnap((count) => count + 1);
      else if (kind === 'draft') followTyping();
      else storeTraySnapRef.current += 1;
    },
    [followTyping]
  );
  const paletteAnchor = useRef<HTMLFormElement>(null);
  const composingRef = useRef(false);
  const suppressImeLineBreakRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const escapeClearAtRef = useRef(0);
  const composerPaintSamplePending = useRef(false);
  const transitioningRef = useRef(transitioning);
  transitioningRef.current = transitioning;
  const undo = useMessageUndo();
  const undoLocked = undo?.locked === true;
  // What the reader adds to the draft (a take, a file, a paste) waits out a switch and an undo alike.
  const inputHeldRef = useRef(false);
  inputHeldRef.current = transitioning || undoLocked;
  // Voice → send in one press: the take's words, joined to the draft, are sent in the commit that ends the take. The
  // editor shows them only when the send cannot go out (no model, a chip still loading, a lane not landed yet).
  const voiceSubmitRef = useRef<(text: string, take: Omit<SubmittedDraft, 'draft'>) => void>(() => {});
  // How words of a take that join the draft end a history walk (set once the history is known).
  const wordsJoinRef = useRef<(sent: boolean) => void>(() => {});
  const dictation = useComposerDictation({
    keysActive: paneActive,
    identityScope,
    sessionId,
    projectScope,
    transitioningRef: inputHeldRef,
    textarea,
    setDraft,
    onWords: useCallback((sent: boolean) => wordsJoinRef.current(sent), []),
    showNotice: showComposerNotice,
    requestVoiceInstall: useCallback(() => onOpenSettings('voice'), [onOpenSettings]),
    onTranscriptSubmit: useCallback(
      (text: string, take: Omit<SubmittedDraft, 'draft'>) => voiceSubmitRef.current(text, take),
      []
    ),
  });
  // A take still recording or transcribing when an undo starts would land in the draft the undo holds.
  const { interruptDictation } = dictation;
  useEffect(() => {
    if (undoLocked) interruptDictation();
  }, [undoLocked, interruptDictation]);
  const history = useComposerHistory({
    historyScope,
    promptHistoryList,
  });
  // Recoveries parked for a conversation join its draft once the identity switch below has opened that draft:
  // drained first, the switch would park them with the conversation being left.
  const [recoveryDrainScope, setRecoveryDrainScope] = useState(recoveryScope);
  const [recoveryDrainIdentity, setRecoveryDrainIdentity] = useState(identityScope);
  const preparingSendRef = useRef(false);
  const surfaceActive = useSurfaceActive();
  const {
    attachments,
    attachmentsRef,
    unlanded,
    pendingLoads,
    pendingLoadCount,
    attachmentErrorCount,
    chipEdits,
    landedDraft,
    attachmentError,
    setAttachmentError,
    attachmentErrorClassified,
    attachmentInfo,
    setAttachmentInfo,
    draggingFiles,
    setDraggingFiles,
    attachmentSequence,
    fileInput,
    insertAttachment,
    clearAttachments,
    removeAttachments,
    removeAttachment,
    updatePastedText,
    replaceAttachments,
    attachFiles,
    attachLocalPaths,
    restoredAttachments,
    mergeRestoredAttachments,
    deliverReturned,
    resetAttachments,
  } = useComposerAttachments({
    draftRef,
    setDraft,
    textarea,
    historyNavigation: history.navigation,
    transitioningRef: inputHeldRef,
    projectScope,
    recoveryScope: recoveryDrainScope,
    recoveryIdentity: recoveryDrainIdentity,
    submissionRecoveryVersion,
    composingRef,
    preparingSendRef,
    shown: surfaceActive,
    dropTargetRef,
  });
  useConversationReleaseHold(
    () => draftRef.current.length > 0 || attachmentsRef.current.length > 0 || history.navigation.current.index >= 0
  );
  // Attachment, slash-usage and submission failures surface as error toasts;
  // the state is consumed so the same failure can raise a toast again.
  // A file that went by its path instead is told as information, or inside
  // the error toast when a failure arrives with it. A refused file's reason is
  // the app's own sentence and heads its toast; any other failure is worded by
  // its classification.
  useEffect(() => {
    if (!attachmentError && !attachmentInfo) return;
    showComposerNotice(
      [attachmentError, attachmentInfo].filter(Boolean).join('\n'),
      attachmentError ? 'error' : 'info',
      { headline: !attachmentErrorClassified }
    );
    setAttachmentError('');
    setAttachmentInfo('');
  }, [
    attachmentError,
    attachmentErrorClassified,
    attachmentInfo,
    setAttachmentError,
    setAttachmentInfo,
    showComposerNotice,
  ]);
  // Large PDF sets get one size notice before sending, again only when the
  // estimate changes.
  const attachmentNotice = attachmentContextNotice(attachments);
  const shownAttachmentNotice = useRef('');
  useEffect(() => {
    if (attachmentNotice === shownAttachmentNotice.current) return;
    shownAttachmentNotice.current = attachmentNotice;
    if (attachmentNotice) showComposerNotice(attachmentNotice, 'info');
  }, [attachmentNotice, showComposerNotice]);
  useComposerExternalDraft({
    draftRef,
    setDraft,
    textarea,
    historyNavigation: history.navigation,
    replaceAttachments,
    attachFiles,
    shareActive: paneActive && !transitioning && !undoLocked,
  });
  const { invokeCapabilityResult } = useComposerCapability({
    invokeResult,
    applySnapshot,
    sessionId,
  });
  // The prompt this pane sent last that has not settled: Esc interrupts it
  // before the busy snapshot paints.
  const pendingSubmissionId =
    !draftMode && Array.isArray(pendingSubmissionIds)
      ? String(pendingSubmissionIds[pendingSubmissionIds.length - 1] || '').trim()
      : '';
  useComposerPromptRestore({
    promptRestore,
    sessionId: sessionId || '',
    giveBack: useCallback(
      (text: string) => parkComposerRecovery(recoveryScopeRef.current, text, [], activeIdentityScope.current),
      []
    ),
    textarea,
    onQueuedRestored,
  });
  const selector = useComposerMessageSelector({
    sessionId: sessionId || '',
    userMessages,
    showNotice: showComposerNotice,
    onPick: (position, text) => {
      if (undo?.available) undo.open({ position, text }, textarea.current);
      else showComposerNotice(t('Undo is not available right now.'), 'error');
    },
  });
  const skillCatalog = useSkillCatalog(sessionId, projectScope);
  const isEnabledSkill = useCallback((name: string) => skillCatalog.enabled.has(name), [skillCatalog]);
  // A group room's members: /ask and the + menu address one of them.
  const roomMembers = useComposerRoomMembers(sessionId);
  const askTargets = roomAskTargets(draft, roomMembers);
  const askCandidates = composerFocused && paneActive && !agentMode ? roomAskCandidates(draft, roomMembers) : [];
  /** A pick that writes into the text shown: an edit, as typing is. */
  const editDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
    leavePromptHistory(history.navigation, attachmentsRef.current);
  };
  wordsJoinRef.current = (sent) => {
    if (sent) leavePromptHistory(history.navigation, attachmentsRef.current);
    else resumeWalkedDraft({ navigation: history.navigation, draftRef, setDraft, replaceAttachments });
  };
  const askMember = (agentId: string) => {
    editDraft(draftAskingMore(draftRef.current, agentId));
    queueMicrotask(() => textarea.current?.focus());
  };
  const agentRoute = useAgentRoute(provider, model);
  const palettes = useComposerPalettes({
    draft,
    projectScope,
    paneActive,
    transitioning,
    composerFocused,
    selectorOpen: selector.open,
    skills: skillCatalog.selectable,
    userMessages,
    room: Boolean(roomMembers),
    plain: agentMode,
    notApplicable: agentRoute?.notApplicable,
  });
  const { setCaretOffset, slash, mention, skillMention } = palettes;
  const tags = useComposerRoomTags({
    identityScope,
    agentMode,
    roomMembers,
    draft,
    draftRef,
    setDraft: editDraft,
    textarea,
    setCaretOffset,
    mention,
    composerFocused,
    paneActive,
    submit,
  });
  const taggedRef = tags.taggedRef;
  const mediaBlock = useComposerMediaRefusal({
    attachments,
    provider,
    model,
    recipients: roomRecipients(tags.members, askTargets, roomMembers),
    showNotice: showComposerNotice,
    clearNotice,
  });
  const mediaRefusal = mediaBlock.refusal;
  // A composer that goes away inside the app run (pane closed or rebuilt)
  // parks its draft as a tab switch does (in a history walk, the draft the walk
  // started from), and a fresh one opens with what its identity parked.
  const historyNavigation = history.navigation;
  useLayoutEffect(
    () => () => {
      const scope = activeIdentityScope.current;
      const parked = draftToPark(historyNavigation, liveDraftText(textarea, draftRef), attachmentsRef.current);
      parkComposerDraft(scope, parked.text);
      if (parked.attachments.length) stashComposerAttachments(scope, parked.attachments);
      if (taggedRef.current.length) stashComposerTags(scope, taggedRef.current);
    },
    [attachmentsRef, historyNavigation, taggedRef]
  );
  const skillHighlight = useComposerSkillHighlight({
    textarea,
    text: draft,
    isSkill: isEnabledSkill,
    disabled: transitioning || agentMode,
  });
  const offSkills = disabledMentionedSkills(draft, skillCatalog);
  const imeNewlineRef = useComposerIme({
    textarea,
    composingRef,
    suppressImeLineBreakRef,
    draftRef,
    setDraft,
    setCaretOffset,
    onCompositionClosed: deliverReturned,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: must switch only when identityScope changes; the other captures are read at that moment and a re-run on their identity would reset the composer
  useLayoutEffect(() => {
    if (activeIdentityScope.current === identityScope) return;
    const previousScope = activeIdentityScope.current;
    activeIdentityScope.current = identityScope;
    const promoted = switchComposerIdentity({
      identityScope,
      previousScope,
      textarea,
      draftRef,
      composingRef,
      suppressImeLineBreakRef,
      imeNewlineRef,
      historyNavigation: history.navigation,
      attachmentsRef,
      resetAttachments,
      replaceAttachments,
      palettes,
      selector,
      setDraft,
      clearNotice,
      setComposerFocused,
      setDraggingFiles,
    });
    dictation.moveTo(identityScope, promoted);
  }, [identityScope, resetAttachments, clearNotice, palettes.reset, palettes.invalidateSearch, selector.reset]);
  useLayoutEffect(() => {
    setRecoveryDrainScope(recoveryScope);
    setRecoveryDrainIdentity(identityScope);
  }, [recoveryScope, identityScope]);
  // After the identity switch, which parks the walked draft with the conversation left.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a walk through one scope's history ends when the scope changes
  useLayoutEffect(() => {
    resumeWalkedDraft({ navigation: historyNavigation, draftRef, setDraft, replaceAttachments });
  }, [historyScope]);
  // A relay surface whose link is down (the connection line above says so) keeps the draft but sends nothing.
  const remoteSendBlocked = useRemoteSendBlocked();
  // An undo in flight holds the conversation read-only: nothing is sent into it.
  const sendBlocked = remoteSendBlocked || undoLocked;
  const sendBlockedRef = useRef(sendBlocked);
  sendBlockedRef.current = sendBlocked;
  const placeholder = undoLocked
    ? t('The conversation is read-only until the undo finishes.')
    : remoteSendBlocked
      ? t('You can send once connected')
      : placeholderOverride ||
        composerPlaceholder({
          hasConversation,
          fallback: COMPOSER_PLACEHOLDERS[0],
        });
  // biome-ignore lint/correctness/useExhaustiveDependencies: setDraggingFiles identity is not guaranteed stable here; the effect must run only when transitioning changes
  useEffect(() => {
    if (!transitioning) return;
    setDraggingFiles(false);
  }, [transitioning]);
  useComposerFocus({ textarea, transitioning, focusRequest, paneActive });
  // Lets a message taken back tell an empty composer from one in use.
  const holdsContent = Boolean(draft.trim()) || attachments.length > 0;
  useEffect(() => {
    if (!holdsContent) return undefined;
    noteComposerContent(identityScope, true);
    return () => noteComposerContent(identityScope, false);
  }, [identityScope, holdsContent]);
  // Text sent or cleared is parked nowhere. A scope change first commits with
  // the previous scope's text, so what empties then is that scope's.
  const draftEmpty = !draft.trim();
  const drafted = useRef({ scope: identityScope, empty: draftEmpty });
  useEffect(() => {
    const before = drafted.current;
    drafted.current = { scope: identityScope, empty: draftEmpty };
    if (!draftEmpty) {
      if (before.scope === identityScope) noteDraftTyped(identityScope);
    } else if (!before.empty) dropComposerDraft(before.scope);
  }, [identityScope, draftEmpty]);
  // Leaving the screen (home button, app switch) is the last moment the page
  // is sure to run: the OS may kill it or a deploy may reload it afterwards.
  usePersistDraftOnHide(identityScope, textarea, draftRef, historyNavigation);
  useLateDraft(identityScope, textarea, draftRef, setDraft);
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  const [addMenuRequest, setAddMenuRequest] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: identityScope and paneActive are reset triggers; the effect body does not read them
  useEffect(() => setGoalDialogOpen(false), [identityScope, paneActive]);
  const [editingPasteId, setEditingPasteId] = useState<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: identityScope and paneActive are reset triggers; the effect body does not read them
  useEffect(() => setEditingPasteId(null), [identityScope, paneActive]);
  const editingPaste = attachments.find((attachment) => attachment.id === editingPasteId);
  const paletteOpen = selector.open || slash.open || mention.open || skillMention.open;
  const composerSurfaces = useDeferredModule(composerSurfacesModule, {
    retry: true,
    load: paletteOpen || attachments.length > 0,
  });
  const btw = useBtwCard(sessionId, paneActive, paletteOpen);
  const askSide = btw.ask;
  useEffect(() => {
    if (!sessionId || !paneActive) return;
    return onSideChatRequest((request) => {
      if (request.sessionId === sessionId) askSide(sessionId, request.question, request.quote);
    });
  }, [sessionId, paneActive, askSide]);
  // Pins and picks queued from the session's visualize panel make a message
  // sendable on their own.
  // Passages quoted from a reply do the same.
  const replyQuotes = useReplyQuotes(sessionId);
  const hasVisualizeFeedback = visualizeFeedbackPending(useVisualizeFeedback(sessionId));
  const feedbackPending = hasVisualizeFeedback || replyQuotes.length > 0;
  const suggestion = useNextMessageSuggestion({
    sessionId: draftMode || agentMode ? undefined : sessionId,
    turnBusy,
    active: surfaceActive,
    idle:
      draft === '' &&
      attachments.length === 0 &&
      !feedbackPending &&
      btw.card === null &&
      dictation.dictationState === 'idle' &&
      !sendBlocked &&
      !transitioning,
  });
  const dropSuggestion = suggestion.drop;
  const acceptSuggestion = () => {
    const text = suggestion.take();
    if (!text) return false;
    draftRef.current = text;
    setDraft(text);
    return true;
  };
  const suggestionLayer = useRef<HTMLDivElement>(null);
  useMirroredTextareaLayer(textarea, suggestionLayer, suggestion.text !== '');
  const takeShownSuggestion = () => {
    if (acceptSuggestion()) textarea.current?.focus();
  };
  const suggestionSwipe = useSuggestionSwipe(suggestion.text !== '', takeShownSuggestion);
  // /persistent acts on the conversation's route as its picker shows it, wherever that picker is drawn.
  const routeEffort = useRef<RouteEffortState | null>(null);
  const slashExecutorDeps = {
    draftMode,
    sessionId,
    onBtw: btw.ask,
    turnBusy,
    provider,
    model,
    agentRoute,
    effort,
    fast,
    fastCapable,
    effortAuto,
    modelParameters,
    ultrafastCapable: () =>
      modelOffersUltrafast(
        readCachedModelCatalog().models.find((entry) => entry.provider === provider && entry.model === model)
      ),
    routeEffort: () => routeEffort.current,
    onDraftModelSelection,
    onRoutePreferenceApplied,
    invokeResult,
    invokeCapabilityResult,
    applySnapshot,
    submit,
    setAttachmentError,
    clearNotice,
    showNotice: showComposerNotice,
    openGoalDialog: () => setGoalDialogOpen(true),
    openSkillMenu: () => setAddMenuRequest((request) => request + 1),
    onNewTask: props.onNewTask,
    // A bot room's thread is persistent: /clear empties it in place instead of
    // swapping the tab for a New Task.
    onClearToNewTask: agentMode ? undefined : props.onClearToNewTask,
    onResumeSession: props.onResumeSession,
    onOpenSessions: props.onOpenSessions,
    onOpenProjects: props.onOpenProjects,
    onOpenSettings,
    onOpenCommandSurface: props.onOpenCommandSurface,
    onInherit: props.onInherit,
    onSlashHeld,
  };
  const executeSlash = async (raw: string) => {
    const loaded = await import('./composer-slash-executor').catch((error: unknown) => {
      setAttachmentError(composerSubmitErrorText(error));
      return null;
    });
    return loaded ? loaded.createSlashExecutor(slashExecutorDeps)(raw) : false;
  };

  // A bot chat that already runs on a model gives its still-empty bot route
  // that model (never overwriting a configured route).
  useEffect(() => {
    if (!agentMode || !sessionId || !provider || !model) return;
    void backfillAgentChatRoute(sessionId, {
      provider,
      model,
      ...(effort ? { effort } : {}),
      ...effortAutoField(effortAuto, true),
    }).catch(() => {});
  }, [agentMode, sessionId, provider, model, effort, effortAuto]);

  // A send met attachments still loading: the message pressed is sent once they land (the effect after `send`), while
  // it still holds.
  const loadWait = useRef<{
    errors: number;
    scope: string;
    slash: string;
    source: DesktopRendererComposerActionDiagnostic['source'];
    way: SendWay;
    pressed: PressedMessage;
  } | null>(null);
  const deferUntilLoaded = useCallback(
    (
      slash: string,
      source: DesktopRendererComposerActionDiagnostic['source'],
      way: SendWay,
      pressed: PressedMessage
    ) => {
      loadWait.current = {
        errors: attachmentErrorCount.current,
        scope: activeIdentityScope.current,
        slash,
        source,
        way,
        pressed,
      };
    },
    [attachmentErrorCount]
  );
  const {
    send: sendNow,
    stop,
    pressMessage,
    pressedStillHolds,
  } = useComposerSubmission({
    turnBusy,
    commandBusy,
    draftMode,
    queued: steerItems,
    recoveryScope,
    identityScope,
    textarea,
    draftRef,
    attachmentsRef,
    pendingLoads,
    deferUntilLoaded,
    chipEdits,
    landedDraft,
    tagged: taggedRef,
    transitioningRef,
    composingRef,
    preparingSendRef,
    onSendPrepared: deliverReturned,
    submittingRef,
    mountedRef,
    historyNavigation: history.navigation,
    setDraft,
    setSubmitting,
    setSubmissionRecoveryVersion,
    clearNotice,
    showNotice: showComposerNotice,
    setAttachmentError,
    removeAttachments,
    executeSlash,
    rememberPrompt: history.rememberPrompt,
    submit: tags.submitTagged,
    abort,
    onQueuedRestored,
    selectedSkill: skillSelection.name,
    onSkillSubmitted: skillSelection.submitted,
    onTrayCleared,
    sessionId,
    plainText: agentMode,
    modelMissing: !(provider && model),
    mediaBlock,
  });
  useComposerSteerHandoff({
    held,
    activeIdentityScope,
    recoveryScopeRef,
    draftRef,
    attachmentsRef,
    replaceAttachments,
    restoredAttachments,
    mergeRestoredAttachments,
    setDraft,
    historyNavigation: history.navigation,
    textarea,
    showNotice: showComposerNotice,
  });
  useComposerHandover(identityScope, textarea, {
    read: () => ({
      ...draftToPark(historyNavigation, liveDraftText(textarea, draftRef), attachmentsRef.current),
      tags: taggedRef.current,
      retry: heldSubmissionId(recoveryScope, identityScope),
    }),
    takeRetry: (retry) =>
      adoptSubmissionId(recoveryScope, identityScope, retry, {
        text: draftRef.current,
        chips: attachmentsRef.current.length,
      }),
    unlanded,
    held: transitioning || undoLocked,
    attachFiles,
    attachLocalPaths,
  });
  const { isHeld, afterLanding } = useLaneLanding(held, laneUnavailable, identityScope, activeIdentityScope);
  const sendNowRef = useRef(sendNow);
  sendNowRef.current = sendNow;
  const pressedStillHoldsRef = useRef(pressedStillHolds);
  pressedStillHoldsRef.current = pressedStillHolds;
  const steer = useContext(SteerContext);
  // The send waiting for the landing is for the message pressed: an edit or clear drops it.
  const waitingSend = useRef<{ pressed: PressedMessage } | null>(null);
  /** `pressed`: the message of an Enter press that waited (for the lane, for loads); it goes only while it still holds.
   *  Without it the message is taken now, at the press. */
  const send = useCallback(
    async (
      slash = '',
      source: Parameters<typeof sendNow>[1] = 'form-submit',
      submitted?: SubmittedDraft,
      sendWay: SendWay = 'now',
      carried?: PressedMessage
    ) => {
      if (sendBlockedRef.current) {
        submitted?.settle(false);
        return;
      }
      if (carried && !pressedStillHolds(carried)) return;
      const pressed = carried ?? pressMessage(slash, sendWay, submitted);
      // The emptied composer would show the hidden suggestion again before the turn starts. A press that waited for
      // loads sends the chips that landed since, and a file too large for a chip lands as its path in the draft.
      const sendsLanded = () => Boolean(draftRef.current.trim()) || attachmentsRef.current.length > 0;
      if (pressedCarriesMessage(pressed) || sendsLanded()) dropSuggestion();
      if (!isHeld()) return sendNow(slash, source, submitted, sendWay, pressed);
      // Words not in the editor yet wait there, where an edit drops the send.
      submitted?.settle(false);
      const waiting = { pressed };
      waitingSend.current = waiting;
      if (!(await afterLanding()) || waitingSend.current !== waiting) return;
      waitingSend.current = null;
      // The link dropped while the lane landed: the words stay in the editor.
      if (sendBlockedRef.current || !pressedStillHoldsRef.current(pressed)) return;
      if (sendsLanded()) dropSuggestion();
      return sendNowRef.current(slash, source, undefined, sendWay, pressed);
    },
    [sendNow, afterLanding, isHeld, pressMessage, pressedStillHolds, dropSuggestion, attachmentsRef]
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit of the draft or its chips is what drops the wait; the check reads them itself
  useEffect(() => {
    const waiting = waitingSend.current;
    if (waiting && !pressedStillHolds(waiting.pressed)) waitingSend.current = null;
  }, [draft, attachments, pressedStillHolds]);
  // A dictation in flight owns the send disc even during a running turn, so
  // the take is sent into the turn instead of the press interrupting it.
  const stopOnly =
    dictation.dictationState === 'idle' &&
    !feedbackPending &&
    shouldStopComposerGeneration({
      turnBusy,
      text: draft,
      attachments,
    });
  // What the send disc needs of the draft: queued visualize feedback or any
  // sendable text/attachment. A boolean, so typing re-renders the disc only
  // when it flips.
  const sendable = feedbackPending || hasSendablePromptContent({ text: draft, attachments });
  const slashDraft = submitsAsSlashCommand(draft.trim(), agentMode);
  const sendsNow = sendable && !sendBlocked && (!mediaRefusal || slashDraft);
  // A live take turns the send disc into "finish and send".
  const voiceSend = dictation.dictationState === 'recording';
  const wayOffered = sendWayOffered({
    turnBusy,
    turnRunning: steer?.canSendNow === true,
    sendable: sendsNow,
    stopOnly,
    voiceSend,
    room: Boolean(roomMembers),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send('', 'form-submit');
  };
  const closePanel = useCloseComposerPanel();
  const { selectMention, selectSkillMention, selectSlashSkill, onKeyDown } = useComposerKeyboard({
    draft: {
      value: draft,
      set: setDraft,
      ref: draftRef,
      textarea,
      setCaretOffset,
      followTyping,
    },
    slash,
    mention,
    skillMention,
    selector,
    history: {
      entries: history.entries,
      navigation: history.navigation,
      attachmentsRef,
      replaceAttachments,
    },
    runtime: {
      turnBusy,
      wayOffered,
      draftMode,
      pendingSubmissionId,
      attachments,
      escapeClearAt: escapeClearAtRef,
      showNotice: showComposerNotice,
      draftLocked: undoLocked,
    },
    ime: {
      composing: composingRef,
      suppressLineBreak: suppressImeLineBreakRef,
      newline: imeNewlineRef,
    },
    actions: {
      send,
      stop,
      clearAttachments,
      acceptSuggestion,
      closePanel,
    },
  });
  voiceSubmitRef.current = (text, take) =>
    void send('', 'voice-submit', { ...take, draft: withTranscript(draftRef.current, text) }).finally(() =>
      take.settle(false)
    );

  const onTextareaChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    sampleKeystrokePaint(composerPaintSamplePending);
    if (typedInput((event.nativeEvent as InputEvent).inputType)) followTyping(true);
    const value = event.currentTarget.value;
    draftRef.current = value;
    setDraft(value);
    escapeClearAtRef.current = 0;
    clearNotice();
    setCaretOffset(event.currentTarget.selectionStart);
    if (slash.dismissed) slash.setDismissed('');
    if (mention.dismissed) mention.setDismissed('');
    if (skillMention.dismissed) skillMention.setDismissed('');
    leavePromptHistory(history.navigation, attachmentsRef.current);
  };
  const onTextareaBlur = () => {
    composingRef.current = false;
    suppressImeLineBreakRef.current = false;
    setComposerFocused(false);
  };
  const onTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229;
    const removeSkill = shouldRemoveSelectedSkill({
      selected: skillSelection.name,
      key: event.key,
      start: event.currentTarget.selectionStart,
      end: event.currentTarget.selectionEnd,
      composing,
      repeat: event.repeat,
      modified: event.ctrlKey || event.metaKey || event.altKey,
    });
    if (removeSkill) {
      event.preventDefault();
      event.stopPropagation();
      skillSelection.select('');
      return;
    }
    if (tags.handleKeyDown(event, composing)) return;
    onKeyDown(event);
  };
  const onTextareaPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (undoLocked) {
      event.preventDefault();
      return;
    }
    handleComposerPaste(event, { attachFiles, attachmentSequence, insertAttachment });
  };
  const focusTextareaFromForm = (event: React.MouseEvent<HTMLFormElement>) => {
    if (touchPrimaryPointer()) return;
    const target = event.target as HTMLElement;
    if (!target.closest('button, input, textarea, [role="listbox"]')) textarea.current?.focus();
  };
  const goalDisabled = turnBusy || commandBusy || submitting || sendBlocked;
  const goalDisabledRef = useRef(goalDisabled);
  goalDisabledRef.current = goalDisabled;
  const executeSlashRef = useRef(executeSlash);
  executeSlashRef.current = executeSlash;
  // A goal started before the lane lands starts once it has, if the session's own state still takes one. One goal at
  // most waits: a later start replaces it, and the replaced start answers with the outcome of the one that replaced it.
  const waitingGoal = useRef<{ replacedBy?: Promise<boolean> } | null>(null);
  const startGoal = useCallback(
    (command: string): Promise<boolean> => {
      const slot: { replacedBy?: Promise<boolean> } = {};
      const start = afterLanding().then((landed) => {
        if (slot.replacedBy) return slot.replacedBy;
        if (waitingGoal.current === slot) waitingGoal.current = null;
        return landed && !goalDisabledRef.current && executeSlashRef.current(command);
      });
      if (waitingGoal.current) waitingGoal.current.replacedBy = start;
      waitingGoal.current = slot;
      return start;
    },
    [afterLanding]
  );
  useNativeImagePaste(surfaceActive, attachFiles);
  // After the commit the last load landed in: a fresh press on the draft and chips as rendered, through every gate
  // of `send`. An attachment error, a switch, the composer leaving view, or an edit of the draft or its chips (by the
  // user or by history) drops it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: identityScope drops a wait for the conversation left, attachments one whose chips were edited; the body reads both through refs
  useEffect(() => {
    const wait = loadWait.current;
    if (!wait) return;
    if (
      !surfaceActive ||
      wait.scope !== activeIdentityScope.current ||
      attachmentErrorCount.current !== wait.errors ||
      !pressedStillHolds(wait.pressed)
    ) {
      loadWait.current = null;
      return;
    }
    if (pendingLoadCount > 0) return;
    loadWait.current = null;
    void send(wait.slash, wait.source, undefined, wait.way, wait.pressed);
  }, [
    pendingLoadCount,
    surfaceActive,
    identityScope,
    send,
    attachmentErrorCount,
    pressedStillHolds,
    draft,
    attachments,
  ]);
  const phone = useMobileRemoteSurface();
  const room = Boolean(roomMembers);
  const view = useComposerView({ ...surface, phone, chat: agentMode || room, room });
  const { look } = view;
  // Two rows: the phone's own look, or a field that holds something of the user's layout.
  const ownCard = look ? !roomMembers : zoneHolds(view, 'composer');
  const picksInPanel = panelPicks(surface ?? {});
  // The first message moves the field neither way. What its conversation will have more a new task has the room of; what
  // the new task had more its conversation keeps.
  const fresh = Boolean(surface?.draft);
  const talkLayout = useComposerLayout('conversation', phone);
  const talk = useComposerView({ ...surface, draft: false, phone });
  const keepsRow = (zone: Zone) => fresh && zoneDraws(talk, zone);
  const roomAhead = fresh && !ownCard && (talk.look !== null || zoneHolds(talk, 'composer'));
  const keeps = useKeptRoom(textarea, { scope: identityScope, draft: fresh, card: ownCard }, talkLayout, surfaceActive);
  const card = ownCard || keeps.card;
  const inputTraySnap = attachmentTraySnap + storeTraySnapRef.current;
  const dockChromeKey = `${attachments.length}:${heldItems?.length ?? 0}:${btw.card ? 1 : 0}:${card ? 1 : 0}:${keeps.kept ? 1 : 0}:${feedbackPending ? 1 : 0}:${replyQuotes.length}:${inputTraySnap}:${heldTraySnap ?? 0}`;
  const lastDockChromeKey = useRef(dockChromeKey);
  // In-flow composer trays (attachments, queued prompts, cards) change dock height inside React's commit;
  // re-measure the transcript dock inset before paint rather than waiting for ResizeObserver on the next frame.
  useLayoutEffect(() => {
    if (lastDockChromeKey.current === dockChromeKey) return;
    lastDockChromeKey.current = dockChromeKey;
    if (surfaceActive) syncTranscriptWidths({ dockInset: true });
  }, [dockChromeKey, surfaceActive]);
  const modelControlProps: ComposerModelControlProps = {
    modelAside,
    agentMode,
    transitioning,
    commandBusy,
    paneActive: paneActive && !modelPickerElsewhere,
    provider,
    model,
    effort,
    turnEffort,
    fast,
    fastCapable,
    effortAuto,
    modelParameters,
    contextPercent,
    contextTokens,
    sessionId,
    invokeResult,
    applySnapshot,
    onOpenSettings,
    onDraftModelSelection,
    onRoutePreferenceApplied,
    sessionChoices,
  };
  const zoneSource: ComposerZoneSource = {
    ...modelControlProps,
    usageReadout,
    pickers,
    sessionContext,
    account,
    projectPath: projectScope,
    projectLabel,
  };
  let rowControls: ReactNode = null;
  if (card) {
    rowControls = look ? (
      <ComposerModelControls {...modelControlProps} />
    ) : (
      <ComposerZone zone="composer" view={view} {...zoneSource} />
    );
  }
  return (
    <>
      <ComposerBanners draggingFiles={draggingFiles} transitioning={transitioning} dropTarget={dropTargetRef.current} />
      <ConversationRouteEffort
        sessionId={sessionId || ''}
        route={{ provider, model, effort, effortAuto, draft: Boolean(onDraftModelSelection) }}
        held={routeEffort}
      />
      <ComposerTray scope={identityScope}>
        {btw.card && (
          <LazyBtwCard
            card={btw.card}
            onClose={btw.close}
            onRetry={btw.retry}
            onFollowUp={btw.followUp}
            reply={btw.reply()}
            onReply={btw.setReply}
          />
        )}
      </ComposerTray>
      {/* The phone's pickers line keeps its height after the first message,
          so the card below it never moves when the chat starts. */}
      {phone && !agentMode && (zoneDraws(view, 'island') || (!picksInPanel && keepsRow('island'))) && (
        <div className="composer-context-line">
          {look && pickers && (
            <div className="composer-model-line-context">
              <ComposerContextChips {...pickers} />
            </div>
          )}
        </div>
      )}
      <ComposerTray scope={held ? '' : identityScope} snapKey={heldTraySnap}>
        {heldItems && heldItems.length > 0 && <ComposerQueueTray items={heldItems} />}
        <MessageUndoBand />
      </ComposerTray>
      <form
        ref={paletteAnchor}
        className="composer"
        data-composer-session-id={sessionId || undefined}
        data-chat-mode={agentMode ? 'agent' : undefined}
        data-card={card ? '' : undefined}
        onSubmit={onSubmit}
        data-composer-palette-open={paletteOpen ? 'true' : undefined}
        aria-busy={transitioning}
        onMouseDown={focusTextareaFromForm}
      >
        {selector.open && composerSurfaces && (
          <composerSurfaces.MessageSelectorPalette
            anchor={paletteAnchor}
            panel={selector.palette}
            messages={selector.messages}
            index={selector.index}
            setIndex={selector.setIndex}
            onSelect={selector.pickMessage}
          />
        )}
        {slash.open && composerSurfaces && (
          <composerSurfaces.SlashPalette
            anchor={paletteAnchor}
            panel={slash.palette}
            rows={slash.rows}
            index={slash.index}
            setIndex={slash.setIndex}
            onSelectSkill={selectSlashSkill}
            onSelect={(usage) => {
              // /btw needs a question (and /ask a member): complete the command instead of sending it bare.
              if (usage !== '/btw' && usage !== '/ask') return void send(usage);
              editDraft(`${usage} `);
              textarea.current?.focus();
            }}
          />
        )}
        {askCandidates.length > 0 && !slash.open && (
          <RoomAskPalette anchor={paletteAnchor} members={askCandidates} onSelect={askMember} />
        )}
        {tags.candidates.length > 0 && (
          <RoomAskPalette
            anchor={paletteAnchor}
            members={tags.candidates}
            selected={tags.selected}
            onSelect={tags.pick}
          />
        )}
        {mention.open && composerSurfaces && (
          <composerSurfaces.MentionPalette
            anchor={paletteAnchor}
            panel={mention.palette}
            items={mention.items}
            loading={mention.loading}
            index={mention.index}
            setIndex={mention.setIndex}
            onSelect={selectMention}
          />
        )}
        {skillMention.open && composerSurfaces && (
          <composerSurfaces.SkillMentionPalette
            anchor={paletteAnchor}
            panel={skillMention.palette}
            results={skillMention.results}
            available={skillMention.available}
            query={skillMention.match?.query || ''}
            index={skillMention.index}
            setIndex={skillMention.setIndex}
            onSelect={selectSkillMention}
            onOpenSkillSettings={() => onOpenSettings('skills')}
          />
        )}
        <ComposerTray scope={identityScope} snapKey={inputTraySnap}>
          {attachments.length > 0 && composerSurfaces && (
            <composerSurfaces.AttachmentChips
              attachments={attachments}
              onRemove={removeAttachment}
              onEdit={(attachment) => setEditingPasteId(attachment.id)}
              onError={setAttachmentError}
              onOpenFile={onOpenFile}
            />
          )}
          <ReplyQuoteBlocks sessionId={draftMode ? undefined : sessionId} />
          {hasVisualizeFeedback ? <LazyVisualizeFeedbackCards sessionId={sessionId} /> : null}
        </ComposerTray>
        {editingPaste && !attachmentUnread(editingPaste) && (
          <LazyComposerPastedTextDialog
            anchor={textarea}
            text={editingPaste.data}
            onSave={(text) => updatePastedText(editingPaste, text)}
            onClose={() => setEditingPasteId(null)}
            returnFocus={() => textarea.current?.focus()}
          />
        )}
        <div className="composer-input-row">
          {askTargets.length > 0 && <RoomAskChip members={askTargets} />}
          {tags.members.map((member) => (
            <RoomMentionChip key={member.id} member={member} onRemove={() => tags.remove(member.id)} />
          ))}
          {skillSelection.name && (
            <span className="composer-selected-skill">
              <button type="button" onClick={() => textarea.current?.focus()} title={skillSelection.name}>
                <CapabilityIcon name={skillSelection.name} />
                <span>{skillTitle(skillSelection.name)}</span>
              </button>
            </span>
          )}
          <div className="composer-text-field" style={EASED_BOX_STYLE}>
            {skillHighlight.layer}
            {/* Claude desktop's ghost: the textarea keeps the caret at the start, the guess reads under it on one line. */}
            {suggestion.text && (
              <div ref={suggestionLayer} className="composer-suggestion" aria-hidden="true">
                <span>{suggestion.text}</span>
              </div>
            )}
            {/* Autosize is CSS-native (field-sizing: content). Resetting the height and reading scrollHeight in a
                layout effect forced two whole-document synchronous reflows per keystroke on long transcripts. */}
            {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: the textarea drives the slash/mention popup and reports whether it is open */}
            <textarea
              ref={textarea}
              spellCheck={false}
              className={skillHighlight.active ? 'has-skill-mentions' : undefined}
              value={draft}
              onChange={onTextareaChange}
              onFocus={() => setComposerFocused(true)}
              onBlur={onTextareaBlur}
              onPointerDown={() => {
                escapeClearAtRef.current = 0;
              }}
              onSelect={(event) => setCaretOffset(event.currentTarget.selectionStart)}
              onKeyDown={onTextareaKeyDown}
              onPaste={onTextareaPaste}
              {...suggestionSwipe}
              rows={1}
              placeholder={suggestion.text ? '' : placeholder}
              disabled={transitioning}
              readOnly={undoLocked}
              data-text-kept=""
              aria-controls={palettes.paletteId}
              aria-expanded={slash.open || mention.open || skillMention.open}
              aria-activedescendant={palettes.activeDescendant}
              aria-label={t('Write a message')}
            />
            {/* Screen readers' activation: a swipe or Tab belongs to their own navigation. Out of the Tab order, so
                Tab in the field still takes the suggestion. */}
            {suggestion.text && (
              <button type="button" className="sr-only" tabIndex={-1} onClick={takeShownSuggestion}>
                {t('Use suggestion: {{text}}', { text: suggestion.text })}
              </button>
            )}
          </div>
        </div>
        <ComposerFooter
          fileInput={fileInput}
          onFilesChosen={(files) => {
            if (!undoLocked) void attachFiles(files);
          }}
          textarea={textarea}
          paletteAnchor={paletteAnchor}
          recoveryScope={recoveryScope}
          projectScope={projectScope}
          goalDialogOpen={goalDialogOpen}
          setGoalDialogOpen={setGoalDialogOpen}
          addMenuRequest={addMenuRequest}
          roomMembers={roomMembers}
          onAskMember={agentMode ? tags.add : askMember}
          agentMode={agentMode}
          goalDisabled={goalDisabled}
          executeSlash={executeSlash}
          startGoal={startGoal}
          transitioning={transitioning}
          paneActive={paneActive}
          hasConversation={hasConversation}
          submitting={submitting}
          skillSelection={skillSelection}
          mention={mention}
          dictation={dictation}
          stopOnly={stopOnly}
          voiceSend={voiceSend}
          sendable={sendsNow}
          laterOffered={wayOffered}
          menuOffered={!slashDraft}
          onSendLater={() => void send('', 'form-submit', undefined, 'later')}
          onStop={() => void stop()}
          sessionId={sessionId}
          onOpenSettings={onOpenSettings}
          modelControls={rowControls}
        />
        {!look && !picksInPanel && !roomMembers && !placeOf(view.layout, 'model') && (
          <ComposerUnseenModel {...modelControlProps} />
        )}
      </form>
      {look && !surface?.draft && (
        <ComposerModelLine
          style={look}
          usageReadout={usageReadout}
          sessionContext={sessionContext}
          sessionChoices={sessionChoices}
          room={room}
        />
      )}
      {!look && zoneDraws(view, 'below') && <ComposerZone zone="below" view={view} {...zoneSource} />}
      {!zoneDraws(view, 'below') && keepsRow('below') && <div className="composer-model-line" />}
      {roomAhead && <div className="composer-room-ahead" data-line={zoneDraws(talk, 'below') ? '' : undefined} />}
      {keeps.kept && <div ref={keeps.room} />}
      {!look && <ComposerIslandItems view={view} {...zoneSource} />}
      <ComposerPanelContent
        sessionId={sessionId ?? ''}
        projectPath={projectScope}
        projectLabel={projectLabel}
        provider={provider}
        model={model}
        account={account}
      />
      {(!agentMode || mediaRefusal) && (
        <ComposerTray scope={identityScope}>
          {mediaRefusal && (
            <p className="composer-skill-status" role="status">
              {mediaRefusal}
            </p>
          )}
          {!agentMode && offSkills.length > 0 && (
            <p className="composer-skill-status" role="status">
              {t('{{name}} skill is off, so it is sent as plain text. Turn it on in Settings → Skills.', {
                name: offSkills.join(', '),
              })}
            </p>
          )}
        </ComposerTray>
      )}
    </>
  );
});

export { WorkflowSelect, OrchestrationModeSelect } from './model-controls';
