import { useSyncExternalStore } from 'react';
import { t } from './i18n';
import { useRemoteConnectionLine } from './RemoteConnectionBanner';
import {
  isRemoteLinkDown,
  isRemoteUnanswered,
  remoteRetryAvailable,
  retryRemoteConnection,
  subscribeRemoteConnectionState,
} from './remote-connection-state';

function subscribeNetwork(listener: () => void): () => void {
  const target = window;
  target.addEventListener('online', listener);
  target.addEventListener('offline', listener);
  return () => {
    target.removeEventListener('online', listener);
    target.removeEventListener('offline', listener);
  };
}

/** Whether the PC is told to be out of reach: the link is down, the outage clock says so, and a dial has ended without an
 *  answer or the line has failed. A short gap, or a first dial that only takes its time, shows nothing. */
export function useRemoteUnreachable(): boolean {
  const { phase } = useRemoteConnectionLine();
  const unanswered = useSyncExternalStore(subscribeRemoteConnectionState, isRemoteUnanswered, () => false);
  const down = useSyncExternalStore(subscribeRemoteConnectionState, isRemoteLinkDown, () => false);
  if (!down) return false;
  return phase === 'failed' || (phase === 'connecting' && unanswered);
}

function useUnreachableTitle(): { title: string; networkDown: boolean } {
  const networkDown = useSyncExternalStore(
    subscribeNetwork,
    () => navigator.onLine === false,
    () => false
  );
  return {
    title: networkDown ? t('This device is not connected to the internet') : t('Cannot reach your PC'),
    networkDown,
  };
}

function RetryButton({ className }: { className?: string }) {
  const available = useSyncExternalStore(subscribeRemoteConnectionState, remoteRetryAvailable, () => false);
  return (
    <button type="button" className={className} disabled={!available} onClick={retryRemoteConnection}>
      {t('Retry')}
    </button>
  );
}

/** The start cover of a remote window whose PC is out of reach. */
export function RemoteUnreachableCover() {
  const { title, networkDown } = useUnreachableTitle();
  return (
    <div className="desktop-loading-surface desktop-boot-failure" role="alert">
      <div className="desktop-boot-failure-card">
        <h2 className="desktop-boot-failure-title">{title}</h2>
        <p className="desktop-boot-failure-body">
          {networkDown
            ? t('Check your internet connection.')
            : t(
                'Your PC may be off or asleep, or the internet may be down here or where your PC is. The app keeps trying by itself.'
              )}
        </p>
        <RetryButton className="desktop-boot-failure-retry" />
      </div>
    </div>
  );
}

/** Under the PC's name while the PC is out of reach: what is wrong, and a redial now. */
export function RemoteLinkRetry() {
  const unreachable = useRemoteUnreachable();
  const { title } = useUnreachableTitle();
  if (!unreachable) return null;
  return (
    <div className="remote-link-retry" role="status">
      <span>{title}</span>
      <RetryButton />
    </div>
  );
}
