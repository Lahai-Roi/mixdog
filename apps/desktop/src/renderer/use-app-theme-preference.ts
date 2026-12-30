import { useLayoutEffect } from 'react';
import { applyDesktopThemePreference, getDesktopThemePreference } from './desktop-theme';
import { installHostDisplaySync } from './host-display-sync';
import { safeLocalStorage } from './local-storage';

/** Whether a skin is stored (desktop-skin.ts writes `{ id: 'none', … }` when it is turned off). */
function skinStored(): boolean {
  try {
    const stored = JSON.parse(safeLocalStorage()?.getItem('mixdog.desktop.skin.v1') || 'null') as {
      id?: unknown;
    } | null;
    return typeof stored?.id === 'string' && stored.id !== 'none';
  } catch {
    return false;
  }
}

export function useAppThemePreference() {
  // Before the first paint: a theme boot.js could not paint (no boot snapshot)
  // never shows the default one first.
  useLayoutEffect(() => {
    let live = true;
    const systemTheme =
      typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    // Desktop theme is local; it never changes the engine/TUI preference.
    const applyStoredPreference = () => {
      const preference = getDesktopThemePreference();
      if (!preference) return false;
      applyDesktopThemePreference(preference);
      return true;
    };
    const handleSystemThemeChange = () => {
      if (live && getDesktopThemePreference() === 'system') applyStoredPreference();
    };
    systemTheme?.addEventListener('change', handleSystemThemeChange);
    if (!applyStoredPreference()) applyDesktopThemePreference('dark');
    if (skinStored() || document.documentElement.hasAttribute('data-mixdog-skin')) {
      void import('./desktop-skin').then((module) => module.applyStoredSkin()).catch(() => {});
    }
    // A paired browser with no theme/language of its own follows the host PC.
    const stopHostDisplaySync = installHostDisplaySync();
    return () => {
      live = false;
      stopHostDisplaySync();
      systemTheme?.removeEventListener('change', handleSystemThemeChange);
    };
  }, []);
}
