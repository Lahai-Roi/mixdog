// Remote web surface classification, shared by the classic boot script
// (i18n:sync prepends this file, transpiled, to public/boot.js) and the
// renderer (mobile-surface.ts), so the first paint and the mounted app pick
// the same phone/desktop layout. No imports: it must run as a plain script.

/** What the classifier reads from the browser. */
export interface SurfaceProbe {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  /** `(pointer: coarse)` matches. */
  coarsePointer: boolean;
  /** True when an Android device currently spans a foldable/tablet-sized surface
   *  on both axes (e.g. a foldable launched on its cover screen whose WebView UA
   *  still carries `Mobile` after unfolding). */
  unfoldedFoldableViewport?: boolean;
  /** True only when the live viewport itself matches `UNFOLDED_FOLDABLE_VIEWPORT_QUERY`
   *  (excludes stale `window.screen` metrics during a fold transition). */
  unfoldedViewportMatch?: boolean;
}

/** Tablets (iPad, Android tablets) and split-view/slide-over windows below this
 *  layout width use the phone layout; wider ones get the desktop layout. */
export const SURFACE_TABLET_PHONE_MAX_WIDTH = 640;
/** Minimum viewport height alongside `SURFACE_TABLET_PHONE_MAX_WIDTH` to distinguish
 *  an unfolded foldable from a landscape bar phone (~360–450px tall). */
export const SURFACE_FOLDABLE_MIN_HEIGHT = 560;
/** Android `sw600dp` short-side floor and near-square aspect ceiling used to recognize
 *  an unfolded foldable display from `window.screen` even while an IME shrinks height. */
export const SURFACE_FOLDABLE_SCREEN_SHORT_SIDE = 600;
export const SURFACE_FOLDABLE_MAX_SCREEN_ASPECT = 1.6;
export const UNFOLDED_FOLDABLE_VIEWPORT_QUERY = `(min-width: ${SURFACE_TABLET_PHONE_MAX_WIDTH}px) and (min-height: ${SURFACE_FOLDABLE_MIN_HEIGHT}px) and (max-aspect-ratio: 8/5) and (min-aspect-ratio: 5/8)`;
/** Unidentified coarse-pointer touch devices follow the usual tablet cut-off. */
export const SURFACE_COARSE_TOUCH_PHONE_MAX_WIDTH = 768;
export function readSurfaceProbe(
  nav: { userAgent?: string; platform?: string; maxTouchPoints?: number },
  win: { matchMedia?: (query: string) => { matches: boolean }; screen?: { width?: number; height?: number } }
): SurfaceProbe {
  let coarsePointer = false;
  let wideSquareViewport = false;
  try {
    coarsePointer = win.matchMedia?.('(pointer: coarse)').matches === true;
    wideSquareViewport = win.matchMedia?.(UNFOLDED_FOLDABLE_VIEWPORT_QUERY).matches === true;
  } catch {
    coarsePointer = false;
    wideSquareViewport = false;
  }
  let unfoldedScreen = false;
  try {
    const sw = Number(win.screen?.width) || 0;
    const sh = Number(win.screen?.height) || 0;
    if (sw > 0 && sh > 0) {
      const shortSide = Math.min(sw, sh);
      const longSide = Math.max(sw, sh);
      unfoldedScreen =
        shortSide >= SURFACE_FOLDABLE_SCREEN_SHORT_SIDE && longSide / shortSide <= SURFACE_FOLDABLE_MAX_SCREEN_ASPECT;
    }
  } catch {
    unfoldedScreen = false;
  }
  return {
    userAgent: String(nav.userAgent || ''),
    platform: String(nav.platform || ''),
    maxTouchPoints: Number(nav.maxTouchPoints) || 0,
    coarsePointer,
    unfoldedFoldableViewport: wideSquareViewport || unfoldedScreen,
    unfoldedViewportMatch: wideSquareViewport,
  };
}

/** iPhone, iPod and iPad, including the desktop-class MacIntel iPad UA. */
export function isIosDevice(probe: SurfaceProbe): boolean {
  return /iPad|iPhone|iPod/iu.test(probe.userAgent) || (probe.platform === 'MacIntel' && probe.maxTouchPoints > 1);
}

/** Phones keep the phone layout in both orientations, except Android foldables
 *  whose WebView UA still carries `Mobile` from a cover-screen launch after unfolding. */
export function isPhoneDevice(probe: SurfaceProbe): boolean {
  if (/iPhone|iPod/iu.test(probe.userAgent)) return true;
  if (/Android/iu.test(probe.userAgent) && /Mobile/iu.test(probe.userAgent)) {
    return !probe.unfoldedFoldableViewport;
  }
  return false;
}
/** Device class, independent of layout width: phones, tablets and other
 *  coarse-touch devices (install/entry gates key on this). */
export function isTouchDevice(probe: SurfaceProbe): boolean {
  if (/iPhone|iPod|Android/iu.test(probe.userAgent) || isIosDevice(probe)) return true;
  return probe.maxTouchPoints > 0 && probe.coarsePointer;
}

/** Phone LAYOUT for a layout `width` in CSS px: phones always, tablets and
 *  coarse-touch devices below their cut-off. Touch laptops report a fine
 *  primary pointer and never qualify. */
export function usesPhoneLayout(probe: SurfaceProbe, width: number): boolean {
  if (isPhoneDevice(probe)) return true;
  if (probe.maxTouchPoints <= 0 || !width) return false;
  if (isIosDevice(probe) || /Android/iu.test(probe.userAgent)) return width < SURFACE_TABLET_PHONE_MAX_WIDTH;
  if (!probe.coarsePointer) return false;
  return width < SURFACE_COARSE_TOUCH_PHONE_MAX_WIDTH;
}
