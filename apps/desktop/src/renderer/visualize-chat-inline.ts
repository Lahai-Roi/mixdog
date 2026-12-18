import type { VisualizeInlineContent } from '../shared/visualize';
import { inlineContentIsPage } from '../shared/visualize-inline-page';
import { type VisualizeCardCall, visualizeCardNewest } from './visualize-card-model';
import { INLINE_FRAME_SANDBOX } from './visualize-inline';

/** Live inline previews one transcript keeps open: opening one more collapses its oldest. */
export const MAX_CHAT_INLINE_PREVIEWS = 2;

/** Script-free render under `default-src 'none'`: same origin only so the app can measure its height. */
export const CHAT_STATIC_FRAME_SANDBOX = INLINE_FRAME_SANDBOX;

/** A scripted page runs on an opaque origin: never with `allow-same-origin`. */
export const CHAT_SCRIPTED_FRAME_SANDBOX = 'allow-scripts';

export type ChatInlineMode = 'static' | 'scripted';

/** How a card's content previews in the chat: none for file targets (the side
 *  panel shows those), a scripted page only where the relay's /preview-frame
 *  runs it (`scriptedFrames`), else the static render. */
export function chatInlineMode(
  content: VisualizeInlineContent | undefined,
  scriptedFrames: boolean
): ChatInlineMode | null {
  if (!content) return null;
  return scriptedFrames && inlineContentIsPage(content) ? 'scripted' : 'static';
}

type ChatInlineCard = Pick<VisualizeCardCall, 'id' | 'tabId'>;

const NONE: readonly string[] = [];
/** Per transcript session: the expanded cards, oldest first, and their call ids. */
const expanded = new Map<string, { cards: readonly ChatInlineCard[]; ids: readonly string[] }>();
const listeners = new Set<() => void>();

const cardsOf = (sessionId: string): readonly ChatInlineCard[] => expanded.get(sessionId)?.cards ?? [];

function write(sessionId: string, cards: readonly ChatInlineCard[]): void {
  if (cards.length) expanded.set(sessionId, { cards, ids: cards.map((card) => card.id) });
  else expanded.delete(sessionId);
  for (const listener of [...listeners]) listener();
}

/** The cards still their tab's newest: a later open of the tab took over the others, mounted or not. */
const newestOf = (sessionId: string): readonly ChatInlineCard[] =>
  cardsOf(sessionId).filter((card) => visualizeCardNewest(sessionId, card));

export function chatInlineExpanded(sessionId: string): readonly string[] {
  return expanded.get(sessionId)?.ids ?? NONE;
}

export function expandChatInline(sessionId: string, card: ChatInlineCard): void {
  const kept = newestOf(sessionId).filter((open) => open.id !== card.id);
  write(sessionId, [...kept, { id: card.id, tabId: card.tabId }].slice(-MAX_CHAT_INLINE_PREVIEWS));
}

export function collapseChatInline(sessionId: string, callId: string): void {
  const cards = cardsOf(sessionId);
  if (cards.some((card) => card.id === callId)) write(sessionId, cards.filter((card) => card.id !== callId));
}

export function toggleChatInline(sessionId: string, card: ChatInlineCard): void {
  if (chatInlineExpanded(sessionId).includes(card.id)) collapseChatInline(sessionId, card.id);
  else expandChatInline(sessionId, card);
}

/** Drops the session's previews whose card is no longer its tab's newest. */
export function pruneChatInline(sessionId: string): void {
  const kept = newestOf(sessionId);
  if (kept.length !== cardsOf(sessionId).length) write(sessionId, kept);
}

/** A released session's open previews. */
export function releaseChatInlinePreviews(sessionId: string): void {
  if (expanded.has(sessionId)) write(sessionId, []);
}

export function subscribeChatInline(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Test seam. */
export function resetChatInlineMemory(): void {
  expanded.clear();
  for (const listener of [...listeners]) listener();
}
