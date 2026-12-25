import type { DesktopPromptContent, DesktopSubmitOptions } from '../shared/contract';
import { attachmentTokens } from './message-attachment-summary';

/** Pure state rules of the ask_user question card. */
export type QuestionOption = { label: string; description: string };
export type Question = {
  question: string;
  header: string;
  options: QuestionOption[];
  multi_select?: boolean;
  recommended?: number;
};
/** One question's unsent answer: picked option indexes, or a typed text. */
export type QuestionDraft = { selected: number[]; text: string };
export type QuestionAnswer = { selected: string[]; text?: string } | null;
export type QuestionPrimary = 'skip' | 'next' | 'send' | 'close';

export const emptyDraft = (): QuestionDraft => ({ selected: [], text: '' });

export function questionDraftAnswered(draft: QuestionDraft | undefined): boolean {
  return Boolean(draft && (draft.selected.length > 0 || draft.text.trim()));
}

/** Picking an option clears the typed text; a single-select pick replaces. */
export function pickOption(draft: QuestionDraft, index: number, multi: boolean): QuestionDraft {
  if (!multi) return { selected: [index], text: '' };
  const selected = draft.selected.includes(index)
    ? draft.selected.filter((value) => value !== index)
    : [...draft.selected, index].sort((a, b) => a - b);
  return { selected, text: '' };
}

/** Typing clears the picked options. */
export function typeText(draft: QuestionDraft, text: string): QuestionDraft {
  return { selected: text.trim() ? [] : draft.selected, text };
}

/** Everything the card edits. Every mutation is a pure transition of the
 *  previous state, so rapid clicks or keys can never overwrite each other. */
export type QuestionState = { drafts: QuestionDraft[]; index: number; multi: boolean[] };
export type QuestionAction =
  | { type: 'pick'; option: number }
  | { type: 'text'; value: string }
  | { type: 'go'; index: number }
  | { type: 'step'; delta: number };

export function initQuestionState(questions: Question[]): QuestionState {
  return { drafts: questions.map(emptyDraft), index: 0, multi: questions.map((q) => q.multi_select === true) };
}

export function questionReducer(state: QuestionState, action: QuestionAction): QuestionState {
  const clamp = (index: number) => Math.min(state.drafts.length - 1, Math.max(0, index));
  if (action.type === 'go') return { ...state, index: clamp(action.index) };
  if (action.type === 'step') return { ...state, index: clamp(state.index + action.delta) };
  const edit = (next: QuestionDraft) => ({
    ...state,
    drafts: state.drafts.map((draft, i) => (i === state.index ? next : draft)),
  });
  const draft = state.drafts[state.index];
  if (action.type === 'text') return edit(typeText(draft, action.value));
  return edit(pickOption(draft, action.option, state.multi[state.index]));
}

/** The one adaptive button: nothing answered skips (and closes when it is the
 *  last question with nothing answered anywhere), an answer moves on or sends. */
export function primaryAction(drafts: QuestionDraft[], index: number): QuestionPrimary {
  const last = index >= drafts.length - 1;
  if (questionDraftAnswered(drafts[index])) return last ? 'send' : 'next';
  if (!last) return 'skip';
  return drafts.some(questionDraftAnswered) ? 'send' : 'close';
}

export function buildAnswers(questions: Question[], drafts: QuestionDraft[]): QuestionAnswer[] {
  return questions.map((question, index) => {
    const draft = drafts[index];
    if (!questionDraftAnswered(draft)) return null;
    const text = draft.text.trim();
    if (text) return { selected: [], text };
    return { selected: draft.selected.map((value) => question.options[value]?.label ?? '').filter(Boolean) };
  });
}

/** The runtime's cap on a chat reply to a question. */
const ASK_USER_REPLY_MAX_CHARS = 4000;

type Submit<R> = (content: DesktopPromptContent, options?: DesktopSubmitOptions) => Promise<R>;

/** The answer a queued follow-up stands for while a question waits, or null
 *  when it carries attachments or is a slash command. */
export function queuedPlainAnswer(entry: unknown): string | null {
  const record = (entry ?? {}) as Record<string, unknown>;
  const filled = (value: unknown) =>
    Array.isArray(value) ? value.some(Boolean) : Boolean(value && Object.values(value as object).some(Boolean));
  if (filled(record.images) || filled(record.pastedImages) || filled(record.pastedTexts)) return null;
  const text = String(record.text ?? '').trim();
  return text && text.length <= ASK_USER_REPLY_MAX_CHARS && !text.startsWith('/') ? text : null;
}

/** "Steer now" on a queued follow-up while a question waits: the follow-up
 *  leaves the queue and answers the question instead of interrupting the turn
 *  (an interrupt would close the question unanswered). `answered` is false when
 *  the answer was refused; the caller then returns `text` to the composer. */
export async function steerQueuedAsAnswer(
  restore: () => Promise<string | undefined>,
  answerQuestion: (reply: string) => Promise<unknown>
): Promise<{ text: string; answered: boolean }> {
  const text = (await restore())?.trim() ?? '';
  if (!text) return { text: '', answered: false };
  try {
    return { text, answered: (await answerQuestion(text)) === true };
  } catch {
    return { text, answered: false };
  }
}

/** The words of a message (its attachments' tokens stay in their place), and the message of its attachments alone; none
 *  when it carries none. */
function wordsAndAttachments(
  content: DesktopPromptContent,
  options?: DesktopSubmitOptions
): { words: string; attachments: { content: DesktopPromptContent; options?: DesktopSubmitOptions } | null } {
  const pasted = Object.values(options?.pastedImages ?? {});
  const parts = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
  const metadata = new Set(pasted.map((image) => image.metadataText).filter(Boolean));
  const words = parts
    .flatMap((part) => (part.type === 'text' && !metadata.has(part.text) ? [part.text] : []))
    .join('\n')
    .trim();
  const attached =
    pasted.length > 0 ||
    Object.keys(options?.pastedTexts ?? {}).length > 0 ||
    parts.some((part) => part.type !== 'text');
  if (!attached) return { words, attachments: null };
  const tokens = attachmentTokens(words).join('\n');
  const { displayText: _words, ...rest } = options ?? {};
  return {
    words,
    attachments: {
      content:
        typeof content === 'string'
          ? tokens
          : [
              ...(tokens ? [{ type: 'text' as const, text: tokens }] : []),
              ...parts.filter((part) => part.type !== 'text' || metadata.has(part.text)),
            ],
      options: tokens ? { ...rest, displayText: tokens } : rest,
    },
  };
}

/** A message sent while a question waits is its answer, together with the card's picks, and is not sent again as a
 *  prompt. What an answer cannot hold follows it as a message: the attachments, or a text over the cap (whole). With
 *  nothing picked, such a text is no answer: it is refused (thrown: the composer keeps the draft and shows why), and
 *  attachments alone close the question. An answer that was refused sends nothing. */
export function questionAwareSubmit<R>(
  submit: Submit<R>,
  answerQuestion: (reply: string) => Promise<unknown>,
  dismissQuestion: () => Promise<unknown>,
  picked: () => boolean,
  tooLong: (max: number) => string
): Submit<R | boolean> {
  return async (content, options) => {
    const { words, attachments } = wordsAndAttachments(content, options);
    const reply = words.length <= ASK_USER_REPLY_MAX_CHARS ? words : '';
    if (!reply && !picked()) {
      if (words) throw new Error(tooLong(ASK_USER_REPLY_MAX_CHARS));
      await dismissQuestion();
      return submit(content, options);
    }
    if ((await answerQuestion(reply)) !== true) return false;
    if (!reply) return submit(content, options);
    return attachments ? submit(attachments.content, attachments.options) : true;
  };
}

/** The answer a message sent to a handed-off session's question stands for. That session gets an answer's text and
 *  nothing else, and a message would reach this chat's agent: anything more is refused (thrown: the composer keeps the
 *  draft and shows why). */
export function relayedAnswer(
  content: DesktopPromptContent,
  options: DesktopSubmitOptions | undefined,
  refusal: { tooLong: (max: number) => string; notText: () => string }
): string {
  const { words, attachments } = wordsAndAttachments(content, options);
  if (attachments || words.startsWith('/')) throw new Error(refusal.notText());
  if (words.length > ASK_USER_REPLY_MAX_CHARS) throw new Error(refusal.tooLong(ASK_USER_REPLY_MAX_CHARS));
  return words;
}

/** The questions of a `kind: 'question'` approval, or null when malformed. */
export function approvalQuestions(args: unknown): Question[] | null {
  const raw = (args as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw.slice(0, 4).map((entry) => {
    const item = (entry ?? {}) as Partial<Question>;
    return {
      question: String(item.question ?? ''),
      header: String(item.header ?? '').trim(),
      options: (Array.isArray(item.options) ? item.options : []).map((option) => ({
        label: String(option?.label ?? ''),
        description: String(option?.description ?? ''),
      })),
      multi_select: item.multi_select === true,
      ...(typeof item.recommended === 'number' ? { recommended: item.recommended } : {}),
    };
  });
}
