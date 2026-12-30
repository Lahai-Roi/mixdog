// Boots the real main.ts under jsdom with the Capacitor plugins stubbed, and
// watches #screen: reopening a saved PC must never flash the picker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const ID = '0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
const HOST = `https://relay.example.com/d/${ID}/`;
const SAVED = JSON.stringify({
  hosts: [{ url: HOST, deviceId: ID, name: 'Desk', lastOpenedAt: 1 }],
  last: HOST,
});
const ID2 = 'f9e8d7c6-b5a4-4938-8271-605f4e3d2c1b';
const OFFICE = `https://relay.example.com/d/${ID2}/`;
// Two PCs; Desk was opened last.
const SAVED_TWO = JSON.stringify({
  hosts: [
    { url: HOST, deviceId: ID, name: 'Desk', lastOpenedAt: 2 },
    { url: OFFICE, deviceId: ID2, name: 'Office', lastOpenedAt: 1 },
  ],
  last: HOST,
});

// Native HTTP answers the relay's presence lookup from `__mx.presence`; with
// none set the relay is unreachable.
const STUBS: Record<string, string> = {
  '@capacitor/app':
    'export const App = { addListener: async (event, fn) => { if (event === "appUrlOpen") { globalThis.__mx.openUrl = fn;' +
    ' if (globalThis.__mx.openedWith) fn({ url: globalThis.__mx.openedWith }); } return { remove() {} }; },' +
    ' getLaunchUrl: async () => { if (globalThis.__mx.launchUrlFails) throw new Error("no plugin");' +
    ' return globalThis.__mx.launchUrl ? { url: globalThis.__mx.launchUrl } : undefined; },' +
    ' minimizeApp: async () => { globalThis.__mx.minimized += 1; } };',
  '@capacitor/browser': 'export const Browser = { open: async () => {} };',
  '@capacitor/core':
    'export const Capacitor = { getPlatform: () => globalThis.__mx.platform, isNativePlatform: () => true };' +
    'export const CapacitorCookies = { setCookie: async (cookie) => { globalThis.__mx.cookies.push(cookie);' +
    ' await globalThis.__mx.cookieGate; } };' +
    'export const CapacitorHttp = { request: async (o) => { globalThis.__mx.requests.push(o.url);' +
    ' if (globalThis.__mx.slowOrigin && o.url.startsWith(globalThis.__mx.slowOrigin)) await globalThis.__mx.slowPromise;' +
    ' if (!globalThis.__mx.presence) throw new Error("offline");' +
    ' return { status: 200, data: JSON.stringify({ online: globalThis.__mx.presence }) }; } };',
  '@capacitor/preferences':
    'export const Preferences = {' +
    ' get: async () => ({ value: globalThis.__mx.saved }),' +
    ' set: async ({ value }) => { if (globalThis.__mx.saveFails) throw new Error("disk"); globalThis.__mx.stored = value; } };',
  '@capacitor-mlkit/barcode-scanning':
    'export const BarcodeFormat = { QrCode: "QR_CODE" }; export const BarcodeScanner = {};',
};
registerHooks({
  resolve(specifier, context, next) {
    return specifier in STUBS
      ? { url: `mixdog-stub:${specifier}`, format: 'module', shortCircuit: true }
      : next(specifier, context);
  },
  load(url, context, next) {
    const stub = STUBS[url.replace('mixdog-stub:', '')];
    return url.startsWith('mixdog-stub:') ? { format: 'module', source: stub, shortCircuit: true } : next(url, context);
  },
});

interface Boot {
  actions: () => string[];
  everDrawn: () => boolean;
  navigations: string[];
  timers: { fn: () => void; ms: number }[];
  screen: HTMLElement;
  mx: {
    requests: string[];
    stored?: string;
    bridgeCalls: Array<{ method: string; args: unknown }>;
    origins?: string[];
    hostIds?: string[];
    /** The saved PCs' links, which the native side gives stored-view keys by. */
    pcs?: string[];
    minimized: number;
    cookies: Record<'url' | 'key' | 'value' | 'expires', string>[];
    /** Holds back every cookie write until it settles. */
    cookieGate?: Promise<void>;
    openUrl?: (event: { url: string }) => void;
    /** The PC a launch opened by itself that has not connected since, as the native side keeps it. */
    pending: string;
  };
}

let runs = 0;
async function boot(options: {
  saved?: string;
  search?: string;
  /** The test page's own address (default the bundled screen's): a host's address makes opening that host a fragment
   *  navigation jsdom carries out, so `location.hash` shows the fragment it was opened with. */
  url?: string;
  platform?: string;
  update?: unknown;
  /** What the other update calls answer. */
  updateReplies?: Record<string, unknown>;
  saveFails?: boolean;
  /** The URL the app was opened with: Capacitor hands it to the first `appUrlOpen` listener. */
  openedWith?: string;
  /** What `App.getLaunchUrl` answers. */
  launchUrl?: string;
  launchUrlFails?: boolean;
  /** An earlier load of the page in this WebView already took the launch URL. */
  launchUrlRead?: boolean;
  presence?: Record<string, boolean>;
  slowOrigin?: string;
  slowPromise?: Promise<unknown>;
  onOriginSync?: (origins: string[], callIndex: number) => Promise<void> | void;
  pending?: string;
  settle: (b: Boot) => boolean;
}): Promise<Boot> {
  const navigations: string[] = [];
  const timers: Boot['timers'] = [];
  const { VirtualConsole } = (await import('jsdom')) as unknown as {
    VirtualConsole: new () => { on(e: string, f: (m: Error) => void): void };
  };
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => {
    if (/navigation/iu.test(error.message)) navigations.push(error.message);
  });
  const dom = new JSDOM('<!doctype html><div id="screen"></div>', {
    url: options.url ?? `https://app.local/${options.search ?? ''}`,
    virtualConsole,
  } as Record<string, unknown>);
  const win = dom.window as unknown as Record<string, unknown>;
  win.setTimeout = (fn: () => void, ms: number) => timers.push({ fn, ms });
  const bridgeCalls: Array<{ method: string; args: unknown }> = [];
  let originSyncIndex = 0;
  win.mixdogNative = {
    platform: 'android',
    call: async (
      method: string,
      args?: { origins?: string[]; hostIds?: string[]; pcs?: string[]; hostId?: string }
    ) => {
      bridgeCalls.push({ method, args });
      if (method === 'setAllowedOrigins') {
        Object.assign(mx, { origins: args?.origins, hostIds: args?.hostIds, pcs: args?.pcs });
        await options.onOriginSync?.([...(args?.origins ?? [])], originSyncIndex++);
      }
      if (method === 'setPendingLaunch') mx.pending = args?.hostId ?? '';
      if (method === 'getPendingLaunch') return mx.pending;
      return method === 'getAppUpdate' ? (options.update ?? null) : (options.updateReplies?.[method] ?? null);
    },
  };
  const mx: Boot['mx'] & Record<string, unknown> = {
    platform: options.platform ?? 'web',
    saved: options.saved ?? null,
    saveFails: options.saveFails,
    openedWith: options.openedWith,
    launchUrl: options.launchUrl,
    launchUrlFails: options.launchUrlFails,
    presence: options.presence,
    slowOrigin: options.slowOrigin,
    slowPromise: options.slowPromise,
    requests: [] as string[],
    stored: undefined as string | undefined,
    bridgeCalls,
    minimized: 0,
    cookies: [],
    pending: options.pending ?? '',
  };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, __mx: mx });
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US', userAgent: '' }, configurable: true });

  if (options.launchUrlRead) dom.window.sessionStorage.setItem('mixdog.launchUrlRead', '1');
  const screen = dom.window.document.getElementById('screen') as HTMLElement;
  let drawn = false;
  const seen = (): boolean => screen.querySelector('button') !== null;
  const observer = new dom.window.MutationObserver(() => {
    drawn ||= seen();
  });
  observer.observe(screen, { childList: true, subtree: true });

  runs += 1;
  await import(`./main.ts?run=${runs}`);
  const result: Boot = {
    actions: () => [...screen.querySelectorAll('button')].map((b) => (b as HTMLElement).dataset.action ?? ''),
    everDrawn: () => drawn || seen(),
    navigations,
    timers,
    screen,
    mx,
  };
  for (let i = 0; i < 100 && !options.settle(result); i += 1) await new Promise((r) => setImmediate(r));
  return result;
}

test('first run without a saved PC shows the picker and does not navigate', async () => {
  const b = await boot({ settle: (x) => x.actions().length > 0 });
  assert.deepEqual(b.actions(), ['scan', 'enter-code']);
  assert.equal(b.navigations.length, 0);
});

test('a single saved PC opens without drawing the picker or asking the relay anything', async () => {
  const b = await boot({ saved: SAVED, presence: { [ID]: false }, settle: (x) => x.navigations.length > 0 });
  assert.equal(b.navigations.length, 1);
  assert.equal(b.everDrawn(), false);
  assert.deepEqual(b.mx.requests, []);
});

for (const [label, presence] of [
  ['online', { [ID]: true, [ID2]: false }],
  ['offline', { [ID]: false, [ID2]: true }],
  ['unknown to an unreachable relay', undefined],
] as const) {
  test(`with several saved PCs, the last PC (${label}) opens straight away, no relay asked first`, async () => {
    const b = await boot({ saved: SAVED_TWO, presence, settle: (x) => x.navigations.length > 0 });
    assert.equal(b.navigations.length, 1);
    assert.equal(b.everDrawn(), false);
    assert.deepEqual(b.mx.requests, []);
  });
}

test('the saved-PC list shows the offline last PC as offline, and a tap opens another', async () => {
  const b = await offlineList();
  assert.equal(b.navigations.length, 0, 'the offline PC is not opened');
  assert.deepEqual(b.actions(), LIST);
  assert.deepEqual(pcRows(b), [
    ['Desk', 'Last used · Offline'],
    ['Office', 'Online'],
  ]);
  b.screen.querySelectorAll<HTMLButtonElement>('.mxp-pc')[1].click();
  await settleUntil(() => b.navigations.length > 0);
  assert.equal(b.navigations.length, 1);
  assert.equal(JSON.parse(b.mx.stored ?? '{}').last, OFFICE, 'the tapped PC becomes the last one');
});

const settleUntil = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i += 1) await new Promise((r) => setImmediate(r));
};
/** jsdom runs a history traversal on window.setTimeout(…, 0), which the
 *  harness captures: drain those synchronously, so the traversal lands before
 *  any pending save/sync microtask. */
const drainTraversal = (b: Boot) => {
  for (let zero = b.timers.filter((t) => t.ms === 0); zero.length; zero = b.timers.filter((t) => t.ms === 0)) {
    for (const timer of zero) {
      b.timers.splice(b.timers.indexOf(timer), 1);
      timer.fn();
    }
  }
};
const win = () => (globalThis as unknown as { window: Window }).window;
const backState = () => (win().history.state as { mixdogBack?: boolean } | null)?.mixdogBack;
/** MainActivity's real BACK_SCRIPT, joined from its Java string literals. */
const BACK_SCRIPT = (() => {
  const java = readFileSync(
    new URL('../android/app/src/main/java/io/mixdog/app/MainActivity.java', import.meta.url),
    'utf8'
  );
  const decl = `${/BACK_SCRIPT =([\s\S]*?)";/u.exec(java)?.[1] ?? ''}"`;
  return [...decl.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map((m) => JSON.parse(`"${m[1]}"`) as string).join('');
})();
const runBack = (w: Window): string =>
  new Function('window', 'history', 'location', 'setTimeout', `return ${BACK_SCRIPT}`)(
    w,
    w.history,
    w.location,
    w.setTimeout
  ) as string;
/** One Android Back press: BACK_SCRIPT, then the page-side part of what
 *  MainActivity does with its answer ('disarmed': pop the entry, then the
 *  normal Back, which leaves this page and is out of reach here). */
const pressBack = (b: Boot): string => {
  const w = win();
  const result = runBack(w);
  if (result === 'disarmed') w.history.back();
  drainTraversal(b);
  return result;
};
const click = (b: Boot, action: string) =>
  (b.screen.querySelector(`[data-action="${action}"]`) as HTMLButtonElement).click();
const LIST = ['open-pc', 'forget-pc', 'open-pc', 'forget-pc', 'scan', 'enter-code'];
/** The list a launch comes back to when its PC is offline. */
const offlineList = () =>
  boot({
    saved: SAVED_TWO,
    search: '?manage=1',
    presence: { [ID]: false, [ID2]: true },
    settle: (x) => pcRows(x)[0]?.[1] === 'Last used · Offline',
  });

test('Back from the code step returns to the saved-PC list, and works again next time', async () => {
  const b = await offlineList();
  const base = win().history.length;
  // The test page is not the bundled origin, so the plain answer is 'none' (leave).
  assert.equal(pressBack(b), 'none', 'the plain list leaves Back to the app');
  click(b, 'enter-code');
  assert.deepEqual(b.actions(), ['connect', 'cancel']);
  assert.equal(backState(), true);
  assert.equal(pressBack(b), 'web');
  assert.deepEqual(b.actions(), LIST);
  click(b, 'enter-code');
  assert.equal(pressBack(b), 'web', 'the entry is armed again for the next Back');
  assert.deepEqual(b.actions(), LIST);
  assert.equal(win().history.length, base + 1, 'one entry of its own at most');
});

test('an update offer shows instead of opening the saved PC', async () => {
  const b = await boot({
    saved: SAVED,
    platform: 'android',
    update: { status: 'available', version: '9.9.9' },
    settle: (x) => x.actions().length > 0,
  });
  assert.ok(b.actions().includes('update-get'));
  assert.equal(b.navigations.length, 0);
});

test('an update that waits for Wi-Fi opens the saved PC, and the PC list offers it over mobile data', async () => {
  const update = {
    status: 'available',
    installed: '0.1.16',
    version: '9.9.9',
    auto: true,
    waiting: true,
    receivedBytes: 0,
    totalBytes: 9,
  };
  const opened = await boot({ saved: SAVED, platform: 'android', update, settle: (x) => x.navigations.length > 0 });
  assert.equal(opened.navigations.length, 1);

  const list = await boot({
    saved: SAVED,
    platform: 'android',
    search: '?manage=1',
    update,
    settle: (x) => x.actions().includes('update-get'),
  });
  const get = list.screen.querySelector<HTMLButtonElement>('[data-action="update-get"]');
  assert.equal(get?.disabled, false);
  get?.click();
  assert.ok(list.mx.bridgeCalls.some(({ method }) => method === 'startAppUpdate'));
});

test('Wi-Fi that left again after the tap gives the Update button back', async () => {
  const update = { status: 'available', installed: '0.1.16', version: '9.9.9', auto: true, waiting: true };
  const b = await boot({
    saved: SAVED,
    platform: 'android',
    search: '?manage=1',
    update,
    updateReplies: { startAppUpdate: { ...update, status: 'downloading', waiting: undefined } },
    settle: (x) => x.actions().includes('update-get'),
  });
  const get = () => b.screen.querySelector<HTMLButtonElement>('[data-action="update-get"]');
  const starts = () => b.mx.bridgeCalls.filter(({ method }) => method === 'startAppUpdate').length;
  get()?.click();
  await settleUntil(() => get()?.disabled === true);
  assert.equal(get()?.disabled, true, 'Wi-Fi was there: it downloads');
  window.dispatchEvent(new window.Event('mixdognativeupdate'));
  await settleUntil(() => get()?.disabled === false);
  assert.equal(get()?.disabled, false);
  get()?.click();
  assert.equal(starts(), 2);
});

test('a saved PC that fails to open falls back to the picker', async () => {
  const b = await boot({ saved: SAVED, saveFails: true, settle: (x) => x.actions().length > 0 });
  assert.deepEqual(b.actions(), ['open-pc', 'forget-pc', 'scan', 'enter-code']);
  assert.equal(b.navigations.length, 0);
});

test('a refused navigation ends in the retry screen after the 20 s watchdog', async () => {
  const b = await boot({ saved: SAVED, settle: (x) => x.timers.length > 0 });
  assert.equal(b.everDrawn(), false);
  assert.equal(b.timers.at(-1)?.ms, 20_000);
  b.timers.at(-1)?.fn();
  assert.deepEqual(b.actions(), ['retry', 'cancel']);
});

const pcRows = (b: Boot) =>
  [...b.screen.querySelectorAll<HTMLElement>('.mxp-pc')].map((row) => [
    row.querySelector('.mxp-pc-name')?.textContent,
    row.querySelector('.mxp-pc-meta')?.textContent,
  ]);

test('a last PC that never connected since a launch opened it gives the list at the next launch', async () => {
  const first = await boot({ saved: SAVED_TWO, settle: (x) => x.navigations.length > 0 });
  assert.equal(first.mx.pending, ID, 'kept before its page takes over');
  const next = await boot({
    saved: first.mx.stored,
    pending: first.mx.pending,
    presence: { [ID]: false, [ID2]: true },
    settle: (x) => pcRows(x)[0]?.[1] === 'Last used · Offline' || x.navigations.length > 0,
  });
  assert.equal(next.navigations.length, 0);
  assert.deepEqual(next.actions(), LIST);
  next.screen.querySelectorAll<HTMLButtonElement>('.mxp-pc')[0].click();
  await settleUntil(() => next.navigations.length > 0);
  assert.equal(next.navigations.length, 1);
  assert.equal(next.mx.pending, '', 'the user’s own choice opens at the next launch');
});

const trash = (b: Boot, name: string) =>
  b.screen.querySelector<HTMLButtonElement>(`[data-action="forget-pc"][aria-label="Forget ${name}"]`);
const question = () => win().document.querySelector<HTMLElement>('[role="alertdialog"]');
const answer = (action: 'cancel' | 'forget') =>
  question()?.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.click();
const storedBook = (b: Boot) => JSON.parse(b.mx.stored ?? 'null') as { hosts: { name: string }[]; last: string } | null;
const names = (b: Boot) => pcRows(b).map(([name]) => name);
/** Asks and confirms; done once the native side has the origins that remain. */
const forget = async (b: Boot, name: string) => {
  trash(b, name)?.click();
  b.mx.origins = undefined;
  answer('forget');
  await settleUntil(() => b.mx.origins !== undefined);
};

for (const [way, dismiss] of [
  ['Cancel', () => answer('cancel')],
  [
    'Escape',
    () => {
      const { KeyboardEvent } = win() as unknown as typeof globalThis;
      question()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    },
  ],
  ['a press beside the dialog', () => question()?.parentElement?.click()],
  ['Android Back', (b: Boot) => assert.equal(pressBack(b), 'web')],
] as [string, (b: Boot) => void][]) {
  test(`${way} on the forget question leaves the saved PCs as they were`, async () => {
    const b = await boot({
      saved: SAVED_TWO,
      search: '?manage=1',
      presence: { [ID]: false, [ID2]: true },
      settle: (x) => x.actions().length > 0,
    });
    trash(b, 'Office')?.click();
    // The online states arrive under the open question.
    await settleUntil(() => pcRows(b)[1][1] === 'Online');
    assert.equal(win().document.activeElement?.textContent, 'Cancel', 'the repaint leaves the focus alone');
    dismiss(b);
    assert.equal(question(), null);
    assert.equal(b.screen.hasAttribute('inert'), false);
    assert.equal(win().document.activeElement, trash(b, 'Office'));
    assert.deepEqual(pcRows(b), [
      ['Desk', 'Last used · Offline'],
      ['Office', 'Online'],
    ]);
    assert.equal(b.mx.stored, undefined);
    assert.equal(b.navigations.length, 0);
    assert.notEqual(backState(), true, 'Back is the list’s own again');
  });
}

/** The picker as MainActivity `openHostPicker` opens it over the page `from`. */
const pickerOver = (from: string, saved = SAVED_TWO) =>
  boot({
    saved,
    search: `?manage=1&from=${encodeURIComponent(from)}`,
    presence: { [ID]: false, [ID2]: true },
    settle: (x) => pcRows(x).some(([, meta]) => /Online|Offline/u.test(meta ?? '')),
  });

test('forgetting one of several PCs keeps the others and the last-opened one, and asks no server', async () => {
  const b = await offlineList();
  const asked = b.mx.requests.length;
  assert.deepEqual(b.mx.hostIds, [ID, ID2]);
  await forget(b, 'Office');
  assert.deepEqual(b.mx.hostIds, [ID], 'its notifications are no longer shown');
  assert.deepEqual(b.mx.pcs, [HOST], 'its stored view goes, and Desk keeps its own, on Desk’s relay');
  assert.equal(question(), null);
  assert.deepEqual(names(b), ['Desk']);
  assert.deepEqual(storedBook(b), { ...JSON.parse(SAVED_TWO), hosts: JSON.parse(SAVED_TWO).hosts.slice(0, 1) });
  assert.equal(b.mx.requests.length, asked);
  assert.equal(b.navigations.length, 0);
});

test('forgetting a PC tells its relay’s page to clear it, with a cookie on that origin alone', async () => {
  const b = await offlineList();
  const before = Date.now();
  await forget(b, 'Office');
  assert.equal(b.mx.cookies.length, 1);
  const [{ url, key, value, expires }] = b.mx.cookies;
  assert.deepEqual([url, key], ['https://relay.example.com', `mixdog_forgotten_${ID2}`]);
  assert.ok(Number(value) >= before && Number(value) <= Date.now());
  assert.ok(Date.parse(expires) > Date.now(), 'it outlives this run of the app');
});

test('forgetting the last-opened PC: it is not opened again by the next launch or by Back', async () => {
  const b = await pickerOver(HOST);
  await forget(b, 'Desk');
  assert.deepEqual(pcRows(b), [['Office', 'Online']]);
  assert.deepEqual([storedBook(b)?.hosts.map((host) => host.name), storedBook(b)?.last], [['Office'], '']);
  // Back would reopen the page behind the list: it leaves the app instead.
  for (const presses of [1, 2]) {
    assert.equal(pressBack(b), 'web');
    assert.equal(b.mx.minimized, presses);
  }
  click(b, 'enter-code');
  assert.equal(pressBack(b), 'web');
  assert.deepEqual([b.actions()[0], b.mx.minimized], ['open-pc', 2], 'a step on top is still what Back cancels');

  const next = await boot({ saved: b.mx.stored, settle: (x) => x.actions().length > 0 });
  assert.deepEqual(names(next), ['Office']);
  assert.equal(next.navigations.length, 0);
});

test('Back never returns to a forgotten PC the app itself switched to; to one still saved it does', async () => {
  // The app opened Desk (the last PC it knows); its PC card then switched to Office, whose page the picker covers.
  const switched = await pickerOver(`${OFFICE}index.html?session=s1`);
  await forget(switched, 'Office');
  assert.equal(pressBack(switched), 'web');
  assert.equal(switched.mx.minimized, 1);

  const kept = await pickerOver(OFFICE);
  await forget(kept, 'Desk');
  assert.equal(pressBack(kept), 'disarmed', 'native goes back to Office');
  assert.equal(kept.mx.minimized, 0);

  const forgotten = JSON.stringify({ ...JSON.parse(SAVED_TWO), hosts: JSON.parse(SAVED_TWO).hosts.slice(0, 1) });
  const again = await pickerOver(OFFICE, forgotten);
  assert.equal(pressBack(again), 'web', 'a picker reached later over that page holds Back from the start');
  assert.equal(again.mx.minimized, 1);

  const java = readFileSync(
    new URL('../android/app/src/main/java/io/mixdog/app/MainActivity.java', import.meta.url),
    'utf8'
  );
  assert.match(
    java,
    /copyBackForwardList\(\)\.getCurrentItem\(\);[^}]*"&from=" \+ Uri\.encode\(behind\.getUrl\(\)\);[^}]*\?manage=1" \+ from/u
  );
});

test('forgetting a PC that a pairing link is just opening stops that open', async () => {
  const b = await offlineList();
  trash(b, 'Office')?.click();
  b.mx.openUrl?.({ url: OFFICE });
  b.mx.origins = undefined;
  answer('forget');
  await settleUntil(() => b.mx.origins !== undefined);
  await settleUntil(() => b.navigations.length > 0);
  assert.equal(b.navigations.length, 0);
  assert.deepEqual(
    storedBook(b)?.hosts.map((host) => host.name),
    ['Desk']
  );
});

test('the second tap of a double tap on the trash button is not taken for the answer', async () => {
  const b = await offlineList();
  trash(b, 'Office')?.click();
  const { MouseEvent } = win() as unknown as typeof globalThis;
  question()
    ?.querySelector('[data-action="forget"]')
    ?.dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true }));
  assert.ok(question(), 'the question still stands');
  assert.deepEqual(names(b), ['Desk', 'Office']);
});

test('a PC that could not be taken out of storage stays in the list', async () => {
  const b = await boot({
    saved: SAVED_TWO,
    saveFails: true,
    presence: { [ID]: false, [ID2]: true },
    settle: (x) => x.actions().includes('open-pc'),
  });
  trash(b, 'Office')?.click();
  answer('forget');
  assert.deepEqual(names(b), ['Desk']);
  await settleUntil(() => names(b).length === 2);
  assert.deepEqual(names(b), ['Desk', 'Office']);
});

test('a pairing link the app was started with opens its own PC, not the last one', async () => {
  const b = await boot({
    saved: SAVED,
    platform: 'android',
    openedWith: `mixdog://pair?link=${encodeURIComponent(OFFICE)}`,
    presence: { [ID2]: false },
    settle: (x) => x.navigations.length > 0,
  });
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(b.navigations.length, 1);
  assert.equal(JSON.parse(b.mx.stored ?? '{}').last, OFFICE);
});

const CONNECT_LINK = `mixdog://pair?link=${encodeURIComponent('https://relay.example.com/connect')}`;
const turns = async (count = 20) => {
  for (let i = 0; i < count; i += 1) await new Promise((r) => setImmediate(r));
};

test('a launch URL opens its own PC once, though appUrlOpen brings it again later', async () => {
  const url = `mixdog://pair?link=${encodeURIComponent(OFFICE)}`;
  const b = await boot({ saved: SAVED, launchUrl: url, settle: (x) => x.navigations.length > 0 });
  b.mx.openUrl?.({ url });
  await turns();
  assert.equal(b.navigations.length, 1);
  assert.equal(storedBook(b)?.last, OFFICE);
  b.mx.openUrl?.({ url });
  await settleUntil(() => b.navigations.length > 1);
  assert.equal(b.navigations.length, 2, 'the user opening the same link again is not a repeat');
});

test('a launch URL that leads to the code screen is not replaced by the last PC', async () => {
  const b = await boot({ saved: SAVED, launchUrl: CONNECT_LINK, settle: (x) => x.actions().includes('connect') });
  await turns();
  assert.deepEqual(b.actions(), ['connect', 'cancel']);
  assert.equal(b.navigations.length, 0);
});

test('a launch URL whose PC cannot be saved falls back to the picker', async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const b = await boot({
      saved: SAVED,
      launchUrl: `mixdog://pair?link=${encodeURIComponent(OFFICE)}`,
      saveFails: true,
      settle: (x) => x.actions().length > 0,
    });
    await turns();
    assert.ok(b.actions().includes('scan'));
    assert.deepEqual(names(b), ['Desk'], 'the PC that was not saved is not listed');
    assert.equal(b.navigations.length, 0);
    assert.deepEqual(rejections, []);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('a link that arrives while the last PC is being opened stops that open', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const b = await boot({
    saved: SAVED,
    launchUrlFails: true,
    // The first sync fails, so the launch itself waits on the second.
    onOriginSync: (_origins, idx) => {
      if (idx === 0) throw new Error('bridge busy');
      return gate;
    },
    settle: (x) => x.mx.bridgeCalls.filter(({ method }) => method === 'setAllowedOrigins').length === 2,
  });
  b.mx.openUrl?.({ url: CONNECT_LINK });
  release();
  await turns();
  assert.deepEqual(b.actions(), ['connect', 'cancel']);
  assert.equal(b.navigations.length, 0);
});

test('a later load of this page does not open the launch URL again', async () => {
  const b = await boot({
    saved: SAVED,
    launchUrl: CONNECT_LINK,
    launchUrlRead: true,
    settle: (x) => x.navigations.length > 0,
  });
  assert.equal(b.navigations.length, 1);
  assert.equal(b.everDrawn(), false);
});

for (const outcome of ['written', 'refused'] as const) {
  test(`a PC opens only once the cookie of a PC just forgotten is ${outcome}`, async () => {
    let settleCookie!: () => void;
    const b = await offlineList();
    b.mx.cookieGate = new Promise<void>((resolve, reject) => {
      settleCookie = outcome === 'written' ? resolve : () => reject(new Error('cookie store'));
    });
    await forget(b, 'Desk');
    b.screen.querySelector<HTMLButtonElement>('.mxp-pc')?.click();
    await turns();
    assert.equal(b.mx.cookies.length, 1);
    assert.equal(b.navigations.length, 0);
    settleCookie();
    await settleUntil(() => b.navigations.length > 0);
    assert.equal(b.navigations.length, 1);
  });
}

test('after the last PC is forgotten, a code still goes to its relay alone', async () => {
  const b = await boot({ saved: SAVED, search: '?manage=1', settle: (x) => x.actions().includes('open-pc') });
  await forget(b, 'Desk');
  const next = await boot({ saved: b.mx.stored, settle: (x) => x.actions().length > 0 });
  click(next, 'enter-code');
  const input = next.screen.querySelector('input') as HTMLInputElement;
  input.value = '482917';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  click(next, 'connect');
  await settleUntil(() => next.mx.requests.length > 0);
  await turns();
  assert.deepEqual(next.mx.requests, ['https://relay.example.com/pair-code/resolve']);
});

test('ordinary saved-host startup syncs native allowed origins only once', async () => {
  const b = await boot({ saved: SAVED, settle: (x) => x.navigations.length > 0 });
  const originSyncs = b.mx.bridgeCalls.filter((c) => c.method === 'setAllowedOrigins');
  assert.equal(originSyncs.length, 1);
  assert.deepEqual(originSyncs[0].args, { origins: ['https://relay.example.com'], hostIds: [ID], pcs: [HOST] });
});

test('the saved-PC list shows what each relay answers at once, however long another takes', async () => {
  const savedCrossRelay = JSON.stringify({
    hosts: [
      { url: HOST, deviceId: ID, name: 'Desk', lastOpenedAt: 2 },
      { url: `https://slow-secondary.example.com/d/${ID2}/`, deviceId: ID2, name: 'Office', lastOpenedAt: 1 },
    ],
    last: HOST,
  });
  let releaseSlow!: () => void;
  const slowPromise = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const b = await boot({
    saved: savedCrossRelay,
    search: '?manage=1',
    presence: { [ID]: false, [ID2]: true },
    slowOrigin: 'https://slow-secondary.example.com',
    slowPromise,
    settle: (x) => pcRows(x)[0]?.[1] === 'Last used · Offline',
  });
  assert.deepEqual(pcRows(b), [
    ['Desk', 'Last used · Offline'],
    ['Office', undefined],
  ]);

  releaseSlow();
  await settleUntil(() => pcRows(b)[1]?.[1] === 'Online');
  assert.deepEqual(pcRows(b), [
    ['Desk', 'Last used · Offline'],
    ['Office', 'Online'],
  ]);
});

test('rejected initial setAllowedOrigins retries when reopening a saved host', async () => {
  const b = await boot({
    saved: SAVED,
    onOriginSync: (_origins, idx) => {
      if (idx === 0) throw new Error('bridge busy');
    },
    settle: (x) => x.navigations.length > 0,
  });
  const originSyncs = b.mx.bridgeCalls.filter((c) => c.method === 'setAllowedOrigins');
  assert.equal(originSyncs.length, 2, 'retries after initial rejection instead of caching failed sync');
  assert.equal(b.navigations.length, 1);
});

test('superseding opens serialize native allowed origins so the latest host is always applied last', async () => {
  let releaseFirstNewSync!: () => void;
  const firstNewSyncGate = new Promise<void>((resolve) => {
    releaseFirstNewSync = resolve;
  });
  const syncedPayloads: string[][] = [];
  const b = await boot({
    saved: SAVED,
    search: '?manage=1',
    onOriginSync: async (origins, idx) => {
      if (idx === 1) await firstNewSyncGate;
      syncedPayloads.push(origins);
    },
    settle: (x) => x.actions().includes('open-pc') && x.mx.bridgeCalls.some((c) => c.method === 'setAllowedOrigins'),
  });
  const FIRST_NEW = `https://first-new.example.com/d/${ID2}/`;
  const SECOND_NEW = `https://second-new.example.com/d/${ID2}/`;
  b.mx.openUrl?.({ url: FIRST_NEW });
  await settleUntil(() => b.mx.bridgeCalls.filter((c) => c.method === 'setAllowedOrigins').length === 2);

  // Supersede before the first open's setAllowedOrigins resolves; navigation must wait until native sync finishes in order.
  b.mx.openUrl?.({ url: SECOND_NEW });
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  releaseFirstNewSync();
  await settleUntil(() => b.navigations.length > 0);

  const originSyncs = b.mx.bridgeCalls.filter((c) => c.method === 'setAllowedOrigins');
  assert.ok(originSyncs.length >= 3);
  assert.ok(
    syncedPayloads[syncedPayloads.length - 1]?.includes('https://second-new.example.com'),
    'latest host origin is the final payload applied to native bridge'
  );
  assert.equal(JSON.parse(b.mx.stored ?? '{}').last, SECOND_NEW);
});
