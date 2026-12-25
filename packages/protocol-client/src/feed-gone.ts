import type { ClientErrorDetail } from './api.ts';

/** The client's own set (`FEED_GONE`, client.ts), held to it by test/feed-gone.test.ts: the recorded chat fixtures pin the bytes of
 *  client.ts, so the export stands here. */
export const FEED_GONE_REASONS: ReadonlySet<string> = new Set([
  'threadNotFound',
  'storeDamaged',
  'permissionDenied',
  'capabilityUnavailable',
  'methodNotFound',
  'invalidParams',
]);

/** Whether `detail` is the core's final refusal of a feed: the client gives the feed up instead of asking again. */
export const isFeedGone = (detail: ClientErrorDetail): boolean =>
  detail.kind === 'rpc' && detail.reason !== undefined && FEED_GONE_REASONS.has(detail.reason);
