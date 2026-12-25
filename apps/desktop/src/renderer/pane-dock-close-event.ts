export const PANE_DOCK_CLOSE_EVENT = 'mixdog:pane-dock-close';
export type PaneDockCloseSurface = 'browser' | 'terminal' | 'session-diff' | 'visualize' | 'agent-session';

export function requestPaneDockClose(surface: PaneDockCloseSurface, sessionId?: string): void {
  window.dispatchEvent(new CustomEvent(PANE_DOCK_CLOSE_EVENT, { detail: { surface, sessionId } }));
}
