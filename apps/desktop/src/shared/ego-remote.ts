import { MAIN_BROWSER_PAGE_PREFIX } from './contract-browser';

/** Opaque page ids of Ego Lite tabs a paired phone may view; they ride the main-workspace tab id space. */
export const EGO_REMOTE_TAB_PREFIX = `${MAIN_BROWSER_PAGE_PREFIX}ego-`;

/** The lobby page: always listed while the PC allows it, and what the ⋯ menu entry opens. */
export const EGO_REMOTE_HOME_TAB_ID = `${EGO_REMOTE_TAB_PREFIX}home`;

export function isEgoRemoteTabId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(EGO_REMOTE_TAB_PREFIX);
}

/** A main-frame address a phone may be shown and may drive: http(s), or a blank page. Anything else (`chrome://`, files,
 *  the browser's own pages) is facts only. */
export function egoUrlAllowed(url: string): boolean {
  return url === '' || url === 'about:blank' || /^https?:\/\//iu.test(url);
}

/** The host's tab list as one page sees it: an Ego page roams over Ego tabs only, any other page never lists them. */
export function remoteTabsForPage<T extends { id: string }>(tabs: readonly T[], sessionId: string): T[] {
  const ego = isEgoRemoteTabId(sessionId);
  return tabs.filter((tab) => isEgoRemoteTabId(tab.id) === ego);
}

/** The connected host offers Ego Lite when its tab list carries the lobby page. */
export function egoRemoteAdvertised(tabs: readonly { id: string }[]): boolean {
  return tabs.some((tab) => tab.id === EGO_REMOTE_HOME_TAB_ID);
}
