// Kept free of the viewer so the remote shim can call it without bundling the app UI; image-lightbox.tsx registers the opener.
import type { LightboxItem } from './image-lightbox-registry';

type Opener = (item: Omit<LightboxItem, 'id'>) => Promise<void>;
type Loader = () => Promise<unknown>;

let opener: Opener | null = null;
let loader: Loader | null = null;

export function setImageLightboxOpener(next: Opener): void {
  opener = next;
}

export function setImageLightboxLoader(next: Loader): void {
  loader = next;
}

/** Shows `item` in the lightbox; resolves once it is on screen. */
export async function openImageLightbox(item: Omit<LightboxItem, 'id'>): Promise<void> {
  if (!opener && loader) await loader().catch(() => undefined);
  if (!opener) throw new Error('The image viewer is unavailable.');
  await opener(item);
}
