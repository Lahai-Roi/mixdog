import { useCallback, useEffect, useRef, useState } from 'react';
import { type BtwCardState, createBtwController, showSideChat } from './btw-side-question';
import { useMobileBack } from './mobile-back';

const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"]';

/** One card per session surface. `blocked` = a composer palette owns Esc. */
export function useBtwCard(sessionId: string | undefined, active: boolean, blocked: boolean) {
  const [card, setCard] = useState<BtwCardState | null>(null);
  const controller = useRef<ReturnType<typeof createBtwController> | null>(null);
  controller.current ||= createBtwController((request) => window.mixdogDesktop.invokeCapability(request), setCard);
  const api = controller.current;
  // Leaving the session (or unmounting) cancels a pending ask and drops the card.
  useEffect(() => {
    const hide = sessionId ? showSideChat(sessionId, api) : undefined;
    return () => {
      hide?.();
      api.close();
    };
  }, [api, sessionId]);
  const open = card !== null;
  useMobileBack(open && active, api.close);
  useEffect(() => {
    if (!open || !active || blocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      // Kept-mounted surfaces (model picker, settings) stay in the DOM hidden.
      const overlays = document.querySelectorAll(OVERLAY_SELECTOR);
      if ([...overlays].some((node) => node.getClientRects().length > 0)) return;
      // Capture phase: the composer's own Esc would interrupt the running turn.
      event.preventDefault();
      event.stopPropagation();
      api.close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [api, open, active, blocked]);
  const ask = useCallback((id: string, question: string, quote?: string) => void api.ask(id, question, quote), [api]);
  const followUp = useCallback(
    (question: string) => {
      if (sessionId) void api.followUp(sessionId, question);
    },
    [api, sessionId]
  );
  const retry = useCallback(() => {
    if (sessionId) void api.retry(sessionId);
  }, [api, sessionId]);
  return { card, ask, followUp, retry, close: api.close, reply: api.reply, setReply: api.setReply };
}
