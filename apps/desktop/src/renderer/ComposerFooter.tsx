import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from 'react';
import { ComposerRouteLabel, useComposerStyle, useRouteLabelParts, type RouteLabelParts } from './composer-route-label';
import { useStableCallback } from './use-stable-callback';
import type { ComposerProps } from './Composer';
import type { ComposerAddMenu as ComposerAddMenuComponent } from './ComposerAddMenu';
import type { RoomMemberLabel } from './agent-room-parts';
import { ModelSelector } from './model-controls';
import { persistAgentChatRoute } from './agent-chat-route';
import { showLocalizedErrorToast } from './notifications';
import { DictationButton, DictationDiscard, SendButton } from './composer-controls';
import { ReadoutLayoutContext } from './composer-usage-readout';
import { useConnectionLink } from './connection-link-store';
import { deferredModule, useDeferredModule, lazyComponent } from './deferred-module';
import { t } from './i18n';
import { showLoadFailureToast } from './load-failure';
import { MxIcon } from './MxIcon';

const composerAddMenuModule = deferredModule(() => import('./ComposerAddMenu'));
/** Asked for by the user, each time anew: a failed load is said. */
const loadForOpening = () =>
  void composerAddMenuModule.load().catch((error: unknown) => showLoadFailureToast(t('Add to message'), error));

function LazyComposerAddMenu(props: Omit<ComponentProps<typeof ComposerAddMenuComponent>, 'initialOpen'>) {
  const [requestedOpen, setRequestedOpen] = useState(false);
  // The button is replaced only as its menu opens, never under a pointer or a focus that asked for the module.
  const [loadedAtMount] = useState(() => composerAddMenuModule.peek() !== null);
  const handledOpenRequest = useRef(props.openRequest);
  useEffect(() => {
    if (props.openRequest === handledOpenRequest.current) return;
    handledOpenRequest.current = props.openRequest;
    if (props.disabled) return;
    setRequestedOpen(true);
    loadForOpening();
  }, [props.openRequest, props.disabled]);
  const mod = useDeferredModule(composerAddMenuModule, { retry: true, load: requestedOpen });
  if (mod && (loadedAtMount || requestedOpen)) {
    const Menu = mod.ComposerAddMenu;
    return <Menu {...props} initialOpen={requestedOpen && !props.disabled} />;
  }
  return (
    <button
      type="button"
      className="composer-tool"
      disabled={props.disabled}
      aria-label={t('Add to message')}
      data-tooltip={t('Add to message')}
      data-tooltip-side="top"
      aria-haspopup="menu"
      aria-expanded={false}
      onPointerEnter={() => void composerAddMenuModule.load().catch(() => undefined)}
      onFocus={() => void composerAddMenuModule.load().catch(() => undefined)}
      onClick={() => {
        setRequestedOpen(true);
        loadForOpening();
      }}
    >
      <MxIcon name="plus" size={16} />
    </button>
  );
}

const LazyComposerGoalDialog = lazyComponent(() =>
  import('./ComposerGoalDialog').then((module) => module.ComposerGoalDialog)
);
import type { useComposerDictation } from './use-composer-dictation';
import type { useComposerSkill } from './composer-skill';
import type { useComposerPalettes } from './use-composer-palettes';

type ModelProps = Pick<
  ComposerProps,
  | 'provider'
  | 'model'
  | 'effort'
  | 'turnEffort'
  | 'fast'
  | 'fastCapable'
  | 'effortAuto'
  | 'modelParameters'
  | 'contextPercent'
  | 'contextTokens'
  | 'sessionId'
  | 'invokeResult'
  | 'applySnapshot'
  | 'onOpenSettings'
  | 'onDraftModelSelection'
  | 'onRoutePreferenceApplied'
  | 'sessionChoices'
>;

export type ComposerModelControlProps = ModelProps & {
  modelAside: ComposerProps['modelAside'];
  agentMode?: boolean;
  transitioning: boolean;
  commandBusy: boolean;
  paneActive: boolean;
  /** The edge the model sheet lines up with: 'end' at the line's right end. */
  sheetAlign?: 'start' | 'end';
};

/** A server window whose models run with the server's own logins says so
 *  beside the model name: its sessions use none of this PC's accounts. */
export function ServerAccountBadge() {
  const link = useConnectionLink();
  if (link?.modelLogin !== 'server') return null;
  return <span className="composer-server-account">{t('Server account')}</span>;
}

/** In an agent chat every route change also lands on the agent itself
 *  (agent-chat-route.ts), so the chip and the agent's profile pane stay one
 *  setting: the route-applied callback a model picker of `sessionId` takes. */
export function useAgentChatRouteApplied(
  onRoutePreferenceApplied: ModelProps['onRoutePreferenceApplied'],
  sessionId: string | undefined,
  agentMode: boolean
): ModelProps['onRoutePreferenceApplied'] {
  const applyAgentRoute = useCallback<NonNullable<ModelProps['onRoutePreferenceApplied']>>(
    (selection, options) => {
      onRoutePreferenceApplied?.(selection, options);
      persistAgentChatRoute(String(sessionId || ''), selection).catch((reason) => showLocalizedErrorToast(reason));
    },
    [onRoutePreferenceApplied, sessionId]
  );
  return agentMode ? applyAgentRoute : onRoutePreferenceApplied;
}

/** The model picker and the context gauge beside it. */
export const ComposerModelControls = memo(function ComposerModelControls({
  modelAside,
  agentMode = false,
  transitioning,
  commandBusy,
  paneActive,
  onRoutePreferenceApplied,
  sheetAlign,
  routeLabel = null,
  ...modelProps
}: ComposerModelControlProps & {
  /** The conversation's workflow and delegation, shown left of the model
   *  (Display → Show workflow and delegation). */
  routeLabel?: RouteLabelParts | null;
}) {
  const routeApplied = useAgentChatRouteApplied(onRoutePreferenceApplied, modelProps.sessionId, agentMode);
  return (
    <span className="composer-model-line-controls">
      {routeLabel && (
        <>
          <ComposerRouteLabel parts={routeLabel} />
          <span className="composer-route-divider" aria-hidden="true" />
        </>
      )}
      <ServerAccountBadge />
      <ModelSelector
        {...modelProps}
        sheetAlign={sheetAlign}
        // Model writes are queued by the session API. A preceding write must
        // not disable the next selection while its acknowledgement travels.
        modelDisabled={transitioning}
        answersModelPickerRequests={paneActive}
        tuningDisabled={commandBusy || transitioning}
        onRoutePreferenceApplied={routeApplied}
      />
      {modelAside && <span className="composer-model-aside">{modelAside}</span>}
    </span>
  );
});

/** The slim line UNDER the composer. Under the card (`card`: the model
 *  controls and the route label sit in the card's row) it holds the session's
 *  project and branch (`sessionContext`) at the left and the usage readout at
 *  the right; the "simple" style shows neither, so its line holds only the
 *  pre-chat `pickers`. Beside a one-line bar it holds the readout at the left
 *  and the model picker and the context gauge at the right. */
export const ComposerModelLine = memo(function ComposerModelLine({
  usageReadout,
  pickers,
  sessionContext,
  room = false,
  card = false,
  ...controlProps
}: ComposerModelControlProps & {
  usageReadout?: ReactNode;
  /** Before the first message: the Project / Workflow / Delegation / Branch
   *  pickers, in the readout's place. */
  pickers?: ReactNode;
  /** A session's project name and branch chip, at the left of the line under the card. */
  sessionContext?: ReactNode;
  /** A group room: its members each use their own model, so the line shows
   *  neither the model picker nor the context gauge. */
  room?: boolean;
  card?: boolean;
}) {
  const style = useComposerStyle();
  const route = useRouteLabelParts(controlProps.sessionChoices);
  const simple = style === 'simple';
  const readout = pickers || simple ? null : usageReadout;
  const readoutLayoutKey = `${card ? style : 'line'}:${route ? 1 : 0}:${room ? 1 : 0}:${sessionContext ? 1 : 0}`;
  const fitted = <ReadoutLayoutContext.Provider value={readoutLayoutKey}>{readout}</ReadoutLayoutContext.Provider>;
  if (room) {
    return pickers || readout ? (
      <div className="composer-model-line">
        {pickers}
        {fitted}
      </div>
    ) : null;
  }
  if (card) {
    const context = pickers ?? (simple ? null : sessionContext);
    const gauge = simple ? null : controlProps.modelAside;
    if (simple && !context) return null;
    return (
      <div className="composer-model-line" data-card={style}>
        {context}
        {fitted}
        {gauge && <span className="composer-model-aside">{gauge}</span>}
      </div>
    );
  }
  return (
    <div className="composer-model-line">
      {pickers}
      {fitted}
      {/* At the line's right end the pill grows leftwards: its sheet shares its right edge. */}
      <ComposerModelControls {...controlProps} routeLabel={route} sheetAlign="end" />
    </div>
  );
});

/** The composer card's bottom row: attach/skill/goal menu, dictation and the
 *  send/stop disc. */
export function ComposerFooter({
  attachAccept,
  fileInput,
  onFilesChosen,
  textarea,
  paletteAnchor,
  recoveryScope,
  projectScope,
  goalDialogOpen,
  setGoalDialogOpen,
  addMenuRequest,
  roomMembers = null,
  onAskMember,
  goalDisabled,
  executeSlash,
  startGoal,
  transitioning,
  paneActive,
  hasConversation,
  submitting,
  skillSelection,
  mention,
  dictation,
  stopOnly,
  voiceSend,
  sendable,
  laterOffered = false,
  menuOffered = true,
  onSendLater,
  onStop,
  agentMode = false,
  sessionId,
  onOpenSettings,
  modelControls = null,
}: Pick<ModelProps, 'sessionId' | 'onOpenSettings'> & {
  /** A turn runs and the draft can go after it: the disc's menu (a long press, right-click or the menu key) offers
   *  both ways, and Ctrl+Enter sends this one message after the turn. */
  laterOffered?: boolean;
  /** The draft can be held (not a slash command): the disc offers its menu. */
  menuOffered?: boolean;
  onSendLater?(): void;
  /** The model picker and gauge the card's bottom row carries right after
   *  the + (a phone's coding composer); null leaves them on the line below. */
  modelControls?: ReactNode;
  /** Agent mode: no model or effort controls (the agent's profile sets them);
   *  the + menu keeps attachments and, in a room, "Call an agent". */
  agentMode?: boolean;
  attachAccept: string;
  fileInput: RefObject<HTMLInputElement | null>;
  onFilesChosen: (files: FileList) => void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  paletteAnchor: RefObject<HTMLFormElement | null>;
  recoveryScope: string;
  /** A new-task draft's selected Project: its skills are read for it. */
  projectScope: string;
  goalDialogOpen: boolean;
  setGoalDialogOpen: (open: boolean) => void;
  /** Bumped by /skills to open the add menu. */
  addMenuRequest: number;
  /** A group room's members: the add menu offers "Call an agent". */
  roomMembers?: RoomMemberLabel[] | null;
  onAskMember?: (agentId: string) => void;
  goalDisabled: boolean;
  executeSlash: (command: string) => Promise<boolean>;
  /** The goal dialog's Start: the `/goal` command, run once the session's lane has landed. */
  startGoal: (command: string) => Promise<boolean>;
  transitioning: boolean;
  paneActive: boolean;
  hasConversation: boolean;
  submitting: boolean;
  skillSelection: ReturnType<typeof useComposerSkill>;
  mention: ReturnType<typeof useComposerPalettes>['mention'];
  dictation: ReturnType<typeof useComposerDictation>;
  stopOnly: boolean;
  voiceSend: boolean;
  /** The draft or attachments hold something to send, or visualize pins or
   *  picks are queued. The footer takes this derived flag, never the draft,
   *  so typing does not re-render the controls it carries. */
  sendable: boolean;
  onStop: () => void;
}) {
  // The memoized controls below get fixed callback identities that run the
  // latest props, so a keystroke's re-render of this row skips them.
  const attach = useStableCallback(() => fileInput.current?.click());
  const pickSkill = useStableCallback((name: string) => {
    skillSelection.select(name);
    mention.setDismissed(mention.signature);
    queueMicrotask(() => textarea.current?.focus());
  });
  const askMember = useStableCallback((agentId: string) => onAskMember?.(agentId));
  const runSlash = useStableCallback((command: string) => executeSlash(command));
  const openSkillSettings = useStableCallback(() => onOpenSettings('skills'));
  const stop = useStableCallback(() => onStop());
  const stopDictationAndSend = useStableCallback(() => void dictation.stopDictationAndSend());
  const discardDictation = useStableCallback(() => dictation.cancelDictation());
  const sendLater = useStableCallback(() => onSendLater?.());
  const sendButton = (
    <SendButton
      stopOnly={stopOnly}
      voiceSend={voiceSend}
      laterOffered={laterOffered && Boolean(onSendLater)}
      menuOffered={menuOffered}
      onSendLater={sendLater}
      field={textarea}
      submitting={submitting}
      transitioning={transitioning}
      hasConversation={hasConversation}
      dictationState={dictation.dictationState}
      sendable={sendable}
      onStop={stop}
      onStopDictationAndSend={stopDictationAndSend}
      levelRef={dictation.dictationLevelRef}
    />
  );
  return (
    <div className="composer-footer">
      <input
        ref={fileInput}
        type="file"
        hidden
        multiple
        accept={attachAccept}
        onChange={(event) => {
          if (event.currentTarget.files) onFilesChosen(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />
      {goalDialogOpen && (
        <LazyComposerGoalDialog
          anchor={textarea}
          disabled={goalDisabled}
          onStart={startGoal}
          onClose={() => setGoalDialogOpen(false)}
          returnFocus={() => textarea.current?.focus()}
        />
      )}
      <LazyComposerAddMenu
        key={recoveryScope}
        anchor={paletteAnchor}
        sessionId={sessionId}
        projectPath={projectScope}
        disabled={transitioning || !paneActive}
        goalDisabled={goalDisabled}
        openRequest={addMenuRequest}
        roomMembers={roomMembers}
        onAskMember={onAskMember && askMember}
        onAttach={attach}
        onSkill={pickSkill}
        onGoal={runSlash}
        onMore={openSkillSettings}
        simple={agentMode}
      />
      {modelControls}
      {dictation.dictationAvailable && (dictation.dictationState !== 'idle' || dictation.recordingKept) && (
        <DictationDiscard onDiscard={discardDictation} />
      )}
      <span className="composer-primary-actions">
        {dictation.dictationAvailable && (
          <DictationButton
            state={dictation.dictationState}
            error={dictation.dictationError}
            disabled={transitioning || dictation.dictationState === 'transcribing'}
            onToggle={() => void dictation.toggleDictation()}
            onTouchDown={dictation.touchDictation}
            onTouchCancel={dictation.releaseTouch}
          />
        )}
        {sendButton}
      </span>
    </div>
  );
}
