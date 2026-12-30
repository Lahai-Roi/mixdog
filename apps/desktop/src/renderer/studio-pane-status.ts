// The Studio's status over time: the heartbeat of a running job's tile
// (studio-gallery.tsx), and the pane's one ready report once its surface is settled.
import { useEffect, useState } from 'react';
import { reportStudioLoadStage } from './renderer-load-metrics';
import type { MediaKind } from './studio-support';
import { useSurfaceActive } from './surface-activity';

/** A running job's tile prints an elapsed clock, so it needs a heartbeat
 *  (polling alone updates it only every 1.5s, which read as a stalled timer).
 *  Called by that tile alone: the caller re-renders at every beat. */
export function useStudioJobClock(running: boolean): void {
  const active = useSurfaceActive();
  const [, setProgressTick] = useState(0);
  useEffect(() => {
    if (!active || !running) return undefined;
    const timer = window.setInterval(() => setProgressTick((value) => value + 1), 500);
    return () => window.clearInterval(timer);
  }, [active, running]);
}

/** The composer shows the model and the options a run would send from its first frame, so only the loads are
 *  waited for. */
export function useStudioReadyReport({
  active,
  gridMotionReady,
  gallerySettled,
  catalogSettled,
  kindsOffered,
  kind,
  bootMetricToken,
  onReady,
}: {
  active: boolean;
  gridMotionReady: boolean;
  gallerySettled: boolean;
  catalogSettled: boolean;
  kindsOffered: readonly MediaKind[];
  kind: MediaKind;
  bootMetricToken: number;
  /** Read when ready (a ref: the caller's callback changes every render). */
  onReady: { current?: () => void };
}): void {
  const kindSettled = kindsOffered.length === 0 || kindsOffered.includes(kind);
  const studioSurfaceReady = active && gridMotionReady && gallerySettled && catalogSettled && kindSettled;
  // biome-ignore lint/correctness/useExhaustiveDependencies: onReady is a ref
  useEffect(() => {
    if (!studioSurfaceReady) return;
    reportStudioLoadStage('shell', '', false, bootMetricToken);
    reportStudioLoadStage('interactive', '', true, bootMetricToken);
    onReady.current?.();
  }, [bootMetricToken, studioSurfaceReady]);
}
