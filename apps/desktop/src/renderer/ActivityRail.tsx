import { ChartColumn, ChevronDown, ChevronUp, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type React from 'react';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import type { DesktopUpdaterState } from '../shared/contract';
import { RailNewsMark, RailUpdateSlot, type RailUpdateSettingsTarget, useRailUpdate } from './RailUpdateSlot';
import { DESKTOP_SIDEBAR_MIN_WIDTH } from '../shared/window-layout';
import { desktopFeatureEnabled } from './desktop-feature-config';
import { t } from './i18n';
import { useMobileBack } from './mobile-back';
import { commitImmediateOverlay } from './immediate-overlay';
import { ProviderIcon } from './provider-display';
import { InitialSurface } from './InitialSurface';
import { afterStartupReads } from './startup-reads';
import { loadedSidebarUsageModule, loadSidebarUsageModule, useUsageRailPin } from './use-usage-rail-pin';
import {
  getUsageDashboardSnapshot,
  loadUsageDashboardStore,
  subscribeUsageDashboardCache,
  type UsageApi,
} from './usage-dashboard-bridge';
import { displayUsagePercent, usageToneClass } from './usage-percent';
import { ActivityRailNavigation, type RailItem } from './activity-rail-navigation';
import { RAIL_CELL, railItems } from './activity-rail-places';
import { openSharedStats } from './shared-stats-window';
import { useSideUsageSlot } from './side-usage-slot';
import { SideViewScope, standsWithAnother, useSideViewArrangement, useSideViewMenu } from './side-view-title';
import { useStatsEntry } from './stats/use-stats-entry';
import { useActivityRailLayout } from './use-activity-rail-layout';
import { RemotePcSwitcher, remotePcSurface } from './RemotePcSwitcher';
import { usePlainBrowserChrome } from './titlebar';
import type { WorkbenchSideViewDescriptor, WorkbenchSideViewId } from './workbench-side-view-layout';
import { prepareSettingsWindow } from './separate/settings-window';

/** One mouse-wheel notch in pixel units. */
const WHEEL_NOTCH_PIXELS = 100;

const prefetchSidebarUsage = () => void loadSidebarUsageModule().catch(() => undefined);

type UsagePinRow = ReturnType<typeof useUsageRailPin>['usagePinRows'][number];

const METER_LENGTH = 23;
const METER_HEIGHT = 7;
const CAPSULE_HEIGHT = 3;
/** Capsule tops in the 23x7 meter under the mark: one 3px capsule, or two a
 *  pixel apart with the short window on top. */
const SINGLE_BAR = [0];
const STACKED_BARS = [0, 4];

/** The slot's meter: a faint capsule per drawn window, its toned fill clipped
 *  to the capsule; while loading, a dashed line in its place. */
function UsagePinMeter({ entry }: { entry: UsagePinRow }) {
  const clipId = useId();
  const tops = entry.bars.length > 1 ? STACKED_BARS : SINGLE_BAR;
  return (
    <svg
      className="rail-usage-pin-meter"
      viewBox={`0 0 ${METER_LENGTH} ${METER_HEIGHT}`}
      aria-hidden="true"
      focusable="false"
    >
      {entry.bars.map((bar, index) => {
        const y = tops[index];
        if (entry.pending) {
          const centre = y + CAPSULE_HEIGHT / 2;
          return (
            <g key={bar.label} data-usage-window={bar.label}>
              <line
                className="rail-usage-pin-track"
                x1="0"
                y1={centre}
                x2={METER_LENGTH}
                y2={centre}
                strokeWidth={CAPSULE_HEIGHT}
              />
            </g>
          );
        }
        const percent = displayUsagePercent(bar.percent) ?? 0;
        const capsule = { x: 0, y, width: METER_LENGTH, height: CAPSULE_HEIGHT, rx: CAPSULE_HEIGHT / 2 };
        const clip = `${clipId}-${index}`;
        return (
          <g key={bar.label} data-usage-window={bar.label}>
            <clipPath id={clip}>
              <rect {...capsule} />
            </clipPath>
            <rect className="rail-usage-pin-track" {...capsule} />
            {percent > 0 && (
              <rect
                className={`rail-usage-pin-fill${usageToneClass(bar.percent)}`}
                clipPath={`url(#${clip})`}
                x="0"
                y={y}
                width={(METER_LENGTH * percent) / 100}
                height={CAPSULE_HEIGHT}
              />
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** The slot's figure: the longest period's usage, in that period's tone. */
function UsagePinFigure({ entry }: { entry: UsagePinRow }) {
  const percent = entry.pending || entry.long === undefined ? null : displayUsagePercent(entry.long);
  if (percent === null || entry.long === undefined) return null;
  return (
    <span className={`rail-usage-pin-figure${usageToneClass(entry.long)}`} aria-hidden="true">
      {percent}%
    </span>
  );
}

/** The rail's own marks, drawn here: the renderer ships no icon font. */
const RAIL_GLYPHS = {
  'pie-chart': {
    box: 16,
    path: 'M8.5 1C8.22386 1 8 1.22386 8 1.5V7.5C8 7.77614 8.22386 8 8.5 8H14.5C14.7761 8 15 7.77614 15 7.5C15 3.91015 12.0899 1 8.5 1ZM9 7V2.02242C11.6386 2.2602 13.7398 4.36143 13.9776 7H9ZM7 3.52246C7 3.38205 6.94096 3.24811 6.83731 3.15338C6.73367 3.05866 6.59497 3.01188 6.45512 3.02448C3.3965 3.30011 1 5.86992 1 9.00004C1 12.3137 3.68629 15 7 15C10.1301 15 12.6999 12.6035 12.9756 9.54492C12.9882 9.40507 12.9414 9.26637 12.8467 9.16273C12.7519 9.05908 12.618 9.00004 12.4776 9.00004H7V3.52246ZM2 9.00004C2 6.58117 3.71795 4.56306 6 4.09998V9.50004C6 9.77618 6.22386 10 6.5 10H11.9001C11.437 12.2821 9.41887 14 7 14C4.23858 14 2 11.7615 2 9.00004Z',
  },
  'settings-gear': {
    box: 24,
    path: 'M12 9C10.3425 9 9.00002 10.3425 9.00002 12C9.00002 13.6575 10.3425 15 12 15C13.6575 15 15 13.6575 15 12C15 10.3425 13.6575 9 12 9ZM12 13.5C11.172 13.5 10.5 12.828 10.5 12C10.5 11.172 11.172 10.5 12 10.5C12.828 10.5 13.5 11.172 13.5 12C13.5 12.828 12.828 13.5 12 13.5ZM21.8475 14.5725L19.9185 12.942C19.8675 12.8985 19.8195 12.8505 19.776 12.7995C19.332 12.279 19.3965 11.5005 19.9185 11.058L21.8475 9.4275C22.0395 9.2655 22.113 9.0045 22.0365 8.766C21.579 7.3545 20.823 6.06 19.8285 4.962C19.7085 4.83 19.5405 4.758 19.368 4.758C19.2975 4.758 19.227 4.77 19.1595 4.794L16.779 5.6415C16.716 5.664 16.65 5.682 16.584 5.694C16.509 5.7075 16.434 5.715 16.3605 5.715C15.7725 5.715 15.2505 5.298 15.141 4.701L14.6865 2.223C14.6415 1.977 14.451 1.782 14.205 1.7295C13.485 1.5765 12.7485 1.5 12.0015 1.5C11.2545 1.5 10.5165 1.578 9.79652 1.7295C9.55052 1.782 9.36002 1.977 9.31502 2.223L8.86202 4.701C8.85002 4.767 8.83202 4.8315 8.80952 4.8945C8.62802 5.4 8.15102 5.715 7.64102 5.715C7.50302 5.715 7.36202 5.691 7.22402 5.643L4.84352 4.7955C4.77602 4.7715 4.70402 4.7595 4.63502 4.7595C4.46252 4.7595 4.29452 4.8315 4.17452 4.9635C3.17852 6.0615 2.42402 7.356 1.96502 8.7675C1.88702 9.006 1.96202 9.267 2.15402 9.429L4.08302 11.0595C4.13402 11.103 4.18202 11.151 4.22552 11.202C4.66952 11.7225 4.60502 12.501 4.08302 12.9435L2.15402 14.574C1.96202 14.736 1.88852 14.997 1.96502 15.2355C2.42252 16.647 3.17852 17.9415 4.17452 19.0395C4.29452 19.1715 4.46252 19.2435 4.63502 19.2435C4.70552 19.2435 4.77602 19.2315 4.84352 19.2075L7.22402 18.36C7.28702 18.3375 7.35302 18.3195 7.41902 18.3075C7.49402 18.294 7.56902 18.288 7.64252 18.288C8.23052 18.288 8.75252 18.705 8.86202 19.302L9.31502 21.78C9.36002 22.026 9.55052 22.221 9.79652 22.2735C10.5165 22.4265 11.2545 22.503 12.0015 22.503C12.7485 22.503 13.4865 22.425 14.205 22.2735C14.451 22.221 14.6415 22.026 14.6865 21.78L15.141 19.302C15.153 19.236 15.171 19.1715 15.1935 19.1085C15.375 18.603 15.852 18.288 16.362 18.288C16.5 18.288 16.641 18.312 16.779 18.36L19.158 19.2075C19.227 19.2315 19.2975 19.2435 19.3665 19.2435C19.539 19.2435 19.707 19.1715 19.827 19.0395C20.823 17.9415 21.5775 16.647 22.035 15.2355C22.113 14.997 22.038 14.736 21.846 14.574L21.8475 14.5725ZM19.092 17.589L17.2815 16.944C16.9845 16.839 16.6755 16.785 16.362 16.785C15.2085 16.785 14.1705 17.514 13.782 18.5985C13.731 18.738 13.6935 18.882 13.6665 19.029L13.3215 20.9055C12.8865 20.9685 12.444 21 12.0015 21C11.559 21 11.1165 20.9685 10.68 20.904L10.3365 19.0275C10.098 17.727 8.96552 16.7835 7.64252 16.7835C7.48052 16.7835 7.31552 16.7985 7.14902 16.8285C7.00352 16.8555 6.86102 16.893 6.72002 16.9425L4.90952 17.5875C4.35752 16.896 3.91652 16.1385 3.59102 15.321L5.05202 14.0865C5.61152 13.614 5.95202 12.951 6.01202 12.222C6.07202 11.493 5.84252 10.785 5.36702 10.227C5.27102 10.1145 5.16452 10.008 5.05202 9.912L3.59102 8.6775C3.91652 7.86 4.35752 7.101 4.90952 6.411L6.72002 7.056C7.01702 7.161 7.32602 7.215 7.64102 7.215C8.79452 7.215 9.83252 6.486 10.221 5.4015C10.272 5.2605 10.3095 5.1165 10.3365 4.971L10.68 3.0945C11.1165 3.0315 11.559 2.9985 12.0015 2.9985C12.444 2.9985 12.8865 3.03 13.3215 3.093L13.665 4.9695C13.9035 6.27 15.036 7.2135 16.359 7.2135C16.521 7.2135 16.686 7.1985 16.851 7.1685C16.9965 7.1415 17.1405 7.104 17.2815 7.0545L19.092 6.4095C19.644 7.0995 20.085 7.8585 20.4105 8.676L18.951 9.9105C18.3915 10.383 18.0495 11.046 17.991 11.775C17.931 12.504 18.1605 13.2135 18.636 13.77C18.7335 13.884 18.8385 13.989 18.9525 14.085L20.4135 15.3195C20.088 16.137 19.647 16.896 19.095 17.586L19.092 17.589Z',
  },
};

const railGlyph = (name: keyof typeof RAIL_GLYPHS, size: number) => (
  <svg
    className={`codicon-${name}`}
    width={size}
    height={size}
    viewBox={`0 0 ${RAIL_GLYPHS[name].box} ${RAIL_GLYPHS[name].box}`}
    fill="currentColor"
    aria-hidden="true"
    focusable="false"
  >
    <path d={RAIL_GLYPHS[name].path} />
  </svg>
);

function usagePinGlyph(rows: readonly UsagePinRow[], loading: boolean, figures: '' | 'one' | 'two') {
  if (rows.length) {
    return (
      <span className="rail-usage-pin-stack" data-usage-figures={figures || undefined}>
        {rows.map((entry) => (
          // The bar and its tone carry the reading; the figure is the user's
          // choice, and the exact values live in the tooltip and the flyout.
          <span
            className="rail-usage-pin-brand"
            key={entry.key}
            data-usage-pin={entry.key}
            aria-busy={entry.pending || undefined}
            data-tooltip={entry.tooltip}
          >
            <span className="rail-usage-pin-mark">
              <ProviderIcon provider={entry.provider} />
              {entry.accountIndex !== undefined && (
                <sup className={entry.accountSelected ? 'is-selected' : undefined}>{entry.accountIndex}</sup>
              )}
            </span>
            <UsagePinMeter entry={entry} />
            {figures && <UsagePinFigure entry={entry} />}
          </span>
        ))}
      </span>
    );
  }
  if (loading) return <InitialSurface variant="icon" />;
  return railGlyph('pie-chart', 22);
}

/** The Usage button's accessible description: every drawn slot in order, as
 *  provider (and account), every window its tooltip names with its usage, and
 *  "Loading…" while its quota is pending. */
function usagePinDescription(rows: readonly UsagePinRow[]): string | undefined {
  if (!rows.length) return undefined;
  return rows.map((entry) => (entry.pending ? `${entry.name} · ${t('Loading…')}` : entry.name)).join('; ');
}

/** The usage button's slot stack steps by wheel notch or by its step buttons. */
function useUsageSlotStepping(
  usagePinScroll: ReturnType<typeof useUsageRailPin>['usagePinScroll'],
  railRef: { current: HTMLElement | null }
) {
  // The wheel moves the stack one slot per discrete notch; a smooth (trackpad)
  // stream of small pixel deltas accumulates to a notch before it steps.
  // Horizontal or zero vertical deltas never step.
  const wheelPixels = useRef(0);
  const stepOnWheel = (event: React.WheelEvent) => {
    if (!usagePinScroll.hasPrev && !usagePinScroll.hasNext) return;
    if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const direction = event.deltaY > 0 ? 1 : -1;
    // Line and page deltas are always whole notches.
    if (event.deltaMode !== 0) {
      usagePinScroll.step(direction);
      return;
    }
    if (Math.sign(wheelPixels.current) !== direction) wheelPixels.current = 0;
    wheelPixels.current += event.deltaY;
    if (Math.abs(wheelPixels.current) < WHEEL_NOTCH_PIXELS) return;
    wheelPixels.current = 0;
    usagePinScroll.step(direction);
  };
  // A step control leaves when its end is reached; focus held on it moves to
  // the opposite control (which that very step just made available) so
  // keyboard stepping does not drop to the page.
  const focusedStep = useRef<1 | -1 | null>(null);
  const stepFromControl = (direction: 1 | -1, event: React.MouseEvent<HTMLButtonElement>) => {
    focusedStep.current = document.activeElement === event.currentTarget ? direction : null;
    usagePinScroll.step(direction);
  };
  useLayoutEffect(() => {
    const direction = focusedStep.current;
    if (direction === null) return;
    focusedStep.current = null;
    const rail = railRef.current;
    if (rail?.querySelector(`[data-rail-step="${direction}"]`)) return;
    rail?.querySelector<HTMLButtonElement>(`[data-rail-step="${-direction}"]`)?.focus();
  });
  return { stepOnWheel, stepFromControl };
}

function useSidebarUsageComponent(open: boolean) {
  const [fetched, setFetched] = useState(loadedSidebarUsageModule);
  const usageModule = fetched ?? loadedSidebarUsageModule();
  useEffect(() => {
    if (!open || usageModule) return undefined;
    let live = true;
    loadSidebarUsageModule().then(
      (module) => {
        if (live) setFetched(module);
      },
      // A failed chunk keeps the placeholder; the next open retries the load.
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [open, usageModule]);
  return usageModule?.SidebarUsage;
}

function useDismissOnOutsidePress(open: boolean, dismiss: () => void) {
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          '.rail-usage-popup, .sidebar-usage-toggle, [data-provider-account-overlay], [data-usage-menu-overlay], .usage-limits-menu'
        )
      )
        return;
      dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, dismiss]);
}

/** Where the flyout stands: level with the top edge of what opened it in the rail's upper section, with its bottom edge in
 *  the lower one. In px from that edge of the viewport. */
type UsageAnchor = { edge: 'top' | 'bottom'; at: number };

/** Clear of the viewport's edges. */
const POPUP_EDGE = 8;

function usageAnchorOf(element: HTMLElement): UsageAnchor {
  const bounds = element.getBoundingClientRect();
  const upper = element.closest('[data-rail-section]')?.getAttribute('data-rail-section') === 'upper';
  if (upper) return { edge: 'top', at: Math.max(POPUP_EDGE, Math.round(bounds.top)) };
  const height = window.visualViewport?.height ?? window.innerHeight;
  return { edge: 'bottom', at: Math.max(POPUP_EDGE, Math.round(height - bounds.bottom)) };
}

/** A flyout that opens downward moves up as far as its height asks. */
function useDownwardFlyout(open: boolean, { edge, at }: UsageAnchor) {
  const popup = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const element = popup.current;
    if (!open || edge !== 'top' || !element) return undefined;
    const place = () => {
      const height = window.visualViewport?.height ?? window.innerHeight;
      element.style.top = `${Math.max(POPUP_EDGE, Math.min(at, height - POPUP_EDGE - element.offsetHeight))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [open, edge, at]);
  return popup;
}

/** `attached`: the usage list shows on a side instead. */
function useUsageFlyout(attached: boolean) {
  const [usageOpen, setUsageOpen] = useState(false);
  // ABB: the usage flyout closes on hardware back.
  useMobileBack(usageOpen, () => setUsageOpen(false));
  // Anchored to the Usage button itself, measured at open time (static offsets
  // drifted a few px from the real rail layout).
  const [usageAnchor, setUsageAnchor] = useState<UsageAnchor>({ edge: 'bottom', at: 48 });
  const usagePopup = useDownwardFlyout(usageOpen, usageAnchor);
  const SidebarUsage = useSidebarUsageComponent(usageOpen || attached);
  const closeUsage = useCallback(() => setUsageOpen(false), []);
  useDismissOnOutsidePress(usageOpen, closeUsage);
  useEffect(() => {
    if (attached) closeUsage();
  }, [attached, closeUsage]);
  const toggleUsage = (element: HTMLElement) => {
    const anchor = usageAnchorOf(element);
    commitImmediateOverlay(() => {
      if (!usageOpen) setUsageAnchor(anchor);
      setUsageOpen((open) => !open);
    });
  };
  return {
    usageOpen,
    setUsageOpen,
    usageAnchor,
    usagePopup,
    toggleUsage,
    SidebarUsage,
  };
}

/** The rail's height, measured before the first paint, so that no stack taller than its room is ever drawn. */
function useRailHeight(rail: { current: HTMLElement | null }): number {
  const [height, setHeight] = useState(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    const element = rail.current;
    if (!element) return undefined;
    const measure = () => setHeight(element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [rail]);
  return height;
}

// Memoised: the rail sits beside every App commit (a session switch is four)
// and changes only with its destinations, the shown one and Settings.
export const ActivityRail = memo(function ActivityRail({
  settingsOpen,
  onOpenSettings,
  desktopUpdaterState,
  onInstallDesktopUpdate,
  onOpenProviders,
  onOpenUsageStats,
  usageApi,
  navigationItems,
  activeNavigationIds,
  onSelectNavigation,
  sidebarOpen,
  wideTouchRemote = false,
  railVisible = true,
  onToggleSidebar,
  onShowAttachedUsage,
  newsVersion,
  onOpenNews,
}: {
  /** The settings surface is open, so the rail-foot button reads selected. */
  settingsOpen: boolean;
  /** A section opens Settings on it (the update slot's "see progress"). */
  onOpenSettings(section?: RailUpdateSettingsTarget): void;
  /** The desktop app's own updater, for the slot above Usage. */
  desktopUpdaterState?: DesktopUpdaterState;
  onInstallDesktopUpdate?(): void;
  onOpenProviders?(): void;
  /** Opens the token-usage statistics dialog from the usage flyout header. */
  onOpenUsageStats?(): void;
  /** Overridable only for tests; the rail warms usage through the host API. */
  usageApi?: UsageApi;
  navigationItems: readonly WorkbenchSideViewDescriptor[];
  /** The views on screen. */
  activeNavigationIds: readonly WorkbenchSideViewId[];
  onSelectNavigation(id: WorkbenchSideViewId): void;
  sidebarOpen?: boolean;
  wideTouchRemote?: boolean;
  railVisible?: boolean;
  onToggleSidebar?(event?: { timeStamp?: number }): void;
  /** Leads to the usage list where it is attached. False: it is not, or shows nowhere now, and the popup opens. */
  onShowAttachedUsage?(): boolean;
  /** The version whose news waits in the closed left panel. */
  newsVersion?: string;
  onOpenNews?(): void;
}) {
  const attachedUsage = useSideUsageSlot();
  const attachedShown = attachedUsage.element !== null && attachedUsage.active;
  const { usageOpen, setUsageOpen, usageAnchor, usagePopup, toggleUsage, SidebarUsage } = useUsageFlyout(attachedShown);
  const usageMenu = useSideViewMenu('usage');
  const plainBrowserChrome = usePlainBrowserChrome();
  const usageEnabled = desktopFeatureEnabled('usage');
  const usageVisible = usageEnabled && railVisible;
  const settingsOffered = desktopFeatureEnabled('settings');
  const statsOffered = useStatsEntry();
  const railLayout = useActivityRailLayout();
  // The cached rows only: the rail asks for live usage itself, when its meter is pinned or open (below).
  const usageSnapshot = useSyncExternalStore(subscribeUsageDashboardCache, getUsageDashboardSnapshot);
  const railRef = useRef<HTMLElement | null>(null);
  const railHeight = useRailHeight(railRef);
  const railUpdate = useRailUpdate(desktopUpdaterState, onInstallDesktopUpdate, onOpenSettings);
  const arrangement = useSideViewArrangement();
  const views = [...navigationItems.map(({ id }) => id), ...(usageEnabled ? ['usage' as const] : [])];
  const onRail = railItems(
    railLayout.layout,
    new Set<string>([
      ...views.filter((id) => !standsWithAnother(arrangement, id)),
      ...(statsOffered ? ['statistics'] : []),
      ...(settingsOffered ? ['settings'] : []),
    ])
  );
  const dockToggle = wideTouchRemote ? onToggleSidebar : undefined;
  const headOnRail = plainBrowserChrome && (Boolean(dockToggle) || remotePcSurface());
  const railRoom = railHeight - (headOnRail ? RAIL_CELL : 0);
  const otherCells =
    [...onRail.upper, ...onRail.lower].filter((id) => id !== 'usage').length +
    [railUpdate, newsVersion].filter(Boolean).length +
    // More.
    1;
  const {
    usagePinned,
    toggleUsagePin,
    railBars,
    setRailBars,
    accountsExpanded,
    setAccountsExpanded,
    railSlots,
    setRailSlots,
    railPercent,
    setRailPercent,
    hiddenUsageRows,
    toggleUsageRow,
    usagePinRows,
    usageHeight,
    usagePinScroll,
    loading: usagePinLoading,
  } = useUsageRailPin(usageSnapshot, usageVisible, railRoom - otherCells * RAIL_CELL, usageApi ?? window.mixdogDesktop);
  const { stepOnWheel, stepFromControl } = useUsageSlotStepping(usagePinScroll, railRef);
  // The cached rows paint at once; the live read and its cadence start only
  // for a meter that is pinned or an open flyout, and never before the
  // restored conversation is shown.
  const usageLive = (usageVisible && (usagePinned || usageOpen)) || (usageEnabled && attachedShown);
  useEffect(() => {
    if (!usageLive) return undefined;
    const api = usageApi ?? window.mixdogDesktop;
    let cancelled = false;
    let release: (() => void) | undefined;
    const cancel = afterStartupReads(() => {
      void loadUsageDashboardStore()
        .then(({ holdUsageDashboardCadence, refreshUsageDashboard }) => {
          if (cancelled) return;
          release = holdUsageDashboardCadence(api);
          void refreshUsageDashboard(api);
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
      cancel();
      release?.();
    };
  }, [usageApi, usageLive]);
  /** `close`: the popup goes before what the list opens; the attached list stays. */
  const usageList = (close: () => void) =>
    SidebarUsage ? (
      <SidebarUsage
        sidebarOpen
        api={usageApi}
        onAddProviders={() => {
          close();
          (onOpenProviders || onOpenSettings)();
        }}
        onOpenStats={
          onOpenUsageStats &&
          (() => {
            close();
            onOpenUsageStats();
          })
        }
        pinned={usagePinned}
        onTogglePin={toggleUsagePin}
        railBars={railBars}
        onRailBarsChange={setRailBars}
        accountsExpanded={accountsExpanded}
        onAccountsExpandedChange={setAccountsExpanded}
        railSlots={railSlots}
        onRailSlotsChange={setRailSlots}
        railPercent={railPercent}
        onRailPercentChange={setRailPercent}
        hiddenRows={hiddenUsageRows}
        onToggleRow={toggleUsageRow}
      />
    ) : (
      <InitialSurface />
    );
  const stepRow = (direction: 1 | -1, label: string, icon: React.ReactNode) => (
    <div className="rail-usage-pin-step-row" data-rail-key={`usage${direction}`}>
      <button
        type="button"
        className="rail-usage-pin-step"
        aria-label={label}
        data-rail-step={direction}
        onClick={(event) => stepFromControl(direction, event)}
      >
        {icon}
      </button>
    </div>
  );
  const destinations: RailItem[] = navigationItems.map((entry) => {
    const Icon = entry.icon;
    return {
      id: entry.id,
      label: entry.tooltip || entry.label,
      icon: (size) => <Icon size={size} aria-hidden="true" />,
      active: activeNavigationIds.includes(entry.id),
      button: { 'aria-label': entry.label, 'data-side-view': entry.id },
      view: entry.id,
      onSelect: () => onSelectNavigation(entry.id),
      onPrefetch: entry.onPrefetch,
    };
  });
  if (usageEnabled)
    destinations.push({
      id: 'usage',
      label: t('Usage'),
      // Pie-slice glyph: the classic usage/quota mark — gauge, columns and gantt bars all read clipped or generic at
      // 20px (user feedback). Pinned, its button becomes the brand stack.
      icon: (size) => railGlyph('pie-chart', size),
      face: usagePinGlyph(
        usagePinRows,
        usagePinLoading,
        railPercent ? (railBars === 'short-long' ? 'two' : 'one') : ''
      ),
      active: activeNavigationIds.includes('usage'),
      button: {
        ...usageMenu.menuProps,
        className: `sidebar-usage-toggle ${usageOpen ? 'is-active' : ''}${usagePinRows.length ? ' is-pinned' : ''}`,
        'aria-description': usagePinDescription(usagePinRows),
        'aria-expanded': usageOpen,
        'aria-haspopup': 'dialog',
        onWheel: stepOnWheel,
      },
      above:
        usagePinScroll.hasPrev &&
        stepRow(-1, t('Show earlier slots'), <ChevronUp size={8} strokeWidth={4.5} aria-hidden="true" />),
      below:
        usagePinScroll.hasNext &&
        stepRow(1, t('Show more slots'), <ChevronDown size={8} strokeWidth={4.5} aria-hidden="true" />),
      view: 'usage',
      onSelect: () => {
        if (!usageOpen && onShowAttachedUsage?.()) return;
        const from = ['usage', 'more'].map((key) => railRef.current?.querySelector(`[data-rail-key="${key}"]`));
        const opener = from.find((element) => element instanceof HTMLElement);
        if (opener) toggleUsage(opener);
      },
      onPrefetch: prefetchSidebarUsage,
      onTake: () => setUsageOpen(false),
    });
  if (statsOffered)
    destinations.push({
      id: 'statistics',
      label: t('Statistics'),
      icon: (size) => <ChartColumn size={size} aria-hidden="true" />,
      active: false,
      button: { 'aria-haspopup': 'dialog', 'data-open-stats': '' },
      onSelect: openSharedStats,
    });
  if (settingsOffered)
    destinations.push({
      id: 'settings',
      label: t('Settings'),
      icon: (size) => railGlyph('settings-gear', size),
      active: settingsOpen,
      button: {
        'aria-label': t('Open settings'),
        className: 'sidebar-settings-button',
        onPointerDown: (event) => event.button === 0 && prepareSettingsWindow(),
      },
      onSelect: () => onOpenSettings(),
    });
  return (
    <aside className="activity-rail" aria-label={t('Activity Bar')} ref={railRef}>
      {/* A plain browser tab has no title band: unfolded touch surfaces use the top
          rail slot to open/close their docked sidebar; other browser tabs keep the PC switcher. */}
      {plainBrowserChrome &&
        (dockToggle ? (
          <button
            type="button"
            className={`sidebar-dock-toggle ${sidebarOpen ? 'is-active' : ''}`}
            aria-label={sidebarOpen ? t('Close sidebar') : t('Open sidebar')}
            aria-pressed={Boolean(sidebarOpen)}
            data-tooltip={sidebarOpen ? t('Close sidebar') : t('Open sidebar')}
            onClick={(event) => dockToggle(event)}
          >
            {sidebarOpen ? (
              <PanelLeftClose size={22} aria-hidden="true" />
            ) : (
              <PanelLeftOpen size={22} aria-hidden="true" />
            )}
          </button>
        ) : (
          <RemotePcSwitcher placement="rail" />
        ))}
      <ActivityRailNavigation
        rail={railRef}
        room={railRoom}
        destinations={destinations}
        items={onRail}
        layout={railLayout}
        usageHeight={usageHeight}
        news={newsVersion && onOpenNews && <RailNewsMark version={newsVersion} onOpen={onOpenNews} />}
        // Directly above Settings (user: 설정 버튼 위).
        update={railUpdate && <RailUpdateSlot update={railUpdate} />}
      />
      {usageOpen && !attachedShown && (
        <div
          ref={usagePopup}
          className="rail-usage-popup"
          role="dialog"
          aria-label={t('OAuth usage')}
          style={
            {
              '--rail-usage-popup-bottom': `${usageAnchor.at}px`,
              width: DESKTOP_SIDEBAR_MIN_WIDTH + 88,
              maxWidth: 'calc(100vw - 116px)',
            } as React.CSSProperties
          }
          data-state="open"
          data-opens={usageAnchor.edge === 'top' ? 'down' : 'up'}
        >
          {/* The popup shares the rail's host API so its open-time revalidation
            hits the same store entry the rail already prewarmed. */}
          {usageList(() => setUsageOpen(false))}
        </div>
      )}
      {usageMenu.menu}
      {/* Drawn only while its side is on screen, as the popup is: a hidden list reads nothing. */}
      {usageEnabled &&
        attachedShown &&
        attachedUsage.element &&
        createPortal(
          <SideViewScope id="usage" active>
            {usageList(() => {})}
          </SideViewScope>,
          attachedUsage.element
        )}
    </aside>
  );
});
