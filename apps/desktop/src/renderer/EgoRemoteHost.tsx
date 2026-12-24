import { lazy, Suspense, useRef } from 'react';

import { useConversationCover } from './conversation-cover';
import { closeEgoRemote, useEgoRemoteOpen } from './ego-remote-request';
import { EGO_REMOTE_HOME_TAB_ID } from '../shared/ego-remote';
import { useRootFlag } from './expanded-surface-flag';
import { t } from './i18n';
import { ProgressSpinner } from './ProgressSpinner';
import { useMobileBack } from './mobile-back';
import { ScreenStateCard } from './RemoteScreenChrome';
import { useVisibleViewportStyle } from './RemoteScreenHost';

const RemoteBrowserPane = lazy(() => import('./RemoteBrowserPane'));

function EgoRemoteOverlay() {
  const style = useVisibleViewportStyle();
  useMobileBack(true, closeEgoRemote);
  // The ⋯ menu is portalled to <body>: lifted over this overlay, as over the PC screen's.
  useRootFlag('data-remote-screen', true);
  const overlay = useRef<HTMLDivElement>(null);
  useConversationCover(true, overlay);
  return (
    <div ref={overlay} className="remote-screen-overlay" style={style} role="dialog" aria-label={t('Ego Lite')}>
      <Suspense
        fallback={
          <ScreenStateCard>
            <ProgressSpinner size={24} />
          </ScreenStateCard>
        }
      >
        <RemoteBrowserPane sessionId={EGO_REMOTE_HOME_TAB_ID} active foreground onDockClose={closeEgoRemote} />
      </Suspense>
    </div>
  );
}

/** Mounted once in the app shell; renders nothing until Ego Lite is opened from the ⋯ menu or a wide screen's strip. */
export function EgoRemoteHost() {
  return useEgoRemoteOpen() ? <EgoRemoteOverlay /> : null;
}
