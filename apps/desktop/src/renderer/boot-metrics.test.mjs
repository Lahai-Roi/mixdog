import assert from 'node:assert/strict';
import test from 'node:test';

import {
  _resetBootMetricsForTest,
  beginBootSurface,
  bootBarrierOpen,
  conversationPaintAwaited,
  createBootSurfaceBarrier,
  desktopBootPrerequisitesReady,
  holdBootSurface,
  onFirstConversationPaint,
  reportBootSurfaceReady,
  reportBootSurfaceStage,
} from './boot-metrics.ts';
import { startupRestoreCatalogPending } from './use-app-startup-restore.ts';

test('desktop boot prerequisites require hydration, onboarding and startup settlement, never the updater', () => {
  const prerequisites = {
    snapshotHydrated: true,
    onboardingReady: true,
    startupSettled: true,
  };

  assert.equal(desktopBootPrerequisitesReady({ ...prerequisites, startupSettled: false }), false);
  assert.equal(desktopBootPrerequisitesReady(prerequisites), true);
  assert.equal(
    desktopBootPrerequisitesReady({ ...prerequisites, updaterStateReady: false }),
    true,
    'an updater state still on its way does not hold the conversation'
  );
});

test('fresh New Task shell does not wait for the project catalog', () => {
  assert.equal(
    startupRestoreCatalogPending({
      projectCatalogReady: false,
      storedSessionId: '',
      storedProjectPath: '',
    }),
    false
  );
  assert.equal(
    desktopBootPrerequisitesReady({
      snapshotHydrated: true,
      onboardingReady: true,
      startupSettled: true,
    }),
    true
  );
});

test('persisted startup routes still wait for the project catalog', () => {
  assert.equal(
    startupRestoreCatalogPending({
      projectCatalogReady: false,
      storedSessionId: 'session-a',
      storedProjectPath: '',
    }),
    true
  );
  assert.equal(
    startupRestoreCatalogPending({
      projectCatalogReady: false,
      storedSessionId: '',
      storedProjectPath: 'C:\\Project\\sample',
    }),
    true
  );
  assert.equal(
    startupRestoreCatalogPending({
      projectCatalogReady: true,
      storedSessionId: 'session-a',
      storedProjectPath: '',
    }),
    false
  );
});

test('cold boot barrier releases on first paint instead of waiting for ready', async () => {
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  beginBootSurface('conversation', 'session-a');
  await Promise.resolve();

  assert.equal(barrier.getSnapshot().pending, 1);
  reportBootSurfaceStage('conversation', 'session-a', 'dom');
  assert.equal(barrier.getSnapshot().pending, 1);
  reportBootSurfaceStage('conversation', 'session-a', 'paint');
  assert.equal(barrier.getSnapshot().pending, 0);
  reportBootSurfaceStage('conversation', 'session-a', 'ready');
  assert.equal(barrier.getSnapshot().pending, 0);
  barrier.dispose();
});

test('already-painted surfaces never register as pending on the next microtask', async () => {
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  beginBootSurface('conversation', 'session-b');
  reportBootSurfaceStage('conversation', 'session-b', 'dom');
  reportBootSurfaceStage('conversation', 'session-b', 'paint');
  await Promise.resolve();

  assert.equal(barrier.getSnapshot().pending, 0);
  barrier.dispose();
});

test('a held surface whose key is superseded before it paints stops blocking the boot cover', async () => {
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  // A restored session's controls first render without a route, then re-key.
  const releaseBlank = holdBootSurface('model-controls', 'none:none');
  reportBootSurfaceStage('model-controls', 'none:none', 'data');
  await Promise.resolve();
  assert.equal(barrier.getSnapshot().pending, 1);

  const releaseRoute = holdBootSurface('model-controls', 'provider:model');
  releaseBlank();
  await Promise.resolve();
  // Only the live route's controls are still awaited.
  assert.equal(barrier.getSnapshot().pending, 1);
  reportBootSurfaceStage('model-controls', 'provider:model', 'paint');
  assert.equal(barrier.getSnapshot().pending, 0);
  releaseRoute();
  barrier.dispose();
});

test('a surface still held by another mount keeps blocking until it paints', async () => {
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  const releaseFirst = holdBootSurface('model-controls', 'none:none');
  const releaseSecond = holdBootSurface('model-controls', 'none:none');
  await Promise.resolve();
  releaseFirst();
  assert.equal(barrier.getSnapshot().pending, 1);
  releaseSecond();
  assert.equal(barrier.getSnapshot().pending, 0);
  barrier.dispose();
});

test('holdBootSurface registers synchronously on the barrier and its release is idempotent', () => {
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  const releaseFirst = holdBootSurface('model-controls', 'sync:key');
  assert.equal(barrier.getSnapshot().pending, 1, 'layout-effect holders register before the gate arms');
  const releaseSecond = holdBootSurface('model-controls', 'sync:key');
  releaseFirst();
  releaseFirst();
  assert.equal(barrier.getSnapshot().pending, 1, 'a repeated release cannot drop another mount hold');
  releaseSecond();
  assert.equal(barrier.getSnapshot().pending, 0);
  barrier.dispose();
});

test('a surface released before its registration runs never registers', async () => {
  _resetBootMetricsForTest();
  const barrier = createBootSurfaceBarrier();
  holdBootSurface('model-controls', 'none:none')();
  await Promise.resolve();
  assert.equal(barrier.getSnapshot().pending, 0);
  barrier.dispose();
});

test('boot metrics initialize storage once and publish appended entries in order', () => {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let storage;
  let assignments = 0;
  const published = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      get __mixdogBootMetrics() {
        return storage;
      },
      set __mixdogBootMetrics(value) {
        assignments += 1;
        storage = value;
      },
      mixdogDesktop: {
        perfLog() {
          published.push(['log', storage.at(-1)]);
        },
      },
      dispatchEvent(event) {
        published.push(['event', event.detail]);
      },
    },
  });
  try {
    _resetBootMetricsForTest();
    beginBootSurface('conversation', 'storage-a');
    const firstStorage = storage;
    beginBootSurface('conversation', 'storage-b');
    assert.equal(assignments, 1);
    assert.equal(storage, firstStorage);
    assert.equal(storage.length, 2);
    assert.deepEqual(
      published.map(([kind]) => kind),
      ['log', 'event', 'log', 'event']
    );
    assert.equal(published[0][1], storage[0]);
    assert.equal(published[1][1], storage[0]);
    assert.equal(published[2][1], storage[1]);
    assert.equal(published[3][1], storage[1]);
  } finally {
    _resetBootMetricsForTest();
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete globalThis.window;
  }
});

test('cancelling reportBootSurfaceReady between paint and ready still yields ready and unblocks conversationPaintAwaited', () => {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const frames = new Map();
  let nextId = 0;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __mixdogBootMetrics: [],
      requestAnimationFrame(callback) {
        const id = ++nextId;
        frames.set(id, callback);
        return id;
      },
      cancelAnimationFrame(id) {
        frames.delete(id);
      },
    },
  });
  try {
    _resetBootMetricsForTest();
    let painted = 0;
    const stop = onFirstConversationPaint(() => {
      painted += 1;
    });
    // Cancel before frame 1 still drops both paint and ready.
    const cancelEarly = reportBootSurfaceReady('conversation', 'cancelled-early');
    cancelEarly();
    assert.equal(frames.size, 0, 'cancel before paint removes the scheduled animation frame');
    assert.equal(conversationPaintAwaited(), false);

    // Cancel between paint (frame 1) and ready (frame 2) must do nothing.
    const cancelMid = reportBootSurfaceReady('conversation', 'between-frames');
    assert.equal(conversationPaintAwaited(), false, 'before paint, conversationPaintAwaited is false');
    const [frame1Id, frame1] = [...frames.entries()][0];
    frames.delete(frame1Id);
    frame1(16);
    assert.equal(conversationPaintAwaited(), true, 'between paint and ready, conversationPaintAwaited is true');
    assert.equal(painted, 0);

    cancelMid();
    assert.equal(frames.size, 1, 'cancel after paint must not cancel the ready frame');
    const [frame2Id, frame2] = [...frames.entries()][0];
    frames.delete(frame2Id);
    frame2(32);
    assert.equal(conversationPaintAwaited(), false, 'ready frame clears conversationPaintAwaited');
    assert.equal(painted, 1, 'onFirstConversationPaint fires once ready runs');
    stop();
  } finally {
    _resetBootMetricsForTest();
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else delete globalThis.window;
  }
});

test('conversationPaintAwaited is true only between paint and ready, and a hold taken after seal leaves it false', () => {
  _resetBootMetricsForTest();
  assert.equal(bootBarrierOpen(), false);
  const barrier = createBootSurfaceBarrier();
  assert.equal(bootBarrierOpen(), true);
  const releaseBefore = holdBootSurface('conversation', 'before-seal');
  assert.equal(conversationPaintAwaited(), false, 'a bare hold without paint does not mark conversationPaintAwaited');
  releaseBefore();
  barrier.seal();
  assert.equal(bootBarrierOpen(), false);
  const releaseAfter = holdBootSurface('conversation', 'after-seal');
  assert.equal(conversationPaintAwaited(), false, 'a hold taken after seal leaves conversationPaintAwaited false');
  releaseAfter();
  barrier.dispose();
  _resetBootMetricsForTest();
});
