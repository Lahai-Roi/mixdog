import { useSyncExternalStore } from 'react';
import { nativeAppInfo } from '../shared/native-app';
import { remoteWindowInfo } from '../shared/remote-window';
import {
  isIosDevice,
  isPhoneDevice,
  isTouchDevice,
  readSurfaceProbe,
  SURFACE_TABLET_PHONE_MAX_WIDTH,
  UNFOLDED_FOLDABLE_VIEWPORT_QUERY,
  usesPhoneLayout,
} from '../shared/surface-class';
import { isRemoteBrowserRenderer } from './remote-ui-projection';
export { isMobileBudgetSurface } from './mobile-budget-surface';

/** A remote-browser-only check: false elsewhere, and false when probing the
 *  host environment throws. */
function inRemoteBrowser(read: () => boolean): boolean {
  if (!isRemoteBrowserRenderer()) return false;
  try {
    return read();
  } catch {
    return false;
  }
}

export function isIOSWebSurface(): boolean {
  return inRemoteBrowser(() => isIosDevice(readSurfaceProbe(navigator, window)));
}

/** Current layout viewport width (device-width on every browser). */
function surfaceViewportWidth(): number {
  return Number(window.innerWidth) || Number(document.documentElement.clientWidth) || 0;
}

/** True when the pre-paint phone marker is on the root. Desktop keyboard hints
 *  (also hidden by one CSS rule for static markup) key on this. */
export function isPhoneSurfaceMarked(): boolean {
  return document.documentElement.hasAttribute('data-mixdog-mobile-tabs');
}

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

// Tracks the unfolded layout width of windows carrying a stale Android `Mobile` UA,
// so opening the soft keyboard on the unfolded inner screen (which shrinks viewport
// height while keeping width unchanged) never flips back to phone layout, while
// folding directly to either portrait (~412px) or landscape (~915px) cover screen
// changes width and immediately clears the latch.
const unfoldedAndroidWindowWidthLatch = new WeakMap<Window, number>();
const UNFOLDED_WIDTH_DRIFT_TOLERANCE = 4;

function isAndroidMobileUa(userAgent: string): boolean {
  return /Android/iu.test(userAgent) && /Mobile/iu.test(userAgent);
}

/** Phone layout predicate (layout only; see `isRemoteHostRenderer` for the host role). */
export function isMobileRemoteSurface(): boolean {
  return inRemoteBrowser(() => {
    const probe = readSurfaceProbe(navigator, window);
    if (isAndroidMobileUa(probe.userAgent)) {
      if (probe.unfoldedFoldableViewport) {
        const width = surfaceViewportWidth();
        if (probe.unfoldedViewportMatch && width >= SURFACE_TABLET_PHONE_MAX_WIDTH) {
          unfoldedAndroidWindowWidthLatch.set(window, width);
        } else if (width > 0 && width < SURFACE_TABLET_PHONE_MAX_WIDTH) {
          unfoldedAndroidWindowWidthLatch.delete(window);
        }
        return usesPhoneLayout(probe, width);
      }
      const latchedWidth = unfoldedAndroidWindowWidthLatch.get(window);
      if (latchedWidth !== undefined) {
        const width = surfaceViewportWidth();
        if (
          width >= SURFACE_TABLET_PHONE_MAX_WIDTH &&
          Math.abs(width - latchedWidth) <= UNFOLDED_WIDTH_DRIFT_TOLERANCE
        ) {
          return usesPhoneLayout({ ...probe, unfoldedFoldableViewport: true }, width);
        }
        if (width > 0) unfoldedAndroidWindowWidthLatch.delete(window);
      }
    }
    return isPhoneDevice(probe) || usesPhoneLayout(probe, surfaceViewportWidth());
  });
}
/** Device class, independent of layout width: phones, tablets and other
 *  coarse-touch devices. Install/entry gates and the service worker key on
 *  this; the phone LAYOUT keys on `isMobileRemoteSurface` (width-based), so a
 *  landscape iPad gets the desktop layout yet is still an installable device. */
export function isMobileDeviceSurface(): boolean {
  return inRemoteBrowser(() => isTouchDevice(readSurfaceProbe(navigator, window)));
}

function subscribeFoldableViewportMedia(listener: () => void): () => void {
  try {
    const media = window.matchMedia?.(UNFOLDED_FOLDABLE_VIEWPORT_QUERY);
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', listener);
      return () => media.removeEventListener?.('change', listener);
    }
  } catch {
    /* matchMedia unsupported in synthetic environments */
  }
  return () => {};
}

/** Subscribe to anything that can flip the phone/tablet layout at runtime. */
export function subscribeMobileSurface(listener: () => void): () => void {
  const visual = window.visualViewport;
  const unsubMedia = subscribeFoldableViewportMedia(listener);
  window.addEventListener('resize', listener);
  window.addEventListener('orientationchange', listener);
  window.addEventListener('pageshow', listener);
  visual?.addEventListener('resize', listener);
  return () => {
    unsubMedia();
    window.removeEventListener('resize', listener);
    window.removeEventListener('orientationchange', listener);
    window.removeEventListener('pageshow', listener);
    visual?.removeEventListener('resize', listener);
  };
}

/** Reactive `isMobileRemoteSurface()`: re-renders on rotation / window resize. */
export function useMobileRemoteSurface(): boolean {
  return useSyncExternalStore(subscribeMobileSurface, isMobileRemoteSurface, () => false);
}

/** Wide touch remote surface (e.g. unfolded foldable / tablet >= 640px): desktop
 *  chrome rather than phone tabs, while still a touch mobile device. */
export function isWideTouchRemoteSurface(): boolean {
  return isMobileDeviceSurface() && !isMobileRemoteSurface();
}

export function useWideTouchRemoteSurface(): boolean {
  return useSyncExternalStore(subscribeMobileSurface, isWideTouchRemoteSurface, () => false);
}

export function isInstalledWebAppSurface(): boolean {
  return inRemoteBrowser(
    () =>
      window.matchMedia?.('(display-mode: standalone)').matches === true ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/** The relay UI is a phone/tablet installed app or a second PC's dedicated
 * Mixdog remote window (its own persistent container, opened on purpose) —
 * never a browser tab or a desktop-installed PWA. Every entry gate shares this
 * single predicate. */
export function isInstalledMobileWebAppSurface(): boolean {
  if (remoteWindowInfo() || nativeAppInfo()) return true;
  if (isDirectBrowserSurface()) return true;
  return isMobileDeviceSurface() && isInstalledWebAppSurface();
}

// Pairing v2: a browser tab (phone or PC) may hold a credential and run the
// app itself, with no install, once its host said it supports that. The mark
// lives in this origin's storage next to the credential it enables, so an old
// host (which never gets the mark) keeps the install-gated behaviour.
const DIRECT_BROWSER_KEY = 'mixdog.directBrowser';

/** Whether the mark is in storage now. */
export function markDirectBrowserSurface(): boolean {
  try {
    localStorage.setItem(DIRECT_BROWSER_KEY, '1');
    return localStorage.getItem(DIRECT_BROWSER_KEY) === '1';
  } catch {
    /* private or full storage: the tab cannot hold a credential either */
    return false;
  }
}

function isDirectBrowserSurface(): boolean {
  return inRemoteBrowser(() => localStorage.getItem(DIRECT_BROWSER_KEY) === '1');
}

/** Keeps the phone markers current across rotation/PWA restore. */
export function installMobileSurfaceMarker(): () => void {
  // Android fires visualViewport resize continuously while the URL bar collapses and the keyboard animates; toggling the marker recalculates the whole document, so sync is coalesced into one frame and writes the DOM only on change.
  let frame = 0;
  let appliedMobile: boolean | null = null;
  let appliedIOS: boolean | null = null;
  const apply = (): void => {
    const root = document.documentElement;
    if (!isMobileRemoteSurface()) {
      if (appliedMobile === false) return;
      appliedMobile = false;
      appliedIOS = null;
      root.removeAttribute('data-mixdog-mobile-tabs');
      root.removeAttribute('data-mixdog-ios-web');
      return;
    }
    const ios = isIOSWebSurface();
    if (appliedMobile !== true) root.setAttribute('data-mixdog-mobile-tabs', '');
    if (appliedIOS !== ios) {
      if (ios) root.setAttribute('data-mixdog-ios-web', '');
      else root.removeAttribute('data-mixdog-ios-web');
    }
    appliedMobile = true;
    appliedIOS = ios;
  };
  const sync = (): void => {
    if (frame !== 0) return;
    if (typeof window.requestAnimationFrame !== 'function') {
      apply();
      return;
    }
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      apply();
    });
  };
  apply();
  const visual = window.visualViewport;
  const unsubMedia = subscribeFoldableViewportMedia(sync);
  window.addEventListener('resize', sync);
  window.addEventListener('orientationchange', sync);
  window.addEventListener('pageshow', sync);
  visual?.addEventListener('resize', sync);
  return () => {
    unsubMedia();
    if (frame !== 0) window.cancelAnimationFrame?.(frame);
    frame = 0;
    window.removeEventListener('resize', sync);
    window.removeEventListener('orientationchange', sync);
    window.removeEventListener('pageshow', sync);
    visual?.removeEventListener('resize', sync);
  };
}
