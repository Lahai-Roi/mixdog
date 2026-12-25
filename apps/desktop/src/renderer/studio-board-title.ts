import { useEffect, useSyncExternalStore } from 'react';
import { t } from './i18n';
import type { StudioBoard } from './studio-boards';

const OPEN_BOARD_KEY = 'mixdog.studio.openBoard';

type StudioBoardsTitleSnapshot = {
  loaded: boolean;
  openId: string;
  boards: StudioBoard[];
};

type StudioBoardsImpl = {
  subscribe(listener: () => void): () => void;
  snapshot(): StudioBoardsTitleSnapshot;
  refresh(): void;
};

let impl: StudioBoardsImpl | null = null;
const pendingListeners = new Set<() => void>();
const wiredListeners = new Map<() => void, () => void>();
let loadingBoards = false;

function storedOpenId(): string {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(OPEN_BOARD_KEY) || '' : '';
  } catch {
    return '';
  }
}

const emptySnapshot: StudioBoardsTitleSnapshot = { loaded: false, openId: '', boards: [] };
let cachedPending: StudioBoardsTitleSnapshot | null = null;

export function registerStudioBoardsTitle(next: StudioBoardsImpl): void {
  impl = next;
  for (const listener of [...pendingListeners]) {
    pendingListeners.delete(listener);
    if (!wiredListeners.has(listener)) wiredListeners.set(listener, next.subscribe(listener));
    listener();
  }
}

function subscribeTitle(listener: () => void): () => void {
  if (impl) return impl.subscribe(listener);
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
    const off = wiredListeners.get(listener);
    if (off) {
      wiredListeners.delete(listener);
      off();
    }
  };
}

function readTitleSnapshot(): StudioBoardsTitleSnapshot {
  if (impl) return impl.snapshot();
  const openId = storedOpenId();
  if (!openId) return emptySnapshot;
  if (!cachedPending || cachedPending.openId !== openId) {
    cachedPending = { loaded: false, openId, boards: [] };
  }
  return cachedPending;
}

/** A Studio tab's title without pulling the Studio board store into boot when no board is open. */
export function useStudioBoardTitle(): string {
  const current = useSyncExternalStore(subscribeTitle, readTitleSnapshot, () => emptySnapshot);
  const pending = Boolean(current.openId) && !current.loaded;
  useEffect(() => {
    if (!pending) return;
    if (impl) {
      impl.refresh();
      return;
    }
    if (loadingBoards) return;
    loadingBoards = true;
    void import('./studio-boards')
      .then((mod) => mod.refreshStudioBoards(window.mixdogDesktop, { join: true }))
      .catch(() => {
        loadingBoards = false;
      });
  }, [pending]);
  if (!current.openId) return t('All');
  return current.boards.find((board) => board.id === current.openId)?.name ?? t('Studio');
}
