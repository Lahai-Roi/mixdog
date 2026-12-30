import { useCallback, useRef, type RefObject } from 'react';
import type { DesktopPromptContent, DesktopSubmitOptions, ToolApprovalDecision } from '../shared/contract';
import { takeHandedOver, useHandedOver } from './conversation-handed-over';
import { useHandoffTarget } from './handoff-questions-context';
import type { ConversationView } from './desktop-snapshot-store';
import { t } from './i18n';
import {
  approvalQuestions,
  buildAnswers,
  questionAwareSubmit,
  type QuestionDraft,
  questionDraftAnswered,
  relayedAnswer,
} from './question-card-logic';
import { useUnsentInput } from './use-unsent-input';

const answerTooLong = (max: number) =>
  t('This answer is too long for the question (up to {{max}} characters). Your draft has been kept.', { max });

type ComposerSubmit<R> = (content: DesktopPromptContent, options?: DesktopSubmitOptions) => Promise<R>;

/** A question a handed-off session asks, answered from this chat's composer. */
export function useRelayedQuestion(
  snapshot: ConversationView,
  hasOwnApproval: boolean,
  routeSessionIdRef: RefObject<string>,
  own: {
    dismiss: (() => Promise<unknown>) | null;
    answer: ((reply: string) => Promise<unknown>) | null;
    picked: () => boolean;
  }
) {
  const relayPending = (snapshot.handoffQuestions ?? []).filter((question) => typeof question.record !== 'string');
  const relayQuestion = hasOwnApproval ? undefined : relayPending[0];
  const relayId = String(relayQuestion?.id ?? '');
  const relayDrafts = useRef<QuestionDraft[]>([]);
  useUnsentInput(() => relayDrafts.current.some(questionDraftAnswered));
  const relayDraftsId = useRef('');
  const chatSessionId = String(snapshot.sessionId || '');
  if (relayDraftsId.current !== relayId) {
    relayDraftsId.current = relayId;
    relayDrafts.current = takeHandedOver<QuestionDraft[]>(chatSessionId, `question:${relayId}`) ?? [];
  }
  useHandedOver(chatSessionId, `question:${relayId}`, () =>
    relayDrafts.current.some(questionDraftAnswered) ? relayDrafts.current : undefined
  );
  const relayHandoff = (relayQuestion?.handoff ?? {}) as { title?: unknown; agentId?: unknown };
  const relayName = useHandoffTarget(
    String(relayQuestion?.sessionId || ''),
    String(relayHandoff.agentId || ''),
    String(relayHandoff.title || '')
  ).name;
  let answerHint: string | undefined = own.dismiss ? t('Sending answers the question') : undefined;
  if (relayQuestion) answerHint = t('Sending answers the question from {{name}}', { name: relayName });
  const relay = relayQuestion ? { id: relayId, draftsRef: relayDrafts } : null;
  const live = useRef({ relayQuestion, own });
  live.current = { relayQuestion, own };
  /** `submit` as this chat's composer sends: its own question's answer, else
   *  the oldest relayed question's, else a message. */
  const wrapSubmit = useCallback(
    <R>(submit: ComposerSubmit<R>): ComposerSubmit<R | boolean> =>
      async (content, options) => {
        const { relayQuestion: asked, own: ownQuestion } = live.current;
        const { answer, dismiss, picked } = ownQuestion;
        if (answer && dismiss)
          return questionAwareSubmit(submit, answer, dismiss, picked, answerTooLong)(content, options);
        const questions = asked ? approvalQuestions(asked.args) : null;
        if (!asked || !questions) return submit(content, options);
        const id = String(asked.id ?? '');
        const reply = relayedAnswer(content, options, {
          tooLong: answerTooLong,
          notText: () =>
            t(
              'Only plain text can answer this question. Answer or close it first, then send this message. Your draft has been kept.'
            ),
        });
        const sessionId = routeSessionIdRef.current;
        if (!sessionId) return false;
        const picks = relayDraftsId.current === id ? relayDrafts.current : [];
        const decision: ToolApprovalDecision = { approved: true, answers: buildAnswers(questions, picks), reply };
        return (await window.mixdogDesktop.resolveToolApprovalForSession(sessionId, id, decision)) === true;
      },
    [routeSessionIdRef]
  );
  return { answerHint, relay, wrapSubmit };
}
