import { Monitor } from 'lucide-react';
import { startTransition, useMemo, useSyncExternalStore } from 'react';

import { EgoLiteIcon } from './ego-lite-icon';
import { openEgoRemote } from './ego-remote-request';
import { t } from './i18n';
import { useEgoRemoteAdvertised } from './remote-browser-tab-watch';
import type { DockAction } from './pane-dock-chrome';
import { openRemoteScreen, remoteScreenAvailable } from './remote-screen-request';

export interface PhoneDockSwitchItem {
  id: string;
  label: string;
  icon: DockAction['icon'];
  /** The pane already showing; listed, but not selectable. */
  active: boolean;
  disabled: boolean;
}

let items: readonly PhoneDockSwitchItem[] = [];
let select: (id: string) => void = () => {};
const listeners = new Set<() => void>();

const same = (a: readonly PhoneDockSwitchItem[], b: readonly PhoneDockSwitchItem[]) =>
  a.length === b.length &&
  a.every(
    (item, index) =>
      item.id === b[index].id &&
      item.label === b[index].label &&
      item.icon === b[index].icon &&
      item.active === b[index].active &&
      item.disabled === b[index].disabled
  );

/** Called by the phone dock on every render; the handler is always the newest,
 *  subscribers are notified only when the item list changes. */
export function publishPhoneDockSwitch(next: readonly PhoneDockSwitchItem[], onSelect: (id: string) => void): void {
  select = onSelect;
  if (same(items, next)) return;
  items = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The last ⋯ item: the PC's whole screen, full-screen. Only a phone whose
 *  host offers it gets one; the panes before it are unchanged. */
export function phoneDockScreenAction(available: boolean, separatorBefore: boolean): DockAction | null {
  return available
    ? {
        id: 'switch-pc-screen',
        label: t('View entire PC screen'),
        icon: Monitor,
        separatorBefore,
        onSelect: () => startTransition(openRemoteScreen),
      }
    : null;
}

/** The ⋯ item beside it: Ego Lite's tabs, when this PC lets the phone use it. */
export function phoneDockEgoAction(available: boolean, separatorBefore: boolean): DockAction | null {
  return available
    ? {
        id: 'switch-ego-lite',
        label: t('Ego Lite'),
        icon: EgoLiteIcon,
        separatorBefore,
        onSelect: () => startTransition(openEgoRemote),
      }
    : null;
}

/** The switch items as ⋯ menu actions (empty off the phone sheet). `menuOpen`: the ⋯ menu is showing, the only time
 *  the host's tab list is watched (to learn whether Ego Lite is offered). */
export function usePhoneDockSwitchActions(enabled: boolean, menuOpen = false): DockAction[] {
  const current = useSyncExternalStore(
    subscribe,
    () => items,
    () => items
  );
  const screenAvailable = enabled && remoteScreenAvailable(window.mixdogDesktop, true);
  const egoAvailable = useEgoRemoteAdvertised(enabled, menuOpen);
  return useMemo(() => {
    if (!enabled) return [];
    const switches: DockAction[] = current.map((item, index) => ({
      id: `switch-${item.id}`,
      label: item.label,
      icon: item.icon,
      disabled: item.disabled || item.active,
      separatorBefore: index === 0,
      // The menu closes on the tap's own frame; the pane switch (a whole
      // app render on a phone's CPU) commits right after, like the
      // header toggles' press (pane-dock-toggles).
      onSelect: () => startTransition(() => select(item.id)),
    }));
    const screen = phoneDockScreenAction(screenAvailable, current.length === 0);
    const ego = phoneDockEgoAction(egoAvailable, current.length === 0 && !screen);
    return [...switches, ...(screen ? [screen] : []), ...(ego ? [ego] : [])];
  }, [current, enabled, screenAvailable, egoAvailable]);
}
