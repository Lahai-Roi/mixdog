import { ArrowUp, Mic, X } from 'lucide-react';
import React, { type CSSProperties, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n';
import { MxIcon } from './MxIcon';
import { ProgressSpinner } from './ProgressSpinner';
import { TOUCH_LONG_PRESS_MS, TOUCH_SLOP_PX } from './remote-touch-gestures';
import { isContextMenuKey, ScmContextMenu, type ScmContextMenuState } from './ScmContextMenu';
import { announceStatus } from './status-announcer';
import { useSurfaceInteractive } from './surface-activity';
import { holdFieldFocusOnPress } from './surface-input-focus';
import type { DictationState } from './use-composer-dictation';

export function composerPlaceholder({
  hasConversation,
  fallback,
}: {
  hasConversation: boolean;
  fallback: string;
}): string {
  if (hasConversation) return '';
  return t(fallback);
}

// The mic disc alone carries the take: its glyph is the state, its frame never
// changes, so nothing in or above the composer moves while dictating.
export function DictationButton({
  state,
  error,
  disabled,
  onToggle,
  onTouchDown,
  onTouchCancel,
}: {
  state: DictationState;
  /** Why the last take failed; shown until the next one starts. */
  error: string;
  disabled: boolean;
  onToggle: () => void;
  /** A finger landed on the disc: `onToggle` follows if it proves a tap, `onTouchCancel` if the browser takes it over. */
  onTouchDown: () => void;
  onTouchCancel: () => void;
}) {
  const live = state === 'recording' || state === 'preparing';
  const failed = state === 'idle' && Boolean(error);
  let tooltip = failed ? error : t('Dictate');
  if (state === 'recording') tooltip = `${t('Stop and transcribe · Enter')} · ${t('Discard · Esc')}`;
  else if (state === 'preparing') tooltip = t('Starting microphone…');
  else if (state === 'transcribing') tooltip = t('Transcribing…');
  const failedName = t('{{label}} failed', { label: t('Voice transcription') });
  let label = t('Dictate with voice');
  if (live) label = t('Stop dictation');
  else if (state === 'transcribing') label = t('Transcribing…');
  else if (failed) label = `${failedName} · ${label}`;
  let announcement = '';
  if (state === 'preparing') announcement = t('Starting microphone…');
  else if (state === 'recording') announcement = t('Recording…');
  else if (state === 'transcribing') announcement = t('Transcribing…');
  const announced = useRef(announcement);
  useEffect(() => {
    if (announced.current === announcement) return;
    announced.current = announcement;
    if (announcement) announceStatus(announcement);
  }, [announcement]);
  let glyph = <Mic size={16} />;
  if (state === 'transcribing') glyph = <ProgressSpinner className="composer-mic-spinner" size={16} />;
  else if (state === 'recording') glyph = <MxIcon name="stop" size={16} />;
  let stateClass = state === 'idle' ? '' : ` is-${state}`;
  if (failed) stateClass = ' is-error';
  return (
    <button
      type="button"
      className={`composer-tool composer-mic${stateClass}`}
      disabled={disabled}
      aria-label={label}
      aria-description={failed ? error : undefined}
      aria-pressed={live}
      data-tooltip={tooltip}
      data-tooltip-side="top"
      onPointerDown={(event) => {
        if (event.pointerType === 'touch' && event.isPrimary) onTouchDown();
      }}
      onPointerCancel={onTouchCancel}
      onClick={onToggle}
    >
      {glyph}
    </button>
  );
}

/** Shown only while a take runs: ends it with nothing inserted, an upload still transcribing included, so a take is
 *  left by touch as Esc leaves it by keyboard. */
export function DictationDiscard({ onDiscard }: { onDiscard: () => void }) {
  return (
    <button
      type="button"
      className="composer-tool composer-dictation-discard"
      aria-label={t('Discard recording')}
      data-tooltip={t('Discard · Esc')}
      data-tooltip-side="top"
      onClick={onDiscard}
    >
      <X size={16} aria-hidden="true" />
    </button>
  );
}

function useSendWayPress(ways: { openMenu: (() => void) | null; sendLater: (() => void) | null }) {
  const press = useRef<{ id: number; touch: boolean; x: number; y: number; timer: number } | null>(null);
  const took = useRef(false);
  const latest = useRef(ways);
  latest.current = ways;
  const release = () => {
    if (press.current?.timer) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(
    () => () => {
      if (press.current?.timer) window.clearTimeout(press.current.timer);
    },
    []
  );
  const fire = () => {
    release();
    took.current = true;
    latest.current.openMenu?.();
  };
  const handlers = {
    onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => {
      took.current = false;
      release();
      if (!latest.current.openMenu || !event.isPrimary || event.button !== 0) return;
      const touch = event.pointerType === 'touch';
      press.current = { id: event.pointerId, touch, x: event.clientX, y: event.clientY, timer: 0 };
      if (!touch) press.current.timer = window.setTimeout(fire, TOUCH_LONG_PRESS_MS);
    },
    onPointerMove: (event: React.PointerEvent<HTMLButtonElement>) => {
      const held = press.current;
      if (held?.id === event.pointerId && Math.hypot(event.clientX - held.x, event.clientY - held.y) > TOUCH_SLOP_PX) {
        release();
      }
    },
    onPointerLeave: release,
    onPointerUp: release,
    onPointerCancel: release,
    onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) => {
      const openMenu = latest.current.openMenu;
      if (!openMenu) return;
      event.preventDefault();
      if (press.current?.touch) fire();
      else openMenu();
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
      const { openMenu, sendLater } = latest.current;
      if (openMenu && isContextMenuKey(event)) {
        event.preventDefault();
        openMenu();
        return;
      }
      if (!sendLater || event.key !== 'Enter' || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) {
        return;
      }
      event.preventDefault();
      sendLater();
    },
  };
  const takeClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) return false;
    const taken = took.current;
    took.current = false;
    if (taken) event.preventDefault();
    return taken;
  };
  return { handlers, takeClick, shortcut: ways.sendLater ? 'Control+Enter' : undefined };
}

const DICTATION_BAR_GAINS = [0.42, 0.72, 1, 0.78, 0.5];

function DictationWave({ levelRef }: { levelRef: RefObject<number> }) {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let frame = window.requestAnimationFrame(function paint() {
      host.current?.style.setProperty('--mx-dictation-level', levelRef.current.toFixed(3));
      frame = window.requestAnimationFrame(paint);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [levelRef]);
  return (
    <span className="send-wave" ref={host} aria-hidden="true">
      {DICTATION_BAR_GAINS.map((gain, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed wave bars are positional and never reorder
        <span key={index} style={{ '--mx-dictation-gain': gain } as CSSProperties} />
      ))}
    </span>
  );
}

export const SendButton = React.memo(function SendButton({
  stopOnly,
  voiceSend,
  submitting,
  transitioning,
  hasConversation,
  dictationState,
  sendable,
  laterOffered = false,
  menuOffered = true,
  onSendLater,
  field,
  onStop,
  onStopDictationAndSend,
  levelRef,
}: {
  stopOnly: boolean;
  voiceSend: boolean;
  levelRef?: RefObject<number>;
  laterOffered?: boolean;
  menuOffered?: boolean;
  onSendLater?: () => void;
  field?: RefObject<HTMLTextAreaElement | null>;
  submitting: boolean;
  transitioning: boolean;
  hasConversation: boolean;
  dictationState: DictationState;
  sendable: boolean;
  onStop: () => void;
  onStopDictationAndSend: () => void;
}) {
  const later = laterOffered && onSendLater ? onSendLater : null;
  const offersMenu = Boolean(later) && menuOffered;
  const interactive = useSurfaceInteractive();
  const menuReachable = offersMenu && interactive;
  const reachable = useRef(menuReachable);
  useLayoutEffect(() => {
    reachable.current = menuReachable;
  });
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<ScmContextMenuState | null>(null);
  useEffect(() => {
    if (!menuReachable) setMenu(null);
  }, [menuReachable]);
  const choose = (way: () => void) => () => {
    if (reachable.current) way();
  };
  const openMenu = () => {
    const rect = button.current?.getBoundingClientRect();
    setMenu({
      label: t('Send message'),
      x: rect?.right ?? 0,
      y: (rect?.bottom ?? 0) + 4,
      alignEnd: true,
      flipY: (rect?.top ?? 0) - 4,
      items: [
        { id: 'insert-now', label: t('Insert now'), onSelect: choose(() => button.current?.click()) },
        { id: 'run-after', label: t('Run after this task'), onSelect: choose(() => onSendLater?.()) },
      ],
    });
  };
  const {
    handlers: wayPress,
    takeClick,
    shortcut,
  } = useSendWayPress({ openMenu: menuReachable ? openMenu : null, sendLater: later });
  let action: (() => void) | undefined;
  if (stopOnly) action = onStop;
  else if (voiceSend) action = onStopDictationAndSend;
  const disabled = !stopOnly && !voiceSend && (!sendable || transitioning || dictationState !== 'idle');
  let label = t('Send message');
  if (stopOnly) label = t('Stop generation');
  else if (voiceSend) label = t('Stop dictation and send');
  else if (submitting) label = hasConversation ? t('Sending message') : t('Starting session');
  else if (later) label = t('Insert now');
  const laterHint = offersMenu
    ? t('Hold or press Shift+F10 for both ways to send · Ctrl+Enter runs after this task')
    : undefined;
  let tooltip = t('Send · Enter');
  if (stopOnly) tooltip = t('Stop');
  else if (voiceSend) tooltip = t('Stop and send');
  else if (laterHint) tooltip = `${t('Insert now · Enter')} · ${laterHint}`;
  else if (later) tooltip = t('Insert now · Enter');
  let glyph = <ArrowUp size={16} />;
  if (stopOnly) glyph = <MxIcon name="stop" size={16} />;
  else if (voiceSend && levelRef) glyph = <DictationWave levelRef={levelRef} />;
  else if (submitting) glyph = <ProgressSpinner className="composer-mic-spinner" size={16} />;
  return (
    <>
      <button
        ref={button}
        type={stopOnly || voiceSend ? 'button' : 'submit'}
        className={`send-button${stopOnly ? ' stop' : ''}`}
        onClick={(event) => {
          if (takeClick(event)) return;
          action?.();
        }}
        onMouseDown={holdFieldFocusOnPress}
        disabled={disabled}
        aria-label={label}
        aria-description={laterHint}
        aria-keyshortcuts={shortcut}
        aria-haspopup={offersMenu ? 'menu' : undefined}
        aria-expanded={offersMenu ? menuReachable && menu !== null : undefined}
        data-tooltip={tooltip}
        data-tooltip-side="top"
        data-no-edge-swipe=""
        {...wayPress}
      >
        {glyph}
      </button>
      <ScmContextMenu
        state={menuReachable ? menu : null}
        onClose={() => setMenu(null)}
        anchorRef={button}
        returnFocusRef={field}
      />
    </>
  );
});
