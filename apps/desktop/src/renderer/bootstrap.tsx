import './process-shim';
// UI language resolves synchronously here, BEFORE any App module evaluates:
// module-level English strings pass through t() at import time.
import './i18n';
import './component-styles';
import { setImageLightboxLoader } from './image-lightbox-host';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AppUpdateBanner } from './AppUpdateBanner';
import { lazy, Suspense } from 'react';

// Connection banner of an Electron window (server link, server-window
// reopening); its styles load with it, after the first paint.
const ConnectionStatusBanner = lazy(() =>
  import('./ConnectionStatusBanner').then((module) => ({ default: module.ConnectionStatusBanner }))
);
import { RemoteClaimPrompt } from './RemoteClaimPrompt';
import { partsLoaded } from './separate/out-parts';
import { DesktopErrorBoundary, installGlobalRendererDiagnostics } from './RendererRecovery';
import './font-faces-styles';
import './bootstrap-styles';
import './webview-zoom';
import { isElectronRenderer, isNativeDesktopWindow, isRemoteHostRenderer } from './remote-ui-projection';
import { installShellViewport } from './shell-viewport';
import { installFocusModality } from './focus-modality';
import { installKeyboardFlick, installTouchGestures } from './touch-gestures';
import {
  installMobileSurfaceMarker,
  isMobileDeviceSurface,
  isMobileRemoteSurface,
  isWideTouchRemoteSurface,
} from './mobile-surface';
import { preloadTurnReview } from './ComposerDock';
import { preloadSessionRail } from './conversation-pane-composer-dock';
import { warmSessionContextStatus } from './session-context-prefetch';
import { getSessionPanelShown } from './side-panel-preferences';
import { installMotionVisibility } from './motion-visibility';
import { installDecorativeMotionSync } from './decorative-motion-sync';
import { installChatTextSize } from './chat-text-size-preference';
import { applyFontSettings } from './appearance/font-settings';
import { safeLocalStorage } from './local-storage';
import { installScrollbarMetrics } from './scrollbar-metrics';
import { markBootStage } from './boot-metrics';
import { installRendererPerfProbe } from './renderer-perf-probe';
import { scheduleFontWarmup } from './font-warmup';
import { defaultSessionLaneStore } from './session-lane-store';
import { holdStartupReads } from './startup-reads';
import { announceShellPainted } from './remote-first-screen-hold';
import { recoverShellBootstrap } from './shell-update-state';

markBootStage('renderer-entry');
setImageLightboxLoader(() => import('./image-lightbox'));
if (import.meta.env?.DEV) performance.mark('mixdog:startup:renderer-entry');
const removeGlobalRendererDiagnostics = installGlobalRendererDiagnostics();
window.addEventListener('beforeunload', removeGlobalRendererDiagnostics, { once: true });
const removeRendererPerfProbe = installRendererPerfProbe();
window.addEventListener('beforeunload', removeRendererPerfProbe, { once: true });
const removeShellViewport = installShellViewport();
window.addEventListener('beforeunload', removeShellViewport, { once: true });
// Focus rings are keyboard chrome: the root records whether the last
// interaction came from a pointer, and 02-base.css hides button focus frames
// while it did (user: 동작 끝났는데 선택 프레임이 남는다).
const removeFocusModality = installFocusModality();
window.addEventListener('beforeunload', removeFocusModality, { once: true });
installTouchGestures();
installKeyboardFlick(window);
// Measured scrollbar reserve BEFORE the first paint: every gutter-paying
// layout (session rail, transcript column, settings/studio padding, SCM dock)
// reads --mx-scrollbar-gutter, which is 0 where scrollbars are overlays.
const removeScrollbarMetrics = installScrollbarMetrics();
window.addEventListener('beforeunload', removeScrollbarMetrics, { once: true });
// Phone marker BEFORE the first React render (user: 첫 진입 레이아웃 시프트):
// the Chrome-toolbar/drawer/popup CSS keys on the root attribute, so it must
// exist before the desktop grammar can paint even once.
const removeMobileSurfaceMarker = installMobileSurfaceMarker();
window.addEventListener('beforeunload', removeMobileSurfaceMarker, { once: true });
const removeMotionVisibility = installMotionVisibility();
window.addEventListener('beforeunload', removeMotionVisibility, { once: true });
const removeDecorativeMotionSync = installDecorativeMotionSync();
window.addEventListener('beforeunload', removeDecorativeMotionSync, { once: true });
// Per-device chat text size BEFORE the first paint, so the transcript never
// reflows from the default scale to the stored one.
const removeChatTextSize = installChatTextSize();
window.addEventListener('beforeunload', removeChatTextSize, { once: true });
// Settings → Theme (fonts, user JSON theme) BEFORE the first paint, like
// the chat text size: no flash of the default face, size or palette. The
// theme repaints itself once the light/dark attribute lands.
applyFontSettings();
void start().catch((error: unknown) => {
  // As main.tsx does for a shell that could not load.
  if (!isElectronRenderer()) recoverShellBootstrap();
  throw error;
});

// Hand the browser's pre-React gate to the same in-app boot cover as Desktop.
// A timer or navigation signal must not expose unfinished catalogs, layout or
// onboarding. DesktopBootGate owns readiness and its bounded recovery path.
function revealInstalledWebApp(onRevealed?: () => void): void {
  const reveal = (window as typeof window & { mixdogRevealApp?: () => void }).mixdogRevealApp;
  if (typeof reveal !== 'function') {
    onRevealed?.();
    return;
  }
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      reveal();
      onRevealed?.();
    });
  } else {
    reveal();
    onRevealed?.();
  }
}

/** Everything from the stored theme on. This module itself awaits nothing: in the built app the theme's chunk imports this
 *  module's chunk, so either would wait for the other for good. */
async function start(): Promise<void> {
  if (safeLocalStorage()?.getItem('mixdog.desktop.user-theme.v1') || document.getElementById('mixdog-user-theme')) {
    // Without it the app still starts, in the built-in theme.
    await import('./appearance/user-theme').then((module) => module.applyStoredUserTheme()).catch(() => undefined);
  }
  // Listens once its chunk, which holds the theme's, is here. Never awaited, as above.
  void import('./preference-sync')
    .then(({ installPreferenceSync }) => {
      window.addEventListener('beforeunload', installPreferenceSync(), { once: true });
    })
    .catch(() => {});

  // Listen before React mounts. Persisted pane session ids are not registered
  // here: usePaneWorkspace first authorizes them against the durable catalog.
  defaultSessionLaneStore.start();
  holdStartupReads();
  if (!isMobileDeviceSurface() && !isMobileRemoteSurface() && !isWideTouchRemoteSurface() && getSessionPanelShown()) {
    void preloadSessionRail().catch(() => {});
    void preloadTurnReview().catch(() => {});
    if (!isRemoteHostRenderer()) {
      void import('./boot-session-read')
        .then(({ restoredUncoveredRailSessionIds }) => {
          for (const sessionId of restoredUncoveredRailSessionIds()) {
            warmSessionContextStatus(sessionId, { preMount: true });
          }
        })
        .catch(() => {});
    }
  }

  const nativeDesktop = isNativeDesktopWindow();
  let criticalFontsReady: Promise<unknown> = Promise.resolve();
  try {
    const criticalFontLoads: Promise<unknown>[] = [
      // Pretendard's dynamic subset splits Hangul away from its Latin face.
      // Supplying Korean text starts a Hangul range before React's first layout.
      document.fonts.load('400 15px "Pretendard Variable"', '한글'),
    ];
    if (nativeDesktop) {
      // The mono face is part of desktop's first paint (code, terminal), so
      // native windows start it here too; remote mobile loads it after reveal.
      criticalFontLoads.push(document.fonts.load('400 13px "JetBrains Mono Variable"'));
    }
    criticalFontsReady = Promise.allSettled(criticalFontLoads);
  } catch {
    /* font swap stays a cosmetic fallback */
  }

  const reactCommitted = new Promise<void>((resolve) => {
    window.addEventListener('mixdog:react-committed', () => resolve(), { once: true });
  });
  void reactCommitted.then(() => announceShellPainted());
  function draw(): void {
    createRoot(document.getElementById('root')!).render(
      // An app that throws never commits: its recovery screen is then the shell that paints.
      <DesktopErrorBoundary onFailureShown={() => announceShellPainted()}>
        <App />
        <RemoteClaimPrompt />
        <AppUpdateBanner />
        {window.mixdogDesktop?.connection ? (
          <Suspense fallback={null}>
            <ConnectionStatusBanner />
          </Suspense>
        ) : null}
      </DesktopErrorBoundary>
    );
    markBootStage('react-render-requested');
  }
  // Not awaited here: the parts are made of this module's own chunk.
  const loadingParts = partsLoaded();
  if (loadingParts) void loadingParts.then(draw);
  else draw();

  // Hidden windows throttle requestAnimationFrame, so using a double-rAF as the
  // main-process handshake created a circular wait with ready-to-show. App emits
  // this after the complete initial tree's layout effects have committed.
  void reactCommitted.then(() => {
    // The explicit probe above cannot predict every Hangul range used by the
    // restored task. After React has committed, FontFaceSet.ready covers the exact
    // subsets requested by the launch DOM before the hidden window is revealed.
    let renderedFontsReady: Promise<unknown> = Promise.resolve();
    try {
      renderedFontsReady = document.fonts.ready;
    } catch {
      /* font readiness remains a cosmetic launch guard */
    }
    const fontRevealBudgetMs = nativeDesktop ? 300 : 150;
    const fontsSettled = Promise.race([
      Promise.allSettled([criticalFontsReady, renderedFontsReady]),
      new Promise((resolve) => window.setTimeout(resolve, fontRevealBudgetMs)),
    ]);
    void fontsSettled.then(() => {
      markBootStage('fonts-settled');
      window.mixdogDesktop?.rendererReady?.();
      revealInstalledWebApp(() => {
        if (!nativeDesktop) {
          try {
            void Promise.resolve(document.fonts?.load?.('400 13px "JetBrains Mono Variable"')).catch(() => undefined);
          } catch {
            /* font swap stays a cosmetic fallback */
          }
        }
      });
      // With the launch faces settled and the window revealed, warm UI text
      // faces without fetching fonts that only equations use.
      scheduleFontWarmup();
    });
  });

  if ((window as { __mixdogStartupSettled?: boolean }).__mixdogStartupSettled) {
    markBootStage('startup-restored');
  } else {
    window.addEventListener('mixdog:startup-settled', () => markBootStage('startup-restored'), { once: true });
  }
}
