import { useEffect, useState, useSyncExternalStore, type ComponentProps } from 'react';
import type {
  subscribeBrowserApprovals as SubscribeBrowserApprovalsFn,
  BrowserApprovalAnswer,
  BrowserApprovalPrompt,
} from './browser-approval-protocol';
import { currentPcCoreClient } from './core-direct/pc-client-bridge';
import { setBrowserApprovalSessionIds, setHostBrowserApprovalSessionIds } from './browser-approval-marks';
import { showDesktopToast } from './desktop-toasts';
import { deferredModule, useDeferredLoad, useDeferredModule } from './deferred-module';
import { t } from './i18n';
import { LoadFailureNotice } from './load-failure';
import type * as BrowserApprovalHostModule from './BrowserApprovalHost';

const browserApprovalProtocolModule = deferredModule(() => import('./browser-approval-protocol'));

let queue: BrowserApprovalPrompt[] = [];
const listeners = new Set<() => void>();
export const surfaceOf = (prompt: BrowserApprovalPrompt) => prompt.surfaceSessionId || prompt.sessionId;
const notify = () => {
  setBrowserApprovalSessionIds(queue.flatMap((prompt) => [surfaceOf(prompt), prompt.sessionId]));
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const drop = (id: string) => {
  const next = queue.filter((entry) => entry.id !== id);
  if (next.length === queue.length) return;
  queue = next;
  notify();
};
const readQueue = () => queue;

/** The browser approvals docked in `sessionId`'s chat. */
export function useBrowserApprovals(sessionId: string): BrowserApprovalPrompt[] {
  const waiting = useSyncExternalStore(subscribe, readQueue, readQueue);
  return sessionId ? waiting.filter((prompt) => surfaceOf(prompt) === sessionId || prompt.sessionId === sessionId) : [];
}

const protocolAnswers = new Map<string, BrowserApprovalAnswer>();

export function answerBrowserApproval(
  prompt: BrowserApprovalPrompt,
  decision: 'once' | 'session' | 'always' | 'deny',
  reason = ''
): void {
  const viaCore = protocolAnswers.get(prompt.id);
  if (viaCore) {
    if (viaCore(decision, reason || undefined)) {
      protocolAnswers.delete(prompt.id);
      drop(prompt.id);
    }
    return;
  }
  drop(prompt.id);
  void window.mixdogDesktop?.browserApprovalDecide?.(prompt.id, decision, reason || undefined);
}

/** Listens for browser-action approvals and notices that a grant failed to
 *  save. It renders nothing: a prompt docks in its own chat when that chat is
 *  open, and otherwise only marks its session (see browser-approval-marks). */
export function BrowserApprovalHost({
  client: given,
}: {
  client?: Parameters<typeof SubscribeBrowserApprovalsFn>[0] | null;
} = {}) {
  const [current, setCurrent] = useState(() => currentPcCoreClient());
  useEffect(() => {
    const refresh = () => setCurrent(currentPcCoreClient());
    refresh();
    return window.mixdogDesktop?.sections?.subscribe((push) => {
      if (push.kind === 'status' || (push.kind === 'replace' && push.stage === 'commit')) refresh();
    });
  }, []);
  const client = given === undefined ? current : given;
  const protocolMod = useDeferredModule(browserApprovalProtocolModule, { retry: true, load: Boolean(client) });
  useEffect(() => {
    if (!client || !protocolMod) return;
    return protocolMod.subscribeBrowserApprovals(
      client,
      (prompt, viaCore) => {
        protocolAnswers.set(prompt.id, viaCore);
        queue = [...queue.filter((entry) => entry.id !== prompt.id), prompt];
        notify();
      },
      (id) => {
        protocolAnswers.delete(id);
        drop(id);
      }
    );
  }, [client, protocolMod]);
  useEffect(
    () =>
      window.mixdogDesktop?.onBrowserApproval?.((prompt) => {
        if ('saveFailed' in prompt) {
          showDesktopToast(t('Allowed this once. The setting could not be saved.'), 'warn');
          return;
        }
        const rest = queue.filter((entry) => entry.id !== prompt.id);
        queue = prompt.closed ? rest : [...rest, prompt as BrowserApprovalPrompt];
        notify();
      }),
    []
  );
  useEffect(() => {
    const stop = window.mixdogDesktop?.onBrowserApprovalSessions?.(setHostBrowserApprovalSessionIds);
    return () => {
      stop?.();
      setHostBrowserApprovalSessionIds([]);
    };
  }, []);
  return null;
}

type BrowserApprovalCardComponent = typeof BrowserApprovalHostModule.BrowserApprovalCard;
let registeredCard: BrowserApprovalCardComponent | null = null;
const browserApprovalCardModule = deferredModule<{ BrowserApprovalCard: BrowserApprovalCardComponent }>(
  () => import('./BrowserApprovalHost')
);

export function registerBrowserApprovalCard(card: BrowserApprovalCardComponent): void {
  registeredCard = card;
}

export function LazyBrowserApprovalCard(props: ComponentProps<BrowserApprovalCardComponent>) {
  const load = useDeferredLoad(browserApprovalCardModule, { load: !registeredCard });
  const card = registeredCard ?? load.loaded?.BrowserApprovalCard;
  if (!card) return <LoadFailureNotice title={t('Waiting for approval')} load={load} />;
  const Component = card;
  return <Component {...props} />;
}
