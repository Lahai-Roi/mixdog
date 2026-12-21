import { type ReactNode, type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useReducedMotion } from './avatar-motion';
import { SLOT_HEIGHT, SLOT_MOTION } from './composer-island-layout';
import { useSurfaceActive } from './surface-activity';

export interface EasedHeightControl {
  /** Releases the held height across typing / IME composition until a non-typed edit, snap, or blur re-holds. */
  follow: () => void;
  /** Releases for a single immediate change (e.g. sent-draft clear) and re-holds once observed or after two frames. */
  snap: () => void;
  /** Re-locks the box at the body's measured height; `sync: true` reads the live border-box before locking. */
  hold: (options?: { sync?: boolean }) => void;
}

/** Eases the height of `body`'s parent to `body`'s own border-box height on the island slot's motion, so the dock it
 *  sits in changes height continuously and the transcript's tail rides it. `scope` (session switch) and `snapKey`
 *  (submit/promotion) take the body's height at once; reduced motion or an inactive surface leaves the box to its
 *  content. `follow` releases the held height across keystrokes/IME steps without toggling inline styles per keystroke;
 *  `snap` releases once for an immediate clear and re-holds; `hold` re-locks before non-typed edits or blur. */
export function useEasedHeight(
  body: RefObject<HTMLElement | null>,
  scope: string,
  snapKey?: string | number
): EasedHeightControl {
  const active = useSurfaceActive();
  const reduced = useReducedMotion();
  const control = useRef<EasedHeightControl>({ follow: () => {}, snap: () => {}, hold: () => {} });
  // biome-ignore lint/correctness/useExhaustiveDependencies: scope (session switch) and snapKey (submit/promotion) discard the previous measured height without remounting the body
  useLayoutEffect(() => {
    const content = body.current;
    const box = content?.parentElement;
    if (
      !active ||
      reduced ||
      !content ||
      !box ||
      typeof ResizeObserver !== 'function' ||
      typeof box.animate !== 'function'
    )
      return;
    let { width, height } = content.getBoundingClientRect();
    let motion: Animation | undefined;
    let released = false;
    let snapping = false;
    let snapFrame = 0;
    let syncFrame = 0;
    const clearSnap = () => {
      if (snapFrame) window.cancelAnimationFrame(snapFrame);
      snapFrame = 0;
      snapping = false;
    };
    const clearSync = () => {
      if (syncFrame) window.cancelAnimationFrame(syncFrame);
      syncFrame = 0;
    };
    const syncRect = () => {
      const rect = content.getBoundingClientRect();
      if (!rect.width && !rect.height) return false;
      const changed = rect.width !== width || rect.height !== height;
      width = rect.width;
      height = rect.height;
      return changed;
    };
    const stop = () => {
      if (motion) {
        motion.onfinish = null;
        motion.cancel();
      }
      motion = undefined;
      box.removeAttribute('data-motion');
    };
    // Hold the exact measured resting height so scaled fractional line-heights never jump when released/re-held;
    // intermediate WAAPI animation frames still round to whole pixels while `motion` runs.
    const hold = () => {
      clearSnap();
      released = false;
      if (!width && !height) return;
      box.style.setProperty(SLOT_HEIGHT, `${height}px`);
      box.style.height = `var(${SLOT_HEIGHT})`;
    };
    const reconcile = (nextWidth: number, nextHeight: number) => {
      if (nextHeight === height && nextWidth === width) return;
      const from = motion ? box.getBoundingClientRect().height : height;
      const resize = nextWidth !== width;
      const snapped = snapping;
      width = nextWidth;
      height = nextHeight;
      if (motion) stop();
      // Hidden (a docked card takes the composer's place): no height is held for it, so it shows again at its own in
      // the layout that shows it, where the island and the dock measure it.
      if (!width && !height) {
        clearSnap();
        clearSync();
        released = false;
        box.style.removeProperty('height');
        return;
      }
      box.style.setProperty(SLOT_HEIGHT, `${height}px`);
      if (released) return;
      if (snapped) {
        hold();
        return;
      }
      box.style.height = `var(${SLOT_HEIGHT})`;
      if (
        resize ||
        Math.abs(from - height) < 1 ||
        box.closest('[data-transcript-entering="true"], [data-preparing]')
      ) {
        return;
      }
      box.style.height = `round(var(${SLOT_HEIGHT}), 1px)`;
      box.setAttribute('data-motion', '');
      motion = box.animate([{ [SLOT_HEIGHT]: `${from}px` }, { [SLOT_HEIGHT]: `${height}px` }], SLOT_MOTION);
      motion.onfinish = () => {
        stop();
        if (!released && !snapping && (width || height)) box.style.height = `var(${SLOT_HEIGHT})`;
      };
    };
    // Mounted hidden (under a docked card), it holds nothing: the observer holds it once it shows.
    if (width || height) hold();
    // Released once for typing / IME and kept released until a non-typed edit, snap, or blur re-holds,
    // avoiding per-keystroke height removal + 2-frame re-lock style churn.
    const follow = () => {
      if (motion) stop();
      clearSnap();
      clearSync();
      if (released) return;
      released = true;
      box.style.removeProperty('height');
    };
    // One-shot release for programmatic clears (e.g. mouse-click or deferred send after blur): lands immediately
    // without easing, then re-holds once the observer delivers the new height (or after two frames if unchanged).
    const snap = () => {
      if (motion) stop();
      clearSnap();
      clearSync();
      released = false;
      snapping = true;
      box.style.removeProperty('height');
      snapFrame = window.requestAnimationFrame(() => {
        snapFrame = window.requestAnimationFrame(() => {
          snapFrame = 0;
          if (!snapping) return;
          syncRect();
          hold();
        });
      });
    };
    control.current = {
      follow,
      snap,
      hold: (options) => {
        if (!released && !snapping) return;
        clearSync();
        const syncedDifferent = options?.sync ? syncRect() : false;
        hold();
        // If a synchronous live read diverged from the last ResizeObserver size and a same-frame edit
        // (e.g. undo) reverts back to that observed size, ResizeObserver will not fire; verify once on the next frame.
        if (syncedDifferent) {
          syncFrame = window.requestAnimationFrame(() => {
            syncFrame = 0;
            if (released || snapping) return;
            const rect = content.getBoundingClientRect();
            if (!rect.width && !rect.height) return;
            reconcile(rect.width, rect.height);
          });
        }
      },
    };
    const observer = new ResizeObserver(([entry]) => {
      clearSync();
      const border = entry.borderBoxSize?.[0];
      const next = border ? { width: border.inlineSize, height: border.blockSize } : entry.contentRect;
      reconcile(next.width, next.height);
    });
    observer.observe(content, { box: 'border-box' });
    return () => {
      control.current = { follow: () => {}, snap: () => {}, hold: () => {} };
      clearSnap();
      clearSync();
      observer.disconnect();
      stop();
      box.style.removeProperty(SLOT_HEIGHT);
      box.style.removeProperty('height');
    };
  }, [body, scope, snapKey, active, reduced]);
  const follow = useCallback(() => control.current.follow(), []);
  const snap = useCallback(() => control.current.snap(), []);
  const hold = useCallback((options?: { sync?: boolean }) => control.current.hold(options), []);
  return useMemo(() => ({ follow, snap, hold }), [follow, snap, hold]);
}

export function ComposerTray({
  scope,
  snapKey,
  children,
}: {
  scope: string;
  /** Changing this resets the tracked height to the tray's natural size immediately without animating or remounting. */
  snapKey?: string | number;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  useEasedHeight(body, scope, snapKey);
  return (
    <div className="composer-tray">
      <div ref={body} className="composer-tray-body">
        {children}
      </div>
    </div>
  );
}
