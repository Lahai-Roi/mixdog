import { type RefObject, useEffect, useRef } from 'react';
import { OPEN_TASK_SESSION_EVENT } from '../agent-task-events';
import { sessionOfPromotedDraft } from '../composer-draft';
import { focusOpenNotificationSession } from '../desktop-notification-navigation';
import type { WorkspaceSelection } from '../navigation';
import type { usePaneWorkspace } from '../pane-workspace-state';
import { useSharedIntakeBoot } from '../share-target-intake';
import { usePushNotificationNavigation } from '../use-push-notification-navigation';

/** Entry points from outside the window: a tapped push notification opens the
 *  session it came from (the app may not even have been running), and a
 *  screenshot shared from the phone's share sheet is claimed at launch. */
export function useAppFrameEntryIntake({
  startupSettled = true,
  sessionCatalogReady,
  sessionListFailed = false,
  openSessionRef,
  activatePaneSurfaceRef,
  navigationEpoch,
  setRequestedSessionId,
  paneWorkspace,
  sessions,
  refreshSessions,
  viewedKey = '',
}: {
  /** The start has chosen its view: a conversation opened before that would be replaced by it. */
  startupSettled?: boolean;
  sessionCatalogReady: boolean;
  sessionListFailed?: boolean;
  /** The loaded catalog; a tap or link for a session it lacks reads it once more (`refreshSessions`) before it is called gone. */
  sessions: readonly { id: string }[];
  refreshSessions?: () => Promise<unknown>;
  openSessionRef: RefObject<(sessionId: string, force?: boolean) => Promise<void>>;
  /** The app's navigation stamp and in-flight open (app-frame-navigation-state.ts). */
  navigationEpoch: RefObject<number>;
  setRequestedSessionId: (sessionId: string) => void;
  /** The pane chrome's activatePaneSurface: a revealed tab carries the selection. */
  activatePaneSurfaceRef: RefObject<(selection: WorkspaceSelection) => void>;
  paneWorkspace: Pick<ReturnType<typeof usePaneWorkspace>, 'layout' | 'activateTab'>;
  /** The key of the focused pane's shown tab. */
  viewedKey?: string;
}) {
  const viewed = useRef({ key: viewedKey, movedAt: 0, settled: startupSettled });
  // Read in render: the side docks spend the record in this commit's effects. A draft whose first message became its
  // conversation is the same view.
  const promoted =
    viewed.current.key.startsWith('new:') &&
    viewedKey === `session:${sessionOfPromotedDraft(`draft:${viewed.current.key.slice('new:'.length)}`)}`;
  // Before the navigation hook's effects, which ask it. What the start shows, also in the commit that settles it, is no
  // choice of the user's.
  useEffect(() => {
    const { key, movedAt, settled } = viewed.current;
    const moved = settled && !promoted && key !== viewedKey;
    viewed.current = { key: viewedKey, movedAt: moved ? performance.now() : movedAt, settled: startupSettled };
  }, [viewedKey, promoted, startupSettled]);
  usePushNotificationNavigation({
    ready: startupSettled && (sessionCatalogReady || sessionListFailed),
    hasSession: (sessionId) => sessions.some((session) => session.id === sessionId),
    listFailed: sessionListFailed,
    movedAt: () => viewed.current.movedAt,
    refreshSessions,
    openSession: (sessionId) => {
      void openSessionRef.current(sessionId);
    },
    focusDesktopSession: (sessionId) =>
      focusOpenNotificationSession(paneWorkspace, sessionId, (selection) => {
        // The reveal is the newest navigation: a cold open still loading must
        // neither keep the sidebar on its row (requestedSessionId outranks the
        // selection) nor clear it later, so the reveal supersedes it.
        navigationEpoch.current += 1;
        setRequestedSessionId('');
        activatePaneSurfaceRef.current(selection);
      }),
  });
  // "Open" on a task session's line in an agent's chat (agent-task-line.tsx).
  useEffect(() => {
    const open = (event: Event) => {
      const sessionId = String((event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId || '');
      if (sessionId) void openSessionRef.current(sessionId);
    };
    window.addEventListener(OPEN_TASK_SESSION_EVENT, open);
    return () => window.removeEventListener(OPEN_TASK_SESSION_EVENT, open);
  }, [openSessionRef]);
  // The service worker parked the share during the launch this claims it from.
  useSharedIntakeBoot();
}
