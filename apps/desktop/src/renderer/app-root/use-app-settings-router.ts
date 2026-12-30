import { useCallback, useEffect, useRef } from 'react';
import { desktopFeatureEnabled } from '../desktop-feature-config';
import { extensionSectionForSettings, type ExtensionsSection } from '../extension-sections';
import type { SettingsSection as SlashSettingsSection } from '../slash-commands';
import { loadSettingsViewModule, loadSidebarPanelModule } from '../app-shell-components';
import type { SettingsCategory } from '../settings/settings-items';
import { requestOpenModelPicker } from '../model-picker-event';
import { useAppUiOpenRequest, type SetupLaneSource } from '../app-shell-ui-open-request';
import { useSettingsChangeSync, useSetupChangeAnnouncer } from '../setup-change-refresh';
import { useProviderModelsSync } from '../sidebar-reference-cache';
import type { Snapshot } from '../desktop-types';
import {
  followSettingsWindow,
  openSettingsWindow,
  settingsHaveWindow,
  type SettingsTour,
} from '../separate/settings-window';
import { followStudioSettings } from '../separate/studio-settings';
import { subscribeSetupLanes } from '../separate/setup-lanes';
import type { useAppShellPanels } from '../use-app-shell-panels';
import type { useAppSideDocks } from '../use-app-side-docks';

export interface UseAppSettingsRouterOptions {
  sideViewPlaces: Pick<ReturnType<typeof useAppSideDocks>['sideViewPlaces'], 'showSideView'>;
  setExtensionsSection: (section: ExtensionsSection) => void;
  setSettingsOpen: (open: boolean) => void;
  setCommandSurface: ReturnType<typeof useAppShellPanels>['setCommandSurface'];
  mountSidebarPanel: ReturnType<typeof useAppShellPanels>['mountSidebarPanel'];
  trackSidebarPanelModule: (name: string, promise: Promise<unknown>) => void;
  setSettingsSection: ReturnType<typeof useAppShellPanels>['setSettingsSection'];

  focusSession?: (sessionId: string) => void;
  sessionId: Snapshot['sessionId'];
  openConversationCommandSurface: ReturnType<typeof useAppShellPanels>['openConversationCommandSurface'];
  setupUiRequest: Snapshot['setupUiRequest'];
  setupChanged?: Snapshot['setupChanged'];
}

export function useAppSettingsRouter({
  sideViewPlaces: { showSideView },
  setExtensionsSection,
  setSettingsOpen,
  setCommandSurface,
  mountSidebarPanel,
  trackSidebarPanelModule,
  setSettingsSection,
  focusSession,
  sessionId,
  openConversationCommandSurface,
  setupUiRequest,
  setupChanged,
}: UseAppSettingsRouterOptions) {
  const openSettings = useCallback(
    (section: SlashSettingsSection | SettingsCategory | null = null, tour?: SettingsTour) => {
      if (section === 'skills') {
        setSettingsOpen(false);
        setCommandSurface(null);
        mountSidebarPanel('skills');
        trackSidebarPanelModule('skills', loadSidebarPanelModule.skills());
        showSideView('skills');
        return;
      }
      const extensionSection = extensionSectionForSettings(section);
      if (extensionSection) {
        if (!desktopFeatureEnabled('extensions')) return;
        setExtensionsSection(extensionSection);
        setSettingsOpen(false);
        setCommandSurface(null);
        mountSidebarPanel('extensions');
        trackSidebarPanelModule('extensions', loadSidebarPanelModule.extensions());
        showSideView('extensions');
        return;
      }
      if (section === 'model' && requestOpenModelPicker()) {
        setSettingsOpen(false);
        setCommandSurface(null);
        return;
      }
      if (section === 'workflow' || section === 'websearch' || section === 'model') {
        if (!desktopFeatureEnabled('projects')) return;
        setSettingsOpen(false);
        setCommandSurface(null);
        mountSidebarPanel('workflows');
        trackSidebarPanelModule('workflows', loadSidebarPanelModule.workflows());
        showSideView('workflows');
        return;
      }
      if (!desktopFeatureEnabled('settings')) return;
      const page = section === 'memory' ? 'memory-enabled' : section;
      if (settingsHaveWindow()) {
        setCommandSurface(null);
        openSettingsWindow({ section: page, tour });
        return;
      }
      (window as unknown as Record<string, unknown>).__mixdogSettingsOpenAt = performance.now();
      void loadSettingsViewModule().catch(() => undefined);
      setCommandSurface(null);
      setSettingsSection(page);
      setSettingsOpen(true);
    },
    [
      mountSidebarPanel,
      trackSidebarPanelModule,
      showSideView,
      setCommandSurface,
      setSettingsOpen,
      setSettingsSection,
      setExtensionsSection,
    ]
  );

  useAppUiOpenRequest({ focusSession, openConversationCommandSurface, openSettings });

  useLazySetupDesktopRequest(setupUiRequest, sessionId, window.mixdogDesktop, subscribeSetupLanes);
  useSetupChangeAnnouncer(setupChanged, sessionId, subscribeSetupLanes);
  useProviderModelsSync(window.mixdogDesktop);
  useSettingsChangeSync(window.mixdogDesktop);
  useEffect(followSettingsWindow, []);
  useEffect(followStudioSettings, []);

  return {
    openSettings,
  };
}

type SetupUiRequest = { id: string; at: number } | null | undefined;

function useLazySetupDesktopRequest(
  request: SetupUiRequest,
  sessionId: string | null | undefined,
  api: typeof window.mixdogDesktop,
  subscribeSessionLanes?: SetupLaneSource
) {
  const owner = useRef<string | null>(null);
  const seen = useRef(new Set<string>());
  const claim = useRef<(requestId: string, sessionId: string | undefined) => void>(() => {});
  claim.current = (requestId, reqSessionId) => {
    if (!api.getRemoteAccessInfo) return;
    owner.current ||= crypto.randomUUID();
    const ownerId = owner.current;
    void import('../use-setup-desktop-request')
      .then((m) => m.runSetupDesktopRequest(requestId, ownerId, reqSessionId, api))
      .catch((error) => console.error('Desktop setup receipt failed', error));
  };
  const handle = useRef<(req: SetupUiRequest, sid: string | null | undefined) => void>(() => {});
  handle.current = (req, sid) => {
    if (!req?.id || !sid || seen.current.has(req.id)) return;
    seen.current.add(req.id);
    if (seen.current.size > 128) {
      const [oldest] = seen.current;
      seen.current.delete(oldest);
    }
    claim.current(req.id, sid);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: api triggers re-handling on host reconnect
  useEffect(() => handle.current(request, sessionId), [api, request, sessionId]);
  useEffect(
    () =>
      subscribeSessionLanes?.(({ sessionId: laneSessionId, snapshot }) =>
        handle.current((snapshot as { setupUiRequest?: SetupUiRequest } | null)?.setupUiRequest, laneSessionId)
      ),
    [subscribeSessionLanes]
  );
  useEffect(() => api.subscribeSetupHostRequests?.((requestId) => claim.current(requestId, undefined)), [api]);
}
