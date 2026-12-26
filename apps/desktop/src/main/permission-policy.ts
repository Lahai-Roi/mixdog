interface PermissionSource {
  isMainFrame?: boolean;
  requestingUrl?: string;
  securityOrigin?: string;
}

const PREVIEW_FRAME_ORIGIN = 'mixdog-media://preview-frame';

function isBlockedPermissionSource(url?: string): boolean {
  return (
    url === 'null' ||
    url === PREVIEW_FRAME_ORIGIN ||
    Boolean(
      url &&
        (url.startsWith(`${PREVIEW_FRAME_ORIGIN}/`) ||
          /^(?:about|data|blob):/i.test(url) ||
          /^(?:https?:\/\/[^/?#]+)?\/preview-frame(?:[?#]|$)/i.test(url))
    )
  );
}

/** Only the trusted desktop renderer may use media, write text to the clipboard,
 *  or put an element (a video in the side panel) into fullscreen. */
export function desktopPermissionAllowed(
  permission: string,
  sender: unknown,
  trustedSender: unknown,
  details?: PermissionSource,
  requestingOrigin?: string
): boolean {
  if (
    isBlockedPermissionSource(requestingOrigin) ||
    isBlockedPermissionSource(details?.securityOrigin) ||
    isBlockedPermissionSource(details?.requestingUrl) ||
    (details?.isMainFrame === false && (permission !== 'fullscreen' || !details.requestingUrl))
  ) {
    return false;
  }
  return (
    (permission === 'media' || permission === 'clipboard-sanitized-write' || permission === 'fullscreen') &&
    trustedSender != null &&
    sender === trustedSender
  );
}
