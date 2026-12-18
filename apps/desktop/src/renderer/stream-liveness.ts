import { t } from './i18n';

export const STREAM_SILENCE_AFTER_MS = 8_000;

const STREAM_MODES = new Set(['requesting', 'thinking', 'model-thinking', 'responding']);

export type StreamLiveness = { kind: 'receiving' } | { kind: 'silent'; seconds: number };

/** `stamp` is the core's `lastStreamDeltaAt`, only a token that tells a new value from the one held; the silence is
 *  counted from `silentSince`, on this client's clock, so a clock that disagrees with the core's changes nothing. */
export type StreamAnchor = { stamp: number; silentSince: number };

export function anchorStreamDelta(
  held: StreamAnchor | null,
  lastStreamDeltaAt: unknown,
  lastStreamDeltaAgeMs: unknown,
  nowMs: number
): StreamAnchor | null {
  const stamp = Number(lastStreamDeltaAt);
  if (lastStreamDeltaAt == null || !Number.isFinite(stamp) || stamp <= 0) return null;
  if (held && held.stamp === stamp) return held;
  const age = Number(lastStreamDeltaAgeMs);
  return { stamp, silentSince: nowMs - (Number.isFinite(age) && age > 0 ? age : 0) };
}

export function streamLiveness(mode: string, anchor: StreamAnchor | null, nowMs: number): StreamLiveness | null {
  if (!anchor || !STREAM_MODES.has(mode)) return null;
  const silentMs = Math.max(0, nowMs - anchor.silentSince);
  if (silentMs < STREAM_SILENCE_AFTER_MS) return { kind: 'receiving' };
  return { kind: 'silent', seconds: Math.floor(silentMs / 1000) };
}

export function streamLivenessLabel(liveness: StreamLiveness | null): string {
  if (!liveness) return '';
  if (liveness.kind === 'receiving') return t('Receiving');
  return t('Waiting for data {{seconds}}s', { seconds: liveness.seconds });
}
