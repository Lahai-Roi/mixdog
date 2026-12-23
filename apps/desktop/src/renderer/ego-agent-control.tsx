import { Eye, Hand } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  EGO_BLOCKED_MESSAGE,
  EGO_DISABLED_MESSAGE,
  EGO_LOBBY_MESSAGE,
  EGO_NOT_RUNNING_MESSAGE,
  EGO_TAB_GONE_MESSAGE,
  EGO_UNAVAILABLE_MESSAGE,
  EGO_VIEW_ONLY_MESSAGE,
} from '../shared/ego-remote';
import { t } from './i18n';
import { REMOTE_CONNECTION_READY_EVENT, STREAM_RENEW_MS, type StreamFrameMeta } from './use-remote-browser-stream';

/** The host's Ego Lite message in this device's language; any other text as it came. */
export function egoNoticeText(message: string): string {
  switch (message) {
    case EGO_LOBBY_MESSAGE:
      return t('Ego Lite is ready. Choose a tab above or enter an address.');
    case EGO_BLOCKED_MESSAGE:
      return t('This page cannot be shown here.');
    case EGO_NOT_RUNNING_MESSAGE:
      return t('Ego Lite is not running on this PC.');
    case EGO_UNAVAILABLE_MESSAGE:
      return t('Ego Lite could not be reached on this PC.');
    case EGO_DISABLED_MESSAGE:
      return t('Ego Lite remote access is turned off on this PC.');
    case EGO_TAB_GONE_MESSAGE:
      return t('This Ego Lite tab is no longer open.');
    default:
      return message;
  }
}

/** Control of one page, asked for or held by this device: `grant` is what the host knows it by. */
type Claim = { streamId: string; grant: string };

const newGrant = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Whether this device may drive the Ego Lite page it shows. An agent's page is view-only until the host answers this
 *  device's request, and again once control is returned, refused, or the page is no longer in view here. */
export function useEgoAgentControl({
  api,
  active,
  streamId,
  owner,
  agent,
  notShown,
  failure,
}: {
  api: typeof window.mixdogDesktop;
  active: boolean;
  streamId: string;
  /** The tab list's task name: known before the first frame. */
  owner: string | undefined;
  agent: StreamFrameMeta['agent'];
  /** The page became one that is not shown here: the host has ended control with it. */
  notShown: boolean;
  failure(message: string): void;
}) {
  /** The newest claim: an answer to any other no longer counts. */
  const claim = useRef<Claim | null>(null);
  const [asking, setAsking] = useState(false);
  const [held, setHeld] = useState<Claim | null>(null);
  /** Beside the input queue: a return must go out even as the page's input ends. An agent's page keeps its size. */
  const send = useCallback(
    async (egoControl: 'take' | 'keep' | 'return', { streamId: id, grant }: Claim): Promise<void> => {
      const size = { width: 800, height: 600, deviceScaleFactor: 1 };
      await api?.remoteBrowserControl?.(id, { type: 'viewport', ...size, egoControl, egoGrant: grant });
    },
    [api]
  );
  const giveBack = useCallback(() => {
    const mine = claim.current;
    if (!mine) return;
    claim.current = null;
    setAsking(false);
    setHeld(null);
    // Unheard, the host ends it by itself once it is not kept.
    send('return', mine).catch(() => {});
  }, [send]);
  const request = () => {
    if (claim.current) return;
    const mine = { streamId, grant: newGrant() };
    claim.current = mine;
    setAsking(true);
    send('take', mine).then(
      () => {
        if (claim.current !== mine) {
          send('return', mine).catch(() => {});
          return;
        }
        setAsking(false);
        setHeld(mine);
      },
      (error: unknown) => {
        if (claim.current !== mine) return;
        giveBack();
        failure(error instanceof Error ? error.message : String(error));
      }
    );
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: another page, or a pane no longer shown, is the trigger; control never carries over to it.
  useEffect(() => giveBack, [giveBack, streamId, active]);
  useEffect(() => {
    if (notShown) giveBack();
  }, [notShown, giveBack]);
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === 'hidden') giveBack();
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener(REMOTE_CONNECTION_READY_EVENT, giveBack);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener(REMOTE_CONNECTION_READY_EVENT, giveBack);
    };
  }, [giveBack]);
  useEffect(() => {
    if (!held) return undefined;
    const timer = window.setInterval(() => {
      send('keep', held).catch(() => {
        if (claim.current === held) giveBack();
      });
    }, STREAM_RENEW_MS);
    return () => window.clearInterval(timer);
  }, [held, send, giveBack]);
  const watching = agent !== undefined || owner !== undefined;
  const grant = held?.streamId === streamId ? held.grant : '';
  return {
    /** An agent's page is shown. */
    watching,
    asking,
    /** Goes with every input to the page; empty while it is only watched. */
    grant,
    viewOnly: watching && !grant,
    request,
    giveBack,
    /** The host refused an input because control is not (or no longer) here: the bar says so, not an error. */
    refused: useCallback(
      (message: string): boolean => {
        if (!message.includes(EGO_VIEW_ONLY_MESSAGE)) return false;
        giveBack();
        return true;
      },
      [giveBack]
    ),
  };
}

/** The bar under an agent's page: what it is, and the one button that takes page control or returns it. */
export function EgoAgentBar({
  driving,
  asking,
  onRequest,
  onReturn,
}: {
  driving: boolean;
  asking: boolean;
  onRequest(): void;
  onReturn(): void;
}) {
  const Icon = driving ? Hand : Eye;
  return (
    <div className="browser-remote-agent" data-driving={driving}>
      <Icon size={16} aria-hidden="true" />
      <span role="status">{driving ? t('You are in control. The agent keeps working.') : t('View only')}</span>
      <button type="button" disabled={asking} onClick={driving ? onReturn : onRequest}>
        {driving ? t('Return control') : t('Request control')}
      </button>
    </div>
  );
}
