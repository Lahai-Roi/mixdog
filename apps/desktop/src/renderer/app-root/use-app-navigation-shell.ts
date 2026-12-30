import { useCallback, useEffect, useRef, useState } from 'react';
import type { NavigationSelection } from '../navigation';
import { navigationKey } from '../text-format';
import { isMobileRemoteSurface } from '../mobile-surface';
import { usePaneTypingFocus } from '../use-composer-focus';
import { useDraftPanePreferences } from '../use-draft-pane-preferences';
import { useDraftStandbySync } from '../use-draft-standby';
import { useUnreadSessions } from '../app-unread-sessions';
import { useSessionCatalog } from '../app-session-catalog';
import { useAppOnboarding } from '../use-app-boot';
import { useAppFrameEntryIntake } from './app-frame-entry-intake';
import { useAppFrameNavigationState } from './app-frame-navigation-state';
import { useAppFrameBootEffects } from './app-frame-boot-effects';
import { useSessionListState } from './use-app-session-activity';
import { useSidebarFocusRestore } from './use-sidebar-focus-restore';
import { useAppInvocation } from './use-app-invocation';
import type { AppWorkspaceShell } from './use-app-workspace-shell';

/** A navigation closes the drawer it was picked in and the pane's dock sheet; a docked sidebar stays. */
export function useCloseSidebarForNavigation(
  applySidebarOpen: AppWorkspaceShell['shellPanels']['applySidebarOpen'],
  paneSideDocks: Pick<AppWorkspaceShell['sideDocks']['paneSideDocks'], 'setOpen'>,
  focusedLeafIdRef: AppWorkspaceShell['focusedLeafIdRef']
) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusedLeafIdRef is a ref, read for the pane focused when the callback runs
  return useCallback(
    (motion: 'animated' | 'instant' = 'animated') => {
      if (isMobileRemoteSurface() || window.innerWidth <= 760) {
        if (!document.documentElement.hasAttribute('data-sidebar-docked')) {
          applySidebarOpen(false, motion);
        }
        paneSideDocks.setOpen(focusedLeafIdRef.current, false);
      }
    },
    [applySidebarOpen, paneSideDocks]
  );
}

/** Selection/navigation state, draft-pane preferences, boot flags, invocation and the session catalog. */
export function useAppNavigationShell(shell: AppWorkspaceShell) {
  const {
    startupNavigationSelection,
    snapshot,
    projectCatalog,
    paneWorkspace,
    focusedPaneSelection,
    shellPanels,
    error,
    connected,
    setError,
    sideDocks,
    focusedLeafIdRef,
  } = shell;
  const { projectCatalogValidated, preferredDraftProjectPath, effectiveDraftProjectPath } = projectCatalog;
  const { applySidebarOpen, setSettingsOpen, sidebarOpen } = shellPanels;
  const { paneSideDocks } = sideDocks;

  const {
    selection,
    setSelection,
    selectionRef,
    requestedSessionId,
    setRequestedSessionId,
    pendingConversationHandoff,
    conversationHandoff,
    setConversationHandoff,
    openSessionRef,
    activatePaneSurfaceRef,
    navigationEpoch,
    viewedSessionRef,
    unreadViewedSessionRef,
    navigationHistory,
    sidebarSelection,
  } = useAppFrameNavigationState(startupNavigationSelection);

  const {
    clearNewTaskPreferences,
    draftPanePrefs,
    draftTitleFor,
    inheritedDraftPrefs,
    lastNewTaskPrefs,
    newTaskDeferred,
    newTaskModelSelection,
    newTaskProjectPath,
    newTaskWorkflow,
    newTaskOrchestrationMode,
    persistDraftPanePrefs,
    rememberDraftPanePrefs,
    rememberSessionRouteForNextTask,
    renameDraft,
    forgetDraftName,
    freezeDraftName,
    resetNewTaskDraft,
    resolvedDraftPrefsFor,
    retainDraftNames,
    setDraftPrefsVersion,
    setNewTaskDeferred,
    stageNewTaskModelSelection,
    stageNewTaskProject,
    stageNewTaskWorkflow,
    stageNewTaskOrchestrationMode,
  } = useDraftPanePreferences({
    selection,
    selectionRef,
    snapshot,
    projectCatalogValidated,
    preferredDraftProjectPath,
    effectiveDraftProjectPath,
  });
  useEffect(
    () =>
      retainDraftNames(
        paneWorkspace.leaves
          .flatMap((leaf) => leaf.tabs)
          .filter((tab): tab is NavigationSelection => tab.kind === 'new')
      ),
    [paneWorkspace.leaves, retainDraftNames]
  );
  useDraftStandbySync({
    leaves: paneWorkspace.leaves,
    selection,
    resolvedDraftPrefsFor,
    connected,
  });
  const { sessionCatalogReady, setSessionCatalogReady, sessionListFailed, setSessionListFailed, onListed } =
    useSessionListState();
  const [startupSettled, setStartupSettled] = useState(() =>
    Boolean((window as typeof window & { __mixdogStartupSettled?: boolean }).__mixdogStartupSettled)
  );
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  usePaneTypingFocus(paneWorkspace.focusedLeafId, focusedPaneSelection?.kind);
  useAppFrameBootEffects(startupSettled);
  const { onboardingOpen, setOnboardingOpen, onboardingReady } = useAppOnboarding(setSettingsOpen);
  useSidebarFocusRestore(sidebarOpen);

  const { invokeResult, invoke, errors } = useAppInvocation({ error, connected, setError });

  const closeSidebarForNavigation = useCloseSidebarForNavigation(applySidebarOpen, paneSideDocks, focusedLeafIdRef);

  const sessionCatalog = useUnreadSessionCatalog(unreadViewedSessionRef, onListed);
  useAppFrameEntryIntake({
    startupSettled,
    sessionCatalogReady,
    sessionListFailed,
    sessions: sessionCatalog.sessions,
    refreshSessions: sessionCatalog.refreshSessions,
    openSessionRef,
    activatePaneSurfaceRef,
    navigationEpoch,
    setRequestedSessionId,
    paneWorkspace,
    viewedKey: focusedPaneSelection ? navigationKey(focusedPaneSelection) : '',
  });

  return {
    selection,
    setSelection,
    selectionRef,
    requestedSessionId,
    setRequestedSessionId,
    pendingConversationHandoff,
    conversationHandoff,
    setConversationHandoff,
    openSessionRef,
    activatePaneSurfaceRef,
    navigationEpoch,
    viewedSessionRef,
    unreadViewedSessionRef,
    navigationHistory,
    sidebarSelection,
    clearNewTaskPreferences,
    draftPanePrefs,
    draftTitleFor,
    inheritedDraftPrefs,
    lastNewTaskPrefs,
    newTaskDeferred,
    newTaskModelSelection,
    newTaskProjectPath,
    newTaskWorkflow,
    newTaskOrchestrationMode,
    persistDraftPanePrefs,
    rememberDraftPanePrefs,
    rememberSessionRouteForNextTask,
    renameDraft,
    forgetDraftName,
    freezeDraftName,
    resetNewTaskDraft,
    resolvedDraftPrefsFor,
    setDraftPrefsVersion,
    setNewTaskDeferred,
    stageNewTaskModelSelection,
    stageNewTaskProject,
    stageNewTaskWorkflow,
    stageNewTaskOrchestrationMode,
    sessionCatalogReady,
    setSessionCatalogReady,
    sessionListFailed,
    setSessionListFailed,
    startupSettled,
    setStartupSettled,
    composerFocusRequest,
    setComposerFocusRequest,
    onboardingOpen,
    setOnboardingOpen,
    onboardingReady,
    invokeResult,
    invoke,
    errors,
    closeSidebarForNavigation,
    ...sessionCatalog,
  };
}

/** Unread-session dots and the sidebar session catalog they reconcile against. */
function useUnreadSessionCatalog(
  unreadViewedSessionRef: Parameters<typeof useUnreadSessions>[0]['viewedSessionRef'],
  onListed: () => void
) {
  const unreadScreenSessionIdsRef = useRef<readonly string[]>([]);
  const { unreadSessionIds, reconcileUnreadSessions, promoteUnreadSessions, consumeUnread, forgetUnreadSession } =
    useUnreadSessions({
      viewedSessionRef: unreadViewedSessionRef,
      screenSessionIdsRef: unreadScreenSessionIdsRef,
    });

  // Sidebar catalog state, optimistic rename/archive/delete overlay, push + poll
  // freshness: app-session-catalog.ts.
  const {
    sessions,
    setSessions,
    stageCreatedSession,
    refreshSessions,
    pendingRenames: pendingSessionRenames,
    pendingArchives: pendingSessionArchives,
    pendingDeletes: pendingSessionDeletes,
    invalidateInFlight: invalidateSessionListings,
    subscribeRemoved: subscribeSessionsRemoved,
  } = useSessionCatalog(reconcileUnreadSessions, promoteUnreadSessions, forgetUnreadSession, onListed);

  return {
    unreadSessionIds,
    unreadScreenSessionIdsRef,
    consumeUnread,
    sessions,
    setSessions,
    stageCreatedSession,
    refreshSessions,
    pendingSessionRenames,
    pendingSessionArchives,
    pendingSessionDeletes,
    invalidateSessionListings,
    subscribeSessionsRemoved,
  };
}

export type AppNavigationShell = ReturnType<typeof useAppNavigationShell>;
