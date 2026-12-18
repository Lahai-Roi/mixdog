// The window's own Electron settings that stay in main: the zoom factor, the native title bar, the notification sound preview and
// quit. The desktop settings, capability calls and the font list are requests of the window's own core connection.
import type { App, BrowserWindow } from 'electron';
import { DESKTOP_IPC } from '../shared/contract';
import type { DesktopSettingsStore } from './settings-store';
import { setDesktopTitleBarDim, setDesktopTitleBarTheme, setDesktopTitleBarZoom } from './window-options';
import { requiredString, requiredZoomFactor } from './ipc-validation';
import type { IpcHandle as Handle } from './ipc';
import { joinEditorBackupFlush } from './editor-backup-flush';

interface WindowSettingsIpcOptions {
  window: BrowserWindow;
  app: Pick<App, 'quit'>;
  handle: Handle;
  invokeDesktopOperation: <T>(method: string, args: unknown[]) => Promise<T>;
  settingsStore?: Pick<DesktopSettingsStore, 'readZoom' | 'updateZoom'>;
  /** Settings → Notifications: play the notification sound at the saved volume. */
  previewNotificationSound?: () => Promise<string>;
  /** This PC's opt-in for a phone to use Ego Lite; absent in a server window. */
  egoRemote?: {
    enabled(): boolean;
    setEnabled(enabled: boolean): Promise<boolean>;
    /** Every change of the opt-in, wherever it came from (the on-PC pill's Stop too). */
    subscribe(listener: (enabled: boolean) => void): () => void;
  };
}

export function registerWindowSettingsIpc({
  window,
  app,
  handle,
  invokeDesktopOperation,
  settingsStore,
  previewNotificationSound,
  egoRemote,
}: WindowSettingsIpcOptions): () => void {
  const applyZoom = (factor: number) => {
    window.webContents.setZoomFactor(factor);
    setDesktopTitleBarZoom(window, factor);
  };

  handle(DESKTOP_IPC.previewNotificationSound, () => previewNotificationSound?.() ?? 'unsupported');
  // This PC's window only; the Settings toggle follows a change made elsewhere (the pill's Stop).
  const stopEgoRemoteWatch = egoRemote?.subscribe((enabled) => {
    if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.egoRemoteEnabledChanged, enabled);
  });
  handle(DESKTOP_IPC.getEgoRemoteEnabled, () => egoRemote?.enabled() ?? null);
  handle(DESKTOP_IPC.setEgoRemoteEnabled, (_event, enabled) => {
    if (!egoRemote) throw new Error("Ego Lite remote access is this PC's setting.");
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean.');
    return egoRemote.setEnabled(enabled);
  });
  handle(DESKTOP_IPC.getZoomFactor, async () => {
    const factor = settingsStore
      ? await settingsStore.readZoom()
      : await invokeDesktopOperation<number>('readZoom', []);
    applyZoom(factor);
    return factor;
  });
  handle(DESKTOP_IPC.setZoomFactor, async (_event, value) => {
    const requested = requiredZoomFactor(value);
    const factor = settingsStore
      ? await settingsStore.updateZoom(requested)
      : await invokeDesktopOperation<number>('updateZoom', [requested]);
    applyZoom(factor);
    window.webContents.send(DESKTOP_IPC.zoomFactorChanged, factor);
    return factor;
  });
  let appliedTheme: string | undefined;
  handle(DESKTOP_IPC.applyTitleBarTheme, async (_event, theme, systemPreference) => {
    const resolved = requiredString(theme, 'theme');
    setDesktopTitleBarTheme(window, resolved, systemPreference === true);
    // The first apply is the window booting; a later change is the user's choice,
    // which paired browsers without their own theme follow.
    const applied = `${resolved}|${systemPreference === true}`;
    const changed = appliedTheme !== undefined && appliedTheme !== applied;
    appliedTheme = applied;
    if (changed) void invokeDesktopOperation('notifySettingsChanged', ['desktop']).catch(() => {});
  });
  // Fullscreen-modal dim for the native WCO caption band: the renderer sends
  // pre-composited hex colors; anything malformed clears back to the theme.
  handle(DESKTOP_IPC.setTitleBarDim, async (_event, dim) => {
    const record = (dim && typeof dim === 'object' ? dim : {}) as Record<string, unknown>;
    const hex = /^#[0-9a-f]{6}$/i;
    const valid =
      typeof record.color === 'string' &&
      hex.test(record.color) &&
      typeof record.symbolColor === 'string' &&
      hex.test(record.symbolColor);
    setDesktopTitleBarDim(
      window,
      valid ? { color: record.color as string, symbolColor: record.symbolColor as string } : null
    );
  });
  // before-quit owns the confirmation and the host teardown: disposing the
  // host here first would leave a cancelled quit with a dead service.
  handle(DESKTOP_IPC.quit, () => {
    app.quit();
  });
  // This window runs the desktop preload, which answers a quit's backup flush.
  const disposeBackupFlush = joinEditorBackupFlush(window);
  return () => {
    stopEgoRemoteWatch?.();
    disposeBackupFlush();
  };
}
