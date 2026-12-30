import assert from 'node:assert/strict';
import test from 'node:test';

import {
  _resetBootMetricsForTest,
  bootBarrierOpen,
  conversationPaintAwaited,
  createBootSurfaceBarrier,
  holdBootSurface,
  onFirstConversationPaint,
  reportBootSurfaceReady,
  reportBootSurfaceStage,
} from './boot-metrics.ts';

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
