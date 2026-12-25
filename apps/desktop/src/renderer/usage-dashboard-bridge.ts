import type { UsageApi, UsageDashboardSnapshot } from './usage-dashboard-store';

export const USAGE_DASHBOARD_CACHE_KEY = 'mixdog.desktop.sidebar-usage.v1';

const EMPTY_USAGE_DASHBOARD_SNAPSHOT: UsageDashboardSnapshot = {
  dashboard: {},
  refreshedAt: 0,
  loading: false,
  status: 'idle',
};

type UsageDashboardStoreImpl = {
  getSnapshot(): UsageDashboardSnapshot;
  subscribeCache(listener: () => void): () => void;
};

let storeImpl: UsageDashboardStoreImpl | null = null;
const pendingListeners = new Set<() => void>();
const wiredListeners = new Map<() => void, () => void>();
let loadingStore = false;

function hasCachedDashboard(): boolean {
  try {
    return Boolean(typeof localStorage !== 'undefined' && localStorage.getItem(USAGE_DASHBOARD_CACHE_KEY));
  } catch {
    return false;
  }
}

export function loadUsageDashboardStore(): Promise<typeof import('./usage-dashboard-store')> {
  loadingStore = true;
  return import('./usage-dashboard-store');
}

export function registerUsageDashboardStore(impl: UsageDashboardStoreImpl): void {
  storeImpl = impl;
  for (const listener of [...pendingListeners]) {
    pendingListeners.delete(listener);
    if (!wiredListeners.has(listener)) {
      wiredListeners.set(listener, impl.subscribeCache(listener));
    }
    listener();
  }
}

export function getUsageDashboardSnapshot(): UsageDashboardSnapshot {
  return storeImpl ? storeImpl.getSnapshot() : EMPTY_USAGE_DASHBOARD_SNAPSHOT;
}

export function subscribeUsageDashboardCache(listener: () => void): () => void {
  if (storeImpl) {
    return storeImpl.subscribeCache(listener);
  }
  pendingListeners.add(listener);
  if (!loadingStore && hasCachedDashboard()) {
    void loadUsageDashboardStore().catch(() => undefined);
  }
  return () => {
    pendingListeners.delete(listener);
    const off = wiredListeners.get(listener);
    if (off) {
      wiredListeners.delete(listener);
      off();
    }
  };
}

export type { UsageApi, UsageDashboardSnapshot };
