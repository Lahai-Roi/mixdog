let loading: Promise<void> | null = null;
let loaded = false;

/** Whether math shown on this page has its styles; a page of a parser worker needs none. */
export function isKatexStylesLoaded(): boolean {
  return loaded || typeof document === 'undefined';
}

/** KaTeX's own stylesheet, for the page that shows the math: a parser worker's page has no styles of its own to load. It
 *  settles either way; one that failed is asked for again by the next math. */
export function loadKatexStyles(): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  loading ??= import('./katex-styles').then(
    () => {
      loaded = true;
    },
    () => {
      loading = null;
    }
  );
  return loading;
}
