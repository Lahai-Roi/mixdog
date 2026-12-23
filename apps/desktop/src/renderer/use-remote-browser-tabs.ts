import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';

import type { DesktopBrowserTab, DesktopRemoteBrowserControl, DesktopRemoteBrowserTab } from '../shared/contract';
import { MAIN_BROWSER_PAGE_PREFIX } from '../shared/contract-browser';
import {
  EGO_REMOTE_HOME_TAB_ID,
  egoRemoteAdvertised,
  isEgoRemoteTabId,
  remoteTabsForPage,
} from '../shared/ego-remote';
import { normalizeAddressInput } from './browser-address';
import type { BrowserStripTab } from './browser-pane-borrowed-tab';
import { egoNoticeText } from './ego-agent-control';
import { REMOTE_CONNECTION_READY_EVENT } from './use-remote-browser-stream';
/** One host-side watch per client, shared by every pane watching: the first starts it (the answer, then every push),
 *  later ones are handed the newest list, and the last to leave stops it. */
interface SharedTabWatch {
  listeners: Set<(tabs: DesktopRemoteBrowserTab[]) => void>;
  latest: DesktopRemoteBrowserTab[] | null;
  stop(): void;
}
const sharedTabWatches = new WeakMap<object, SharedTabWatch>();

/** Watches the host's whole tab list; returns the stop. */
export function watchRemoteBrowserTabs(
  api: NonNullable<typeof window.mixdogDesktop>,
  onTabs: (tabs: DesktopRemoteBrowserTab[]) => void
): () => void {
  if (!api.remoteBrowserTabs || !api.onRemoteBrowserTabs) return () => {};
  let shared = sharedTabWatches.get(api);
  if (!shared) {
    const created: SharedTabWatch = { listeners: new Set(), latest: null, stop: () => {} };
    const deliver = (list: DesktopRemoteBrowserTab[]) => {
      created.latest = list;
      for (const listener of [...created.listeners]) listener(list);
    };
    const watch = () => {
      api.remoteBrowserTabs?.(true).then(deliver, () => {});
    };
    const unsubscribe = api.onRemoteBrowserTabs(deliver);
    window.addEventListener(REMOTE_CONNECTION_READY_EVENT, watch);
    created.stop = () => {
      unsubscribe();
      window.removeEventListener(REMOTE_CONNECTION_READY_EVENT, watch);
      sharedTabWatches.delete(api);
      api.remoteBrowserTabs?.(false).catch(() => {});
    };
    sharedTabWatches.set(api, created);
    shared = created;
    watch();
  }
  const watching = shared;
  watching.listeners.add(onTabs);
  if (watching.latest) onTabs(watching.latest);
  return () => {
    watching.listeners.delete(onTabs);
    if (watching.listeners.size === 0) watching.stop();
  };
}

/** The Ego Lite lobby is in the host's tab list: this PC lets the phone use Ego Lite. Watches only while `watching`
 *  (the ⋯ menu is open); the last answer stays between openings. */
export function useEgoRemoteAdvertised(enabled: boolean, watching: boolean): boolean {
  const [advertised, setAdvertised] = useState(false);
  useEffect(() => {
    const api = window.mixdogDesktop;
    if (!enabled || !api?.remoteBrowserTabs || !api.onRemoteBrowserTabs) {
      setAdvertised(false);
      return undefined;
    }
    if (!watching) return undefined;
    return watchRemoteBrowserTabs(api, (list) => setAdvertised(egoRemoteAdvertised(list)));
  }, [enabled, watching]);
  return advertised;
}

/** The host's sibling main-workspace tabs this pane may roam over: the watch,
 *  selection (which retargets the stream), and open/close. */
export function useRemoteBrowserTabs({
  api,
  active,
  sessionId,
  streamId,
  setStreamId,
  setActionFailure,
  frameTabs,
}: {
  api: typeof window.mixdogDesktop;
  active: boolean;
  /** The pane's own page; only a main-workspace page shows tabs. */
  sessionId: string;
  /** The page this client streams now. */
  streamId: string;
  setStreamId: Dispatch<SetStateAction<string>>;
  setActionFailure: Dispatch<SetStateAction<string>>;
  /** The conversation browser's own tab strip, as its stream frames carry it. */
  frameTabs?: DesktopBrowserTab[];
}) {
  const [newTab, setNewTab] = useState(false);
  const [hostTabs, setTabs] = useState<DesktopRemoteBrowserTab[]>([]);
  // An Ego Lite page roams over Ego tabs only, and no other page lists them.
  const egoPage = isEgoRemoteTabId(sessionId);
  const tabs = useMemo(() => remoteTabsForPage(hostTabs, sessionId), [hostTabs, sessionId]);
  // Only a main-workspace tab may roam over its siblings; a conversation's
  // dock page stays its own.
  const mainWorkspacePage = sessionId.startsWith(MAIN_BROWSER_PAGE_PREFIX);
  const tabsSupported = mainWorkspacePage && Boolean(api?.remoteBrowserTabs && api.onRemoteBrowserTabs);
  const sessionTabsSupported =
    !mainWorkspacePage && api?.remoteBrowserSessionTabs === true && Boolean(api.remoteBrowserControl);
  const reportFailure = useCallback(
    (error: unknown) => setActionFailure(error instanceof Error ? error.message : String(error)),
    [setActionFailure]
  );
  const sessionTabControl = useCallback(
    /** The host's reply (a close reports the tabs left), or null when it failed. */
    async (control: DesktopRemoteBrowserControl): Promise<{ remainingTabs?: number } | null> => {
      try {
        const reply = await api?.remoteBrowserControl?.(sessionId, control);
        return reply ?? {};
      } catch (error) {
        reportFailure(error);
        return null;
      }
    },
    [api, sessionId, reportFailure]
  );
  useEffect(() => {
    if (!active || !tabsSupported || !api?.remoteBrowserTabs || !api.onRemoteBrowserTabs) {
      setTabs([]);
      return undefined;
    }
    return watchRemoteBrowserTabs(api, setTabs);
  }, [active, api, tabsSupported]);
  useEffect(() => {
    if (
      egoPage &&
      tabs.length > 0 &&
      streamId !== EGO_REMOTE_HOME_TAB_ID &&
      !tabs.some((tab) => tab.id === streamId)
    ) {
      setStreamId(EGO_REMOTE_HOME_TAB_ID);
    }
  }, [egoPage, tabs, streamId, setStreamId]);
  const selectTab = useCallback(
    (id: string) => {
      setNewTab(false);
      if (sessionTabsSupported) void sessionTabControl({ type: 'select-tab', tabId: id });
      else setStreamId(id);
    },
    [setStreamId, sessionTabsSupported, sessionTabControl]
  );
  const createSessionTab = () => sessionTabControl({ type: 'new-tab' });
  const closeSessionTab = (id: string) => sessionTabControl({ type: 'close-tab', tabId: id });
  /** Ego Lite: a new tab of its own space (never an in-app tab), then the address in it. */
  const openEgoTab = async (url: string) => {
    if (!api?.remoteBrowserControl) return;
    if (!/^https?:\/\//iu.test(url)) throw new Error('Only http and https addresses can be opened.');
    const reply = (await api.remoteBrowserControl(EGO_REMOTE_HOME_TAB_ID, { type: 'navigate', url })) as
      | { tabId?: string }
      | undefined;
    const id = reply?.tabId;
    if (!id) return;
    setTabs((current) =>
      current.some((item) => item.id === id) ? current : [...current, { id, title: '', url, loading: true }]
    );
    selectTab(id);
  };
  /** An address submitted on the Ego Lite lobby: the host opens it in a new tab, and that tab is shown. */
  const navigateLobby = useCallback(
    async (url: string) => {
      try {
        const reply = (await api?.remoteBrowserControl?.(streamId, { type: 'navigate', url })) as
          | { tabId?: string }
          | undefined;
        const id = reply?.tabId;
        if (id) {
          setTabs((current) =>
            current.some((item) => item.id === id) ? current : [...current, { id, title: '', url, loading: true }]
          );
          selectTab(id);
        }
      } catch (error) {
        reportFailure(error);
      }
    },
    [api, streamId, selectTab, reportFailure]
  );
  const openTab = async (raw: string) => {
    const url = normalizeAddressInput(raw);
    if (!url || (!egoPage && !api?.remoteBrowserOpenTab)) return;
    setNewTab(false);
    try {
      if (egoPage) {
        await openEgoTab(url);
        return;
      }
      const open = api?.remoteBrowserOpenTab;
      if (!open) return;
      const tab = await open(url);
      setTabs((current) => (current.some((item) => item.id === tab.id) ? current : [...current, tab]));
      selectTab(tab.id);
    } catch (error) {
      reportFailure(error);
    }
  };
  const closeTab = async (id: string) => {
    if (id === EGO_REMOTE_HOME_TAB_ID) return;
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index < 0 || tabs.length < 2 || !api?.remoteBrowserCloseTab) return;
    if (id === streamId) selectTab((tabs[index + 1] ?? tabs[index - 1]).id);
    try {
      await api.remoteBrowserCloseTab(id);
      setTabs((current) => current.filter((tab) => tab.id !== id));
    } catch (error) {
      reportFailure(error);
    }
  };
  const stripTabs = useMemo<BrowserStripTab[]>(
    () =>
      sessionTabsSupported
        ? (frameTabs ?? [])
        : tabs.map((tab) => ({
            ...tab,
            ...(egoPage ? { title: egoNoticeText(tab.title) } : {}),
            // An agent works in it: the phone leaves it by choosing another tab.
            ...(tab.owner !== undefined ? { closable: false as const } : {}),
            active: tab.id === streamId,
            kind: 'page',
          })),
    [tabs, streamId, sessionTabsSupported, frameTabs, egoPage]
  );

  return {
    newTab,
    setNewTab,
    tabs,
    tabsSupported,
    sessionTabsSupported,
    selectTab,
    openTab,
    navigateLobby,
    closeTab,
    createSessionTab,
    closeSessionTab,
    stripTabs,
  };
}
