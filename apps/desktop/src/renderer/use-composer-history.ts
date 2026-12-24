// Prompt history for the composer: the persisted per-scope list merged with
// the engine-provided history, plus the Up/Down navigation cursor.
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { discardReplacedPayloads } from './composer-draft';
import {
  MAX_PERSISTED_PROMPT_HISTORY,
  readPromptHistory,
  writePromptHistory,
  type ComposerAttachment,
  type ComposerHistoryEntry,
} from './composer-support';
import { withoutIslandGitRequests } from './island-git-request-text';
import { asRecord } from './text-format';

/** The Up/Down walk: `index` -1 is the draft itself; while walking, `seed` and `seedAttachments` are the draft Down
 *  returns to. */
export type PromptHistoryNavigation = { index: number; seed: string; seedAttachments?: ComposerAttachment[] };

/** Ends the history walk. A seed the walk did not return to can no longer be: the draft is replaced, and the chips of
 *  the seed the composer (`live`) no longer carries are discarded. */
export function leavePromptHistory(
  navigation: RefObject<PromptHistoryNavigation>,
  live: readonly ComposerAttachment[]
): void {
  const { index, seedAttachments } = navigation.current;
  if (index >= 0 && seedAttachments) discardReplacedPayloads(seedAttachments, live);
  navigation.current = { index: -1, seed: '' };
}

/** Ends the history walk for a change that is no edit of the recalled prompt. A draft waiting behind it comes back in
 *  its place (true); with none waiting, the recalled prompt stays as the draft. */
export function resumeWalkedDraft({
  navigation,
  draftRef,
  setDraft,
  replaceAttachments,
}: {
  navigation: RefObject<PromptHistoryNavigation>;
  draftRef: RefObject<string>;
  setDraft: Dispatch<SetStateAction<string>>;
  replaceAttachments(attachments: ComposerAttachment[]): void;
}): boolean {
  const { index, seed, seedAttachments = [] } = navigation.current;
  navigation.current = { index: -1, seed: '' };
  if (index < 0 || (!seed.trim() && !seedAttachments.length)) return false;
  replaceAttachments([...seedAttachments]);
  draftRef.current = seed;
  setDraft(seed);
  return true;
}

/** The text that is the user's draft: while walking, the seed Down would return to, not the recalled prompt `text`. */
export function draftTextOf({ index, seed }: PromptHistoryNavigation, text: string): string {
  return index >= 0 ? seed : text;
}

/** Ends the history walk of a composer going away, and gives what it parks: the draft itself, with the chips of the
 *  seed and their stored copies while walking. */
export function draftToPark(
  navigation: RefObject<PromptHistoryNavigation>,
  text: string,
  live: readonly ComposerAttachment[]
): { text: string; attachments: readonly ComposerAttachment[] } {
  const walk = navigation.current;
  navigation.current = { index: -1, seed: '' };
  return { text: draftTextOf(walk, text), attachments: walk.index >= 0 ? (walk.seedAttachments ?? []) : live };
}

export function useComposerHistory({
  historyScope,
  promptHistoryList,
}: {
  historyScope: string;
  promptHistoryList?: unknown[];
}) {
  const [persistedHistory, setPersistedHistory] = useState(() => readPromptHistory(historyScope));
  const navigation = useRef<PromptHistoryNavigation>({ index: -1, seed: '' });
  // Prompt history keys on historyScope, which can move WITHOUT the pane
  // identity changing (staging a project on the same draft turns
  // new-task:local into new-task:<path>) — refresh it independently.
  useLayoutEffect(() => setPersistedHistory(readPromptHistory(historyScope)), [historyScope]);
  const entries = useMemo<ComposerHistoryEntry[]>(() => {
    const engineHistory: ComposerHistoryEntry[] = (Array.isArray(promptHistoryList) ? promptHistoryList : [])
      .map((entry) => ({
        text: withoutIslandGitRequests(
          typeof entry === 'string' ? entry : String(asRecord(entry)?.text || asRecord(entry)?.displayText || '')
        ),
      }))
      .filter((entry) => entry.text.trim());
    const seen = new Set<string>();
    return [...persistedHistory, ...engineHistory]
      .filter((entry) => {
        const key = entry.text.trim();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_PERSISTED_PROMPT_HISTORY);
  }, [persistedHistory, promptHistoryList]);
  const rememberPrompt = useCallback(
    (value: string, submittedAttachments: ComposerAttachment[] = []) => {
      const prompt = value.trim();
      if (!prompt) return;
      const retained = submittedAttachments
        .filter((attachment) => attachment.kind === 'text' && attachment.token && prompt.includes(attachment.token))
        // The in-memory content digest and the draft's stored copy (deleted once the send is acknowledged) never go
        // into stored history.
        .map(({ contentDigest: _digest, parked: _copy, ...attachment }) => attachment);
      const entry: ComposerHistoryEntry = {
        text: prompt,
        ...(retained.length ? { attachments: retained } : {}),
      };
      setPersistedHistory((current) => {
        const next = [entry, ...current.filter((item) => item.text !== prompt)].slice(0, MAX_PERSISTED_PROMPT_HISTORY);
        try {
          writePromptHistory(historyScope, next);
        } catch {
          // The engine-provided history remains available when browser storage is unavailable.
        }
        return next;
      });
    },
    [historyScope]
  );
  return { entries, navigation, rememberPrompt };
}
