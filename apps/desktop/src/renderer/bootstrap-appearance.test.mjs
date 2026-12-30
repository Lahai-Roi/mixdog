import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';
import { waitFor } from './test-support/wait-for.mjs';
import { THEME_SCHEMA_URL } from './appearance/theme-file';

const noop = () => () => {};
const stub = (namedExports) => ({ namedExports });
const Nothing = () => null;

const STUBS = {
  './process-shim.ts': {},
  './font-faces-styles.ts': {},
  './bootstrap-styles.ts': {},
  './webview-zoom.ts': {},
  './App.tsx': { App: Nothing },
  './AppUpdateBanner.tsx': { AppUpdateBanner: Nothing },
  './RemoteClaimPrompt.tsx': { RemoteClaimPrompt: Nothing },
  './RendererRecovery.tsx': {
    DesktopErrorBoundary: ({ children }) => children,
    installGlobalRendererDiagnostics: noop,
  },
  './ComposerDock.tsx': { preloadTurnReview: async () => {} },
  './conversation-pane-composer-dock.tsx': { preloadSessionRail: async () => {} },
  './session-rail-info.tsx': { warmSessionContextStatus() {} },
  './boot-session-read.ts': { restoredUncoveredRailSessionIds: () => [] },
  './shell-viewport.ts': { installShellViewport: noop },
  './focus-modality.ts': { installFocusModality: noop },
  './motion-visibility.ts': { installMotionVisibility: noop },
  './decorative-motion-sync.ts': { installDecorativeMotionSync: noop },
  './chat-text-size-preference.ts': { installChatTextSize: noop },
  './scrollbar-metrics.ts': { installScrollbarMetrics: noop },
  './boot-metrics.ts': { markBootStage() {} },
  './font-warmup.ts': { scheduleFontWarmup() {} },
  './session-lane-store.ts': { defaultSessionLaneStore: { start() {} } },
};

const THEME = JSON.stringify({
  $schema: THEME_SCHEMA_URL,
  name: 'Harbor',
  defs: { night: '#0f1720', paper: '#f6f3ea' },
  roles: { background: { dark: 'night', light: 'paper' }, text: { dark: '#e6edf3', light: '#1d232b' } },
});

test('the entry applies the saved fonts and theme before the first render', async (t) => {
  // Registered on the test context: restored when the test ends.
  let atFirstRender = null;
  t.mock.module('react-dom/client', {
    namedExports: {
      createRoot: () => ({
        render() {
          const root = document.documentElement;
          atFirstRender = {
            ui: root.style.getPropertyValue('--mx-font-ui-user'),
            scale: root.style.getPropertyValue('--mx-ui-scale'),
            themeSheet: document.getElementById('mixdog-user-theme')?.textContent ?? '',
          };
        },
      }),
    },
  });
  for (const [file, exports] of Object.entries(STUBS)) t.mock.module(file, stub(exports));
  const { window, document } = installTestDom(t, { actEnvironment: false, expose: ['MutationObserver'] });
  document.documentElement.dataset.mixdogTheme = 'dark';
  window.localStorage.setItem('mixdog.desktop.fonts.v1', JSON.stringify({ ui: 'Inter', uiSize: 17.5 }));
  window.localStorage.setItem(
    'mixdog.desktop.user-themes.v1',
    JSON.stringify([{ id: 'harbor', name: 'Harbor', source: THEME }])
  );
  window.localStorage.setItem('mixdog.desktop.user-theme.v1', 'harbor');

  await import('./bootstrap.tsx');
  await waitFor(() => atFirstRender);
  assert.equal(atFirstRender.ui, '"Inter",');
  assert.equal(atFirstRender.scale, '1.25');
  assert.match(atFirstRender.themeSheet, /--mx-bg-deep: #0f1720;/);
});

test('remote mobile reveal prioritizes Pretendard and loads JetBrains Mono only after reveal rAF fires', async (t) => {
  for (const [file, exports] of Object.entries(STUBS)) t.mock.module(file, stub(exports));
  t.mock.module('./remote-first-screen-hold.ts', stub({ announceShellPainted() {} }));
  t.mock.module('react-dom/client', {
    namedExports: {
      createRoot: () => ({
        render() {},
      }),
    },
  });
  const { window, document } = installTestDom(t, {
    actEnvironment: false,
    expose: ['MutationObserver'],
    globals: { navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile' } },
  });
  const fontLoads = [];
  let releaseMono;
  const monoPromise = new Promise((resolve) => {
    releaseMono = resolve;
  });
  Object.defineProperty(document, 'fonts', {
    value: {
      ready: Promise.resolve(),
      load: (font, text) => {
        fontLoads.push(text ? `${font}:${text}` : font);
        return font.includes('JetBrains Mono') ? monoPromise : Promise.resolve([]);
      },
    },
  });
  let revealed = false;
  const rAFQueue = [];
  window.requestAnimationFrame = (cb) => {
    rAFQueue.push(cb);
    return rAFQueue.length;
  };
  window.mixdogRevealApp = () => {
    revealed = true;
  };

  await import('./bootstrap.tsx?mobile-font-gate');
  assert.deepEqual(fontLoads, ['400 15px "Pretendard Variable":한글']);

  window.dispatchEvent(new window.Event('mixdog:react-committed'));
  for (let i = 0; i < 20 && rAFQueue.length === 0; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(rAFQueue.length, 1, 'reveal frame was scheduled');
  assert.equal(revealed, false, 'reveal has not executed before rAF fires');
  assert.deepEqual(
    fontLoads,
    ['400 15px "Pretendard Variable":한글'],
    'JetBrains Mono must not start loading before reveal rAF executes'
  );

  rAFQueue.shift()();
  assert.equal(revealed, true, 'mobile shell reveals when rAF executes');
  assert.deepEqual(fontLoads, ['400 15px "Pretendard Variable":한글', '400 13px "JetBrains Mono Variable"']);
  releaseMono([]);
});

test('the entry has evaluated before the stored theme it waits for has, then renders in it', async (t) => {
  const events = [];
  let applied;
  for (const [file, exports] of Object.entries(STUBS)) t.mock.module(file, stub(exports));
  // The theme's chunk imports the entry's in the built app: it is there only once the entry has evaluated.
  t.mock.module(
    './appearance/user-theme.ts',
    stub({
      applyStoredUserTheme: () => {
        events.push('theme');
        return new Promise((resolve) => (applied = resolve));
      },
    })
  );
  t.mock.module('react-dom/client', stub({ createRoot: () => ({ render: () => events.push('render') }) }));
  const { window } = installTestDom(t, { actEnvironment: false, expose: ['MutationObserver'] });
  window.localStorage.setItem('mixdog.desktop.user-theme.v1', 'harbor');

  const entry = import('./bootstrap.tsx?stored-theme').then(() => 'evaluated');
  await waitFor(() => applied);
  assert.equal(await Promise.race([entry, new Promise((resolve) => setTimeout(resolve, 50, 'waiting'))]), 'evaluated');
  assert.deepEqual(events, ['theme'], 'nothing is drawn in the built-in theme first');
  applied();
  await waitFor(() => events.length > 1);
  assert.deepEqual(events, ['theme', 'render']);
});

test('a start that fails after the entry has evaluated is recovered as a page that could not load, and reported', async (t) => {
  let recovered = 0;
  for (const [file, exports] of Object.entries(STUBS)) t.mock.module(file, stub(exports));
  t.mock.module('./shell-update-state.ts', stub({ recoverShellBootstrap: () => (recovered += 1) }));
  t.mock.module(
    'react-dom/client',
    stub({
      createRoot: () => {
        throw new Error('no root');
      },
    })
  );
  installTestDom(t, {
    actEnvironment: false,
    expose: ['MutationObserver'],
    globals: { navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile' } },
  });
  const reported = [];
  const listeners = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', (error) => reported.push(error.message));
  t.after(() => {
    process.removeAllListeners('unhandledRejection');
    for (const listener of listeners) process.on('unhandledRejection', listener);
  });
  await import('./bootstrap.tsx?failed-start');
  await waitFor(() => reported.length > 0);
  assert.equal(recovered, 1);
  assert.deepEqual(reported, ['no root']);
});
