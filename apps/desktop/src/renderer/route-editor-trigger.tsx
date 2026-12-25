import { ChevronDown, Sparkles } from 'lucide-react';
import type { RefObject } from 'react';
import { commitImmediateOverlay, useImmediateOverlayClickGuard } from './immediate-overlay';
import { ModelRouteLabel } from './provider-display';

/** The pill that opens the sheet; arrows open it focused on the first/last row. */
export function RouteTrigger({
  triggerRef,
  disabled,
  tooltip,
  visible,
  sheetId,
  triggerModel,
  triggerProvider = '',
  effort,
  fast,
  ultra,
  blue,
  effortLabel,
  rowLabel = '',
  onShow,
  onToggle,
}: {
  /** The session panel's Model row: the trigger is that row, behind the model's mark. */
  rowLabel?: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  tooltip: string;
  visible: boolean;
  sheetId: string;
  triggerModel: string;
  /** ModelRouteLabel `provider`; set by route chain rows only. */
  triggerProvider?: string;
  effort: string;
  fast: boolean;
  ultra: boolean;
  blue: boolean;
  effortLabel: string;
  onShow(focusRow: 'first' | 'last'): void;
  onToggle(): void;
}) {
  const clickGuard = useImmediateOverlayClickGuard();
  return (
    <button
      ref={triggerRef}
      type="button"
      className={rowLabel ? 'session-rail-row session-rail-pick' : 'model-trigger'}
      disabled={disabled}
      aria-label={triggerProvider ? `${tooltip}, ${triggerModel}, ${triggerProvider}` : tooltip}
      aria-haspopup="menu"
      aria-expanded={visible}
      aria-controls={visible ? `route-sheet-${sheetId}` : undefined}
      data-tooltip={tooltip}
      data-tooltip-side="top"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        onShow(event.key === 'ArrowDown' ? 'first' : 'last');
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        clickGuard.markPointerActivation();
        commitImmediateOverlay(onToggle);
      }}
      onClick={(event) => {
        if (clickGuard.consumePointerClick()) return;
        if (event.detail !== 0) return;
        commitImmediateOverlay(onToggle);
      }}
      onPointerCancel={clickGuard.clearPointerActivation}
    >
      {rowLabel && <Sparkles size={14} className="session-rail-ic" aria-hidden="true" />}
      <span className="route-trigger-copy">
        <ModelRouteLabel
          model={triggerModel}
          provider={triggerProvider}
          effort={effort}
          fast={fast}
          ultra={ultra}
          blue={blue}
          effortLabel={effortLabel}
        />
      </span>
      <ChevronDown size={rowLabel ? 12 : 14} className={rowLabel ? 'session-rail-pk' : undefined} aria-hidden="true" />
    </button>
  );
}
