import assert from 'node:assert/strict';
import test from 'node:test';
import { lift, mountFollowHook, mountFollowRig, tailHarness } from './test-support/transcript-follow-harness.mjs';

test('a finger on the glass holds the end pin off and its upward scroll releases follow', async () => {
  const clock = { now: 100_000 };
  const mount = await mountFollowHook({ sessionKey: 'finger-down', clock });
  const { React, viewport, leaf: row } = mount;
  let native = 2000;
  try {
    Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => native, set: () => {} });
    const release = mount.registerGeometry(viewport, {
      viewportHeight: () => 400,
      contentHeight: () => 2400,
      scrollTop: () => native,
      deviation: () => 0,
    });
    await React.act(async () => mount.follow.handleScroll());
    clock.now += 1_000;
    assert.equal(mount.follow.followingRef.current, true, 'the reader starts at the tail');
    assert.equal(mount.follow.hasScrollGesture(), false, 'no reader owns the idle tail');
    const touch = (clientY) => ({
      target: row,
      currentTarget: viewport,
      touches: [{ clientY }],
      changedTouches: [{ identifier: 0, clientY }],
    });
    mount.follow.handleTouchStart(touch(100));
    assert.equal(mount.follow.hasScrollGesture(), true, 'a resting finger holds the end pin off');
    assert.equal(mount.follow.followingRef.current, true, 'resting is not a leave');
    mount.follow.handleTouchEnd(lift());
    assert.equal(mount.follow.hasScrollGesture(), false, 'a tap that never scrolled hands the tail back');
    mount.follow.handleTouchStart(touch(100));
    // A resting finger moved nothing: an upward move under it (a clamp) is not the reader's.
    native = 1990;
    await React.act(async () => mount.follow.handleScroll());
    assert.equal(mount.follow.followingRef.current, true, 'a resting finger does not vouch for a move it did not make');
    mount.follow.handleTouchMove(touch(140));
    native = 1950;
    await React.act(async () => mount.follow.handleScroll());
    assert.equal(mount.follow.followingRef.current, false, 'the upward move under the finger releases follow');
    release();
  } finally {
    await mount.dispose();
  }
});

test('streaming growth never writes scrollTop while the reader scrolls, and follow resumes at the bottom', async () => {
  const rig = await mountFollowRig({ sessionKey: 'stream-reader', startedAt: 200_000 });
  const { React, viewport, VIEWPORT, state, writes, flush, frame, grow, advance } = rig;
  try {
    await React.act(async () => rig.follow.handleScroll());
    advance(1_000);
    await grow(40);
    assert.equal(writes.length, 1, 'a following, idle tail is pinned on growth');
    assert.equal(state.native, state.content - VIEWPORT);
    writes.length = 0;

    // A downward wheel at the kept end moves nothing: growth meanwhile is pinned as it comes.
    await React.act(async () => rig.follow.handleWheel({ deltaY: 100, target: viewport, currentTarget: viewport }));
    await grow(40);
    await grow(40);
    assert.equal(writes.length, 2, 'a wheel down at the end holds nothing');
    assert.equal(rig.follow.followingRef.current, true);
    assert.equal(state.native, state.content - VIEWPORT);
    writes.length = 0;

    // Scrolling up releases follow: the tail keeps growing without a single write.
    await React.act(async () => rig.follow.handleWheel({ deltaY: -100, target: viewport, currentTarget: viewport }));
    state.native -= 300;
    await React.act(async () => rig.follow.handleScroll());
    assert.equal(rig.follow.followingRef.current, false, 'an upward wheel releases follow');
    const reading = state.native;
    for (let index = 0; index < 5; index += 1) {
      advance(50);
      await grow(40);
    }
    advance(1_000);
    await frame();
    await flush();
    assert.equal(writes.length, 0, 'no write while the reader reads above the tail');
    assert.equal(state.native, reading, 'the reading offset is never moved');

    // Back at the bottom, follow re-attaches and the next growth is pinned.
    state.native = state.content - VIEWPORT;
    advance(1_000);
    await React.act(async () => rig.follow.handleScroll());
    assert.equal(rig.follow.followingRef.current, true, 'the bottom re-attaches follow');
    advance(1_000);
    await grow(40);
    assert.equal(writes.length, 1, 'following resumes on the next growth');
    assert.equal(state.native, state.content - VIEWPORT);
  } finally {
    await rig.cleanup();
  }
});

/** The follow rig with the reader released, 600px up. */
async function mountReturningReader() {
  const rig = await mountFollowRig({ sessionKey: 'returning-reader', startedAt: 400_000 });
  const { React, viewport, VIEWPORT, state, writes, flush, frame, grow, advance } = rig;
  const scroll = (to) => {
    state.native = to;
    return React.act(async () => rig.follow.handleScroll());
  };
  const wheel = (deltaY) =>
    React.act(async () => rig.follow.handleWheel({ deltaY, target: viewport, currentTarget: viewport }));
  const touch = {
    start: (clientY) =>
      React.act(async () =>
        rig.follow.handleTouchStart({
          target: viewport,
          currentTarget: viewport,
          touches: [{ clientY }],
          changedTouches: [{ identifier: 0, clientY }],
        })
      ),
    move: (clientY) =>
      React.act(async () =>
        rig.follow.handleTouchMove({
          target: viewport,
          currentTarget: viewport,
          touches: [{ clientY }],
          changedTouches: [{ identifier: 0, clientY }],
        })
      ),
    end: () => React.act(async () => rig.follow.handleTouchEnd(lift())),
    scrollend: () => React.act(async () => viewport.dispatchEvent(new window.Event('scrollend'))),
  };
  /** Time passes with no input: the reader's scroll is over. */
  const idle = async (ms = 1_000) => {
    advance(ms);
    await frame();
    await frame();
    await flush();
  };
  // The reader scrolls 600px up from the end: released.
  await scroll(state.native);
  await wheel(-100);
  await scroll(state.native - 600);
  assert.equal(rig.follow.followingRef.current, false, 'an upward wheel releases follow');
  await idle();
  writes.length = 0;
  return {
    follow: rig.follow,
    writes,
    VIEWPORT,
    max: () => state.content - VIEWPORT,
    native: () => state.native,
    scroll,
    wheel,
    touch,
    idle,
    grow,
    cleanup: rig.cleanup,
  };
}

// Stopping 150px above the end keeps follow off (no early snap); reaching the bottom takes follow back.
test('a reader scrolling back down only follows again once reaching the bottom, not 150px above it', async () => {
  for (const input of ['wheel', 'touch']) {
    const reader = await mountReturningReader();
    try {
      const above = reader.max() - 150;
      const bottom = reader.max();
      if (input === 'wheel') {
        await reader.wheel(100);
        await reader.scroll(above);
        assert.equal(reader.follow.followingRef.current, false, `${input}: 150px above the end stays unpinned`);
        await reader.wheel(150);
        await reader.scroll(bottom);
        assert.equal(reader.follow.followingRef.current, true, `${input}: reaching the bottom takes follow back`);
      } else {
        await reader.touch.start(300);
        await reader.touch.move(200);
        await reader.scroll(above);
        await reader.touch.end();
        assert.equal(reader.follow.followingRef.current, false, `${input}: lifting 150px above the end stays unpinned`);
        await reader.touch.start(300);
        await reader.touch.move(100);
        await reader.scroll(bottom);
        assert.equal(reader.follow.followingRef.current, false, `${input}: not while the finger is down`);
        await reader.touch.end();
        assert.equal(reader.follow.followingRef.current, true, `${input}: lifting at the bottom takes follow back`);
      }
      await reader.grow(40);
      assert.deepEqual(reader.writes, [], `${input}: nothing is written under the reader's hand`);
      if (input === 'touch') await reader.touch.scrollend();
      await reader.idle();
      assert.equal(reader.native(), reader.max(), `${input}: the end is pinned once the reader is done`);
      await reader.grow(40);
      assert.equal(reader.native(), reader.max(), `${input}: and new output follows`);
    } finally {
      await reader.cleanup();
    }
  }
});

test('a scroll up chained on from an inline preview frame is the reader leaving, by wheel or by finger', async () => {
  const { forwardFrameGestures } = await import('./visualize-chat-frame-gestures.ts');
  const harness = await tailHarness('frame-chain');
  const { state, viewport } = harness;
  try {
    // An expanded static preview in the transcript, scrolled to its own top.
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    const inner = frame.contentDocument;
    const innerRoot = inner.scrollingElement ?? inner.documentElement;
    for (const [key, value] of Object.entries({ scrollTop: 0, scrollHeight: 900, clientHeight: 300 })) {
      Object.defineProperty(innerRoot, key, { configurable: true, value });
    }
    // The transcript viewport's own handlers, as conversation-pane-transcript.tsx wires them.
    viewport.addEventListener('wheel', (event) =>
      state.hook.handleWheel({ target: event.target, currentTarget: viewport, deltaY: event.deltaY, deltaMode: 0 })
    );
    const relay = (handler) => (event) =>
      state.hook[handler]({
        target: event.target,
        currentTarget: viewport,
        touches: event.touches,
        changedTouches: event.changedTouches,
      });
    viewport.addEventListener('touchstart', relay('handleTouchStart'));
    viewport.addEventListener('touchmove', relay('handleTouchMove'));
    viewport.addEventListener('touchend', relay('handleTouchEnd'));
    const wheelInFrame = () =>
      harness.act(() => {
        inner.body.dispatchEvent(new frame.contentWindow.WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      });
    const touchInFrame = (type, clientY) =>
      harness.act(() => {
        const event = new frame.contentWindow.Event(type, { bubbles: true });
        const points = type === 'touchend' ? [] : [{ identifier: 3, clientX: 20, clientY }];
        Object.defineProperties(event, {
          touches: { value: points },
          targetTouches: { value: points },
          changedTouches: { value: [{ identifier: 3, clientX: 20, clientY }] },
        });
        inner.body.dispatchEvent(event);
      });
    // Unheard, the transcript's chained move is nobody's: put back to the end.
    const before = state.restores;
    await wheelInFrame();
    await harness.scroll(1880);
    assert.equal(state.hook.followingRef.current, true);
    assert.equal(state.restores, before + 1, 'the snap back');
    await harness.scroll(2000);
    state.now += 1_000;
    const stop = forwardFrameGestures(frame);
    await wheelInFrame();
    await harness.scroll(1880);
    assert.equal(state.hook.followingRef.current, false, 'the notch the frame could not take lets go');
    assert.equal(state.restores, before + 1, 'and nothing is put back');
    // A finger dragging down over the frame at its top carries the transcript up: that leaves too.
    await harness.rearm();
    await harness.scroll(2000);
    state.now += 1_000;
    await touchInFrame('touchstart', 100);
    await touchInFrame('touchmove', 130);
    await touchInFrame('touchmove', 170);
    await harness.scroll(1930);
    assert.equal(state.hook.followingRef.current, false, 'the finger the frame passed on lets go');
    await touchInFrame('touchend', 170);
    assert.equal(state.restores, before + 1);
    stop();
  } finally {
    await harness.dispose();
  }
});

test('a finger lifted before the preview frame passes the drag on is not handed to the transcript', async () => {
  const { forwardFrameGestures } = await import('./visualize-chat-frame-gestures.ts');
  const harness = await tailHarness('frame-lift');
  const frame = document.createElement('iframe');
  harness.viewport.appendChild(frame);
  const inner = frame.contentDocument;
  const innerRoot = inner.scrollingElement ?? inner.documentElement;
  for (const [key, value] of Object.entries({ scrollTop: 0, scrollHeight: 900, clientHeight: 300 })) {
    Object.defineProperty(innerRoot, key, { configurable: true, value });
  }
  const down = new Set();
  frame.addEventListener('touchstart', (event) => {
    for (const touch of event.changedTouches) down.add(touch.identifier);
  });
  frame.addEventListener('touchend', (event) => {
    for (const touch of event.changedTouches) down.delete(touch.identifier);
  });
  const finger = (identifier, clientY) => ({ identifier, clientX: 20 * identifier, clientY });
  const touch = (type, touches, changedTouches) => {
    const event = new frame.contentWindow.Event(type, { bubbles: true });
    Object.defineProperties(event, {
      touches: { value: touches },
      targetTouches: { value: touches },
      changedTouches: { value: changedTouches },
    });
    inner.body.dispatchEvent(event);
  };
  const stop = forwardFrameGestures(frame);
  try {
    touch('touchstart', [finger(1, 100), finger(2, 100)], [finger(1, 100), finger(2, 100)]);
    touch('touchend', [finger(1, 100)], [finger(2, 100)]);
    touch('touchmove', [finger(1, 140)], [finger(1, 140)]);
    assert.deepEqual([...down], [1], 'only the finger still on the glass');
    touch('touchend', [], [finger(1, 140)]);
    assert.deepEqual([...down], []);
  } finally {
    stop();
    await harness.dispose();
  }
});
