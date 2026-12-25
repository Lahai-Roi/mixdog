// The page's lifecycle link while the first connection is still being dialed (phone-boot.ts `link`): the post-approval recovery
// (remote-shim-pairing.ts `verifyApprovedConnection`, `ctx.phone.recycle()`) wakes the dial through it.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_BACKGROUND_EVENT,
  NATIVE_FOREGROUND_EVENT,
  NATIVE_NETWORK_CHANGE_EVENT,
  REMOTE_WAKE_EVENT,
  type RelaySocket,
  answeringSocket,
  bootInstalledPhone,
  conformanceOptions,
  doc,
  documentListeners,
  emit,
  generateRelayE2EEServerIdentity,
  makeCtx,
  page,
  readyRelaySocket,
  refusedSocket,
  resetPage,
  settleTurns,
  windowListeners,
} from './phone-boot-fixtures.ts';
import {
  currentRemoteConnectionState,
  isRemoteDesktopOffline,
  isRemoteUnanswered,
  remoteRetryAvailable,
  retryRemoteConnection,
} from '../../desktop/src/renderer/remote-connection-state.ts';

const until = async (ready: () => boolean): Promise<void> => {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
};

test('before the first connection the boot hands out the link being dialed, and its wake cuts the redial wait', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  let dials = 0;
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) => new Promise<void>((resolve) => (dials >= n ? resolve() : dialed.push({ n, resolve })));
  const boot = bootPhone(makeCtx(identity), {
    version: '1.0.0',
    createSocket: () => {
      dials += 1;
      for (const waiter of dialed.filter((w) => w.n <= dials)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      return refusedSocket();
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  void boot.start().catch(() => undefined);
  const data = doc.documentElement.dataset;
  try {
    // The first redial of an outage leaves at once; the one after it waits out a backoff of hundreds of ms.
    await dial(2);
    assert.ok(boot.link, 'the link of the dial in progress');
    // The page's connection line counts down to that redial.
    await until(() => Number(data.mixdogRemoteRedialAt) > Date.now());
    boot.link.wake();
    await dial(3);
    assert.equal(data.mixdogRemoteRedialAt, undefined, 'a dial under way has no countdown');
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('online, REMOTE_WAKE_EVENT, and post-hidden wake recycle a stuck dial immediately while plain focus does not', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<{ ws: RelaySocket; closes: unknown[][] }> = [];
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) =>
    new Promise<void>((resolve) => (sockets.length >= n ? resolve() : dialed.push({ n, resolve })));
  const boot = bootPhone(makeCtx(identity), {
    version: '1.0.0',
    createSocket: () => {
      const closes: unknown[][] = [];
      const ws: RelaySocket = {
        binaryType: '',
        bufferedAmount: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => {},
        close: (...args: unknown[]) => void closes.push(args),
      };
      sockets.push({ ws, closes });
      for (const waiter of dialed.filter((w) => w.n <= sockets.length)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      return ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  void boot.start().catch(() => undefined);
  try {
    await dial(1);
    emit(windowListeners, 'focus');
    emit(windowListeners, 'pageshow');
    assert.deepEqual(sockets[0].closes, [], 'ordinary focus/pageshow does not interrupt a healthy first dial');
    assert.equal(sockets.length, 1);

    emit(windowListeners, 'online');
    assert.deepEqual(sockets[0].closes, [[4000, 'wake dial restarted']]);
    await dial(2);

    emit(windowListeners, REMOTE_WAKE_EVENT);
    assert.deepEqual(sockets[1].closes, [[4000, 'wake dial restarted']]);
    await dial(3);

    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    doc.visibilityState = 'visible';
    emit(documentListeners, 'visibilitychange');
    assert.deepEqual(sockets[2].closes, [[4000, 'wake dial restarted']]);
    await dial(4);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('back-to-back visibilitychange, pageshow, and focus send one ping and keep the wakeTimer deadline', async (t) => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const far = readyRelaySocket(identity);
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      far.start();
      return far.ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    doc.visibilityState = 'visible';
    emit(documentListeners, 'visibilitychange');
    emit(windowListeners, 'pageshow');
    emit(windowListeners, 'focus');
    assert.equal(far.pings, 1, 'back-to-back wake events send only one ping');

    t.mock.timers.tick(1_500);
    emit(windowListeners, 'pageshow');
    emit(windowListeners, 'focus');
    assert.equal(far.pings, 1, 'later wake events while probe is in flight send no extra ping');
    assert.deepEqual(far.closes, []);

    t.mock.timers.tick(1_000);
    assert.deepEqual(far.closes.at(0), [4000, 'wake probe unanswered'], 'wakeTimer was not pushed back');
  } finally {
    t.mock.timers.reset();
    boot.resetPairing();
    resetPage();
  }
});

test('plain focus on an active, recently-trafficked connection skips redundant ping while silent focus and pageshow still probe', async (t) => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const far = readyRelaySocket(identity);
  let mono = 1_000;
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      far.start();
      return far.ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    now: () => mono,
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  const startWall = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startWall });
  try {
    emit(windowListeners, 'focus');
    assert.equal(far.pings, 0, 'plain focus with recent traffic skips redundant ping');

    // A backward wall-clock jump does not suppress plain focus after real monotonic silence.
    t.mock.timers.setTime(startWall - 60_000);
    mono += 1_100;
    t.mock.timers.tick(1_100);
    emit(windowListeners, 'focus');
    assert.equal(far.pings, 1, 'plain focus after silence probes normally');

    far.sendPong();
    await new Promise((r) => setImmediate(r));

    emit(windowListeners, 'focus');
    assert.equal(far.pings, 1, 'plain focus right after pong traffic skips redundant ping');

    emit(windowListeners, 'pageshow');
    assert.equal(far.pings, 2, 'pageshow still probes normally');
  } finally {
    t.mock.timers.reset();
    boot.resetPairing();
    resetPage();
  }
});

test('going to background or screen lock suspends cleanly at once without a 30 s grace timer', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) =>
    new Promise<void>((resolve) => (sockets.length >= n ? resolve() : dialed.push({ n, resolve })));
  const ctx = makeCtx(identity);
  const boot = bootPhone(ctx, {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity);
      sockets.push(far);
      for (const waiter of dialed.filter((w) => w.n <= sockets.length)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      far.start();
      return far.ws;
    },
    suspendApplies: () => true,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  try {
    // Native Android background/screen-lock signal closes cleanly with 1000 background immediately.
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(ctx.backgroundSuspended, true);
    await until(() => sockets[0].closes.length > 0);
    assert.deepEqual(sockets[0].closes, [[1000, 'background']]);

    // Returning from background wakes and redials straight away without probing.
    emit(windowListeners, NATIVE_FOREGROUND_EVENT);
    await dial(2);
    await boot.synced();
    assert.equal(sockets[0].pings, 0, 'suspended socket is not probed on return');
    assert.equal(ctx.backgroundSuspended, false);

    // Page visibility hidden in an installed app (MixdogApp/ UA) also suspends at once without waiting 30 s.
    page.navigator = { userAgent: 'Mozilla/5.0 (Linux; Android 14) MixdogApp/1.5.0' };
    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    assert.equal(ctx.backgroundSuspended, true);
    await until(() => sockets[1].closes.length > 0);
    assert.deepEqual(sockets[1].closes, [[1000, 'background']]);

    // Returning via visibilitychange wakes again, and pagehide also suspends at once.
    doc.visibilityState = 'visible';
    emit(documentListeners, 'visibilitychange');
    await dial(3);
    await boot.synced();
    delete page.navigator;
    emit(windowListeners, 'pagehide');
    assert.equal(ctx.backgroundSuspended, true);
    await until(() => sockets[2].closes.length > 0);
    assert.deepEqual(sockets[2].closes, [[1000, 'background']]);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('each stay in the background runs the renderer caches registered for idle reclaim once', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const { registerIdleReclaim } = await import('../../desktop/src/renderer/idle-reclaim.ts');
  let reclaims = 0;
  const unregister = registerIdleReclaim(() => {
    reclaims += 1;
  });
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) =>
    new Promise<void>((resolve) => (sockets.length >= n ? resolve() : dialed.push({ n, resolve })));
  const ctx = makeCtx(identity);
  const boot = bootPhone(ctx, {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity);
      sockets.push(far);
      for (const waiter of dialed.filter((w) => w.n <= sockets.length)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      far.start();
      return far.ws;
    },
    suspendApplies: () => true,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  try {
    assert.equal(reclaims, 0, 'a page in front reclaims nothing');
    // One stay in the background tells it three ways: the page hides, leaves, and the app is backgrounded.
    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    emit(windowListeners, 'pagehide');
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(reclaims, 1, 'the stay reclaims once');

    doc.visibilityState = 'visible';
    emit(documentListeners, 'visibilitychange');
    await dial(2);
    await boot.synced();
    assert.equal(reclaims, 1, 'the return reclaims nothing');

    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    emit(windowListeners, 'pagehide');
    assert.equal(reclaims, 2, 'the next stay reclaims again');
  } finally {
    unregister();
    boot.resetPairing();
    resetPage();
  }
});

test('a phone app leaving the screen runs the registered caches once, when the send it waits for is over', async () => {
  resetPage();
  const { IDLE_RECLAIM_EVENT, registerIdleReclaim, runIdleReclaim } = await import(
    '../../desktop/src/renderer/idle-reclaim.ts'
  );
  let reclaims = 0;
  const unregister = registerIdleReclaim(() => {
    reclaims += 1;
  });
  // The listener registering added went with an earlier test's page.
  window.addEventListener(IDLE_RECLAIM_EVENT, runIdleReclaim);
  const { boot, ctx } = await bootInstalledPhone();
  try {
    const send = new AbortController();
    boot.sendLink().pending?.(send.signal);
    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    emit(windowListeners, 'pagehide');
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(reclaims, 0, 'nothing drops under a pending send');
    send.abort();
    assert.equal(ctx.backgroundSuspended, true);
    assert.equal(reclaims, 1, 'the stay reclaims once');
  } finally {
    unregister();
    boot.resetPairing();
    resetPage();
  }
});

test('a media session that replaces another tells mounted previews to resolve their lane URLs again', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const { getMediaSessionEpoch } = await import('../../desktop/src/renderer/remote-media-session-state.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const ctx = makeCtx(identity);
  const boot = bootPhone(ctx, {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity, { media: true });
      sockets.push(far);
      far.start();
      return far.ws;
    },
    suspendApplies: () => true,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  const before = getMediaSessionEpoch();
  await boot.synced();
  try {
    const first = ctx.mediaSid;
    assert.ok(first, 'the first session published its media key');
    assert.equal(getMediaSessionEpoch(), before, 'nothing was resolved on an earlier session');
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    await new Promise((r) => setTimeout(r, 15));
    emit(windowListeners, NATIVE_FOREGROUND_EVENT);
    while (sockets.length < 2) await new Promise((r) => setTimeout(r, 5));
    await boot.synced();
    while (!ctx.mediaSid) await new Promise((r) => setTimeout(r, 5));
    assert.notEqual(ctx.mediaSid, first);
    assert.equal(getMediaSessionEpoch(), before + 1, 'the replacement session re-resolves mounted previews once');
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('an installed app sent to the background with a send still out suspends when that send is over', async () => {
  resetPage();
  const { boot, ctx, far } = await bootInstalledPhone();
  try {
    const send = new AbortController();
    boot.sendLink().pending?.(send.signal);
    doc.visibilityState = 'hidden';
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    emit(documentListeners, 'visibilitychange');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctx.backgroundSuspended, false, 'the send holds the suspension');
    assert.deepEqual(far.closes, [], 'the socket stays open for the send');

    send.abort();
    await until(() => far.closes.length > 0);
    assert.equal(ctx.backgroundSuspended, true);
    assert.deepEqual(far.closes, [[1000, 'background']]);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

// Defect caught: leaving the app mid-dictation suspended the socket before the take's audio was ready to upload.
test('an installed app sent to the background suspends once the work the renderer holds it for is over', async () => {
  resetPage();
  const { holdsConnection } = await import('../../desktop/src/renderer/connection-hold.ts');
  const { boot, ctx, far } = await bootInstalledPhone();
  try {
    const release = holdsConnection();
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(far.closes, [], 'the socket stays open for the take');
    release();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctx.backgroundSuspended, true);
    assert.deepEqual(far.closes, [[1000, 'background']]);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('the network coming back does not cancel a suspension that waits for a send', async () => {
  resetPage();
  const { boot, ctx, far } = await bootInstalledPhone();
  try {
    const send = new AbortController();
    boot.sendLink().pending?.(send.signal);
    // The native background signal arrives while the WebView document still reads visible, then the network returns.
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    emit(windowListeners, 'online');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctx.backgroundSuspended, false, 'the send still holds the suspension');
    assert.deepEqual(far.closes, []);

    send.abort();
    await until(() => far.closes.length > 0);
    assert.equal(ctx.backgroundSuspended, true, 'the suspension followed the send');
    assert.deepEqual(far.closes, [[1000, 'background']]);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('returning after a freeze recycles straight away, while an unsuspended long hide keeps the wake probe', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) =>
    new Promise<void>((resolve) => (sockets.length >= n ? resolve() : dialed.push({ n, resolve })));
  let clock = 1_000;
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity);
      sockets.push(far);
      for (const waiter of dialed.filter((w) => w.n <= sockets.length)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      far.start();
      return far.ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    now: () => clock,
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  try {
    // Freeze + resume recycles immediately without sending a ping probe.
    emit(documentListeners, 'freeze');
    emit(documentListeners, 'resume');
    assert.equal(sockets[0].pings, 0, 'freeze return skips wake probe');
    assert.deepEqual(sockets[0].closes, [[4000, 'wake recycle']]);
    await dial(2);
    await boot.synced();

    // Long hide (60 s) on a surface where suspendApplies() is false keeps the healthy socket via wake probe.
    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    clock += 60_000;
    doc.visibilityState = 'visible';
    emit(documentListeners, 'visibilitychange');
    assert.equal(sockets[1].pings, 1, 'unsuspended long hide probes instead of recycling');
    assert.deepEqual(sockets[1].closes, [], 'healthy socket stays open while probe runs');
    sockets[1].sendPong();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sockets.length, 2, 'answering the probe keeps the socket with no redial');
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

// Defect caught: returning from a WebView `freeze` recycled the socket even when a send/dictation pending hold was active.
test('freeze and resume while a pending hold is active probes instead of recycling the socket', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) =>
    new Promise<void>((resolve) => (sockets.length >= n ? resolve() : dialed.push({ n, resolve })));
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity);
      sockets.push(far);
      for (const waiter of dialed.filter((w) => w.n <= sockets.length)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      far.start();
      return far.ws;
    },
    suspendApplies: () => true,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  try {
    const hold = new AbortController();
    boot.sendLink().pending?.(hold.signal);

    // Backgrounding + WebView freeze + foreground return within grace must keep the held socket and probe it.
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    emit(documentListeners, 'freeze');
    emit(documentListeners, 'resume');
    emit(windowListeners, NATIVE_FOREGROUND_EVENT);
    assert.deepEqual(sockets[0].closes, [], 'held socket is not recycled on freeze return');
    assert.equal(sockets[0].pings, 1, 'held socket is probed instead of recycled');
    sockets[0].sendPong();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sockets.length, 1, 'healthy held socket stays open with no redial');

    // Once the hold is released, a later freeze + resume recycles as usual.
    hold.abort();
    emit(documentListeners, 'freeze');
    emit(documentListeners, 'resume');
    assert.deepEqual(sockets[0].closes, [[4000, 'wake recycle']]);
    await dial(2);
    await boot.synced();
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('call-deadline wakeProbe does not reset offline backoff while user, foregrounding, and online do', async (t) => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  let dials = 0;
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) => new Promise<void>((resolve) => (dials >= n ? resolve() : dialed.push({ n, resolve })));
  const boot = bootPhone(makeCtx(identity), {
    version: '1.0.0',
    createSocket: () => {
      dials += 1;
      for (const waiter of dialed.filter((w) => w.n <= dials)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      return refusedSocket();
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  // The backoff runs on the test's clock: only what is asserted here can cut it.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pass = async (ms: number): Promise<void> => {
    t.mock.timers.tick(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  void boot.start().catch(() => undefined);
  const data = doc.documentElement.dataset;
  try {
    // First retry leaves at once; second waits in backoff (~750 ms).
    while (dials < 2) await pass(1);
    while (!(Number(data.mixdogRemoteRedialAt) > Date.now())) await pass(0);
    const scheduledBefore = Number(data.mixdogRemoteRedialAt);

    // A call deadline probe must neither cut the backoff wait nor reset it.
    boot.wakeProbe();
    await pass(15);
    assert.equal(dials, 2, 'wakeProbe did not cut the backoff short');
    assert.equal(Number(data.mixdogRemoteRedialAt), scheduledBefore, 'backoff deadline is unchanged');

    // A plain already-foreground focus must also not cut the offline backoff short.
    emit(windowListeners, 'focus');
    await pass(15);
    assert.equal(dials, 2, 'already-foreground focus did not cut the backoff short');

    // User retry (REMOTE_WAKE_EVENT) resets backoff and dials immediately.
    emit(windowListeners, REMOTE_WAKE_EVENT);
    await dial(3);
    assert.equal(dials, 3);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('Retry with the PC away redials at once, and taps while that dial runs start no other', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const dials: RelaySocket[] = [];
  // The relay parks the first dial (its PC has no live leg); the next one gets no answer yet.
  const gone = { resync: 'desktop-gone' };
  const parked = answeringSocket(dials, [gone]);
  const unanswered = answeringSocket(dials, []);
  const boot = bootPhone(makeCtx(identity), {
    version: '1.0.0',
    createSocket: () => (dials.length === 0 ? parked() : unanswered()),
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  void boot.start().catch(() => undefined);
  try {
    await until(() => dials.length === 1 && isRemoteDesktopOffline());
    await settleTurns();
    assert.equal(dials.length, 1, 'the parked socket waits for the PC');
    retryRemoteConnection();
    await until(() => dials.length === 2);
    await settleTurns();
    assert.equal(remoteRetryAvailable(), false);
    retryRemoteConnection();
    retryRemoteConnection();
    await settleTurns();
    assert.equal(dials.length, 2, 'the dial under way is not restarted');
    dials[1]?.onmessage?.({ data: JSON.stringify(gone) });
    await until(isRemoteDesktopOffline);
    assert.equal(remoteRetryAvailable(), true, 'the relay answered: Retry is offered again');
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

// The relay runs on the PC itself: with the PC off nobody says "offline".
const SILENT_PC: Record<string, (ws: RelaySocket) => void> = {
  'refused dial': (ws) => queueMicrotask(() => ws.onclose?.({ code: 1006, reason: '' })),
  'hanging dial': () => {},
  'failed name lookup': (ws) =>
    queueMicrotask(() => {
      ws.onerror?.();
      ws.onclose?.({ code: 1006, reason: '' });
    }),
};
for (const [kind, end] of Object.entries(SILENT_PC)) {
  for (const manual of [true, false]) {
    test(`a ${kind} tells the PC out of reach, and its return is ${manual ? 'taken by one Retry' : 'found without a tap'}`, async (t) => {
      resetPage();
      const { bootPhone } = await import('./phone-boot.ts');
      const identity = await generateRelayE2EEServerIdentity();
      let pcUp = false;
      let dials = 0;
      const boot = bootPhone(makeCtx(identity), {
        version: conformanceOptions.clientInfo.version,
        createSocket: () => {
          dials += 1;
          const far = readyRelaySocket(identity);
          if (pcUp) far.start();
          else end(far.ws);
          return far.ws;
        },
        suspendApplies: () => false,
        visualizePanels: () => [],
        random: () => 0.5,
        updateRequired() {},
      });
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
      const pass = async (ms: number): Promise<void> => {
        t.mock.timers.tick(ms);
        await settleTurns(3);
      };
      void boot.start().catch(() => undefined);
      try {
        await pass(0);
        if (kind === 'hanging dial') {
          await pass(11_900);
          assert.equal(isRemoteUnanswered(), false, 'a dial that only takes long is no failure yet');
          await pass(200);
        }
        assert.equal(isRemoteUnanswered(), true);
        assert.equal(isRemoteDesktopOffline(), false, 'nobody said so');
        for (let i = 0; i < 30; i += 1) await pass(1_000);
        assert.equal(isRemoteUnanswered(), true, 'the word stands through the redials');
        assert.equal(remoteRetryAvailable(), true, 'also while an automatic dial hangs');
        pcUp = true;
        const before = dials;
        if (manual) {
          retryRemoteConnection();
          retryRemoteConnection();
          await settleTurns(3);
          retryRemoteConnection();
        } else for (let i = 0; i < 30 && dials === before; i += 1) await pass(1_000);
        // The handshake's cryptography runs in real time.
        for (let i = 0; i < 2_000 && currentRemoteConnectionState() !== 'connected'; i += 1) await pass(1);
        assert.equal(dials, before + 1, 'one dial brings it back');
        assert.equal(currentRemoteConnectionState(), 'connected');
        assert.equal(isRemoteUnanswered(), false);
        assert.equal(remoteRetryAvailable(), false);
      } finally {
        boot.resetPairing();
        resetPage();
      }
    });
  }
}

/** A phone that registers first, on the real registration request; `answer` decides each request. */
async function bootRegistering(
  t: import('node:test').TestContext,
  answer: (n: number, signal: AbortSignal | null | undefined) => Promise<Response>,
  createSocket: (identity: Awaited<ReturnType<typeof generateRelayE2EEServerIdentity>>, n: number) => RelaySocket
) {
  resetPage();
  page.navigator = { userAgent: '' };
  page.location = { origin: 'https://relay.invalid', pathname: '/d/dev/', hash: '', search: '' };
  const { bootPhone } = await import('./phone-boot.ts');
  const { installRemotePairing } = await import('../../desktop/src/renderer/remote-shim-pairing.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const registering = makeCtx(identity);
  registering.clientRegistered = false;
  installRemotePairing(registering);
  const ctx = makeCtx(identity);
  ctx.ensureClientRegistration = registering.ensureClientRegistration;
  const count = { requests: 0, open: 0, most: 0, dials: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    count.requests += 1;
    count.open += 1;
    count.most = Math.max(count.most, count.open);
    try {
      return await answer(count.requests, init?.signal);
    } finally {
      count.open -= 1;
    }
  }) as typeof fetch;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pass = async (ms: number): Promise<void> => {
    t.mock.timers.tick(ms);
    await settleTurns(3);
  };
  const boot = bootPhone(ctx, {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      count.dials += 1;
      return createSocket(identity, count.dials);
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  t.after(() => {
    boot.resetPairing();
    globalThis.fetch = original;
    resetPage();
  });
  void boot.start().catch(() => undefined);
  await pass(0);
  const connected = async (): Promise<boolean> => {
    for (let i = 0; i < 2_000 && currentRemoteConnectionState() !== 'connected'; i += 1) await pass(1);
    return currentRemoteConnectionState() === 'connected';
  };
  return { count, pass, connected };
}
const hangs = (signal: AbortSignal | null | undefined): Promise<Response> =>
  new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
const registered = (): Promise<Response> => Promise.resolve(new Response('{}', { status: 200 }));
const answering = (identity: Awaited<ReturnType<typeof generateRelayE2EEServerIdentity>>): RelaySocket => {
  const far = readyRelaySocket(identity);
  far.start();
  return far.ws;
};

test('a registration nobody answers fails in the time of a dial, and Retry replaces the one under way', async (t) => {
  let pcUp = false;
  const phone = await bootRegistering(t, (_n, signal) => (pcUp ? registered() : hangs(signal)), answering);
  await phone.pass(11_900);
  assert.equal(isRemoteUnanswered(), false);
  await phone.pass(200);
  assert.equal(isRemoteUnanswered(), true);
  await phone.pass(200);
  await phone.pass(0);
  assert.equal(phone.count.requests, 2, 'the automatic one goes on');
  retryRemoteConnection();
  retryRemoteConnection();
  await settleTurns(3);
  assert.equal(phone.count.requests, 3);
  assert.equal(remoteRetryAvailable(), false);
  await phone.pass(12_100);
  assert.equal(remoteRetryAvailable(), true, 'that one failed too');
  pcUp = true;
  retryRemoteConnection();
  await settleTurns(3);
  assert.equal(await phone.connected(), true);
  assert.deepEqual([phone.count.requests, phone.count.most, phone.count.dials], [4, 1, 1]);
});

test('a registration on a slow link that answers gets through, after being told as unanswered', async (t) => {
  const slow = (signal: AbortSignal | null | undefined): Promise<Response> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response('{}', { status: 200 })), 20_000);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });
  const phone = await bootRegistering(t, (_n, signal) => slow(signal), answering);
  await phone.pass(12_000);
  assert.equal(isRemoteUnanswered(), true);
  for (let i = 0; i < 22; i += 1) await phone.pass(1_000);
  assert.equal(await phone.connected(), true);
  assert.deepEqual([phone.count.requests, phone.count.most, phone.count.dials], [2, 1, 1]);
});

test('with the PC away for long, Retry comes back in the time of a dial and the PC is found without a tap', async (t) => {
  let pcUp = false;
  const phone = await bootRegistering(t, (_n, signal) => (pcUp ? registered() : hangs(signal)), answering);
  for (let i = 0; i < 300; i += 1) await phone.pass(1_000);
  const before = phone.count.requests;
  retryRemoteConnection();
  await settleTurns(3);
  assert.equal(phone.count.requests, before + 1);
  assert.equal(remoteRetryAvailable(), false);
  await phone.pass(12_000);
  assert.equal(remoteRetryAvailable(), true);
  pcUp = true;
  for (let i = 0; i < 66 && !phone.count.dials; i += 1) await phone.pass(1_000);
  assert.equal(await phone.connected(), true);
  assert.deepEqual([phone.count.most, phone.count.dials], [1, 1]);
});

test('a network change replaces the registration under way at once; coming into focus does not', async (t) => {
  const phone = await bootRegistering(t, (n, signal) => (n > 1 ? registered() : hangs(signal)), answering);
  emit(windowListeners, 'focus');
  await settleTurns(3);
  assert.equal(phone.count.requests, 1);
  emit(windowListeners, NATIVE_NETWORK_CHANGE_EVENT);
  await settleTurns(3);
  assert.equal(await phone.connected(), true);
  assert.deepEqual([phone.count.requests, phone.count.most, phone.count.dials], [2, 1, 1]);
});

test("Caddy's 502 ends the Retry that met it", async (t) => {
  const phone = await bootRegistering(
    t,
    (n, signal) => (n === 2 ? hangs(signal) : Promise.resolve(new Response('', { status: 502 }))),
    answering
  );
  assert.equal(isRemoteUnanswered(), true);
  assert.equal(remoteRetryAvailable(), true);
  await phone.pass(200);
  await phone.pass(0);
  assert.equal(phone.count.requests, 2);
  retryRemoteConnection();
  await settleTurns(3);
  assert.equal(phone.count.requests, 3);
  assert.equal(remoteRetryAvailable(), true);
});

test('a dial that gets through and then ends before the app is up ends its Retry', async (t) => {
  const closers: Array<() => void> = [];
  const phone = await bootRegistering(t, registered, (identity, n) => {
    if (n === 1) return refusedSocket();
    const far = readyRelaySocket(identity);
    far.holdCore();
    far.start();
    void far.asked('initialize').then(() => closers.push(() => far.ws.onclose?.({ code: 1006, reason: '' })));
    return far.ws;
  });
  await phone.pass(0);
  retryRemoteConnection();
  for (let i = 0; i < 2_000 && !closers.length; i += 1) await phone.pass(1);
  assert.equal(remoteRetryAvailable(), false);
  closers[0]?.();
  await settleTurns(3);
  assert.equal(remoteRetryAvailable(), true);
});

test('NATIVE_NETWORK_CHANGE_EVENT recycles the socket once, and online probes a ready socket', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const dialed: Array<{ n: number; resolve(): void }> = [];
  const dial = (n: number) =>
    new Promise<void>((resolve) => (sockets.length >= n ? resolve() : dialed.push({ n, resolve })));
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity);
      sockets.push(far);
      for (const waiter of dialed.filter((w) => w.n <= sockets.length)) {
        dialed.splice(dialed.indexOf(waiter), 1);
        waiter.resolve();
      }
      far.start();
      return far.ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  await boot.synced();
  try {
    // On a Wi-Fi -> mobile switch in the app, the native network change event recycles once.
    emit(windowListeners, NATIVE_NETWORK_CHANGE_EVENT);
    assert.equal(sockets[0].pings, 0);
    assert.deepEqual(sockets[0].closes, [[4000, 'network changed']]);
    await dial(2);
    await boot.synced();
    assert.equal(sockets.length, 2, 'Wi-Fi to mobile switch recycles once, not twice');
    assert.deepEqual(sockets[1].closes, []);

    // Elsewhere (no native event), window online probes a ready socket immediately.
    emit(windowListeners, 'online');
    assert.equal(sockets[1].pings, 1, 'online probes the ready socket');
    assert.deepEqual(sockets[1].closes, []);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('bootPhone shows PC offline as soon as a parked socket receives desktop-gone before ready', async () => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  let openedWs: RelaySocket | null = null;
  let markOpened!: () => void;
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve;
  });
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const ws: RelaySocket = {
        binaryType: '',
        bufferedAmount: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => {},
        close: () => {},
      };
      openedWs = ws;
      queueMicrotask(() => {
        ws.onopen?.();
        ws.onmessage?.({ data: '{"resync":"desktop-gone"}' });
        markOpened();
      });
      return ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  const starting = boot.start().catch(() => undefined);
  try {
    await opened;
    assert.ok(openedWs);
    await until(() => doc.documentElement.dataset.mixdogRemoteDesktop === 'offline');
  } finally {
    boot.resetPairing();
    await starting;
    resetPage();
  }
});

test('new phone dialing with hold=1 against an old relay that ignores it still marks PC offline and backs off on 4002', async (t) => {
  resetPage();
  const { bootPhone } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  const ctx = makeCtx(identity);
  ctx.wsUrl = () => 'wss://relay.invalid/ws?token=abc&hold=1';
  const dialedUrls: string[] = [];
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const boot = bootPhone(ctx, {
    version: conformanceOptions.clientInfo.version,
    createSocket: (url) => {
      dialedUrls.push(url);
      const ws: RelaySocket = {
        binaryType: '',
        bufferedAmount: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => {},
        close: () => {},
      };
      // Simulate an old relay that ignores &hold=1 and answers 4002 desktop offline at once.
      queueMicrotask(() => ws.onclose?.({ code: 4002, reason: 'desktop offline' }));
      return ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 1,
    updateRequired() {},
  });
  const starting = boot.start().catch(() => undefined);
  try {
    const observedWaits: number[] = [];
    for (let step = 0; step < 9; step++) {
      await settle();
      const redialAt = Number(doc.documentElement.dataset.mixdogRemoteRedialAt || 0);
      if (redialAt > 0) observedWaits.push(redialAt - Date.now());
      t.mock.timers.tick(60_000);
    }
    await settle();
    assert.ok(dialedUrls.length >= 8, `expected repeated redials, got ${dialedUrls.length}`);
    assert.ok(dialedUrls.every((url) => url.endsWith('&hold=1')));
    assert.equal(doc.documentElement.dataset.mixdogRemoteDesktop, 'offline');
    assert.ok(
      observedWaits.includes(60_000),
      `old relay 4002 keeps the 60 s offline ladder (waits: ${observedWaits.join(', ')})`
    );
  } finally {
    boot.resetPairing();
    await starting;
    resetPage();
  }
});

const emitWith = (type: string, extra: Record<string, unknown>): void => {
  const event = { type, ...extra } as unknown as Event;
  for (const fn of [...(windowListeners.get(type) ?? [])]) fn(event);
};

test('suspending dispatches mixdog:idle-reclaim and native memory trim throttles safely without breaking sends or resume', async () => {
  resetPage();
  page.navigator = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  };
  const { bootPhone, HIDDEN_IDLE_RECLAIM_MS, MEMORY_TRIM_THROTTLE_MS } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  let clock = 10_000;
  let reclaims = 0;
  let visible: unknown;
  window.addEventListener('mixdog:idle-reclaim', (event) => {
    reclaims += 1;
    visible = (event as CustomEvent<{ visible: boolean }>).detail.visible;
  });
  const sockets: Array<ReturnType<typeof readyRelaySocket>> = [];
  const boot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    now: () => clock,
    createSocket: () => {
      const far = readyRelaySocket(identity, { autoPong: true });
      sockets.push(far);
      far.start();
      return far.ws;
    },
    suspendApplies: () => true,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  try {
    await boot.synced();
    // Low foreground trim is ignored.
    emitWith('mixdognativememorytrim', { detail: { level: 10, severe: false } });
    assert.equal(reclaims, 0);

    // A severe trim in front asks only for what is not in use, and rapid repeats are throttled.
    emitWith('mixdognativememorytrim', { detail: { level: 80, severe: true } });
    emitWith('mixdognativememorytrim', { detail: { level: 80, severe: true } });
    assert.equal(reclaims, 1);
    assert.equal(visible, true);

    clock += MEMORY_TRIM_THROTTLE_MS;
    // Pending send defers suspend and native memory trim reclaim until the send finishes.
    const send = new AbortController();
    boot.sendLink().pending?.(send.signal);
    emitWith('mixdognativememorytrim', { detail: { level: 80, severe: true } });
    assert.equal(reclaims, 1, 'native memory trim waits for pending send');
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(reclaims, 1, 'suspend waits for pending send');
    send.abort();
    assert.equal(reclaims, 2, 'suspend dispatches idle-reclaim once pending send settles');
    assert.equal(visible, false);

    // Background trim respects throttle then fires again after cooldown.
    emitWith('mixdognativememorytrim', { detail: { level: 40, severe: false } });
    assert.equal(reclaims, 2);
    clock += MEMORY_TRIM_THROTTLE_MS;
    emitWith('mixdognativememorytrim', { detail: { level: 40, severe: false } });
    assert.equal(reclaims, 3);

    // Resume reconnects cleanly after idle-reclaim.
    emit(windowListeners, NATIVE_FOREGROUND_EVENT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await boot.synced();
    assert.equal(boot.sendLink().live(), true);

    // Each stay in the background drops once, however soon it follows another drop.
    clock += MEMORY_TRIM_THROTTLE_MS;
    emitWith('mixdognativememorytrim', { detail: { level: 80, severe: true } });
    assert.equal(reclaims, 4);
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(reclaims, 5, 'the partial drop in front does not stand for the stay');
    assert.equal(visible, false);
    emitWith('mixdognativememorytrim', { detail: { level: 20, severe: false } });
    assert.equal(reclaims, 5, 'the system event that follows does not repeat it');
    emit(windowListeners, NATIVE_FOREGROUND_EVENT);
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(reclaims, 6, 'leaving again at once is a stay of its own');
    emitWith('mixdognativememorytrim', { detail: { level: 20, severe: false } });
    assert.equal(reclaims, 6);
    assert.equal(HIDDEN_IDLE_RECLAIM_MS, 20_000);
  } finally {
    boot.resetPairing();
    resetPage();
  }
});

test('paired desktop browser never runs mobile background/hidden idle-reclaim, while plain mobile browser tab does after hidden grace', async (t) => {
  resetPage();
  page.navigator = {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  };
  const { bootPhone, HIDDEN_IDLE_RECLAIM_MS } = await import('./phone-boot.ts');
  const identity = await generateRelayE2EEServerIdentity();
  let desktopReclaims = 0;
  window.addEventListener('mixdog:idle-reclaim', () => {
    desktopReclaims += 1;
  });
  const desktopBoot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity, { autoPong: true });
      far.start();
      return far.ws;
    },
    suspendApplies: () => true,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  try {
    await desktopBoot.synced();
    emit(windowListeners, NATIVE_BACKGROUND_EVENT);
    assert.equal(desktopReclaims, 0, 'desktop browser suspend never fires mobile idle-reclaim');
  } finally {
    desktopBoot.resetPairing();
    resetPage();
  }

  // Plain mobile browser tab (suspendApplies: false) runs hidden reclaim after 20s and respects pending sends.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  page.navigator = {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  };
  let mobileReclaims = 0;
  window.addEventListener('mixdog:idle-reclaim', () => {
    mobileReclaims += 1;
  });
  const mobileBoot = bootPhone(makeCtx(identity), {
    version: conformanceOptions.clientInfo.version,
    createSocket: () => {
      const far = readyRelaySocket(identity, { autoPong: true });
      far.start();
      return far.ws;
    },
    suspendApplies: () => false,
    visualizePanels: () => [],
    random: () => 0.5,
    updateRequired() {},
  });
  try {
    const send = new AbortController();
    mobileBoot.sendLink().pending?.(send.signal);
    doc.visibilityState = 'hidden';
    emit(documentListeners, 'visibilitychange');
    t.mock.timers.tick(HIDDEN_IDLE_RECLAIM_MS + 1_000);
    assert.equal(mobileReclaims, 0, 'plain mobile tab defers hidden reclaim while send is pending');

    send.abort();
    t.mock.timers.tick(HIDDEN_IDLE_RECLAIM_MS - 1);
    assert.equal(mobileReclaims, 0);
    t.mock.timers.tick(1);
    assert.equal(mobileReclaims, 1, 'plain mobile tab reclaims after 20s hidden once pending send settles');

    const later = new AbortController();
    mobileBoot.sendLink().pending?.(later.signal);
    later.abort();
    t.mock.timers.tick(HIDDEN_IDLE_RECLAIM_MS + 1);
    assert.equal(mobileReclaims, 1, 'a send that settles later in the same stay does not drop again');
  } finally {
    mobileBoot.resetPairing();
    resetPage();
  }
});
