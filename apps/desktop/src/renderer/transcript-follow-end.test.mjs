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

test('the jump control shows exactly when the end is not kept: 0, 1, 100 and 300px from it, with follow on, off and held', async () => {
  const h = await endHarness('jump-control');
  try {
    const seen = {};
    for (const distance of [0, 1, 100, 300]) {
      await h.resize(2400 + distance);
      await h.act(async () => h.follow.arm());
      await h.frame();
      seen[`on ${distance}`] = h.shown();
      await h.act(async () => h.follow.handleSelectionHold(true));
      await h.frame();
      seen[`held ${distance}`] = h.shown();
      await h.act(async () => h.follow.handleSelectionHold(false));
      await h.act(async () => h.follow.pause());
      await h.frame();
      seen[`off ${distance}`] = h.shown();
    }
    const kept = { following: true, jump: false };
    // A held selection keeps the end unwritten: follow says so as the jump control does, never one without the other.
    const held = { following: false, jump: false };
    assert.deepEqual(seen, {
      'on 0': kept,
      'held 0': held,
      // Standing at the end is following: let go there, the view takes follow back.
      'off 0': kept,
      'on 1': kept,
      'held 1': held,
      'off 1': kept,
      'on 100': kept,
      'held 100': { following: false, jump: true },
      'off 100': { following: false, jump: true },
      'on 300': kept,
      'held 300': { following: false, jump: true },
      'off 300': { following: false, jump: true },
    });
  } finally {
    await h.dispose();
  }
});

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

test('a search hit opened from the end: follow waits while the place is opened, then the view at the end follows and one in the band shows the jump control', async () => {
  const { openReaderPlace, voidReaderPlace } = await import('./transcript-list-reader-place.ts');
  const h = await endHarness('hit-session', { pane: 'hit-pane' });
  const { state } = h;
  try {
    // useTranscriptJump: the pane leaves the tail and the list is handed the hit's place.
    await h.act(async () => {
      h.follow.pause();
      openReaderPlace('hit-pane', 'hit-session', { position: 'p1', top: 'center' });
    });
    for (let frame = 0; frame < 3; frame += 1) await h.frame();
    assert.deepEqual(
      h.shown(),
      { following: false, jump: false },
      'the place being opened is the reader’s, still in flight'
    );
    // The hit's row lies at the end: the list puts the reader there (the place is taken).
    await h.act(async () => voidReaderPlace('hit-pane', 'hit-session'));
    await h.scroll(2000);
    assert.deepEqual(h.shown(), { following: true, jump: false }, 'a hit at the end follows');
    // A hit centred 100px above the end.
    await h.act(async () => {
      h.follow.pause();
      openReaderPlace('hit-pane', 'hit-session', { position: 'p2', top: 'center' });
    });
    h.follow.markProgrammaticScroll(1900);
    await h.scroll(1900);
    await h.act(async () => voidReaderPlace('hit-pane', 'hit-session'));
    state.now += 1_000;
    await h.scroll(1900);
    assert.deepEqual(h.shown(), { following: false, jump: true }, 'a hit in the band shows the jump control');
  } finally {
    await h.dispose();
  }
});

test('entering another session starts with no selection hold: its end is anchored from the entry', async () => {
  const h = await endHarness('held-before');
  const { state } = h;
  try {
    await h.act(async () => h.follow.handleSelectionHold(true));
    assert.equal(state.anchors.at(-1), false, 'the selection holds the end');
    // The pane enters another session; its arm runs before the old list lets go of its selection.
    await h.enter('entered');
    await h.act(async () => h.follow.arm());
    assert.equal(state.anchors.at(-1), true, 'the entered session is anchored at its end');
    // The old list's late report of its selection ending changes nothing.
    await h.act(async () => h.follow.handleSelectionHold(false));
    assert.equal(state.anchors.at(-1), true);
    assert.deepEqual(h.shown(), { following: true, jump: false });
  } finally {
    await h.dispose();
  }
});

test('a pressed scrollbar stays held past 15s and ends when its lost release is observed: corrections land, and a view at the end follows', async () => {
  const harness = await tailHarness('lost-thumb');
  const { state } = harness;
  try {
    await harness.pressBar();
    // Let go at the end under the held thumb: the press is the reader's, in flight.
    await harness.act(async () => state.hook.pause());
    state.now += 16_000;
    await harness.frame();
    assert.equal(state.hook.holdsScrollCorrections(), true, 'a thumb held past 15s is still held');
    assert.equal(state.hook.followingRef.current, false, 'the view at the end waits for the thumb');
    // The release happened outside the window; the returning pointer arrives without the primary button.
    await harness.act(async () => window.dispatchEvent(new window.MouseEvent('pointermove', { buttons: 0 })));
    state.now += 1_000;
    await harness.frame();
    assert.equal(state.hook.holdsScrollCorrections(), false, 'the press ends when the unpressed pointer returns');
    assert.equal(state.hook.followingRef.current, true, 'and the view at the end follows again');
  } finally {
    await harness.dispose();
  }
});

test('a thumb dragged down to the bottom takes follow back when let go, not while held and not 150px above', async () => {
  const harness = await tailHarness('thumb-into-band');
  const { state } = harness;
  try {
    await harness.pauseAt(1400);
    state.now += 1_000;
    await harness.pressBar();
    state.now += 50;
    await harness.scroll(1850);
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.followingRef.current, false, 'let go 150px above the end: stays unpinned');
    state.now += 100;
    await harness.pressBar();
    state.now += 50;
    await harness.scroll(1998);
    assert.equal(state.hook.followingRef.current, false, 'held at the bottom: not yet');
    const before = state.restores;
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.followingRef.current, true, 'let go at the bottom: follow is taken back');
    assert.equal(state.restores, before + 1, 'and the end is asked for');
  } finally {
    await harness.dispose();
  }
});

test('a selection autoscroll released over the composer ends its press there: scrolling back to the bottom follows again', async () => {
  const harness = await tailHarness('selection-release-outside');
  const { state, row } = harness;
  const composer = document.createElement('div');
  document.body.appendChild(composer);
  try {
    await harness.pauseAt(1400);
    state.now += 1_000;
    await harness.pointerDown(row);
    await harness.act(async () => state.hook.handleSelectionAutoScroll(8));
    state.now += 50;
    await harness.act(async () => composer.dispatchEvent(new window.Event('pointerup', { bubbles: true })));
    state.now += 1_000;
    await harness.scroll(1850);
    assert.equal(state.hook.followingRef.current, false, '150px above bottom does not snap follow back');
    await harness.scroll(2000);
    assert.equal(
      state.hook.followingRef.current,
      true,
      'the press ended at its release: reaching bottom takes follow back'
    );
  } finally {
    composer.remove();
    await harness.dispose();
  }
});

test('returning to bottom during streaming clears stale upward wheel input so a layout clamp stays pinned', async () => {
  const harness = await tailHarness('streaming-bottom-return');
  const { state } = harness;
  try {
    harness.wheel({ deltaY: -120 });
    await harness.scroll(1400);
    assert.equal(state.hook.followingRef.current, false, 'scrolled up');
    // Immediately return to bottom within the wheelUpRecent window via resume/jump.
    state.now += 50;
    await harness.act(async () => state.hook.resume());
    assert.equal(state.hook.followingRef.current, true, 're-pinned at bottom');
    // Streaming layout clamp moves scrollTop up by 3px right after re-pinning without any new upward input.
    state.now += 20;
    await harness.scroll(1997);
    assert.equal(
      state.hook.followingRef.current,
      true,
      'stale upward input was cleared, so clamp restores instead of unpinning'
    );
  } finally {
    await harness.dispose();
  }
});

test('holding thumb at the bottom while streaming appends height before pointer release still pins cleanly', async () => {
  const harness = await tailHarness('thumb-held-during-stream');
  const { state } = harness;
  try {
    await harness.pauseAt(1400);
    state.now += 1_000;
    await harness.pressBar();
    state.now += 50;
    // Reader drags thumb all the way to the current bottom (2000).
    await harness.scroll(2000);
    assert.equal(state.hook.followingRef.current, false, 'held at bottom: waits for pointer release');
    // Before rAF or pointerup, a streamed row appends 120px to the transcript.
    state.content += 120;
    const before = state.restores;
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.followingRef.current, true, 'releasing preserves recorded bottom arrival and pins');
    assert.equal(state.restores, before + 1, 'pin restores to the newly grown bottom');
  } finally {
    await harness.dispose();
  }
});

test('reversing a held drag after streaming growth does not snap back to bottom on release', async () => {
  const harness = await tailHarness('thumb-reverse-after-growth');
  const { state } = harness;
  try {
    await harness.pauseAt(1400);
    await harness.frame();
    state.now += 1_000;
    await harness.pressBar();
    state.now += 50;
    // Thumb reaches the bottom (2000).
    await harness.scroll(2000);
    // Streaming appends 120px (new bottom 2120) before the first rAF runs.
    state.content += 120;
    await harness.frame();
    // Reader drags further down to 2080, then deliberately reverses up to 2050.
    state.now += 50;
    await harness.scroll(2080);
    state.now += 50;
    await harness.scroll(2050);
    const before = state.restores;
    // Reader releases the thumb and waits past the gesture window so idle settle runs.
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    state.now += 1_000;
    await harness.frame();
    await harness.frame();
    assert.equal(state.hook.followingRef.current, false, 'deliberate reversal from 2080 to 2050 does not rearm follow');
    assert.equal(state.restores, before, 'idle callback does not snap back to 2120');
    assert.equal(state.hook.showJump, true, 'jump control stays visible at 2050');
  } finally {
    await harness.dispose();
  }
});

test('a touch drag and a run of wheel notches each resolve their scroller once, where they begin', async () => {
  const harness = await tailHarness('gesture-scroller');
  const { state, viewport } = harness;
  const realStyle = window.getComputedStyle;
  let styleReads = 0;
  window.getComputedStyle = (...args) => {
    styleReads += 1;
    return realStyle.apply(window, args);
  };
  try {
    let blockTop = 400;
    let blockReads = 0;
    const block = document.createElement('div');
    block.style.overflowY = 'auto';
    Object.defineProperty(block, 'scrollHeight', { value: 900 });
    Object.defineProperty(block, 'clientHeight', { value: 300 });
    Object.defineProperty(block, 'scrollTop', {
      get: () => {
        blockReads += 1;
        return blockTop;
      },
    });
    const line = document.createElement('span');
    block.appendChild(line);
    viewport.appendChild(block);
    const touch = (clientY) => ({
      target: line,
      currentTarget: viewport,
      touches: [{ clientY }],
      changedTouches: [{ identifier: 0, clientY }],
    });
    await harness.act(async () => state.hook.handleTouchStart(touch(100)));
    const atStart = styleReads;
    assert.ok(atStart > 0, 'the touch start resolves its scroller');
    blockReads = 0;
    for (const y of [110, 120, 130, 140]) await harness.act(async () => state.hook.handleTouchMove(touch(y)));
    assert.equal(styleReads, atStart, 'no move of the drag reads style again');
    assert.equal(blockReads, 4, 'each move reads only the block’s offset');
    assert.equal(state.hook.hasTouchScroll(), false, 'the block takes the drag');
    blockTop = 0;
    await harness.act(async () => state.hook.handleTouchMove(touch(150)));
    assert.equal(state.hook.hasTouchScroll(), true, 'at its top the drag reaches the transcript');
    await harness.act(async () => state.hook.handleTouchEnd(lift()));
    await harness.rearm();
    blockTop = 400;
    const beforeWheel = styleReads;
    harness.wheel({ deltaY: -120, target: line });
    const firstNotch = styleReads;
    assert.ok(firstNotch > beforeWheel, 'the first notch resolves its scroller');
    for (let notch = 0; notch < 3; notch += 1) {
      state.now += 16;
      harness.wheel({ deltaY: -120, target: line });
    }
    assert.equal(styleReads, firstNotch, 'the later notches of the run read no style');
    assert.equal(state.hook.followingRef.current, true, 'the block takes the run');
    // A run that begins over no scroller reads nothing on its later notches.
    state.now += 1_000;
    harness.wheel({ deltaY: 120, target: harness.row });
    const overText = styleReads;
    for (let notch = 0; notch < 3; notch += 1) {
      state.now += 16;
      harness.wheel({ deltaY: 120, target: harness.row });
    }
    assert.equal(styleReads, overText, 'its later notches read no style');
  } finally {
    window.getComputedStyle = realStyle;
    await harness.dispose();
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

test('a scrollbar thumb held at the end past 15s stays held unwritten and restores follow on release', async () => {
  const harness = await tailHarness('bar-hold-long');
  const { state, viewport } = harness;
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => state.content });
  try {
    await harness.pressBar();
    const beforeRelease = state.restores;
    // Hold for 16s (and longer) while streaming grows the transcript: no cap expires the hold and no write fires.
    state.now += 16_000;
    state.content = 3200;
    await harness.frame();
    assert.equal(state.hook.following, false, 'still held unwritten past 15s');
    assert.equal(state.hook.holdsScrollCorrections(), true, 'still holds scroll corrections past 15s');
    assert.equal(state.hook.hasScrollGesture(), true, 'still owns scroll gesture past 15s');
    // Even if another hold source collapses while the thumb is still pressed past 15s, end writes stay suppressed.
    await harness.act(async () => state.hook.handleSelectionHold(true));
    await harness.act(async () => state.hook.handleSelectionHold(false));
    state.now += 45_000;
    state.content = 3600;
    await harness.frame();
    assert.equal(state.hook.following, false, 'still held unwritten after a minute');
    assert.equal(state.restores, beforeRelease, 'no end-pin write during hold however long it lasts');
    // Releasing the thumb restores follow and writes the new end.
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.following, true, 'releasing after >15s restores following');
    assert.equal(state.hook.followingRef.current, true, 'follow stays armed');
    assert.equal(state.restores, beforeRelease + 1, 'the new streamed end is written on release');
    // Holding past 15s and then dragging up still unpins cleanly instead of snapping back.
    await harness.scroll(3200);
    await harness.pressBar();
    state.now += 16_000;
    state.content = 4000;
    const beforeUp = state.restores;
    await harness.scroll(2800);
    assert.equal(state.hook.followingRef.current, false, 'dragging up after >15s hold still releases follow');
    await harness.act(async () => window.dispatchEvent(new window.Event('pointerup')));
    assert.equal(state.hook.following, false, 'stays unpinned on release');
    assert.equal(state.restores, beforeUp, 'no snap-back write');
  } finally {
    await harness.dispose();
  }
});

test('a quick scrollbar drag away released before its scroll event turns follow off without snapping back', async () => {
  const harness = await tailHarness('bar-quick-drag-pending-scroll');
  const { state, viewport } = harness;
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => state.content });
  try {
    for (const release of [
      () => window.dispatchEvent(new window.Event('pointerup')),
      () => state.hook.handlePointerUp(),
      () => window.dispatchEvent(new window.Event('blur')),
    ]) {
      await harness.rearm();
      await harness.scroll(2000);
      assert.equal(state.hook.following, true);
      await harness.pressBar();
      const before = state.restores;
      // Native scrollTop moved up, but the async scroll event has not been delivered yet.
      state.native = 1600;
      await harness.act(async () => release());
      assert.equal(state.hook.followingRef.current, false, 'pending upward displacement turns follow off on release');
      assert.equal(state.hook.following, false, 'rendered following stays off');
      assert.equal(state.restores, before, 'nothing snaps back to the end on release');
      // The delayed scroll event arrives after release: still unpinned, no snap-back.
      await harness.scroll(1600);
      assert.equal(state.hook.followingRef.current, false, 'delayed scroll event keeps follow off');
      assert.equal(state.restores, before, 'no snap-back after delayed scroll event');
    }
  } finally {
    await harness.dispose();
  }
});
