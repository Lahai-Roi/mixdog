import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { getMediaSessionEpoch, subscribeMediaSession } from './remote-media-session-state';
import { useSurfaceActive } from './surface-activity';

/** Changes whenever the media session does; list it in the dependencies of an
 *  effect that calls `previewProjectFile` to re-resolve after a reconnect. */
export function useMediaSessionEpoch(): number {
  return useSyncExternalStore(subscribeMediaSession, getMediaSessionEpoch, getMediaSessionEpoch);
}

export type BlobUrlOwner = {
  onLeaseReleased(url: string): void;
};

const REVOKED_BLOB_HISTORY_LIMIT = 1024;
export const liveBlobUrlOwners = new Map<string, BlobUrlOwner>();
export const revokedBlobUrls = new Set<string>();
export const heldBlobUrls = new Map<string, number>();

export function recordRevokedBlobUrl(url: string): void {
  revokedBlobUrls.delete(url);
  revokedBlobUrls.add(url);
  if (revokedBlobUrls.size > REVOKED_BLOB_HISTORY_LIMIT) {
    const oldest = revokedBlobUrls.values().next().value;
    if (oldest !== undefined) revokedBlobUrls.delete(oldest);
  }
}

export function isManagedBlobUrl(url: string): boolean {
  return liveBlobUrlOwners.has(url) || revokedBlobUrls.has(url);
}

/** Pins a live remote preview `blob:` URL while an active view displays it.
 *  Returns `null` when `url` is a `blob:` URL not currently live in the cache. */
export function retainBlobPreviewUrl(url: string): (() => void) | null {
  if (!url?.startsWith('blob:')) return () => {};
  const owner = liveBlobUrlOwners.get(url);
  if (!owner) return null;
  heldBlobUrls.set(url, (heldBlobUrls.get(url) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (heldBlobUrls.get(url) ?? 1) - 1;
    if (count > 0) {
      heldBlobUrls.set(url, count);
      return;
    }
    heldBlobUrls.delete(url);
    owner.onLeaseReleased(url);
  };
}

export interface BlobPreviewLeaseController {
  /** Acquires a synchronous lease for `url` across async resolution until React commits. */
  hold(url: string): void;
  /** Releases any pending uncommitted lease (e.g., on reload or cancellation). */
  releasePending(): void;
}

/** Holds a cache lease for a remote preview `blob:` URL while this surface is active;
 *  calls `onRevoked` if a managed blob URL was revoked before or after render.
 *  Callers resolving previews asynchronously can call `hold(url)` synchronously upon
 *  settlement so the blob stays pinned until React commits the active lease. */
export function useBlobPreviewLease(url: string, onRevoked: () => void): BlobPreviewLeaseController {
  const surfaceActive = useSurfaceActive();
  const managedUrlRef = useRef('');
  const onRevokedRef = useRef(onRevoked);
  onRevokedRef.current = onRevoked;
  const mountedRef = useRef(true);
  const activeLeaseRef = useRef<{ url: string; release: () => void } | null>(null);
  const pendingLeaseRef = useRef<{ url: string; release: () => void } | null>(null);
  if (url && isManagedBlobUrl(url)) managedUrlRef.current = url;

  const releasePending = useCallback(() => {
    const pending = pendingLeaseRef.current;
    if (!pending) return;
    pendingLeaseRef.current = null;
    pending.release();
  }, []);

  const hold = useCallback((nextUrl: string) => {
    const previous = pendingLeaseRef.current;
    if (!mountedRef.current || !nextUrl?.startsWith('blob:')) {
      if (previous) {
        pendingLeaseRef.current = null;
        previous.release();
      }
      return;
    }
    if (isManagedBlobUrl(nextUrl)) managedUrlRef.current = nextUrl;
    if (previous?.url === nextUrl) return;
    let nextPending: { url: string; release: () => void } | null = null;
    if (activeLeaseRef.current?.url !== nextUrl) {
      const release = retainBlobPreviewUrl(nextUrl);
      if (release) nextPending = { url: nextUrl, release };
    }
    pendingLeaseRef.current = nextPending;
    if (previous) previous.release();
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      releasePending();
    };
  }, [releasePending]);

  useLayoutEffect(() => {
    if (!url?.startsWith('blob:')) {
      activeLeaseRef.current = null;
      return;
    }
    if (isManagedBlobUrl(url)) managedUrlRef.current = url;
    if (!surfaceActive) {
      activeLeaseRef.current = null;
      if (pendingLeaseRef.current?.url === url) releasePending();
      return;
    }
    const release = retainBlobPreviewUrl(url);
    if (release) {
      activeLeaseRef.current = { url, release };
      if (pendingLeaseRef.current?.url === url) releasePending();
      return () => {
        if (activeLeaseRef.current?.release === release) activeLeaseRef.current = null;
        release();
      };
    }
    activeLeaseRef.current = null;
    if (pendingLeaseRef.current?.url === url) releasePending();
    if (managedUrlRef.current === url) onRevokedRef.current();
  }, [url, surfaceActive, releasePending]);

  useLayoutEffect(() => {
    if (pendingLeaseRef.current?.url === url) releasePending();
  });

  return useMemo(() => ({ hold, releasePending }), [hold, releasePending]);
}
