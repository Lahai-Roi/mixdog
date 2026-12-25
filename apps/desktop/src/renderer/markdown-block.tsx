import { Fragment, type ReactNode, useCallback, useLayoutEffect, useSyncExternalStore } from 'react';
import { rememberParkedText } from './conversation-find-highlight';
import { PARKED_ATTRIBUTE, type ParkedBlock, type ParkedBlocks } from './markdown-block-parking';

const noopSubscribe = () => () => {};

/** Subscribes one block slot to its parking state without an extra wrapper component. */
export function useParkedBlock(id: string | null, parking: ParkedBlocks | null): ParkedBlock | null {
  const subscribe = useCallback(
    (listener: () => void) => (id && parking ? parking.subscribe(id, listener) : noopSubscribe()),
    [parking, id]
  );
  const read = useCallback(() => (id && parking ? parking.parked(id) : null), [parking, id]);
  const parked = useSyncExternalStore(subscribe, read, read);
  const active = Boolean(id && parking);
  const mounted = parked === null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the block's element changed when it parked or returned.
  useLayoutEffect(() => {
    if (active) parking?.sync();
  }, [parking, active, mounted]);
  return parked;
}

/** One block of a reply: its element, or while it is parked the box that
 *  stands for it (markdown-block-parking). */
export function MarkdownBlock({ id, parking, children }: { id: string; parking: ParkedBlocks; children: ReactNode }) {
  const parked = useParkedBlock(id, parking);
  // Keyed apart, a block and its box are never one element: a block returning is a new element, which the observer
  // reports, even when the block's own element is a div like the box.
  if (parked) {
    return (
      <div
        key="parked"
        ref={(box) => {
          if (box) rememberParkedText(box, parked.text);
        }}
        {...{ [PARKED_ATTRIBUTE]: id }}
        aria-hidden="true"
        style={{ height: parked.height, marginTop: parked.before, marginBottom: parked.after }}
      />
    );
  }
  return <Fragment key="mounted">{children}</Fragment>;
}
