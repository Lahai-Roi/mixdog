import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { bootBarrierOpen, holdBootSurface, reportBootSurfaceReady, reportBootSurfaceStage } from './boot-metrics';
import {
  isRemoteConnectionReady,
  subscribeRemoteConnectionState,
  subscribeRemoteReturn,
} from './remote-connection-state';
import { isRemoteHostRenderer } from './remote-ui-projection';
import { useSurfaceActive } from './surface-activity';
import { useEntryOnScreen } from './use-session-entry-trace';

export type NoticeProof = 'proven' | 'open' | 'asked';

export type NoticeProofEvent =
  | { type: 'reset'; linkReady: boolean }
  | { type: 'remote-return' }
  | { type: 'ask' }
  | { type: 'notice-cleared' };

export function initialNoticeProof(linkReady: boolean): NoticeProof {
  return linkReady ? 'proven' : 'open';
}

export function stepNoticeProof(proof: NoticeProof, event: NoticeProofEvent): NoticeProof {
  switch (event.type) {
    case 'reset':
      return initialNoticeProof(event.linkReady);
    case 'remote-return':
      return proof === 'proven' ? 'open' : proof;
    case 'ask':
      return proof === 'open' ? 'asked' : proof;
    case 'notice-cleared':
      return proof === 'asked' ? 'proven' : proof;
  }
}

export function isBootNoticeUsable({
  linkReady,
  ended,
  attemptNotice,
  proof,
}: {
  linkReady: boolean;
  ended: boolean;
  attemptNotice: boolean;
  proof: NoticeProof;
}): boolean {
  return linkReady && (ended || (attemptNotice && proof === 'proven'));
}

/** While the cover is up a session's surface is its visit's: a visit that loads again is not the one that painted. A
 *  conversation its pane let go and mounts again counts its visits anew, so `mount` tells the two apart. After the reveal
 *  nothing waits on it, and a session is reported once, whatever its visits. */
function bootSurfaceKey(bootKey: string, sessionId: string, mount: string, visit: number): string {
  return sessionId && bootBarrierOpen() ? `${sessionId}\n${mount}\n${visit}` : bootKey;
}

export function useBootConversationHold({
  bootKey,
  sessionId,
  visit,
  hidden,
  surfaceReady,
  readUnavailable,
  entryStalled,
  ended,
  ask,
}: {
  bootKey: string;
  sessionId: string;
  visit: number;
  hidden: boolean;
  surfaceReady: boolean;
  readUnavailable: boolean;
  entryStalled: boolean;
  ended: boolean;
  ask(): void;
}): void {
  // SurfaceActiveContext sits outside RetainedConversation so retaining or parking drops wants in the same commit.
  const surfaceActive = useSurfaceActive();
  const onScreen = useEntryOnScreen();
  const wants = surfaceActive && onScreen && !hidden;
  const remote = isRemoteHostRenderer();
  const remoteLinkReady = useSyncExternalStore(subscribeRemoteConnectionState, isRemoteConnectionReady, () => false);
  const linkReady = !remote || remoteLinkReady;
  const attemptNotice = readUnavailable || entryStalled;

  const scopeKey = `${sessionId}\n${visit}`;
  const [proofState, setProofState] = useState<{ key: string; proof: NoticeProof }>(() => ({
    key: scopeKey,
    proof: remote ? initialNoticeProof(linkReady) : 'proven',
  }));
  if (proofState.key !== scopeKey) {
    setProofState({ key: scopeKey, proof: remote ? initialNoticeProof(linkReady) : 'proven' });
  }
  const proof: NoticeProof = !remote
    ? 'proven'
    : proofState.key === scopeKey
      ? proofState.proof
      : initialNoticeProof(linkReady);

  useEffect(() => {
    if (!remote) return undefined;
    return subscribeRemoteReturn(() => {
      setProofState((current) => {
        const next = stepNoticeProof(current.proof, { type: 'remote-return' });
        return next === current.proof ? current : { key: current.key, proof: next };
      });
    });
  }, [remote]);

  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => {
    if (!remote) return;
    if (!attemptNotice && proof === 'asked') {
      setProofState((current) => {
        const next = stepNoticeProof(current.proof, { type: 'notice-cleared' });
        return next === current.proof ? current : { key: current.key, proof: next };
      });
      return;
    }
    if (attemptNotice && linkReady && proof === 'open' && bootBarrierOpen()) {
      setProofState((current) => {
        const next = stepNoticeProof(current.proof, { type: 'ask' });
        return next === current.proof ? current : { key: current.key, proof: next };
      });
      askRef.current();
    }
  }, [attemptNotice, linkReady, proof, remote]);

  const mount = useId();
  const usable = isBootNoticeUsable({ linkReady, ended, attemptNotice, proof });
  // A usable notice whose rows are ready still holds: the report below registers the surface, and only a hold drops it
  // when the conversation leaves before its paint.
  const holds = wants && (!usable || surfaceReady);
  useLayoutEffect(
    () => (holds ? holdBootSurface('conversation', bootSurfaceKey(bootKey, sessionId, mount, visit)) : undefined),
    [bootKey, sessionId, mount, visit, holds]
  );
  useEffect(() => {
    if (!wants || !surfaceReady) return undefined;
    const key = bootSurfaceKey(bootKey, sessionId, mount, visit);
    reportBootSurfaceStage('conversation', key, 'data');
    return reportBootSurfaceReady('conversation', key);
  }, [bootKey, sessionId, mount, visit, wants, surfaceReady]);
}
