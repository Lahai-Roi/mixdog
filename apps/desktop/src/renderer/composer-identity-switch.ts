import { type Dispatch, type SetStateAction, useCallback, useEffect, useLayoutEffect } from 'react';
import type React from 'react';
import type { ComposerAttachment } from './composer-support';
import {
  composerAttachmentsCarryOver,
  composerDraftAfterScopeChange,
  composerScopeOpensFreshDraft,
  discardReplacedPayloads,
  dropComposerDraft,
  openDraftScope,
  persistComposerDrafts,
  stashComposerAttachments,
  stashComposerDraft,
  stashedComposerDraft,
  subscribeLateDrafts,
  takeDraftPromotion,
  takeStashedComposerAttachments,
} from './composer-draft';
import { draftTextOf, draftToPark, type PromptHistoryNavigation, resumeWalkedDraft } from './use-composer-history';
import type { ComposerImeNewline } from './use-composer-ime';
import { useUnsentInput } from './use-unsent-input';

export function liveDraftText(
  textarea: { current: HTMLTextAreaElement | null },
  draftRef: { current: string }
): string {
  const element = textarea.current;
  return document.activeElement === element && element ? element.value : draftRef.current;
}

/** Parks a composer's text. An empty field parks nothing and removes nothing: another composer may hold text of the same
 *  conversation, and emptying a field drops what it had parked (`dropComposerDraft`). */
export function parkComposerDraft(scope: string, text: string): void {
  if (text.trim()) stashComposerDraft(scope, text);
}

/** Identity-scope transition: park the text of the pane being left, then open
 *  the incoming one with what it parked, or, when the draft left became this
 *  session, with the text it holds. Every transient surface (palettes,
 *  selector, notice, drag) resets with it. Returns whether the draft left
 *  became the incoming session. */
export function switchComposerIdentity({
  identityScope,
  previousScope,
  textarea,
  draftRef,
  composingRef,
  suppressImeLineBreakRef,
  imeNewlineRef,
  historyNavigation,
  attachmentsRef,
  resetAttachments,
  replaceAttachments,
  palettes,
  selector,
  setDraft,
  clearNotice,
  setComposerFocused,
  setDraggingFiles,
}: {
  identityScope: string;
  previousScope: string;
  textarea: { current: HTMLTextAreaElement | null };
  draftRef: { current: string };
  composingRef: { current: boolean };
  suppressImeLineBreakRef: { current: boolean };
  imeNewlineRef: { current: ComposerImeNewline };
  historyNavigation: { current: PromptHistoryNavigation };
  attachmentsRef: { current: ComposerAttachment[] };
  resetAttachments(): void;
  replaceAttachments(attachments: ComposerAttachment[]): void;
  palettes: { reset(): void; invalidateSearch(): void };
  selector: { reset(): void };
  setDraft: Dispatch<SetStateAction<string>>;
  clearNotice(): void;
  setComposerFocused(focused: boolean): void;
  setDraggingFiles(dragging: boolean): void;
}): boolean {
  // Park the draft of the tab being left, so returning to that tab hands it
  // back instead of opening empty. A draft that became this session is never
  // shown again: nothing is parked under it.
  const promotingDraft = takeDraftPromotion(previousScope, identityScope);
  const typingElement = textarea.current;
  const typingLive = document.activeElement === typingElement;
  const resumed =
    promotingDraft && resumeWalkedDraft({ navigation: historyNavigation, draftRef, setDraft, replaceAttachments });
  const left = draftToPark(historyNavigation, liveDraftText(textarea, draftRef), attachmentsRef.current);
  if (promotingDraft) {
    dropComposerDraft(previousScope);
  } else {
    parkComposerDraft(previousScope, left.text);
  }
  // A fresh New Task pane is the exception: it ALWAYS opens clean.
  const freshDraft = composerScopeOpensFreshDraft(identityScope);
  if (freshDraft) openDraftScope(identityScope);
  let parkedAttachments = takeStashedComposerAttachments(identityScope);
  // What the session has parked here is an older copy of the draft on screen.
  if (promotingDraft) {
    discardReplacedPayloads(parkedAttachments, left.attachments);
    parkedAttachments = [];
  }
  if (composerAttachmentsCarryOver({ freshDraft, promotingDraft, parkedCount: parkedAttachments.length })) {
    stashComposerAttachments(identityScope, []);
  } else {
    if (left.attachments.length) stashComposerAttachments(previousScope, left.attachments);
    resetAttachments();
    replaceAttachments(parkedAttachments);
  }
  // The field of a draft that became its session goes on as it is, an open composition included.
  if (!promotingDraft) {
    composingRef.current = false;
    suppressImeLineBreakRef.current = false;
    imeNewlineRef.current = { pending: null, done: false };
  }
  palettes.invalidateSearch();
  setDraft((current) => {
    const next = composerDraftAfterScopeChange({
      currentDraft: current,
      liveDomDraft: typingElement?.value ?? current,
      typingLive: typingLive && !resumed,
      stashedDraft: stashedComposerDraft(identityScope),
      sameConversation: promotingDraft,
    });
    draftRef.current = next;
    return next;
  });
  clearNotice();
  // The same field can stay focused across the switch (a draft's first send), and no new focus event follows.
  setComposerFocused(typingLive);
  palettes.reset();
  setDraggingFiles(false);
  selector.reset();
  return promotingDraft;
}

/** An empty composer shows the draft of its own conversation that reached storage after it opened. */
export function useLateDraft(
  identityScope: string,
  textarea: React.RefObject<HTMLTextAreaElement | null>,
  draftRef: React.RefObject<string>,
  setDraft: (draft: string) => void
) {
  useLayoutEffect(
    () =>
      subscribeLateDrafts((scope, text) => {
        if (scope !== identityScope || liveDraftText(textarea, draftRef)) return;
        draftRef.current = text;
        setDraft(text);
      }),
    [identityScope, textarea, draftRef, setDraft]
  );
}

// The document listener can survive many composer renders. Keep its
// lexical environment separate from submit and the rest of the pane.
export function usePersistDraftOnHide(
  identityScope: string,
  textarea: React.RefObject<HTMLTextAreaElement | null>,
  draftRef: React.RefObject<string>,
  historyNavigation: React.RefObject<PromptHistoryNavigation>
) {
  const store = useCallback(() => {
    parkComposerDraft(identityScope, draftTextOf(historyNavigation.current, liveDraftText(textarea, draftRef)));
    return persistComposerDrafts();
  }, [identityScope, textarea, draftRef, historyNavigation]);
  useUnsentInput(() => !store());
  useEffect(() => {
    const save = (event: Event): void => {
      if (event.type === 'visibilitychange' && document.visibilityState !== 'hidden') return;
      store();
    };
    document.addEventListener('visibilitychange', save);
    window.addEventListener('pagehide', save);
    return () => {
      document.removeEventListener('visibilitychange', save);
      window.removeEventListener('pagehide', save);
    };
  }, [store]);
}
