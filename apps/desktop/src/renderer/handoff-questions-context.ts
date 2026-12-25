import { createContext, type MutableRefObject } from 'react';
import type { TerminalTaskStatus } from './agent-chat-place';
import { useRoomContacts } from './agent-room-parts';
import type { Approval } from './desktop-types';
import { t } from './i18n';
import type { QuestionDraft } from './question-card-logic';
import { useSessionNeedOfUser } from './session-attention-index';
import { useSessionTitle } from './session-glance-store';

export type HandoffQuestionEntry = Approval & { record?: string };

export const HandoffQuestionsContext = createContext<{
  chatSessionId: string;
  questions: readonly HandoffQuestionEntry[];
  agentMode: boolean;
  relay?: { id: string; draftsRef: MutableRefObject<QuestionDraft[]> } | null;
} | null>(null);

export const TaskWaitStateContext = createContext<{ ended?: TerminalTaskStatus; prompt: boolean }>({ prompt: true });

/** The session a line names: another bot's chat by that bot's face and name,
 *  any other session by its current title (`fallback` until the catalog
 *  holds it); and whether it waits for the user's approval now. */
export function useHandoffTarget(sessionId: string, agentId: string, fallback: string) {
  const { label } = useRoomContacts(Boolean(agentId));
  const title = useSessionTitle(sessionId, fallback || t('Session'));
  const need = useSessionNeedOfUser(sessionId);
  const member = agentId ? label(agentId) : null;
  return { member, name: member?.name ?? title, waiting: need !== '', asking: need === 'question' };
}
