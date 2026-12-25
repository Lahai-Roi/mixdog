import { useSyncExternalStore } from 'react';
import {
  isMobileRemoteSurface,
  isPhoneSurfaceMarked,
  isWideTouchRemoteSurface,
  subscribeMobileSurface,
} from './mobile-surface-dom';
export { isMobileBudgetSurface } from './mobile-budget-surface';
export {
  installMobileSurfaceMarker,
  isIOSWebSurface,
  isInstalledMobileWebAppSurface,
  isInstalledWebAppSurface,
  isMobileDeviceSurface,
  isMobileRemoteSurface,
  isPhoneSurfaceMarked,
  isWideTouchRemoteSurface,
  markDirectBrowserSurface,
  subscribeMobileSurface,
} from './mobile-surface-dom';

function subscribePhoneMarker(listener: () => void): () => void {
  // The document's own realm: the observer must come from the window that owns the root.
  const Observer = (document.defaultView as Window & typeof globalThis).MutationObserver;
  const observer = new Observer(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mixdog-mobile-tabs'] });
  return () => observer.disconnect();
}

/** Reactive `isPhoneSurfaceMarked()`: follows the marker as the layout flips. */
export function usePhoneSurfaceMarked(): boolean {
  return useSyncExternalStore(subscribePhoneMarker, isPhoneSurfaceMarked, () => false);
}

/** Reactive `isMobileRemoteSurface()`: re-renders on rotation / window resize. */
export function useMobileRemoteSurface(): boolean {
  return useSyncExternalStore(subscribeMobileSurface, isMobileRemoteSurface, () => false);
}

export function useWideTouchRemoteSurface(): boolean {
  return useSyncExternalStore(subscribeMobileSurface, isWideTouchRemoteSurface, () => false);
}
