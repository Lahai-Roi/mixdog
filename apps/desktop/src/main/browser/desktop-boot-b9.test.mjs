import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const MAIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = join(MAIN_DIR, 'index.ts');

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function withStubFallback(target) {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop in obj) {
        const value = Reflect.get(obj, prop, receiver);
        return typeof value === 'function' ? value.bind(obj) : value;
      }
      if (prop === 'then') return undefined;
      if (prop === 'catch' || prop === 'finally') return () => makeStubProxy();
      return makeStubProxy();
    },
  });
}

function makeStubProxy() {
  function fn() {
    return proxy;
  }
  const proxy = new Proxy(fn, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'catch' || prop === 'finally') return () => proxy;
      if (prop === Symbol.iterator) return function* () {};
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'length') return 0;
      if (prop === 'size') return 0;
      if (prop === 'unref' || prop === 'ref') return () => proxy;
      return proxy;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy;
    },
  });
  return proxy;
}

/** Collect every static named/default/namespace import from index.ts so unrelated sibling modules can be stubbed. */
function collectStaticImports(source) {
  const specs = new Map();
  const importRe = /import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(importRe)) {
    const clause = match[1].trim();
    const specifier = match[2];
    if (specifier.startsWith('node:')) continue;
    if (clause.startsWith('type ')) continue;
    const names = specs.get(specifier) ?? new Set();
    const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
    if (braceMatch) {
      for (const part of braceMatch[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed || trimmed.startsWith('type ')) continue;
        const imported = trimmed.split(/\s+as\s+/)[0].trim();
        if (imported) names.add(imported);
      }
    }
    const beforeBrace = braceMatch ? clause.slice(0, braceMatch.index).trim().replace(/,$/, '').trim() : clause;
    if (beforeBrace && !beforeBrace.startsWith('*')) {
      names.add('default');
    }
    specs.set(specifier, names);
  }
  return specs;
}

test('B9 execution: localRelayHost starts with daemon before app-ready/first-paint, event-loop monitor runs at startup and while hidden to tray, hostId is read once, and browserPageIdentity shortcuts before host start', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'mixdog-b9-boot-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));

  const events = [];
  const diagEvents = [];
  const intervals = [];
  let hostIdReads = 0;
  let hostRoleHostId = null;
  let browserHostCreates = 0;
  let browserHostHostId = null;
  let capturedBrowserHost = null;
  let nextWebContentsId = 1;
  const windows = [];

  const loginEnvReady = deferred();
  const appReady = deferred();

  let fakeNow = 10_000;
  const realDateNow = Date.now;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realSetTimeout = globalThis.setTimeout;
  Date.now = () => fakeNow;
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = { fn: () => fn(...args), ms, cleared: false, unref() { return this; } };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true;
    else realClearInterval(handle);
  };
  t.after(() => {
    Date.now = realDateNow;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });

  const appEmitter = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    getPath: (name) => join(tempDir, name),
    getAppPath: () => tempDir,
    setPath: () => undefined,
    getVersion: () => '0.0.0-test',
    getLocale: () => 'en-US',
    setAppUserModelId: () => undefined,
    whenReady: () => appReady.promise,
    quit: () => undefined,
    exit: () => undefined,
    setAsDefaultProtocolClient: () => true,
    getLoginItemSettings: () => ({}),
    commandLine: { appendSwitch: () => undefined, hasSwitch: () => false },
    dock: { setIcon: () => undefined },
    getAppMetrics: () => [],
  });

  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this._visible = false;
      this._minimized = false;
      this._destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), {
        id: nextWebContentsId++,
        isDestroyed: () => this._destroyed,
        isLoadingMainFrame: () => false,
        setZoomFactor: () => undefined,
        setVisualZoomLevelLimits: async () => undefined,
        send: () => undefined,
        setWindowOpenHandler: () => undefined,
        session: {
          webRequest: { onHeadersReceived: () => undefined },
          setPermissionRequestHandler: () => undefined,
          setPermissionCheckHandler: () => undefined,
        },
        getOSProcessId: () => 1234,
      });
      windows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    isMinimized() { return this._minimized; }
    isFocused() { return this._visible; }
    show() { this._visible = true; this.emit('show'); }
    hide() { this._visible = false; this.emit('hide'); }
    minimize() { this._minimized = true; this.emit('minimize'); }
    restore() { this._minimized = false; this.emit('restore'); }
    focus() { this.emit('focus'); }
    destroy() { this._destroyed = true; this.emit('closed'); }
    close() { this.destroy(); }
    async loadURL() {}
    async loadFile() {}
    setBackgroundMaterial() {}
    setTitleBarOverlay() {}
    setMenuBarVisibility() {}
    getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    static getAllWindows() { return windows.filter((w) => !w.isDestroyed()); }
    static getFocusedWindow() { return null; }
    static fromWebContents() { return null; }
  }

  const ipcMain = Object.assign(new EventEmitter(), {
    handle: () => undefined,
    removeHandler: () => undefined,
  });

  const localProtocol = Object.assign(makeStubProxy(), {
    call: async () => ({ failed: [] }),
    whenSynced: async () => undefined,
    noteUserInput: () => undefined,
  });
  const localConnection = {
    id: 'local',
    kind: 'local',
    name: 'local',
    protocol: localProtocol,
    client: makeStubProxy(),
    start: async () => {
      events.push('daemon.start');
    },
  };

  const registry = new Map();
  globalThis.__b9BootMocks = {
    makeStubProxy,
    modules: {
      electron: {
        app: withStubFallback(appEmitter),
        BrowserWindow: FakeBrowserWindow,
        ipcMain: withStubFallback(ipcMain),
        powerMonitor: withStubFallback(new EventEmitter()),
        screen: withStubFallback(Object.assign(new EventEmitter(), { getAllDisplays: () => [] })),
        session: {
          defaultSession: withStubFallback({
            resolveProxy: async () => 'DIRECT',
          }),
          fromPartition: () => withStubFallback({}),
        },
        shell: makeStubProxy(),
        dialog: makeStubProxy(),
        clipboard: makeStubProxy(),
        crashReporter: makeStubProxy(),
        Notification: makeStubProxy(),
        powerSaveBlocker: makeStubProxy(),
        webContents: withStubFallback({ getAllWebContents: () => [] }),
      },
      './local-relay-host': {
        createLocalRelayHost: () => ({
          start: async () => {
            events.push('localRelayHost.start');
          },
          stop: async () => {
            events.push('localRelayHost.stop');
          },
        }),
      },
      './login-shell-environment': {
        readLoginShellEnvironment: () => loginEnvReady.promise,
        loginShellOverrides: () => ({}),
        withHomebrewPath: (env) => env,
      },
      './connections': {
        LOCAL_CONNECTION_ID: 'local',
        createDesktopConnection: () => localConnection,
        createConnectionWindowOpener: (opts) => (connection) => opts.create(connection),
      },
      './protocol/desktop-host-wiring': {
        readOrCreateHostId: () => {
          hostIdReads += 1;
          return 'host-id-once';
        },
        createLocalHostRole: (opts) => {
          hostRoleHostId = opts.hostId;
          return withStubFallback({
            host: withStubFallback({
              reports: withStubFallback({ power: () => undefined }),
              publishRemoteFrame: async () => undefined,
              publishRemoteTabs: async () => undefined,
              streamedPageChanged: () => undefined,
            }),
            claimNow: () => undefined,
            firstClaim: Promise.resolve(),
            computerPill: makeStubProxy(),
          });
        },
      },
      './desktop-diagnostics': {
        createDesktopDiagnostics: () => ({
          write: (event, data) => diagEvents.push({ event, data }),
          flush: async () => undefined,
        }),
      },
      './window-state': {
        readWindowState: async () => ({ width: 1200, height: 800 }),
        trackWindowState: () => () => undefined,
      },
      './session-link-scheme': {
        registerAppImageSessionLinkScheme: async () => ({ outcome: 'ok' }),
        registerSessionLinkScheme: () => undefined,
        openLinkedSession: () => undefined,
        optionsOfLaunch: () => [],
        receiveSessionLink: () => 'unopened',
        relaunchWithoutSessionLink: () => undefined,
      },
      './settings-store': {
        DesktopSettingsStore: class {
          async watch() { return () => undefined; }
          async read() { return {}; }
        },
      },
      './launch-version': {
        LAUNCH_VERSION_FILE: 'launch-version.json',
        recordLaunchVersion: async () => false,
        acknowledgeAnnouncement: () => undefined,
      },
      './ipc': {
        registerDesktopIpc: (_window, _client, opts) => {
          capturedBrowserHost = opts.browserHost ?? null;
          return () => undefined;
        },
      },
      './browser-subsystem': {
        setPageFaultDiagnosticSink: () => undefined,
        createBrowserApprovalGrants: () => makeStubProxy(),
        setBrowserApprovalHooks: () => undefined,
        createApprovalRequesterResolver: () => makeStubProxy(),
        createAccountAdminCheck: () => makeStubProxy(),
        createElectronScreenDisplays: () => makeStubProxy(),
        createElectronScreenInputHost: () => makeStubProxy(),
        createPillScreenIndicator: () => makeStubProxy(),
        createSecureDesktopAdapter: () => makeStubProxy(),
        createSecureDesktopHelper: () => makeStubProxy(),
        createSecureDesktopClient: () => makeStubProxy(),
        secureDesktopInstallerFor: () => makeStubProxy(),
        createPcAccess: () => makeStubProxy(),
        pendingRevokesFile: () => join(tempDir, 'revokes.json'),
        createBrowserHost: (_window, opts) => {
          browserHostCreates += 1;
          browserHostHostId = opts.hostId;
          return withStubFallback({
            browserPageIdentity: async (url, preview) => ({ url, preview: Boolean(preview) }),
            setControlEnabled: () => undefined,
            setAutoSignIn: () => undefined,
            dispose: async () => undefined,
          });
        },
      },
    },
  };
  t.after(() => {
    delete globalThis.__b9BootMocks;
  });

  const indexSource = readFileSync(INDEX_PATH, 'utf8');
  const staticImports = collectStaticImports(indexSource);
  for (const [spec, names] of staticImports) registry.set(spec, names);
  registry.set('./browser-subsystem', new Set(['createBrowserHost']));

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        context.parentURL &&
        fileURLToPath(context.parentURL).toLowerCase() === INDEX_PATH.toLowerCase() &&
        !specifier.startsWith('node:')
      ) {
        return { url: `b9mock://${encodeURIComponent(specifier)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith('b9mock://')) return nextLoad(url, context);
      const spec = decodeURIComponent(url.slice('b9mock://'.length));
      const names = new Set(registry.get(spec) ?? []);
      const custom = globalThis.__b9BootMocks.modules[spec];
      if (custom) for (const key of Object.keys(custom)) names.add(key);
      const lines = [
        `const mocks = globalThis.__b9BootMocks;`,
        `const custom = mocks.modules[${JSON.stringify(spec)}] || {};`,
        `const get = (k) => (k in custom ? custom[k] : /_FILE$/.test(k) ? k.toLowerCase() : mocks.makeStubProxy());`,
      ];
      for (const name of names) {
        if (name === 'default') lines.push(`export default get('default');`);
        else lines.push(`export const ${name} = get(${JSON.stringify(name)});`);
      }
      return { format: 'module', source: lines.join('\n'), shortCircuit: true };
    },
  });
  t.after(() => hooks.deregister());

  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => realSetTimeout(resolve, 0));
  };

  await import(`${pathToFileURL(INDEX_PATH).href}?b9=${Date.now()}`);
  await flush();

  // Item 3: daemon starts at boot; as soon as loginShellEnvironmentReady resolves,
  // localRelayHost.start() executes BEFORE app.whenReady() and BEFORE any window or first paint.
  assert.ok(events.includes('daemon.start'), 'daemon starts immediately at boot');
  assert.equal(events.includes('localRelayHost.start'), false, 'relay waits for login shell environment');
  loginEnvReady.resolve({ environment: {}, failures: [] });
  await flush();
  assert.ok(
    events.includes('localRelayHost.start'),
    'localRelayHost starts as soon as login shell environment is ready, before app-ready/first-paint'
  );
  assert.equal(windows.length, 0, 'no window created yet when localRelayHost started');

  // Item 4 (kept): hostId is read once at boot.
  assert.equal(hostIdReads, 1, 'readOrCreateHostId called once at boot');
  assert.equal(hostRoleHostId, 'host-id-once');

  // Item 4: app.whenReady() starts the event-loop monitor immediately — before any window is visible (startup stalls).
  appReady.resolve();
  await flush();
  const loopMonitor = intervals.find((entry) => entry.ms === 1_000 && !entry.cleared);
  assert.ok(loopMonitor, 'event-loop monitor starts on app-ready even with 0 visible windows');

  // Simulate a 400 ms stall during startup (while 0 windows are visible).
  fakeNow += 1_400;
  loopMonitor.fn();
  const startupLag = diagEvents.filter((entry) => entry.event === 'main-event-loop-lag');
  assert.equal(startupLag.length, 1, 'startup event-loop stall is recorded before any window is shown');

  // Show window, then hide it to tray (0 visible windows): monitor must stay active and keep recording tray stalls.
  assert.ok(windows.length >= 1, 'main window created after app-ready');
  windows[0].show();
  windows[0].hide();
  assert.equal(loopMonitor.cleared, false, 'event-loop monitor stays running when window hides to tray');
  fakeNow += 1_500;
  loopMonitor.fn();
  const trayLag = diagEvents.filter((entry) => entry.event === 'main-event-loop-lag');
  assert.equal(trayLag.length, 2, 'tray event-loop stall is recorded while no window is visible');

  // Item 4 (kept): browserPageIdentity shortcuts without starting the browser host when no page-identity.bin exists,
  // and starting the browser host reuses the single desktopHostId without a second readOrCreateHostId call.
  assert.ok(capturedBrowserHost, 'browserHost IPC proxy was registered');
  const skipped = await capturedBrowserHost.browserPageIdentity('https://example.test', false);
  assert.equal(skipped, null);
  assert.equal(browserHostCreates, 0, 'non-preview browserPageIdentity skips starting browser host without cache file');

  const previewed = await capturedBrowserHost.browserPageIdentity('https://example.test', true);
  assert.deepEqual(previewed, { url: 'https://example.test', preview: true });
  assert.equal(browserHostCreates, 1, 'preview browserPageIdentity starts browser host');
  assert.equal(browserHostHostId, 'host-id-once', 'browser host reuses desktopHostId');
  assert.equal(hostIdReads, 1, 'readOrCreateHostId is still called only once after browser host starts');
});
