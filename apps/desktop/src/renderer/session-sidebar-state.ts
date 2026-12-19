import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DesktopSessionSummary } from '../shared/contract';
import { beginBootSurface, reportBootSurfaceReady, reportBootSurfaceStage } from './boot-metrics';
import { setSharedSidebarOrder, SIDEBAR_FAVORITE_PREFIX } from './bot-order-store';
import { commitForkGroupOrder, visibleForkRootIds } from './session-fork-groups';
import {
  commitShownOrder,
  listOrderId,
  splitListOrderId,
  syncCustomOrders,
  type CustomSessionOrders,
  type SessionOrderPrefs,
} from './session-order';
import { RECENT_SESSION_PAGE_ROWS } from './session-sidebar-scroll';
import { NO_PROJECT_GROUP_KEY, PROJECT_SESSION_PAGE_ROWS, type ProjectSessionGroup } from './session-sidebar-sections';
import {
  FORK_OPEN_KEY,
  PROJECT_OPEN_KEY,
  SECTION_OPEN_DEFAULTS,
  SECTION_OPEN_KEY,
  isOpen,
  readOpenMap,
  readProjectOpenMap,
  toggleOpen,
  withOpen,
  writeOpenMap,
  type OpenMap,
  type OpenStateStorage,
} from './sidebar-open-state';
import { usePersistedListOrder } from './use-persisted-list-order';

/** Whether the session lists include agent sessions (persisted; Lead
 *  sessions only by default). */
export function useSidebarSessionFilter() {
  const key = 'mixdog:session-sidebar-show-agents';
  const [showAgents, setShowAgents] = useState(() => {
    try {
      return window.localStorage.getItem(key) === 'true';
    } catch {
      return false;
    }
  });
  const updateShowAgents = useCallback((value: boolean) => {
    setShowAgents(value);
    try {
      window.localStorage.setItem(key, String(value));
    } catch {
      /* The current view still changes when persistence is unavailable. */
    }
  }, []);
  return { showAgents, updateShowAgents };
}

const HIDDEN_SECTIONS_KEY = 'mixdog:session-sidebar-hidden-sections';
const DEFAULT_HIDDEN_SECTIONS: readonly string[] = ['working', 'needs'];

/** Sidebar sections the user hid from the ⋯ menu (persisted; Working and Needs you hidden until configured). */
export function useSidebarHiddenSections() {
  const [hiddenSections, setHiddenSections] = useState<ReadonlySet<string>>(() => {
    try {
      const stored = window.localStorage.getItem(HIDDEN_SECTIONS_KEY);
      if (stored === null) return new Set(DEFAULT_HIDDEN_SECTIONS);
      const value = JSON.parse(stored || '[]');
      return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
    } catch {
      return new Set(DEFAULT_HIDDEN_SECTIONS);
    }
  });
  const toggleSectionHidden = useCallback((section: string) => {
    setHiddenSections((current) => {
      const next = new Set(current);
      if (!next.delete(section)) next.add(section);
      try {
        window.localStorage.setItem(HIDDEN_SECTIONS_KEY, JSON.stringify([...next]));
      } catch {
        /* The current view still changes when persistence is unavailable. */
      }
      return next;
    });
  }, []);
  return { hiddenSections, toggleSectionHidden };
}

/** Open/collapsed map persisted under `storageKey`; updates write through. */
function usePersistedOpenMap(
  storageKey: string,
  read: (storage: OpenStateStorage, storageKey: string) => OpenMap
): [OpenMap, (update: (current: OpenMap) => OpenMap) => void] {
  const [map, setMap] = useState<OpenMap>(() => read(window.localStorage, storageKey));
  const update = useCallback(
    (change: (current: OpenMap) => OpenMap) => {
      setMap((current) => {
        const next = change(current);
        if (next !== current) writeOpenMap(window.localStorage, storageKey, next);
        return next;
      });
    },
    [storageKey]
  );
  return [map, update];
}

/** Open/collapsed state of the session categories and of the fork groups. */
export function useSidebarOpenState() {
  const [sectionOpen, updateSectionOpen] = usePersistedOpenMap(SECTION_OPEN_KEY, readOpenMap);
  const sectionIsOpen = (id: string) => isOpen(sectionOpen, id, SECTION_OPEN_DEFAULTS[id] ?? true);
  const toggleSection = (id: string) =>
    updateSectionOpen((current) => toggleOpen(current, id, SECTION_OPEN_DEFAULTS[id] ?? true));
  const openSection = useCallback(
    (id: string) => updateSectionOpen((current) => withOpen(current, id, true, SECTION_OPEN_DEFAULTS[id] ?? true)),
    [updateSectionOpen]
  );
  const agentsOpen = sectionIsOpen('agents');
  const favoritesOpen = sectionIsOpen('favorites');
  const needsOpen = sectionIsOpen('needs');
  const workingOpen = sectionIsOpen('working');
  const recentOpen = sectionIsOpen('recent');
  const archivedOpen = sectionIsOpen('archived');
  const [forkOpen, updateForkOpen] = usePersistedOpenMap(FORK_OPEN_KEY, readOpenMap);
  const toggleFork = useCallback(
    (sessionId: string) => updateForkOpen((current) => toggleOpen(current, sessionId)),
    [updateForkOpen]
  );
  return {
    forkOpen,
    toggleFork,
    agentsOpen,
    favoritesOpen,
    needsOpen,
    workingOpen,
    recentOpen,
    archivedOpen,
    toggleSection,
    openSection,
  };
}

/** Project folders' open state and per-folder visible row counts. */
export function useProjectFolderState() {
  // Explicit folder choices only; a folder without an entry is open.
  const [projectOpen, updateProjectOpen] = usePersistedOpenMap(PROJECT_OPEN_KEY, readProjectOpenMap);
  const [projectRowLimits, setProjectRowLimits] = useState<ReadonlyMap<string, number>>(new Map());
  const toggleProject = useCallback(
    (key: string) => updateProjectOpen((current) => toggleOpen(current, key)),
    [updateProjectOpen]
  );
  const showMoreProjectRows = useCallback((key: string) => {
    setProjectRowLimits((current) =>
      new Map(current).set(key, (current.get(key) ?? PROJECT_SESSION_PAGE_ROWS) + RECENT_SESSION_PAGE_ROWS)
    );
  }, []);
  /** Shows at least `rows` rows of the folder. */
  const revealProjectRows = useCallback((key: string, rows: number) => {
    setProjectRowLimits((current) =>
      (current.get(key) ?? PROJECT_SESSION_PAGE_ROWS) >= rows ? current : new Map(current).set(key, rows)
    );
  }, []);
  return { projectOpen, updateProjectOpen, projectRowLimits, toggleProject, showMoreProjectRows, revealProjectRows };
}

/** A custom list keeps its positions when activity later reorders: persist
 *  sessions the stored order does not know yet (they sit on top). 최근's
 *  order covers every unarchived session (`liveRows`), the rows it is
 *  applied to: favourites rest there once 즐겨찾기 is hidden. */
export function useCustomOrderSync({
  sessionsReady,
  orderPrefs,
  activityFavoriteRows,
  liveRows,
  activityProjectGroups,
  updateCustomOrders,
}: {
  sessionsReady: boolean;
  orderPrefs: SessionOrderPrefs;
  activityFavoriteRows: readonly DesktopSessionSummary[];
  liveRows: readonly DesktopSessionSummary[];
  activityProjectGroups: readonly ProjectSessionGroup[];
  updateCustomOrders: (update: (current: CustomSessionOrders) => CustomSessionOrders) => void;
}) {
  const favoritesCustom = sessionsReady && orderPrefs.favorites === 'custom';
  const sessionsCustom = sessionsReady && orderPrefs.sessions === 'custom';
  const favoriteIds = useMemo(
    () => (favoritesCustom ? activityFavoriteRows.map((session) => session.id) : null),
    [activityFavoriteRows, favoritesCustom]
  );
  const recentIds = useMemo(
    () => (sessionsCustom ? liveRows.map((session) => session.id) : null),
    [liveRows, sessionsCustom]
  );
  const projectIdsCacheRef = useRef(
    new Map<string, { rows: readonly DesktopSessionSummary[]; ids: string[] }>()
  );
  const projectLists = useMemo(() => {
    const cache = projectIdsCacheRef.current;
    if (!sessionsCustom) {
      cache.clear();
      return null;
    }
    const activeKeys = new Set<string>();
    const next: { key: string; ids: string[] }[] = [];
    for (const group of activityProjectGroups) {
      activeKeys.add(group.key);
      const cached = cache.get(group.key);
      if (cached && cached.rows === group.rows) {
        next.push({ key: `project:${group.key}`, ids: cached.ids });
      } else {
        const ids = group.rows.map((session) => session.id);
        cache.set(group.key, { rows: group.rows, ids });
        next.push({ key: `project:${group.key}`, ids });
      }
    }
    for (const key of cache.keys()) {
      if (!activeKeys.has(key)) cache.delete(key);
    }
    return next;
  }, [activityProjectGroups, sessionsCustom]);
  const lists = useMemo(() => {
    const next: { key: string; ids: string[] }[] = [];
    if (favoriteIds) next.push({ key: 'favorites', ids: favoriteIds });
    if (recentIds) next.push({ key: 'recent', ids: recentIds });
    if (projectLists) next.push(...projectLists);
    return next;
  }, [favoriteIds, projectLists, recentIds]);
  useEffect(() => {
    if (lists.length) updateCustomOrders((current) => syncCustomOrders(seedNoProjectOrder(current, lists), lists));
  }, [lists, updateCustomOrders]);
}

/** No project takes over 최근's sessions: its first custom order is 최근's,
 *  so a list the user arranged keeps its arrangement in the folder. */
function seedNoProjectOrder(orders: CustomSessionOrders, lists: readonly { key: string }[]): CustomSessionOrders {
  const key = `project:${NO_PROJECT_GROUP_KEY}`;
  if (orders[key] || !orders.recent || !lists.some((list) => list.key === key)) return orders;
  return { ...orders, [key]: orders.recent };
}

/** Drag-reorder of session rows inside their own list (Favorites, Recent, one
 *  project folder). One hook instance serves every list: ids are list-scoped,
 *  and `accepts` keeps a drop inside the list the drag started in. A list's
 *  shown rows can be part of its order (`order`, every session the list key
 *  orders): the others keep their places through a drop. */
export function useSessionRowReorder({
  favoriteRows,
  recentRows,
  recentOrder,
  visibleRecentRowCount,
  projectGroups,
  projectOrders,
  projectRowLimits,
  projectOpen,
  orderPrefs,
  updateOrderPrefs,
  updateCustomOrders,
}: {
  favoriteRows: readonly DesktopSessionSummary[];
  recentRows: readonly DesktopSessionSummary[];
  recentOrder: readonly DesktopSessionSummary[];
  visibleRecentRowCount: number;
  projectGroups: readonly ProjectSessionGroup[];
  projectOrders: ReadonlyMap<string, readonly DesktopSessionSummary[]>;
  projectRowLimits: ReadonlyMap<string, number>;
  projectOpen: OpenMap;
  orderPrefs: SessionOrderPrefs;
  updateOrderPrefs: (update: Partial<SessionOrderPrefs>) => void;
  updateCustomOrders: (update: (current: CustomSessionOrders) => CustomSessionOrders) => void;
}) {
  const orderLists = useMemo(() => {
    const lists = new Map<
      string,
      { rows: readonly DesktopSessionSummary[]; visible: number; order: readonly DesktopSessionSummary[] }
    >();
    lists.set('favorites', { rows: favoriteRows, visible: favoriteRows.length, order: favoriteRows });
    lists.set('recent', { rows: recentRows, visible: visibleRecentRowCount, order: recentOrder });
    for (const group of projectGroups) {
      const limit = projectRowLimits.get(group.key) ?? PROJECT_SESSION_PAGE_ROWS;
      lists.set(`project:${group.key}`, {
        rows: group.rows,
        visible: isOpen(projectOpen, group.key) ? Math.min(limit, group.rows.length) : 0,
        order: projectOrders.get(group.key) ?? group.rows,
      });
    }
    return lists;
  }, [
    favoriteRows,
    projectGroups,
    projectOpen,
    projectOrders,
    projectRowLimits,
    recentOrder,
    recentRows,
    visibleRecentRowCount,
  ]);
  const visibleIdsCacheRef = useRef(
    new Map<string, { rows: readonly DesktopSessionSummary[]; visible: number; ids: string[] }>()
  );
  // Reordering is group-aware like rendering: one id per fork group (its
  // original), over the same whole-group head the list renders.
  const visibleOrderIds = useMemo(() => {
    const cache = visibleIdsCacheRef.current;
    const out: string[] = [];
    for (const [listKey, list] of orderLists) {
      const cached = cache.get(listKey);
      let listIds: string[];
      if (cached && cached.rows === list.rows && cached.visible === list.visible) {
        listIds = cached.ids;
      } else {
        listIds = visibleForkRootIds(list.rows, list.visible).map((sessionId) => listOrderId(listKey, sessionId));
        cache.set(listKey, { rows: list.rows, visible: list.visible, ids: listIds });
      }
      out.push(...listIds);
    }
    for (const listKey of cache.keys()) {
      if (!orderLists.has(listKey)) cache.delete(listKey);
    }
    return out;
  }, [orderLists]);
  const commitStateRef = useRef({ orderLists, orderPrefs, updateOrderPrefs, updateCustomOrders });
  commitStateRef.current = { orderLists, orderPrefs, updateOrderPrefs, updateCustomOrders };
  const accepts = useCallback(
    (sourceId: string, targetId: string) => splitListOrderId(sourceId).listKey === splitListOrderId(targetId).listKey,
    []
  );
  const onCommit = useCallback((next: string[], sourceId: string) => {
    const {
      orderLists: lists,
      orderPrefs: prefs,
      updateOrderPrefs: setPrefs,
      updateCustomOrders: setCustom,
    } = commitStateRef.current;
    const { listKey } = splitListOrderId(sourceId);
    const list = lists.get(listKey);
    if (!list) return;
    const nextRootIds = next
      .map(splitListOrderId)
      .filter((entry) => entry.listKey === listKey)
      .map((entry) => entry.sessionId);
    const full = commitShownOrder(
      list.order.map((session) => session.id),
      commitForkGroupOrder(list.rows, list.visible, nextRootIds)
    );
    setCustom((current) => ({ ...current, [listKey]: full }));
    if (listKey === 'favorites') {
      setSharedSidebarOrder(SIDEBAR_FAVORITE_PREFIX, full.slice(0, 100));
    }
    // Dragging in an activity-ordered list turns that list's mode to Custom.
    const kind = listKey === 'favorites' ? 'favorites' : 'sessions';
    if (prefs[kind] !== 'custom') setPrefs({ [kind]: 'custom' });
  }, []);
  return usePersistedListOrder('mixdog:session-sidebar-session-rows', visibleOrderIds, {
    accepts,
    onCommit,
  });
}

/** Boot-metrics stages of the Recent surface. */
export function useSidebarBootSurface(open: boolean, sessionsReady: boolean) {
  useLayoutEffect(() => {
    if (!open) return;
    beginBootSurface('session-sidebar', 'recent');
    reportBootSurfaceStage('session-sidebar', 'recent', 'module');
    reportBootSurfaceReady('session-sidebar', 'recent', 'shell');
  }, [open]);
  useLayoutEffect(() => {
    if (!open || !sessionsReady) return;
    reportBootSurfaceStage('session-sidebar', 'recent', 'data');
  }, [open, sessionsReady]);
}
