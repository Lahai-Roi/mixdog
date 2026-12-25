import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { ResolvedLocalLink } from './local-link-resolver';

export interface LightboxHighlight {
  /** Normalized 0..1 box relative to the image dimensions. */
  left: number;
  top: number;
  width: number;
  height: number;
  /** Image width / height so the frame hugs the image with no letterbox gap. */
  aspectRatio?: number;
}

export interface LightboxItem {
  id: string;
  src: string;
  name: string;
  /** Project file behind the image, when there is one ("Open in tab"). */
  target?: ResolvedLocalLink | null;
  /** The item's existing open-in-OS path ("Open in default app"). */
  openDefault?: () => void;
  /** Optional target highlight box drawn over the image (scales and pans with it). */
  highlight?: LightboxHighlight;
}

interface RegisteredImage {
  element: HTMLElement;
  read: () => LightboxItem | null;
}

const DOCUMENT_POSITION_FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
const registry = new WeakMap<Element, Set<RegisteredImage>>();

function groupRoot(element: HTMLElement): Element {
  return element.closest('.message, .transcript-artifacts') ?? element.ownerDocument.body;
}

/** Makes an image available to its message's lightbox navigation. */
export function useLightboxRegistration(ref: RefObject<HTMLElement | null>, item: LightboxItem | null): void {
  const latest = useRef(item);
  latest.current = item;
  const enabled = item !== null;
  useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const root = groupRoot(element);
    const entry: RegisteredImage = { element, read: () => latest.current };
    const group = registry.get(root) ?? new Set<RegisteredImage>();
    group.add(entry);
    registry.set(root, group);
    return () => {
      group.delete(entry);
    };
  }, [ref, enabled]);
}

/** The images that share a message with `element`, in document order. */
export function lightboxItemsFor(element: HTMLElement): LightboxItem[] {
  const group = registry.get(groupRoot(element));
  if (!group) return [];
  return [...group]
    .sort((a, b) => (a.element.compareDocumentPosition(b.element) & DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .flatMap((entry) => entry.read() ?? []);
}
