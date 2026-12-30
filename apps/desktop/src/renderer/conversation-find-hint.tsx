import { createContext, useContext } from 'react';
import type { TranscriptItem } from './desktop-types';
import { t } from './i18n';

/** The query of the conversation's open find bar; '' while it is closed. */
export const ConversationFindQueryContext = createContext('');

/** Lower case that keeps every offset: a unit whose lower case is longer stays as it is. */
export function foldCase(text: string): string {
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) return lowered;
  let out = '';
  for (const unit of text) {
    const low = unit.toLowerCase();
    out += low.length === unit.length ? low : unit;
  }
  return out;
}

/** Tool rows are not searched: a folded round holds no match. */
export const toolItemsFindText = (_items: readonly TranscriptItem[]): string => '';

/** A folded part of a row holds a match of the open find bar: the row says so instead of opening. */
export function FoldedFindHint({
  folded,
  text,
  onOpen,
}: {
  folded: boolean;
  /** The folded text, read only while a query is open. */
  text: () => string;
  /** Opens the folded part in place; absent where the hint sits inside the row's own toggle. */
  onOpen?: () => void;
}) {
  const query = useContext(ConversationFindQueryContext);
  if (!folded || !query || !foldCase(text()).includes(foldCase(query))) return null;
  const label = t('Match in folded content');
  if (!onOpen) return <span className="conversation-find-fold-hint">{label}</span>;
  return (
    <button type="button" className="conversation-find-fold-hint" onClick={onOpen}>
      {label}
    </button>
  );
}
