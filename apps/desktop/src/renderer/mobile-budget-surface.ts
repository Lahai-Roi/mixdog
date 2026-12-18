import { nativeAppInfo } from '../shared/native-app';
import { isPhoneDevice, isTouchDevice, readSurfaceProbe, usesPhoneLayout } from '../shared/surface-class';
import { isElectronRenderer, isRemoteBrowserRenderer } from './remote-ui-projection';

function inRemoteBrowser(read: () => boolean): boolean {
  if (!isRemoteBrowserRenderer()) return false;
  try {
    return read();
  } catch {
    return false;
  }
}

function surfaceViewportWidth(): number {
  return Number(window.innerWidth) || Number(document.documentElement.clientWidth) || 0;
}

/** True on mobile/tablet/installed-app renderer surfaces (including wide tablets and
 *  mobile device emulation), and always false in Electron desktop and regular desktop browsers. */
export function isMobileBudgetSurface(): boolean {
  if (isElectronRenderer()) return false;
  if (nativeAppInfo()) return true;
  try {
    if (typeof document !== 'undefined' && document.documentElement?.hasAttribute?.('data-mixdog-mobile-tabs')) {
      return true;
    }
  } catch {
    /* ignore unreadable document */
  }
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return inRemoteBrowser(() => {
    const probe = readSurfaceProbe(navigator, window);
    return isTouchDevice(probe) || isPhoneDevice(probe) || usesPhoneLayout(probe, surfaceViewportWidth());
  });
}
