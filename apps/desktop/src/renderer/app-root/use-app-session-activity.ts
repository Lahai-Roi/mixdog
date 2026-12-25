import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BOT_DELETED_EVENT } from '../agent-profile-actions';
import { closeSessionTabsEverywhere } from '../session-tab-cleanup';
import { sessionDisplayTitle } from '../session-display-title';
import type { useAppSessionActions } from '../use-app-session-actions';
import { t } from '../i18n';
import type { WorkspaceTab } from '../navigation';
import type { DesktopSessionSummary } from '../../shared/contract';
import { isIncompleteCatalogError } from '../../shared/session-catalog';
import { isRemoteCallTimeoutError } from '../remote-call-deadline';
import { onceConnected } from '../remote-connection-state';

export function retitleSessionTabs(tabs: WorkspaceTab[], sessions: readonly DesktopSessionSummary[]): WorkspaceTab[] {
  let byId: Map<string, DesktopSessionSummary> | null = null;
  let changed = false;
  const next = tabs.map((tab) => {
    // A selection-pinned title is caller-owned, not catalog-owned.
    if (tab.selection.kind !== 'session' || tab.selection.title) return tab;
    byId ??= new Map(sessions.map((session) => [session.id, session]));
    const session = byId.get(tab.selection.id);
    if (!session) return tab;
    const title = sessionDisplayTitle(session, t('Untitled session'));
    if (!title || title === tab.title) return tab;
    changed = true;
    return { ...tab, title };
  });
  return changed ? next : tabs;
}

type SessionActivityOptions = Pick<
  Parameters<typeof useAppSessionActions>[0],
  'sessions' | 'setTabs' | 'refreshSessions'
> & {
  setSessionCatalogReady: (ready: boolean) => void;
  /** Whether the last read of the session list failed. */
  setSessionListFailed: (failed: boolean) => void;
  closePaneTab: (key: string) => void;
};

/** What the start knows of the session list. A failed read is made good by any whole list (`onListed`), whoever asked for it,
 *  before the failure or after. */
export function useSessionListState() {
  const [sessionCatalogReady, setSessionCatalogReady] = useState(false);
  const [sessionListFailed, setFailed] = useState(false);
  const listed = useRef(false);
  const failed = useRef(false);
  const setSessionListFailed = useCallback((value: boolean) => {
    failed.current = value && !listed.current;
    setFailed(failed.current);
    // A transition, as the list that came may still be one: the two render together.
    if (value && listed.current) startTransition(() => setSessionCatalogReady(true));
  }, []);
  const onListed = useCallback(() => {
    listed.current = true;
    if (!failed.current) return;
    setSessionListFailed(false);
    setSessionCatalogReady(true);
  }, [setSessionListFailed]);
  return { sessionCatalogReady, setSessionCatalogReady, sessionListFailed, setSessionListFailed, onListed };
}

export function useAppSessionActivity({
  sessions,
  setTabs,
  refreshSessions,
  setSessionCatalogReady,
  setSessionListFailed,
  closePaneTab,
}: SessionActivityOptions) {
  const runningAutomationNames = useMemo(() => {
    const schedule = new Set<string>();
    const webhook = new Set<string>();
    for (const session of sessions) {
      if (session.working !== true || !session.sourceName) continue;
      if (session.sourceType === 'schedule') schedule.add(session.sourceName);
      if (session.sourceType === 'webhook') webhook.add(session.sourceName);
    }
    return { schedule, webhook };
  }, [sessions]);
  useEffect(() => {
    if (!sessions.length) return;
    setTabs((current) => retitleSessionTabs(current, sessions));
  }, [sessions, setTabs]);
  // A session deleted elsewhere is torn down by the session actions, like a
  // local delete. A bot deleted in this window: its chat is archived, its tabs close.
  useEffect(() => {
    const onBotDeleted = (event: Event) => {
      const sessionId = (event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId;
      if (typeof sessionId === 'string' && sessionId) closeSessionTabsEverywhere([sessionId], setTabs, closePaneTab);
    };
    window.addEventListener(BOT_DELETED_EVENT, onBotDeleted);
    return () => window.removeEventListener(BOT_DELETED_EVENT, onBotDeleted);
  }, [setTabs, closePaneTab]);
  useEffect(() => {
    const mount = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Child pane effects commit first, keeping visible reads ahead of this
    // lightweight catalog reconciliation in the worker queue.
    const read = (attempt: number): void => {
      void onceConnected(() => refreshSessions(), mount.signal).then(
        () => {
          if (mount.signal.aborted) return;
          setSessionListFailed(false);
          setSessionCatalogReady(true);
        },
        (error: unknown) => {
          if (mount.signal.aborted) return;
          setSessionListFailed(true);
          // A list that was cut short or got no answer is still to be read: the catalog is not ready.
          if (isIncompleteCatalogError(error) || isRemoteCallTimeoutError(error))
            timer = setTimeout(() => read(attempt + 1), Math.min(30_000, 1_000 * 2 ** attempt));
          else setSessionCatalogReady(true);
        }
      );
    };
    read(0);
    return () => {
      mount.abort();
      clearTimeout(timer);
    };
  }, [refreshSessions, setSessionCatalogReady, setSessionListFailed]);
  return { runningAutomationNames };
}
