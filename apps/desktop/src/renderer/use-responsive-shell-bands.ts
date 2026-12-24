import { useEffect, useState } from 'react';
import { useMobileRemoteSurface, useWideTouchRemoteSurface } from './mobile-surface';

/** The two shell bands, named once for script. The stylesheets repeat the same
 *  widths as literals (760/761px and 940px) because a media query cannot read
 *  a custom property; keep both sides in step. */
export const NARROW_SHELL_QUERY = '(max-width: 760px)';
export const BOTTOM_SHEET_QUERY = '(max-width: 940px)';
/** A touch layout: no pointer that could hover the prompt rail. */
export const TOUCH_POINTER_QUERY = 'not all and (pointer: fine)';

export function useMediaBand(queryText: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia?.(queryText).matches === true);
  useEffect(() => {
    const query = window.matchMedia?.(queryText);
    if (!query) return undefined;
    const onChange = (): void => setMatches(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [queryText]);
  return matches;
}

/** Whether the side panels are overlays under the both-folding policy: a phone at any width, and a narrow window except
 *  on a wide touch screen (an unfolded foldable), which docks its sidebar. */
export function useOverlaySidePanels(): boolean {
  const narrow = useMediaBand(NARROW_SHELL_QUERY);
  const phone = useMobileRemoteSurface();
  const wideTouchRemote = useWideTouchRemoteSurface();
  return phone || (narrow && !wideTouchRemote);
}

export function useResponsiveShellBands() {
  const overlaySidePanels = useOverlaySidePanels();
  const bottomSheetBand = useMediaBand(BOTTOM_SHEET_QUERY);

  useEffect(() => {
    const root = document.documentElement;
    let settleTimer = 0;
    const onResize = (): void => {
      root.classList.add('mx-window-resizing');
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        root.classList.remove('mx-window-resizing');
        settleTimer = 0;
      }, 180);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.clearTimeout(settleTimer);
      root.classList.remove('mx-window-resizing');
    };
  }, []);

  return { overlaySidePanels, bottomSheetBand };
}
