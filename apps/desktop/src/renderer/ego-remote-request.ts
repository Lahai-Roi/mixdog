import { useSyncExternalStore } from 'react';

let open = false;
const listeners = new Set<() => void>();

const set = (next: boolean): void => {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
};

export const openEgoRemote = (): void => set(true);
export const closeEgoRemote = (): void => set(false);
export const egoRemoteOpen = (): boolean => open;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useEgoRemoteOpen(): boolean {
  return useSyncExternalStore(subscribe, egoRemoteOpen, egoRemoteOpen);
}
