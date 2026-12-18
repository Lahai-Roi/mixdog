import { useSyncExternalStore } from 'react';

const SEGMENTS_KEY = 'mixdog.desktop.island-git-segments.v1';
const CHANGE_EVENT = 'mixdog:island-git-segments-changed';
let fallbackShown = false;

/** Whether the island above the composer carries its Git group (branch,
 *  changed files, worktree and the git action); off unless turned on. */
export function getIslandGitSegments(): boolean {
  try {
    const stored = window.localStorage.getItem(SEGMENTS_KEY);
    if (stored === 'shown' || stored === 'hidden') fallbackShown = stored === 'shown';
  } catch {
    // Desktop-local preferences degrade to the in-memory value.
  }
  return fallbackShown;
}

export function setIslandGitSegments(shown: boolean): boolean {
  fallbackShown = shown;
  let persisted = false;
  try {
    window.localStorage.setItem(SEGMENTS_KEY, shown ? 'shown' : 'hidden');
    persisted = true;
  } catch {
    // The current renderer still applies the in-memory preference.
  }
  try {
    window.dispatchEvent(new window.Event(CHANGE_EVENT));
  } catch {
    // Non-browser imports keep the in-memory preference only.
  }
  return persisted;
}

export function subscribeIslandGitSegments(listener: () => void): () => void {
  const onChange = () => listener();
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}

/** This device's Display → Composer → Git segments switch. */
export function useIslandGitSegments(): boolean {
  return useSyncExternalStore(subscribeIslandGitSegments, getIslandGitSegments, () => false);
}
