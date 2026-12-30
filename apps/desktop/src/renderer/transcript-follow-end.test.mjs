import assert from 'node:assert/strict';
import test from 'node:test';

import { lift, mountFollowHook, tailHarness } from './test-support/transcript-follow-harness.mjs';

async function endHarness(sessionKey, { pane = '' } = {}) {
  const observers = new Set();
  class ContentObserver {
    constructor(callback) {
      this.callback = callback;
      observers.add(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      observers.delete(this);
    }
  }
  const state = { native: 2000, content: 2400, room: false, now: 900_000, restores: 0, anchors: [] };
  const mount = await mountFollowHook({
    sessionKey,
    clock: state,
    pane,
    globals: { ResizeObserver: ContentObserver },
    hookOptions: {
      scrollToEndRef: { current: () => (state.restores += 1) },
      setAnchorBottomRef: { current: (bottom) => state.anchors.push(bottom) },
    },
  });
  const { React, viewport } = mount;
  Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => state.native, set: () => {} });
  const release = mount.registerGeometry(viewport, {
    viewportHeight: () => 400,
    contentHeight: () => state.content,
    scrollTop: () => state.native,
    deviation: () => 0,
    readingFloorHeld: () => state.room,
  });
  await React.act(async () => mount.follow.handleScroll());
  await mount.frame();
  state.now += 1_000;
  return {
    state,
    viewport,
    leaf: mount.leaf,
    get follow() {
      return mount.follow;
    },
    enter: mount.enter,
    frame: mount.frame,
    act: (callback) => React.act(callback),
    /** A scroll event at `top`, then a frame. */
    scroll: async (top) => {
      state.native = top;
      await React.act(async () => mount.follow.handleScroll());
      await mount.frame();
    },
    resize: async (content) => {
      state.content = content;
      await React.act(async () => {
        for (const observer of [...observers]) observer.callback([]);
      });
      await mount.frame();
    },
    /** The jump control and follow as the reader sees them. */
    shown: () => ({ following: mount.follow.following, jump: mount.follow.showJump }),
    dispose: async () => {
      release();
      await mount.dispose();
    },
  };
}

test('the distance changing with no scroll event: into the band shows the jump control, onto the end follows again', async () => {
  const h = await endHarness('resize-band');
  const { state } = h;
  try {
    // The reader scrolls 600px up, then back down to 400px above the end: outside the band, so still let go.
    await h.act(async () => h.follow.handleWheel({ deltaY: -100, target: h.viewport, currentTarget: h.viewport }));
    await h.scroll(1400);
    state.now += 1_000;
    await h.act(async () => h.follow.handleWheel({ deltaY: 100, target: h.viewport, currentTarget: h.viewport }));
    await h.scroll(1600);
    state.now += 1_000;
    await h.frame();
    assert.deepEqual(h.shown(), { following: false, jump: true });
    // A row below folds: the end comes 100px below the view, though the reader did not scroll there.
    await h.resize(2100);
    assert.deepEqual(
      h.shown(),
      { following: false, jump: true },
      'in the band: the jump control says the end is not kept'
    );
    // A scroll event that moves nothing (a layout pass) does not count as the reader coming back.
    await h.scroll(1600);
    assert.deepEqual(h.shown(), { following: false, jump: true }, 'resting in the band is not coming back');
    // The timeline writes the view down into the band: not the reader either.
    await h.resize(2400);
    h.follow.markProgrammaticScroll(1850);
    await h.scroll(1850);
    state.now += 1_000;
    await h.scroll(1850);
    assert.deepEqual(
      h.shown(),
      { following: false, jump: true },
      "the timeline's own write is not the reader coming back"
    );
    // The row folds on: the view stands at the end. It follows, and nothing is shown.
    await h.resize(2250);
    assert.deepEqual(h.shown(), { following: true, jump: false }, 'standing at the end is following');
  } finally {
    await h.dispose();
  }
});

/** A view 100px off its end over a dock that covers 150px; `cover(px)` is the dock at another height. */
async function dockedReader(sessionKey, options) {
  const h = await endHarness(sessionKey, options);
  const { state, viewport } = h;
  let covered = 0;
  const cover = (px) => {
    viewport.style.setProperty('--transcript-dock-inset', `${px}px`);
    const change = px - covered;
    covered = px;
    return h.resize(state.content + change);
  };
  await cover(150);
  await h.act(async () => h.follow.handleWheel({ deltaY: -100, target: viewport, currentTarget: viewport }));
  await h.scroll(1950);
  await h.scroll(2050);
  state.now += 1_000;
  await h.frame();
  assert.deepEqual(h.shown(), { following: false, jump: true }, '100px off the end');
  return Object.assign(h, { cover });
}
const OFF = { following: false, jump: true };
const FOLLOWED = { following: true, jump: false };

test('the end coming down to a view off it takes no follow back, as the dock gives height up or as rows grow into the room under them; rows folding up to it do', async () => {
  const h = await dockedReader('end-comes');
  const { state } = h;
  try {
    for (const px of [100, 51, 50]) {
      await h.cover(px);
      assert.deepEqual(h.shown(), OFF, `the dock covers ${px}px`);
    }
    // On past the end, which a reading floor holds the view over; then rows grow to where it stands.
    state.room = true;
    await h.cover(20);
    state.content = 2450;
    await h.resize(2450);
    assert.deepEqual(h.shown(), OFF, 'over room');
    state.room = false;
    await h.resize(2451);
    assert.deepEqual(h.shown(), OFF, 'the rows have grown to the view');
    await h.resize(2550);
    assert.deepEqual(h.shown(), OFF, 'and past it');
    await h.resize(2450);
    assert.deepEqual(h.shown(), FOLLOWED, 'rows folded up to the view');
  } finally {
    await h.dispose();
  }
});

test('a disclosure the reader closes over the room under the rows takes them back to the end they then stand at', async () => {
  const { TRANSCRIPT_DISCLOSURE_TOGGLE_EVENT } = await import('./transcript-disclosure-toggle.ts');
  const h = await dockedReader('toggle-over-room');
  const { state } = h;
  try {
    state.room = true;
    await h.cover(0);
    await h.resize(2450);
    assert.deepEqual(h.shown(), OFF, 'over room');
    const toggle = { opening: false };
    await h.act(async () =>
      h.leaf.dispatchEvent(
        new window.CustomEvent(TRANSCRIPT_DISCLOSURE_TOGGLE_EVENT, { bubbles: true, detail: toggle })
      )
    );
    // The room goes with what closes: the view stands at the rows' end.
    state.room = false;
    await h.resize(2450);
    assert.deepEqual(h.shown(), OFF, 'not on the way');
    await h.act(async () => toggle.release());
    await h.frame();
    assert.deepEqual(h.shown(), FOLLOWED);
  } finally {
    await h.dispose();
  }
});

/** A reader over the room a reading floor holds, where the view goes no further down, and the ways they ask for more. */
async function readerOverRoom(sessionKey) {
  const h = await dockedReader(sessionKey, { pane: 'asks-pane' });
  const { state, viewport, leaf } = h;
  const at = (target) => ({ target, currentTarget: viewport });
  /** A block among the rows that scrolls, `left` px from its bottom. */
  const block = (left, around = viewport) => {
    const box = document.createElement('div');
    box.style.overflowY = 'auto';
    const sizes = { scrollHeight: 900, clientHeight: 300, scrollTop: 600 - left };
    for (const [name, value] of Object.entries(sizes)) Object.defineProperty(box, name, { value, writable: true });
    around.append(box);
    box.dispatchEvent(new window.Event('scroll'));
    return box;
  };
  /** The block is scrolled to its bottom, told of after the event that does it. */
  const runOut = (box) => {
    box.scrollTop = 600;
    queueMicrotask(() => box.dispatchEvent(new window.Event('scroll')));
  };
  return Object.assign(h, {
    at,
    block,
    runOut,
    over: async () => {
      await h.act(async () => h.follow.pause());
      state.native = 2050;
      state.room = true;
      await h.resize(2450);
      state.now += 3_000;
      await h.frame();
      assert.deepEqual(h.shown(), OFF, 'over room');
    },
    wheel: (deltaY, target = leaf) => h.follow.handleWheel({ ...at(target), deltaY }),
    /** A finger through `points` ([x, y]), `each` run at every move; `end`: the event it ends with. */
    drag: (points, { target = leaf, end = 'touchend', each = () => {} } = {}) => {
      const touch = ([x, y]) => ({
        ...at(target),
        touches: [{ clientX: x, clientY: y }],
        changedTouches: [{ identifier: 0 }],
      });
      h.follow.handleTouchStart(touch(points[0]));
      for (const [n, point] of points.slice(1).entries()) {
        h.follow.handleTouchMove(touch(point));
        each(n);
      }
      assert.equal(h.follow.followingRef.current, false, 'the finger is still down');
      h.follow.handleTouchEnd({ ...lift(), type: end });
    },
    /** Each of `inputs`, made over room, does (`follows`) or does not take the reader to the end. */
    expect: async (follows, inputs) => {
      for (const [label, input] of Object.entries(inputs)) {
        await h.over();
        await h.act(async () => input());
        assert.equal(h.follow.followingRef.current, follows, label);
        state.room = false;
      }
    },
  });
}

test('where the view goes no further down, a wheel, a paging key or a finger that asks for more is the reader coming back; an input up, a key on a control or a place being opened is not', async () => {
  const { openReaderPlace, voidReaderPlace } = await import('./transcript-list-reader-place.ts');
  const h = await readerOverRoom('asks-down');
  const { viewport, leaf, wheel, drag } = h;
  const key = (name, target) => h.follow.handleKeyDown({ key: name, target });
  try {
    await h.expect(false, {
      'a wheel up': () => wheel(-10),
      'a finger drawn down': () =>
        drag([
          [9, 300],
          [9, 340],
        ]),
      'a tap': () =>
        drag([
          [9, 300],
          [9, 298],
        ]),
      'Space on a control': () => key(' ', leaf),
      'a wheel down as a place is being opened': () => {
        openReaderPlace('asks-pane', 'asks-down', { position: 'p1', top: 0 });
        wheel(10);
        voidReaderPlace('asks-pane', 'asks-down');
      },
    });
    await h.expect(true, {
      'a wheel down': () => wheel(10),
      'a finger drawn up': () =>
        drag([
          [9, 300],
          [9, 260],
        ]),
      End: () => key('End'),
      'Page Down': () => key('PageDown', viewport),
    });
  } finally {
    await h.dispose();
  }
});

test('over room, only a finished drag that went up, and did not take the reader up on its way, asks for the end', async () => {
  const h = await readerOverRoom('drags');
  const { state, leaf, drag } = h;
  /** The finger on the rows at `y`: alone on the page, or listed with another. */
  const one = (y) => ({ ...h.at(leaf), touches: [{ clientX: 9, clientY: y }] });
  const two = (y) => ({ ...h.at(leaf), touches: [...one(y).touches, { clientX: 200, clientY: 300 }] });
  const contacts = (ids) => ids.map((identifier) => ({ identifier }));
  const start = (touch, ...ids) => h.follow.handleTouchStart({ ...touch, changedTouches: contacts(ids) });
  const ends = (...ids) => h.follow.handleTouchEnd({ changedTouches: contacts(ids), type: 'touchend' });
  try {
    await h.expect(false, {
      'up, then on sideways': () =>
        drag([
          [9, 300],
          [9, 280],
          [80, 278],
        ]),
      'down, then a little back up': () =>
        drag([
          [9, 300],
          [9, 360],
          [9, 352],
        ]),
      'up, and taken away': () =>
        drag(
          [
            [9, 300],
            [9, 240],
          ],
          { end: 'touchcancel' }
        ),
      'down, which took the reader up, then up past where it began': () =>
        drag(
          [
            [9, 300],
            [9, 360],
            [9, 280],
          ],
          {
            each: () => {
              state.native = 1990;
              state.content = 2390;
            },
          }
        ),
      'up, with a second finger on the glass': () => {
        start(one(300), 0);
        start(two(300), 1);
        h.follow.handleTouchMove(one(240));
        ends(0, 1);
      },
      'up, by one of two fingers that landed as one, the other lifted': () => {
        start(two(300), 0, 1);
        ends(1);
        for (const y of [290, 240]) h.follow.handleTouchMove(one(y));
        ends(0);
      },
      'up, with a finger outside the rows from before': () => {
        start(two(300), 0);
        h.follow.handleTouchMove(one(240));
        ends(0);
      },
      'up, with a finger outside the rows for a while': () => {
        start(one(300), 0);
        for (const finger of [two(280), one(260), one(240)]) h.follow.handleTouchMove(finger);
        ends(0);
      },
    });
    await h.expect(true, {
      'up, sideways a little': () =>
        drag([
          [9, 300],
          [20, 260],
        ]),
      'up, back a little and on': () =>
        drag([
          [9, 300],
          [9, 260],
          [9, 264],
          [9, 250],
        ]),
    });
  } finally {
    await h.dispose();
  }
});

test('over room, a wheel or a finger over a block that scrolls asks for the end only when it began with every one there at its bottom', async () => {
  const h = await readerOverRoom('inner-blocks');
  const { state, viewport, wheel, drag, block, runOut } = h;
  const up = [
    [9, 300],
    [9, 240],
  ];
  try {
    await h.expect(false, {
      'a wheel with less left than its notch': () => wheel(40, block(10)),
      'a wheel heard once its notch has scrolled what was left': () => {
        const inner = block(10);
        runOut(inner);
        wheel(40, inner);
      },
      'a finger with less left than it is drawn': () => drag(up, { target: block(10) }),
      'a wheel on one at its bottom in one that is not': () => wheel(40, block(0, block(10))),
      'a finger on one at its bottom in one that is not': () => drag(up, { target: block(0, block(10)) }),
      'the wheel running on once the block it began in reached its bottom': async () => {
        const inner = block(10);
        for (let notch = 0; notch < 5; notch += 1) {
          wheel(40, inner);
          runOut(inner);
          await null;
          state.now += 16;
        }
      },
      'a wheel up, and a little back': () => {
        wheel(-40);
        state.now += 16;
        wheel(3);
      },
      'a wheel up in a block at its bottom, then down by more than that': () => {
        const inner = block(0);
        wheel(-40, inner);
        inner.scrollTop = 560;
        state.now += 16;
        wheel(60, inner);
      },
      'End in one with room': () => h.follow.handleKeyDown({ key: 'End', target: block(10) }),
    });
    await h.expect(true, {
      'a wheel on one at its bottom': () => wheel(40, block(0)),
      'a finger on one at its bottom': () => drag(up, { target: block(0) }),
      'a wheel begun anew where the last one ended': async () => {
        const inner = block(10);
        wheel(40, inner);
        runOut(inner);
        await null;
        state.now += 1_000;
        wheel(40, inner);
      },
      'a wheel up, then down past where it began': () => {
        wheel(-40);
        state.now += 16;
        wheel(60);
      },
      'a wheel over the rows': () => wheel(40, viewport),
    });
  } finally {
    await h.dispose();
  }
});

test('over room, a gesture passed on from a preview frame asks for the end only when the frame had nothing left to scroll as it began', async () => {
  const { forwardFrameGestures } = await import('./visualize-chat-frame-gestures.ts');
  const h = await readerOverRoom('frames');
  const { state, viewport } = h;
  const frame = document.createElement('iframe');
  viewport.append(frame);
  const inner = frame.contentDocument;
  const page = inner.scrollingElement ?? inner.documentElement;
  for (const [name, value] of Object.entries({ scrollTop: 0, scrollHeight: 900, clientHeight: 300 }))
    Object.defineProperty(page, name, { value, writable: true });
  viewport.addEventListener('wheel', (event) => h.wheel(event.deltaY, event.target));
  for (const type of ['touchstart', 'touchmove', 'touchend'])
    viewport.addEventListener(type, ({ touches, changedTouches }) => {
      const handler = { touchstart: 'handleTouchStart', touchmove: 'handleTouchMove', touchend: 'handleTouchEnd' }[
        type
      ];
      h.follow[handler]({ ...h.at(frame), touches, changedTouches, type });
    });
  const stop = forwardFrameGestures(frame);
  /** The frame's page stands `px` down, and has told of it. */
  const stands = (px) => {
    page.scrollTop = px;
    inner.dispatchEvent(new frame.contentWindow.Event('scroll'));
  };
  const wheel = () => {
    inner.body.dispatchEvent(new frame.contentWindow.WheelEvent('wheel', { bubbles: true, deltaY: 40 }));
    state.now += 16;
  };
  const touch = (type, y) => {
    const event = new frame.contentWindow.Event(type, { bubbles: true });
    const point = { identifier: 3, clientX: 20, clientY: y };
    const points = type === 'touchend' ? [] : [point];
    for (const [name, value] of Object.entries({ touches: points, targetTouches: points, changedTouches: [point] }))
      Object.defineProperty(event, name, { value });
    inner.body.dispatchEvent(event);
  };
  const drag = (began) => {
    stands(began);
    touch('touchstart', 300);
    touch('touchmove', 290);
    stands(600);
    for (const y of [270, 250, 230]) touch('touchmove', y);
    touch('touchend', 230);
  };
  const wheelsOut = () => {
    stands(590);
    // The notch is heard once it has scrolled what was left.
    page.scrollTop = 600;
    wheel();
    stands(600);
    for (let notch = 0; notch < 4; notch += 1) wheel();
  };
  /** A gesture the frame had room for has ended, and `input` comes of the frame element itself. */
  const after = (gesture, input) => () => {
    gesture();
    assert.equal(h.follow.followingRef.current, false, 'the gesture was the frame’s');
    state.now += 3_000;
    input();
  };
  const onFrame = {
    End: () => h.follow.handleKeyDown({ key: 'End', target: frame }),
    'a wheel': () => h.wheel(40, frame),
    'a finger': () =>
      h.drag(
        [
          [9, 300],
          [9, 240],
        ],
        { target: frame }
      ),
  };
  try {
    await h.expect(false, {
      'a wheel that ran the frame to its bottom': wheelsOut,
      'a finger that did': () => drag(590),
    });
    await h.expect(true, {
      'a wheel with the frame at its bottom': () => {
        stands(600);
        wheel();
      },
      'a finger with the frame at its bottom': () => drag(600),
    });
    for (const [label, input] of Object.entries(onFrame))
      await h.expect(true, {
        [`${label}, once such a wheel ended`]: after(wheelsOut, input),
        [`${label}, once such a finger lifted`]: after(() => drag(590), input),
      });
  } finally {
    stop();
    await h.dispose();
  }
});

test('over room, End and Page Down on a link or a button among the rows ask for the end; a control that answers the key, and one that was answered, keep it', async () => {
  const h = await readerOverRoom('focused-controls');
  const { viewport } = h;
  const put = (html) => {
    const box = document.createElement('div');
    box.innerHTML = html;
    viewport.append(box);
    return box.querySelector('[data-focus]');
  };
  const press = (key, html, extra) => () => h.follow.handleKeyDown({ key, target: put(html), ...extra });
  const link = '<a href="#x" data-focus>a file</a>';
  const button = '<button data-focus>Copy</button>';
  try {
    await h.expect(true, {
      'End on a link': press('End', link),
      'Page Down on a link': press('PageDown', link),
      'End on a button': press('End', button),
      'Page Down on a button': press('PageDown', button),
      'Page Down on a tab, which only End moves along': press(
        'PageDown',
        '<div role="tablist"><button role="tab" data-focus>One</button></div>'
      ),
    });
    await h.expect(false, {
      'Space on a button': press(' ', button),
      'an arrow on a button': press('ArrowDown', button),
      'End in a field': press('End', '<input data-focus>'),
      'Page Down in a field': press('PageDown', '<textarea data-focus></textarea>'),
      'End on a tab': press('End', '<div role="tablist"><button role="tab" data-focus>One</button></div>'),
      'End in a menu': press('End', '<div role="menu"><button role="menuitem" data-focus>Open</button></div>'),
      'Page Down in a list': press(
        'PageDown',
        '<div role="listbox"><div role="option" tabindex="0" data-focus></div></div>'
      ),
      'End on a player': press('End', '<video controls data-focus></video>'),
      'End that a control answered': press('End', button, { defaultPrevented: true }),
      'End in a menu drawn outside the rows': () => {
        const menu = put(button);
        document.body.append(menu);
        h.follow.handleKeyDown({ key: 'End', target: menu });
        menu.remove();
      },
    });
  } finally {
    await h.dispose();
  }
});

test('a place opened from over room is the reader’s own choice: put at the end, however long its record took to come, the view there follows', async () => {
  const { openReaderPlace, voidReaderPlace } = await import('./transcript-list-reader-place.ts');
  const h = await readerOverRoom('navigates');
  const { state } = h;
  try {
    for (const frames of [0, 3]) {
      await h.over();
      await h.act(async () => {
        h.follow.pause();
        openReaderPlace('asks-pane', 'navigates', { position: 'p1', top: 'center' });
      });
      for (let frame = 0; frame < frames; frame += 1) await h.frame();
      assert.equal(h.follow.followingRef.current, false, 'on its way');
      // The list puts the reader there, over the rows alone.
      await h.act(async () => {
        voidReaderPlace('asks-pane', 'navigates');
        state.room = false;
        state.content = 2400;
        h.follow.markProgrammaticScroll(2000);
      });
      await h.scroll(2000);
      await h.frame();
      assert.deepEqual(h.shown(), FOLLOWED, `${frames} frames later`);
    }
  } finally {
    await h.dispose();
  }
});

test('a pressed scrollbar at the end holds follow unwritten until released, and restores on release if not dragged away', async () => {
  const harness = await tailHarness('bar-hold-at-end');
  const { state } = harness;
  try {
    assert.equal(state.hook.following, true, 'starts following at the end');
    await harness.pressBar();
    assert.equal(state.hook.following, false, 'holding the scrollbar thumb pauses end-pinning');
    assert.equal(state.hook.followingRef.current, true, 'follow stays armed until the reader drags up');
    assert.equal(state.hook.hasScrollGesture(), true, 'a held scrollbar owns scroll gesture immediately');
    // Streaming grows the extent while the thumb stays held past the gesture window: no end-pin restore fires.
    const beforeRelease = state.restores;
    state.now += 1_000;
    assert.equal(state.hook.hasScrollGesture(), true, 'a held scrollbar keeps scroll gesture ownership past 250ms');
    state.content = 2900;
    await harness.frame();
    assert.equal(state.hook.following, false, 'still held unwritten while streaming grows content');
    // Another hold ending while the thumb is still pressed writes no end either.
    await harness.act(async () => state.hook.handleSelectionHold(true));
    await harness.act(async () => state.hook.handleSelectionHold(false));
    assert.equal(state.hook.following, false, 'the pressed thumb still holds the end');
    assert.equal(state.restores, beforeRelease, 'no end-pin write while thumb is held');
    // Releasing without dragging up takes the end back.
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.following, true, 'releasing the thumb at the end resumes following');
    assert.equal(state.restores, beforeRelease + 1, 'and pins to the new streamed end');
    // Dragging up while held releases follow and stays unpinned on release.
    await harness.pressBar();
    assert.equal(state.hook.following, false);
    await harness.scroll(1600);
    assert.equal(state.hook.followingRef.current, false, 'dragging up releases follow');
    const afterDrag = state.restores;
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.following, false, 'releasing above the end stays unpinned');
    assert.equal(state.restores, afterDrag, 'no end-pin write on release above the end');
  } finally {
    await harness.dispose();
  }
});
