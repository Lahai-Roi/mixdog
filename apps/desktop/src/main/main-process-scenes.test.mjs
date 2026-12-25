import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const INDEX = join(dirname(fileURLToPath(import.meta.url)), 'index.ts');
const MARKER = 'gpu-rendering-fallback.json';

/** Answers every read, call and construction with itself. */
function stub(target = {}) {
  const proxy = new Proxy(function anything() {}, {
    get(_fn, prop) {
      if (prop in target) return target[prop];
      if (prop === 'then') return undefined;
      if (prop === Symbol.iterator) return function* none() {};
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'length' || prop === 'size') return 0;
      return stub();
    },
    apply: () => stub(),
    construct: () => stub(),
  });
  return proxy;
}

/** An emitter whose other methods, which no scene cares for, do nothing. */
class LenientEmitter extends EventEmitter {}
Object.setPrototypeOf(
  LenientEmitter.prototype,
  new Proxy(EventEmitter.prototype, {
    get: (own, prop, self) => {
      if (prop in own) return Reflect.get(own, prop, self);
      return typeof prop === 'string' && prop !== 'then' ? () => undefined : undefined;
    },
  })
);

/** The names index.ts imports from each of its modules. */
function importedNames(source) {
  const names = new Map();
  for (const [, clause, specifier] of source.matchAll(/^import\s+(?!type\s)([\s\S]*?)\s+from\s+'([^']+)'/gm)) {
    const listed = /\{([\s\S]*)\}/.exec(clause)?.[1] ?? '';
    names.set(
      specifier,
      listed
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part && !part.startsWith('type '))
        .map((part) => part.split(/\s+as\s+/)[0])
    );
  }
  // Loaded when first needed, and read as `mod`.
  names.set('./browser-subsystem', [...new Set([...source.matchAll(/\bmod\.(\w+)/g)].map(([, name]) => name))]);
  return names;
}

/** Starts the real main process module over stand-ins of everything but its graphics recovery, up to its first window. */
async function startMain(t, { settings = {}, start = '', marker, stand = {} } = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'mixdog-main-scenes-'));
  if (marker) writeFileSync(join(userData, MARKER), marker);
  const software = [];
  const windows = [];
  const quits = [];
  const dialogs = [];
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    getPath: () => userData,
    getAppPath: () => userData,
    getVersion: () => '1.0.0',
    getLocale: () => 'en-US',
    whenReady: async () => {},
    isReady: () => true,
    quit: () => quits.push('quit'),
    setName() {},
    setPath() {},
    setAppUserModelId() {},
    disableHardwareAcceleration: () => software.push('software'),
    getAppMetrics: () => [],
    commandLine: { appendSwitch() {}, hasSwitch: () => false },
  });
  class BrowserWindow extends LenientEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.webContents = Object.assign(new LenientEmitter(), {
        id: windows.length + 1,
        isDestroyed: () => this.destroyed,
        setVisualZoomLevelLimits: async () => {},
      });
      windows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return true;
    }
    isMinimized() {
      return false;
    }
    isFocused() {
      return true;
    }
    async loadURL() {}
    async loadFile() {}
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
    static getAllWindows() {
      return windows.filter((window) => !window.destroyed);
    }
    static getFocusedWindow() {
      return null;
    }
  }
  const local = { id: 'local', kind: 'local', name: 'local', protocol: stub(), client: stub(), start: async () => {} };
  const modules = {
    electron: {
      app,
      BrowserWindow,
      dialog: { showMessageBox: () => new Promise((answer) => dialogs.push((response) => answer({ response }))) },
      powerMonitor: new EventEmitter(),
      screen: Object.assign(new EventEmitter(), {
        getAllDisplays: () => [],
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      }),
      ipcMain: Object.assign(new EventEmitter(), { handle() {}, removeHandler() {} }),
    },
    './connections': {
      LOCAL_CONNECTION_ID: 'local',
      createDesktopConnection: () => local,
      createConnectionWindowOpener: (options) => (connection) => options.create(connection),
    },
    './session-link-scheme': { registerAppImageSessionLinkScheme: async () => ({ outcome: 'ok' }) },
    './window-state': { readWindowState: async () => null },
    './settings-store': {
      DesktopSettingsStore: class {
        async watch(apply) {
          apply(settings);
          return () => {};
        }
        async read() {
          return settings;
        }
      },
    },
    './quit-question': { createQuitQuestion: () => ({ holdsQuit: () => false, onLastClose() {} }) },
    './launch-version': { LAUNCH_VERSION_FILE: 'launch-version.json', recordLaunchVersion: async () => false },
    './login-shell-environment': {
      readLoginShellEnvironment: async () => ({ environment: {}, failures: [] }),
      loginShellOverrides: () => ({}),
      withHomebrewPath: (env) => env,
    },
    ...stand,
  };
  const scene = encodeURIComponent(`${t.name}${start}`);
  const names = importedNames(readFileSync(INDEX, 'utf8'));
  globalThis.mainScenes = { modules, stub };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const ofIndex = context.parentURL?.startsWith('file:') && fileURLToPath(context.parentURL) === INDEX;
      if (!ofIndex || specifier.startsWith('node:') || specifier === './gpu-recovery') return next(specifier, context);
      return { url: `main-scene:${encodeURIComponent(specifier)}?${scene}`, shortCircuit: true };
    },
    load(url, context, next) {
      if (!url.startsWith('main-scene:')) return next(url, context);
      const specifier = decodeURIComponent(url.slice('main-scene:'.length, url.lastIndexOf('?')));
      const source = [
        'const { modules, stub } = globalThis.mainScenes;',
        `const known = modules[${JSON.stringify(specifier)}] ?? {};`,
        'const pick = (name) => (name in known ? known[name] : /_FILE$/.test(name) ? name : stub());',
        "export default pick('default');",
        ...[...new Set([...(names.get(specifier) ?? []), ...Object.keys(modules[specifier] ?? {})])].map(
          (name) => `export const ${name} = pick(${JSON.stringify(name)});`
        ),
      ].join('\n');
      return { format: 'module', source, shortCircuit: true };
    },
  });
  const interval = globalThis.setInterval;
  globalThis.setInterval = (...args) => interval(...args).unref();
  t.after(() => {
    hooks.deregister();
    globalThis.setInterval = interval;
    delete globalThis.mainScenes;
    rmSync(userData, { recursive: true, force: true });
  });
  await import(`${pathToFileURL(INDEX).href}?scene=${scene}`);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  await settle();
  assert.equal(windows.length, 1, 'the app window is up');
  return { app, windows, quits, dialogs, settle, software, BrowserWindow, marker: join(userData, MARKER) };
}

const crashGpu = (app) => {
  for (let crash = 0; crash < 3; crash += 1) {
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 });
  }
};

test('a burst of graphics crashes is kept for the next start until the user keeps the app running', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const main = await startMain(t);
  crashGpu(main.app);
  assert.equal(existsSync(main.marker), true, 'an app that dies before the answer starts with software rendering');
  assert.equal(main.dialogs.length, 1);
  main.dialogs[0](1);
  await main.settle();
  assert.equal(existsSync(main.marker), false, 'Keep running keeps the graphics card for the next start too');
  assert.deepEqual(main.quits, []);
  // The graphics card fails again in the same run, and this time the app dies with it.
  crashGpu(main.app);
  assert.equal(existsSync(main.marker), true, 'later crashes count too');
  assert.equal(main.dialogs.length, 2);
});

test('a machine whose graphics fail is back in software rendering by itself after its old marker was dropped', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const written = await startMain(t, { start: 'first' });
  crashGpu(written.app);
  const marker = readFileSync(written.marker, 'utf8');
  const old = JSON.stringify({ ...JSON.parse(marker), schemaVersion: 1 });

  const tried = await startMain(t, { start: 'old', marker: old });
  assert.deepEqual(tried.software, [], 'one more start with the graphics card');
  crashGpu(tried.app);
  // Nobody answers the question: the app is gone.
  const next = await startMain(t, { start: 'next', marker: readFileSync(tried.marker, 'utf8') });
  assert.deepEqual(next.software, ['software']);
});

test('a restart with software rendering leaves the fallback in place', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const chosen = await startMain(t);
  crashGpu(chosen.app);
  chosen.dialogs[0](0);
  await chosen.settle();
  assert.equal(existsSync(chosen.marker), true);
  assert.deepEqual(chosen.quits, ['quit']);
});

test('a quit while the question is open is no answer: the fallback stays for the next start', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const main = await startMain(t);
  crashGpu(main.app);
  main.app.emit('before-quit', { preventDefault() {} });
  // The closing parent window dismisses the question, which reads as its cancel button.
  main.dialogs[0](1);
  await main.settle();
  assert.equal(existsSync(main.marker), true);
});

test('with background off, closing the last app window quits although the desktop pet still has its window', async (t) => {
  const main = await startMain(t, { settings: { runInBackground: false } });
  new main.BrowserWindow();
  main.windows[0].destroy();
  assert.deepEqual(main.quits, ['quit']);
});

test('a pill that cannot be shown tells Ego Lite it is unseen without turning phone access off; its Stop turns it off', async (t) => {
  let role;
  let ego;
  let pill;
  const switched = [];
  let unseen = 0;
  await startMain(t, {
    stand: {
      './protocol/desktop-host-wiring': {
        createLocalHostRole: (options) => {
          role = options;
          return globalThis.mainScenes.stub();
        },
      },
      './ego-remote': {
        createDesktopEgoRemote: (deps) => {
          ego = deps;
          return {};
        },
        applyEgoRemoteEnabled: async (_preference, enabled) => void switched.push(enabled),
      },
      './browser-subsystem': {
        showRemoteScreenIndicator: (options) => {
          pill = options;
          return { close() {}, update() {} };
        },
      },
    },
  });
  role.egoRemote({});
  ego.showIndicator(
    () => ego.disable(),
    () => {
      unseen += 1;
    }
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  (pill.onUnseen ?? pill.onStop)();
  assert.equal(unseen, 1);
  assert.deepEqual(switched, []);
  pill.onStop();
  assert.deepEqual(switched, [false]);
});
