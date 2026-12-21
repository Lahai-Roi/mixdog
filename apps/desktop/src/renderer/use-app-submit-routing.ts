import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type {
  DesktopPromptContent,
  DesktopSessionSummary,
  DesktopSubmitOptions,
  SessionSnapshot,
} from '../shared/contract';
import { normalizeSessionTitle, promptTitle } from '../shared/session-title.mjs';
import {
  cleanSessionPreview,
  isSessionPreviewNoise,
  sessionMessageText,
} from '../shared/core-src/runtime/agent/orchestrator/runtime-core/session-text.mjs';
import type { PendingSessionRename } from './app-session-catalog';
import { STORE_REFRESH_MIN_GAP_MS } from './remote-roster-feed';
import { displaySessionTitle } from './session-display-title';
import type { NavigationSelection } from './navigation';
import type { PaneLeaf } from './pane-layout';
import { asRecord, navigationKey } from './text-format';
import { noteDraftPromotion } from './composer-draft';
import { retainDraftTitles, takeDraftTitle } from './draft-title-store';
import { submittedDraftRoute } from './draft-pane-prefs-store';
import type { ResolvedDraftPrefs } from './use-draft-pane-preferences';
import { sendDraftWithWorktreeIntent } from './worktree-branch-model';

const MAX_CACHED_SUBMIT_ENTRIES = 32;

/** Covers the catalog refresh debounce, min-gap throttle and the post-commit refresh round-trip. */
export const COMMITTED_FALLBACK_MASK_MS = STORE_REFRESH_MIN_GAP_MS * 5;

const DEFAULT_FALLBACK_TITLE = 'Untitled session';
const CORE_TITLE_MAX = 32;
const ATTACHMENT_TAGS = 'file|attachment|document|image|video|pdf';
// The core's `\b` is Unicode-aware: a tag name followed by any letter is not the tag.
const TAG_END = '(?![\\p{L}\\p{N}_])';
const ATTACHMENT_BLOCK = new RegExp(`<(${ATTACHMENT_TAGS})${TAG_END}[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'giu');
const ATTACHMENT_SELF_CLOSING = new RegExp(`<(?:${ATTACHMENT_TAGS})${TAG_END}[^>]*\\/>`, 'giu');
const ATTACHMENT_UNTERMINATED = new RegExp(`<(?:${ATTACHMENT_TAGS})${TAG_END}[^>]*>[\\s\\S]*$`, 'iu');
const MEDIA_MARKER = /\[(?:Image|Video|File)(?:\s*#?\d+)?(?::[^\]\r\n]*)?\]/gi;
const REFERENCE_FILES = /^\s*reference files:/i;
const UNUSABLE_TITLE = /^(?:untitled(?:\s+session)?|\[(?:image|video|file)\])$/i;
const THINK_BLOCK = /<think>[\s\S]*?<\/think>\s*/gi;
const TITLE_EDGES = /^["'`#*\s]+|["'`\s.]+$/g;
const MEANINGFUL = /[\p{L}\p{N}]/u;
const graphemeSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function graphemes(text: string): string[] {
  return graphemeSegmenter ? Array.from(graphemeSegmenter.segment(text), (part) => part.segment) : Array.from(text);
}

/** Mirror of the core's `prefix_within`: whole graphemes within `limit` UTF-16 units. */
function prefixWithin(text: string, limit: number): string {
  let head = '';
  for (const piece of graphemes(text)) {
    if (head.length + piece.length > limit) break;
    head += piece;
  }
  return head;
}

/** Mirror of the core's `compact_with(value, 32)`. */
function coreCompactTitle(value: string): string {
  const line =
    value
      .replace(THINK_BLOCK, '')
      .split('\n')
      .map((entry) => entry.replace(/\r$/, '').trim().replace(TITLE_EDGES, ''))
      .find((entry) => entry) || '';
  const text = cleanSessionPreview(line, Math.max(CORE_TITLE_MAX * 4, 128));
  if (!MEANINGFUL.test(text)) return '';
  if (text.length <= CORE_TITLE_MAX) return text;
  const clipped = prefixWithin(text, CORE_TITLE_MAX - 1);
  const boundary = clipped.lastIndexOf(' ');
  const head = boundary >= Math.floor(CORE_TITLE_MAX * 0.6) ? clipped.slice(0, boundary) : clipped;
  return `${head.trimEnd()}…`;
}

/** Mirror of the core's `fallback_title_from_text`. */
function coreFallbackTitle(raw: string): string {
  if (!raw || REFERENCE_FILES.test(raw)) return '';
  const prose = raw
    .replace(ATTACHMENT_BLOCK, ' ')
    .replace(ATTACHMENT_SELF_CLOSING, ' ')
    .replace(ATTACHMENT_UNTERMINATED, ' ')
    .replace(MEDIA_MARKER, ' ');
  if (isSessionPreviewNoise(prose)) return '';
  const title = coreCompactTitle(cleanSessionPreview(prose, 4_000));
  return title.trim() && !UNUSABLE_TITLE.test(title.trim()) ? title : '';
}

/** Every title the core or this renderer may give the session from its first prompt, also as the catalog shows it. */
export function fallbackTitlesFor(content: DesktopPromptContent, displayText = ''): string[] {
  const core = [coreFallbackTitle(sessionMessageText(content)), coreFallbackTitle(displayText)].filter(Boolean);
  const titles = [
    promptTitle(content, displayText),
    ...core.flatMap((title) => [title, normalizeSessionTitle(title, '')]),
    DEFAULT_FALLBACK_TITLE,
  ];
  return [...new Set(titles.filter(Boolean))];
}

/** The expiry timer of a committed draft title; tests replace it. */
export const committedMaskTimer = {
  set: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
  clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Drops insertion-oldest entries beyond the cap; `keep` is never evicted. */
function evictOldest(map: Map<string, unknown>, keep?: string): void {
  while (map.size > MAX_CACHED_SUBMIT_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined || oldest === keep) break;
    map.delete(oldest);
  }
}

type SubmitFn = (content: DesktopPromptContent, options?: DesktopSubmitOptions) => Promise<unknown>;

/** The stable submit function for `key`, created once so memoised pane trees
 *  do not re-render from a fresh closure on every App commit. */
function cachedSubmit(cache: Map<string, SubmitFn>, key: string, make: SubmitFn): SubmitFn {
  let fn = cache.get(key);
  if (!fn) {
    fn = make;
    cache.set(key, fn);
    evictOldest(cache);
  }
  return fn;
}

/** Saves a draft's user title as the created session's name (`thread/name/set`),
 *  which the core keeps over its own titles from then on. While the save is in
 *  flight `pendingRenames` masks fallback pushes; once committed it stays active
 *  only against stale fallback rows until the catalog echoes the saved title
 *  (or a newer rename from another device). On failure it clears and refreshes. */
function lockCreatedSessionTitle(
  host: NonNullable<Window['mixdogDesktop']>,
  sessionId: string,
  title: string,
  fallbackTitles: readonly string[],
  pendingRenames?: MutableRefObject<Map<string, PendingSessionRename>>,
  refreshSessions?: () => Promise<unknown>
): void {
  const pending: PendingSessionRename = { title, fallbackTitle: fallbackTitles[0], fallbackTitles };
  pendingRenames?.current.set(sessionId, pending);
  void Promise.resolve()
    .then(async () => {
      try {
        await host.renameSession(sessionId, title);
      } catch {
        if (pendingRenames?.current.get(sessionId) === pending) {
          pendingRenames.current.delete(sessionId);
          try {
            await refreshSessions?.();
          } catch {
            // Best-effort reprojection back to the core's actual title.
          }
        }
        return;
      }
      if (!pendingRenames || pendingRenames.current.get(sessionId) === pending) {
        pending.committed = true;
        pending.committedUntil = Date.now() + COMMITTED_FALLBACK_MASK_MS;
        const expiry = committedMaskTimer.set(() => {
          if (pendingRenames?.current.get(sessionId) !== pending) return;
          pendingRenames.current.delete(sessionId);
          void refreshSessions?.().catch(() => undefined);
        }, COMMITTED_FALLBACK_MASK_MS);
        pending.cancelExpiry = () => committedMaskTimer.clear(expiry);
        try {
          await refreshSessions?.();
        } catch {
          // The persisted optimistic title remains authoritative if reconciliation is unavailable.
        }
      }
    })
    .catch(() => undefined);
}

export function useAppSubmitRouting({
  selectionRef,
  focusedLeafIdRef,
  paneLeavesRef,
  navigationEpoch,
  resolvedDraftPrefsFor,
  effectiveDraftProjectPath,
  clearNewTaskPreferences,
  setNewTaskDeferred,
  stageCreatedSession,
  pendingRenames,
  refreshSessions,
  activateSelection,
  promoteSelectionInLeaf,
  registerWorkspaceSelection,
  seedCreatedSessionLane,
}: {
  selectionRef: MutableRefObject<NavigationSelection>;
  focusedLeafIdRef: MutableRefObject<string>;
  paneLeavesRef: MutableRefObject<PaneLeaf[]>;
  navigationEpoch: MutableRefObject<number>;
  resolvedDraftPrefsFor(draftKey: string): ResolvedDraftPrefs;
  effectiveDraftProjectPath(candidate: unknown): string;
  clearNewTaskPreferences(target?: NavigationSelection): void;
  setNewTaskDeferred(value: boolean): void;
  stageCreatedSession(session: DesktopSessionSummary): void;
  pendingRenames?: MutableRefObject<Map<string, PendingSessionRename>>;
  refreshSessions?(): Promise<unknown>;
  activateSelection(selection: NavigationSelection, title: string, replaceKey?: string): void;
  promoteSelectionInLeaf(leafId: string, selection: NavigationSelection, replaceKey?: string): void;
  registerWorkspaceSelection(selection: NavigationSelection, title: string, replaceKey?: string): void;
  seedCreatedSessionLane(sessionId: string, snapshot: SessionSnapshot | null): void;
}) {
  type SubmitRoute = {
    selection: NavigationSelection;
  };
  const draftSubmissions = useRef(new Map<string, Promise<string>>());
  /** Claims the draft's creation slot before the first await, so a same-tick
   *  second submit already observes it. The claim settles with the created
   *  session id, or drops itself when the draft never reached one (retryable). */
  const claimDraftSubmission = (draftKey: string) => {
    let settle: (sessionId: string) => void = () => {};
    draftSubmissions.current.set(
      draftKey,
      new Promise<string>((resolve) => {
        settle = resolve;
      })
    );
    evictOldest(draftSubmissions.current, draftKey);
    return (sessionId: string) => {
      if (!sessionId) draftSubmissions.current.delete(draftKey);
      settle(sessionId);
    };
  };
  // Drafts whose session is minted; their mapping is retired once the draft tab leaves every pane.
  const endedDrafts = useRef(new Set<string>());
  useEffect(() => {
    const draftOpen = (draftKey: string) =>
      paneLeavesRef.current.some((leaf) => leaf.tabs.some((tab) => navigationKey(tab) === draftKey));
    for (const draftKey of endedDrafts.current) {
      if (draftOpen(draftKey)) continue;
      endedDrafts.current.delete(draftKey);
      draftSubmissions.current.delete(draftKey);
    }
    // A closed draft takes its title with it once no creation is still in flight for it.
    retainDraftTitles((draftKey) => draftOpen(draftKey) || draftSubmissions.current.has(draftKey));
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: refs and stable setters are read at call time; the listed callbacks are the only inputs that change the identity
  const submitFromRoute = useCallback(
    async (route: SubmitRoute, content: DesktopPromptContent, options?: DesktopSubmitOptions): Promise<unknown> => {
      const host = window.mixdogDesktop;
      if (!host) return false;
      const routeSelection = route.selection;
      const draftKey = routeSelection.kind === 'new' ? navigationKey(routeSelection) : '';
      const draftPrefsKey = routeSelection.kind === 'new' ? routeSelection.draftId || 'default' : '';
      const draftPrefs = draftPrefsKey ? resolvedDraftPrefsFor(draftPrefsKey) : null;
      const draftRoute = submittedDraftRoute(draftPrefs);
      // The pane holding the draft's tab now: a tab dragged to another pane
      // or split off while its prompt is in flight promotes where it went.
      const draftLeafId = () =>
        draftKey
          ? (paneLeavesRef.current.find((leaf) => leaf.tabs.some((tab) => navigationKey(tab) === draftKey))?.id ?? '')
          : '';
      const draftRouteStillExists = () => Boolean(draftLeafId());
      // Shown now, however the user got back to it.
      const draftStillSelected = () =>
        draftRouteStillExists() &&
        focusedLeafIdRef.current === draftLeafId() &&
        selectionRef.current.kind === 'new' &&
        navigationKey(selectionRef.current) === draftKey;
      let startedSessionId = '';
      let accepted: unknown;
      // The title the user gave the draft before sending: it names the session.
      let draftTitle = '';
      const submittedProjectPath =
        routeSelection.kind === 'new' ? effectiveDraftProjectPath(draftPrefs?.projectPath || '') : '';
      if (routeSelection.kind === 'new') {
        const pendingDraftSession = draftSubmissions.current.get(draftKey);
        const draftSessionId = pendingDraftSession ? await pendingDraftSession : '';
        // This draft already owns a session, promoted or still promoting: the
        // prompt joins that engine queue instead of minting a second session.
        if (draftSessionId) return await host.submitToSession(draftSessionId, content, options);
        const settleDraftSession = claimDraftSubmission(draftKey);
        // The draft's "Worktree" choice rides with its first prompt; it is
        // given back when the task was not started, so a retry keeps it.
        try {
          const result = (await sendDraftWithWorktreeIntent(draftPrefsKey, (choice) =>
            host.submitNewTask(content, options, {
              ...(submittedProjectPath ? { projectPath: submittedProjectPath } : {}),
              ...(draftRoute ? { route: draftRoute } : {}),
              ...(draftPrefs?.workflow?.id ? { workflowId: draftPrefs.workflow.id } : {}),
              ...(draftPrefs?.orchestrationMode ? { orchestrationMode: draftPrefs.orchestrationMode } : {}),
              ...(choice ? { worktree: choice } : {}),
            })
          )) ?? { accepted: false, sessionId: '', snapshot: null };
          accepted = result.accepted;
          startedSessionId = result.accepted ? String(result.sessionId || '') : '';
          if (result.accepted && !startedSessionId) {
            throw new Error('New task submission was accepted without a session id.');
          }
          if (startedSessionId) {
            const resultSessionId = String(asRecord(result.snapshot)?.sessionId || '');
            if (resultSessionId !== startedSessionId) {
              throw new Error('New task session returned a mismatched session snapshot.');
            }
            seedCreatedSessionLane(startedSessionId, result.snapshot);
            // The composer of this draft hands its late chips to exactly this session.
            noteDraftPromotion(draftPrefsKey, startedSessionId);
            draftTitle = takeDraftTitle(draftKey);
            // A user title locks the session's name: the core's auto-titling never replaces it.
            if (draftTitle) {
              lockCreatedSessionTitle(
                host,
                startedSessionId,
                draftTitle,
                fallbackTitlesFor(content, options?.displayText || ''),
                pendingRenames,
                refreshSessions
              );
            }
          }
          if (result.accepted && draftStillSelected()) {
            clearNewTaskPreferences(routeSelection);
            setNewTaskDeferred(false);
          }
        } finally {
          settleDraftSession(startedSessionId);
          if (!startedSessionId && !draftRouteStillExists()) takeDraftTitle(draftKey);
        }
      } else if (routeSelection.kind === 'session') {
        accepted = await host.submitToSession(routeSelection.id, content, options);
      } else {
        throw new Error('Prompt submission requires a New task draft or session.');
      }
      if (accepted === true) {
        if (routeSelection.kind === 'new' && draftRouteStillExists()) {
          if (startedSessionId) {
            const preview = promptTitle(content, options?.displayText || '') || 'New task';
            const title = draftTitle || preview;
            const sessionSelection = { kind: 'session', id: startedSessionId } as const;
            const submittedAt = Number(options?.submittedAt);
            const activityAt = Number.isFinite(submittedAt) && submittedAt > 0 ? submittedAt : Date.now();
            stageCreatedSession({
              id: startedSessionId,
              preview,
              title,
              updatedAt: activityAt,
              activityAt,
              messageCount: 1,
              cwd: submittedProjectPath,
              classification: submittedProjectPath ? 'project' : 'task',
              projectPath: submittedProjectPath || null,
              working: true,
            } satisfies DesktopSessionSummary);
            if (draftStillSelected()) {
              navigationEpoch.current += 1;
              activateSelection(sessionSelection, displaySessionTitle(title), draftKey);
              setNewTaskDeferred(false);
            } else {
              // The ACK belongs to the pane/draft that dispatched it. A focus
              // change while it was in flight may not redirect the promotion or
              // pull the user back from the pane they moved to.
              promoteSelectionInLeaf(draftLeafId(), sessionSelection, draftKey);
              registerWorkspaceSelection(sessionSelection, displaySessionTitle(title), draftKey);
            }
          }
        }
      }
      if (startedSessionId) {
        if (draftRouteStillExists()) endedDrafts.current.add(draftKey);
        else draftSubmissions.current.delete(draftKey);
      }
      return accepted;
    },
    [
      activateSelection,
      clearNewTaskPreferences,
      effectiveDraftProjectPath,
      promoteSelectionInLeaf,
      refreshSessions,
      registerWorkspaceSelection,
      resolvedDraftPrefsFor,
      stageCreatedSession,
    ]
  );
  const submitFromRouteRef = useRef(submitFromRoute);
  submitFromRouteRef.current = submitFromRoute;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selection ref is read at call time so submit keeps a stable identity
  const submit = useCallback(
    (content: DesktopPromptContent, options?: DesktopSubmitOptions): Promise<unknown> =>
      submitFromRouteRef.current({ selection: selectionRef.current }, content, options),
    []
  );
  const paneSessionSubmitCache = useRef(new Map<string, SubmitFn>());
  const paneSubmitFor = (sessionId: string) =>
    cachedSubmit(paneSessionSubmitCache.current, sessionId, async (content, options) => {
      const host = window.mixdogDesktop;
      if (!host) return false;
      return await host.submitToSession(sessionId, content, options);
    });
  const paneDraftSubmitCache = useRef(new Map<string, SubmitFn>());
  const paneDraftSubmitFor = (draftSelection: Extract<NavigationSelection, { kind: 'new' }>, leafId: string) => {
    const key = `${leafId}\u0000${navigationKey(draftSelection)}`;
    return cachedSubmit(paneDraftSubmitCache.current, key, (content, options) =>
      submitFromRouteRef.current({ selection: draftSelection }, content, options)
    );
  };

  return { paneDraftSubmitFor, paneSubmitFor, submit };
}
