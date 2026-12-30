import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { DesktopSessionDeleteOptions, DesktopSessionSummary, SessionSnapshot } from '../shared/contract';
import {
  SESSION_AT_WORK,
  SESSION_BOT_RESTORED,
  SESSION_NOT_ARCHIVED,
  SESSION_NOT_DELETED,
} from '../shared/session-delete-codes';
import { isAgentHomeSessionId } from '../shared/core-src/runtime/agent/orchestrator/session/agent-home.mjs';
import { sessionSummaryTitle } from '../shared/session-title.mjs';
import { t } from './i18n';
import { forgetHomeSessionAvatarImages } from './agent-avatar-image-cache';
import { releaseSessionSurfaceData } from './command-surface-cache';
import { forgetComposerScope } from './composer-draft';
import { errorMessage } from './editor-pane-session-errors';
import { deleteSessionImagePreviews } from './image-preview-store';
import type { NavigationSelection, WorkspaceTab } from './navigation';
import { forgetPartsOf } from './separate/out-parts';
import { sessionDisplayTitle } from './session-display-title';
import type { SessionTabsClosed } from './session-tab-cleanup';
import { navigationKey } from './text-format';
import { useStableEvent } from './use-stable-event';
import { logViewChange, viewLabel } from './view-change-log';

/** What the core holds of one field of a session while changes of it are in flight: what a refused one goes back to. */
interface SavedField<T> {
  value: T;
  open: number;
  last: number;
}
type SavedFields<T> = Map<string, SavedField<T>>;

/** Starts a change of a session's field that shows `current`: the value under the first open change is the saved one,
 *  a later change shows the one before it. */
function beginChange<T>(fields: SavedFields<T>, sessionId: string, current: T) {
  const field = fields.get(sessionId) ?? { value: current, open: 0, last: 0 };
  fields.set(sessionId, field);
  field.open += 1;
  field.last += 1;
  const turn = field.last;
  const end = () => {
    field.open -= 1;
    if (field.open === 0) fields.delete(sessionId);
  };
  return {
    latest: () => field.last === turn,
    accepted(value: T) {
      field.value = value;
      end();
    },
    refused(): T {
      end();
      return field.value;
    },
  };
}

const errorCode = (reason: unknown): unknown => (reason as { code?: unknown } | null)?.code;

export function useAppSessionActions({
  sessions,
  setSessions,
  tabs,
  setTabs,
  setError,
  refreshSessions,
  pendingRenames,
  pendingArchives,
  pendingDeletes,
  invalidateSessionListings,
  applySnapshot,
  activateSelection,
  onSessionDeleted,
  closeSessionTabs,
  openSession,
  navigationEpoch,
  setRequestedSessionId,
  subscribeSessionsRemoved,
  selectionRef,
  viewedSessionRef,
  unreadViewedSessionRef,
  setSelection,
  lastSessionStorageKey,
}: {
  sessions: DesktopSessionSummary[];
  setSessions: Dispatch<SetStateAction<DesktopSessionSummary[]>>;
  tabs: WorkspaceTab[];
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setError: Dispatch<SetStateAction<string>>;
  refreshSessions(): Promise<DesktopSessionSummary[]>;
  pendingRenames: MutableRefObject<Map<string, { title: string }>>;
  pendingArchives: MutableRefObject<Map<string, { archived: boolean }>>;
  pendingDeletes: MutableRefObject<Set<string>>;
  invalidateSessionListings(): void;
  applySnapshot(next: SessionSnapshot | null): void;
  activateSelection(selection: NavigationSelection, title: string, replaceKey?: string): void;
  onSessionDeleted(sessionId: string): void;
  /** Closes every tab of the session (tab list and panes); reports whether it
   *  was the focused active tab and the neighbour tab to show then. */
  closeSessionTabs(sessionId: string): SessionTabsClosed;
  openSession(sessionId: string): void | Promise<void>;
  navigationEpoch: MutableRefObject<number>;
  setRequestedSessionId: Dispatch<SetStateAction<string>>;
  /** Sessions the core announced deleted (`thread/deleted`): on another device, in another window, or by a sweep. */
  subscribeSessionsRemoved(listener: (sessionIds: string[]) => void): () => void;
  selectionRef: MutableRefObject<NavigationSelection>;
  viewedSessionRef: MutableRefObject<string>;
  unreadViewedSessionRef: MutableRefObject<string>;
  setSelection: Dispatch<SetStateAction<NavigationSelection>>;
  lastSessionStorageKey: string;
}) {
  const savedTitles = useRef<SavedFields<{ title: string; tabTitle: string | undefined }>>(new Map());
  const savedArchives = useRef<SavedFields<boolean | undefined>>(new Map());
  const savedFavorites = useRef<SavedFields<boolean | undefined>>(new Map());

  const renameSession = useCallback(
    async (sessionId: string, rawTitle: string) => {
      const title = rawTitle.trim();
      if (!title) return;
      const previousSession = sessions.find((session) => session.id === sessionId);
      if (!previousSession || sessionSummaryTitle(previousSession) === title) return;
      const tabKey = navigationKey({ kind: 'session', id: sessionId });
      const change = beginChange(savedTitles.current, sessionId, {
        title: previousSession.title,
        tabTitle: tabs.find((tab) => tab.key === tabKey)?.title,
      });
      const pending = { title };
      pendingRenames.current.set(sessionId, pending);
      setSessions((current) => current.map((session) => (session.id === sessionId ? { ...session, title } : session)));
      setTabs((current) => current.map((tab) => (tab.key === tabKey ? { ...tab, title } : tab)));
      setError('');
      try {
        await window.mixdogDesktop.renameSession(sessionId, title);
        change.accepted({ title, tabTitle: title });
      } catch (reason) {
        const saved = change.refused();
        if (pendingRenames.current.get(sessionId) !== pending) return;
        pendingRenames.current.delete(sessionId);
        invalidateSessionListings();
        setSessions((current) =>
          current.map((session) =>
            session.id === sessionId && session.title === title ? { ...session, title: saved.title } : session
          )
        );
        const { tabTitle } = saved;
        if (tabTitle !== undefined) {
          setTabs((current) =>
            current.map((tab) => (tab.key === tabKey && tab.title === title ? { ...tab, title: tabTitle } : tab))
          );
        }
        setError(errorMessage(reason));
        return;
      }
      if (pendingRenames.current.get(sessionId) === pending) {
        try {
          await refreshSessions();
        } catch {
          // The persisted optimistic title remains authoritative if reconciliation is unavailable.
        } finally {
          if (pendingRenames.current.get(sessionId) === pending) {
            pendingRenames.current.delete(sessionId);
          }
        }
      }
    },
    [invalidateSessionListings, pendingRenames, refreshSessions, sessions, setError, setSessions, setTabs, tabs]
  );

  /** The selection leaves a session that no longer exists, opening no tab:
   *  the panes keep showing what they show. */
  const leaveDeletedSelection = useCallback(() => {
    selectionRef.current = { kind: 'new' };
    viewedSessionRef.current = '';
    unreadViewedSessionRef.current = '';
    setSelection({ kind: 'new' });
    setRequestedSessionId('');
    try {
      window.localStorage.removeItem(lastSessionStorageKey);
    } catch {
      /* best-effort */
    }
  }, [
    lastSessionStorageKey,
    selectionRef,
    setRequestedSessionId,
    setSelection,
    unreadViewedSessionRef,
    viewedSessionRef,
  ]);

  /** Closes every tab of a deleted or archived session, exactly like closing
   *  it by hand: whether to move on is read from the focused pane as it is
   *  now, never from a selection captured when the request started. A
   *  `deleted` session is never left selected: behind a file tab the pane
   *  shows, in an unfocused pane, or with no conversation to move to.
   *  `elsewhere`: the core announced it deleted (`thread/deleted`), so moving on is no
   *  gesture of this window's and is logged (view-change-log.ts). */
  const closeTabsAndFollow = useCallback(
    (sessionId: string, deleted = false, elsewhere = false) => {
      const { shown, fallback } = closeSessionTabs(sessionId);
      if (shown) {
        if (elsewhere) {
          logViewChange(
            'session-deleted',
            viewLabel(fallback?.selection) || 'new',
            viewLabel({ kind: 'session', id: sessionId })
          );
        }
        navigationEpoch.current += 1;
        if (fallback?.selection.kind === 'session') {
          void openSession(fallback.selection.id);
        } else if (fallback?.selection.kind === 'new' || fallback?.selection.kind === 'project') {
          activateSelection(fallback.selection, fallback.title);
          setRequestedSessionId('');
        } else if (fallback) {
          // The pane already activated its neighbouring file/terminal/... tab.
          setRequestedSessionId('');
        } else {
          activateSelection({ kind: 'new' }, t('New task'));
          setRequestedSessionId('');
        }
      }
      const selected = selectionRef.current;
      if (deleted && selected.kind === 'session' && selected.id === sessionId) leaveDeletedSelection();
    },
    [
      activateSelection,
      closeSessionTabs,
      leaveDeletedSelection,
      navigationEpoch,
      openSession,
      selectionRef,
      setRequestedSessionId,
    ]
  );

  /** What a deleted session leaves in this window, wherever it was deleted:
   *  its surfaces, composer draft, image previews, cached changes, pending rename, separate windows and tabs. */
  const forgetDeletedSession = useCallback(
    (sessionId: string, elsewhere = false) => {
      onSessionDeleted(sessionId);
      forgetComposerScope(sessionId);
      deleteSessionImagePreviews(sessionId);
      forgetHomeSessionAvatarImages(sessionId);
      releaseSessionSurfaceData(sessionId);
      pendingRenames.current.delete(sessionId);
      forgetPartsOf(sessionId);
      closeTabsAndFollow(sessionId, true, elsewhere);
    },
    [closeTabsAndFollow, onSessionDeleted, pendingRenames]
  );

  const forgetRemovedSessions = useStableEvent((sessionIds: string[]) => {
    // An agent's home keeps its fixed id for good: 대화 초기화 empties it, yet its chat stays open.
    for (const sessionId of sessionIds) if (!isAgentHomeSessionId(sessionId)) forgetDeletedSession(sessionId, true);
  });
  useEffect(() => subscribeSessionsRemoved(forgetRemovedSessions), [subscribeSessionsRemoved, forgetRemovedSessions]);

  const archiveSession = useCallback(
    async (sessionId: string, archived: boolean) => {
      const previousSession = sessions.find((session) => session.id === sessionId);
      if (!previousSession || previousSession.archived === archived) return;
      const change = beginChange(savedArchives.current, sessionId, previousSession.archived);
      const pending = { archived };
      pendingArchives.current.set(sessionId, pending);
      invalidateSessionListings();
      setSessions((current) =>
        current.map((session) => (session.id === sessionId ? { ...session, archived } : session))
      );
      setError('');
      try {
        await window.mixdogDesktop.setSessionArchived?.(sessionId, archived);
        change.accepted(archived);
      } catch (reason) {
        const saved = change.refused();
        if (pendingArchives.current.get(sessionId) !== pending) return;
        pendingArchives.current.delete(sessionId);
        invalidateSessionListings();
        setSessions((current) =>
          current.map((session) =>
            session.id === sessionId && session.archived === archived ? { ...session, archived: saved } : session
          )
        );
        setError(errorMessage(reason));
        throw reason;
      }
      if (pendingArchives.current.get(sessionId) !== pending) return;
      pendingArchives.current.delete(sessionId);
      // An archived session leaves the tab strip; restoring reopens nothing.
      if (archived) closeTabsAndFollow(sessionId);
    },
    [closeTabsAndFollow, invalidateSessionListings, pendingArchives, sessions, setError, setSessions]
  );

  const favoriteSession = useCallback(
    async (sessionId: string, favorite: boolean) => {
      const previousSession = sessions.find((session) => session.id === sessionId);
      if (!previousSession || Boolean(previousSession.favorite) === favorite) return;
      const change = beginChange(savedFavorites.current, sessionId, previousSession.favorite);
      invalidateSessionListings();
      setSessions((current) =>
        current.map((session) => (session.id === sessionId ? { ...session, favorite } : session))
      );
      setError('');
      try {
        await window.mixdogDesktop.setSessionFavorite?.(sessionId, favorite);
        change.accepted(favorite);
      } catch (reason) {
        const saved = change.refused();
        if (!change.latest()) return;
        invalidateSessionListings();
        setSessions((current) =>
          current.map((session) =>
            session.id === sessionId && session.favorite === favorite ? { ...session, favorite: saved } : session
          )
        );
        setError(errorMessage(reason));
        throw reason;
      }
    },
    [invalidateSessionListings, sessions, setError, setSessions]
  );

  /** Changes the session's working folder ('' = no project: the task
   *  workspace); the sidebar follows once the host republishes the catalog. */
  const moveSessionToProject = useCallback(
    async (sessionId: string, projectPath: string) => {
      if (!sessions.some((session) => session.id === sessionId)) return;
      setError('');
      try {
        await window.mixdogDesktop.setSessionProject?.(sessionId, projectPath);
      } catch (reason) {
        setError(errorMessage(reason));
        throw reason;
      } finally {
        invalidateSessionListings();
      }
    },
    [invalidateSessionListings, sessions, setError]
  );

  /** Deletes the session and clears what this window holds of it; one that was not deleted keeps all of it, and rejects. */
  const removeSession = useStableEvent(async (sessionId: string, options?: DesktopSessionDeleteOptions) => {
    const previousSession = sessions.find((session) => session.id === sessionId);
    if (!previousSession || pendingDeletes.current.has(sessionId)) return;
    if (options?.ifArchived && !previousSession.archived) return;
    pendingDeletes.current.add(sessionId);
    let next: SessionSnapshot;
    try {
      next = await (options
        ? window.mixdogDesktop.deleteSession(sessionId, options)
        : window.mixdogDesktop.deleteSession(sessionId));
    } catch (reason) {
      pendingDeletes.current.delete(sessionId);
      // A catalog that arrived meanwhile left the row out.
      void refreshSessions().catch(() => {});
      throw reason;
    }
    invalidateSessionListings();
    applySnapshot(next);
    setSessions((current) => current.filter((session) => session.id !== sessionId));
    forgetDeletedSession(sessionId);
    try {
      await refreshSessions();
    } catch {
      // The successful deletion remains authoritative if reconciliation is unavailable.
    } finally {
      pendingDeletes.current.delete(sessionId);
    }
  });

  const nameOf = (sessionId: string): string => {
    const session = sessions.find((entry) => entry.id === sessionId);
    return session ? sessionDisplayTitle(session, t('Untitled session')) : sessionId;
  };

  const deleteSession = async (sessionId: string, options?: DesktopSessionDeleteOptions) => {
    const name = nameOf(sessionId);
    setError('');
    try {
      await removeSession(sessionId, options);
    } catch (reason) {
      const code = errorCode(reason);
      if (code === SESSION_BOT_RESTORED) setError(t('"{{name}}" was not deleted: the bot was restored.', { name }));
      else if (code === SESSION_NOT_DELETED) setError(t('"{{name}}" could not be deleted. Try again.', { name }));
      else setError(errorMessage(reason));
      throw reason;
    }
  };

  /** "Delete all archived": one after another, each only while it is archived and idle; what stayed is told once, at the end. */
  const deleteArchivedSessions = async (sessionIds: readonly string[]) => {
    const rows = sessionIds.map((id) => ({
      id,
      name: nameOf(id),
      bot: sessions.find((session) => session.id === id)?.agentDeleted === true,
    }));
    const failed: string[] = [];
    const restored: string[] = [];
    const working: string[] = [];
    setError('');
    for (const { id, name, bot } of rows) {
      try {
        await removeSession(id, { ifArchived: true });
      } catch (reason) {
        const code = errorCode(reason);
        if (code === SESSION_AT_WORK) working.push(name);
        else if (code === SESSION_BOT_RESTORED || (code === SESSION_NOT_ARCHIVED && bot)) restored.push(name);
        // One restored since the user was asked stays as the restore wanted.
        else if (code !== SESSION_NOT_ARCHIVED) failed.push(name);
      }
    }
    const told: string[] = [];
    if (failed.length > 0) told.push(t('Not deleted: {{names}}. Try again.', { names: failed.join(', ') }));
    if (restored.length > 0) {
      told.push(t('Kept because the bot was restored: {{names}}.', { names: restored.join(', ') }));
    }
    if (working.length > 0) {
      told.push(t('Kept because work is in progress: {{names}}.', { names: working.join(', ') }));
    }
    if (told.length > 0) setError(told.join(' '));
  };

  // Handed to the memoised session sidebars and tab strips: each action reads
  // the latest sessions/tabs/selection when called, so their identities need
  // not change with them (every session switch rebuilt them).
  return {
    renameSession: useStableEvent(renameSession),
    archiveSession: useStableEvent(archiveSession),
    favoriteSession: useStableEvent(favoriteSession),
    moveSessionToProject: useStableEvent(moveSessionToProject),
    deleteSession: useStableEvent(deleteSession),
    deleteArchivedSessions: useStableEvent(deleteArchivedSessions),
  };
}
