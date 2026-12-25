import { startTransition, useEffect, useState } from 'react';
import type { PaneSideDockDiff } from './pane-side-dock-model';

const PANE_DOCK_DIFF_RETAIN_MS = 1_500;

export function useRetainedDiff(diff: PaneSideDockDiff | null): PaneSideDockDiff | null {
  const [retained, setRetained] = useState<PaneSideDockDiff | null>(diff);
  useEffect(() => {
    if (diff) {
      setRetained(diff);
      return undefined;
    }
    let lastInputAt = performance.now();
    const noteInput = () => {
      lastInputAt = performance.now();
    };
    document.addEventListener('keydown', noteInput, true);
    document.addEventListener('input', noteInput, true);
    let timer = 0;
    const stopListening = () => {
      document.removeEventListener('keydown', noteInput, true);
      document.removeEventListener('input', noteInput, true);
    };
    const attempt = () => {
      const quietFor = performance.now() - lastInputAt;
      if (quietFor < PANE_DOCK_DIFF_RETAIN_MS) {
        timer = window.setTimeout(attempt, PANE_DOCK_DIFF_RETAIN_MS - quietFor);
        return;
      }
      timer = 0;
      stopListening();
      startTransition(() => setRetained(null));
    };
    timer = window.setTimeout(attempt, PANE_DOCK_DIFF_RETAIN_MS);
    return () => {
      stopListening();
      window.clearTimeout(timer);
    };
  }, [diff]);
  return retained;
}
