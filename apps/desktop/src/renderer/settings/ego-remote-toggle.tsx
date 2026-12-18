// Settings → Connection (this PC's window): lets a paired phone view and drive Ego Lite, whose profile holds this PC's
// sign-ins. Off until it is turned on here.
import { useEffect, useRef, useState } from 'react';

import { t } from '../i18n';
import { ToggleRow } from './capability-controls';

export function EgoRemoteToggle() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  // Only the newest read, push or write lands: an older completion never overwrites a newer state.
  const newest = useRef(0);
  useEffect(() => {
    const api = window.mixdogDesktop;
    if (!api?.getEgoRemoteEnabled) return undefined;
    const mine = ++newest.current;
    void api
      .getEgoRemoteEnabled()
      .then((value) => {
        if (mine === newest.current) setEnabled(value);
      })
      .catch(() => undefined);
    // A change made elsewhere (the on-PC pill's Stop) shows at once.
    return api.onEgoRemoteEnabledChanged?.((value) => {
      newest.current += 1;
      setEnabled(value);
    });
  }, []);
  if (enabled === null) return null;
  return (
    <section className="conn-group">
      <ToggleRow
        title={t('Let paired phones use Ego Lite')}
        description={t('A phone can view and control Ego Lite, including the sites you are signed in to there.')}
        showDescription
        checked={enabled}
        onChange={(next) => {
          setEnabled(next);
          const mine = ++newest.current;
          void window.mixdogDesktop
            .setEgoRemoteEnabled?.(next)
            .then((saved) => {
              if (mine === newest.current) setEnabled(saved);
            })
            .catch(() => {
              if (mine === newest.current) setEnabled(!next);
            });
        }}
      />
    </section>
  );
}
