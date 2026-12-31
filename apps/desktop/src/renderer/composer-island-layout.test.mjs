import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act, useRef } from 'react';
import { installTestDom } from './test-support/test-dom.mjs';

const resizeObservers = new Set();
const frames = new Map();
let nextFrameId = 0;

const { dom, restore } = installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['Node', 'Element', 'HTMLElement', 'Event', 'MutationObserver', 'getComputedStyle', 'navigator'],
  globals: {
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.targets = new Set();
      }
      observe(target) {
        this.targets.add(target);
        resizeObservers.add(this);
      }
      unobserve(target) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
        resizeObservers.delete(this);
      }
    },
  },
});
after(restore);

dom.window.requestAnimationFrame = (callback) => {
  const id = ++nextFrameId;
  frames.set(id, callback);
  return id;
};
dom.window.cancelAnimationFrame = (id) => {
  frames.delete(id);
};
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const { createRoot } = await import('react-dom/client');
const { ISLAND_COLLAPSE_GRACE_MS, rememberedSlotHeight, useIslandSlotPresence } = await import(
  './composer-island-layout.ts'
);

function flushFrames() {
  const due = [...frames.values()];
  frames.clear();
  for (const callback of due) callback(0);
}

function fireResize(entries) {
  for (const observer of [...resizeObservers]) {
    const matching = entries.filter((entry) => observer.targets.has(entry.target));
    if (matching.length > 0) observer.callback(matching, observer);
  }
}

function mountSlotFixture(t, { initialWidth = 600, initialHeight = 46 } = {}) {
  let width = initialWidth;
  let stageHeight = initialHeight;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    frames.clear();
  });

  function Harness() {
    const slotRef = useRef(null);
    const islandRef = useRef(null);
    const sessionIdRef = useRef('');
    const carriedHeightRef = useRef(0);
    useIslandSlotPresence(slotRef, islandRef, sessionIdRef, carriedHeightRef);
    return React.createElement(
      'div',
      { className: 'composer-region' },
      React.createElement(
        'div',
        {
          className: 'composer-island-slot',
          ref: (node) => {
            slotRef.current = node;
            if (node) {
              Object.defineProperty(node, 'clientWidth', { configurable: true, get: () => width });
            }
          },
        },
        React.createElement(
          'div',
          {
            className: 'composer-island-stage',
            ref: (node) => {
              if (node) {
                Object.defineProperty(node, 'clientWidth', { configurable: true, get: () => width });
                Object.defineProperty(node, 'offsetHeight', { configurable: true, get: () => stageHeight });
              }
            },
          },
          React.createElement(
            'div',
            { className: 'composer-island', 'data-mode': 'pill', ref: islandRef },
            React.createElement(
              'div',
              { className: 'composer-island-pill' },
              React.createElement('button', { type: 'button', className: 'composer-island-seg' }, 'Files')
            )
          )
        )
      )
    );
  }

  return {
    async mount() {
      await act(async () => root.render(React.createElement(Harness)));
      const slot = host.querySelector('.composer-island-slot');
      const island = host.querySelector('.composer-island');
      // Seed initial ResizeObserver measurements as a real browser delivers them on observe.
      fireResize([
        { target: slot, contentRect: { width, height: stageHeight } },
        { target: island, contentRect: { width: 200, height: stageHeight } },
      ]);
      // Arm post-first-frame transitions.
      await act(async () => flushFrames());
    },
    slot: () => host.querySelector('.composer-island-slot'),
    island: () => host.querySelector('.composer-island'),
    setGeometry(next) {
      if (next.width !== undefined) width = next.width;
      if (next.height !== undefined) stageHeight = next.height;
    },
  };
}

test('island slot snaps height immediately on width-induced wrap without 200ms data-motion easing', async (t) => {
  const view = mountSlotFixture(t, { initialWidth: 600, initialHeight: 46 });
  await view.mount();
  const slot = view.slot();
  const island = view.island();
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '46px');
  assert.equal(slot.hasAttribute('data-motion'), false);

  // Narrowing the dock wraps the island to 72px (ResizeObserver path).
  view.setGeometry({ width: 360, height: 72 });
  await act(async () => {
    fireResize([
      { target: slot, contentRect: { width: 360, height: 46 } },
      { target: island, contentRect: { width: 320, height: 72 } },
    ]);
  });
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '72px');
  assert.equal(slot.hasAttribute('data-motion'), false, 'width-induced wrap snaps without 200ms easing');

  // Same-frame fit mutation after a width change (e.g. useIslandFit setting data-fit) also snaps.
  view.setGeometry({ width: 300, height: 96 });
  await act(async () => {
    fireResize([{ target: slot, contentRect: { width: 300, height: 72 } }]);
    island.setAttribute('data-fit', 'compact');
  });
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '96px');
  assert.equal(slot.hasAttribute('data-motion'), false, 'fit mutation after width change snaps without easing');
});

test('island slot snaps height immediately on content height changes at steady width without motion easing', async (t) => {
  const view = mountSlotFixture(t, { initialWidth: 600, initialHeight: 46 });
  await view.mount();
  const slot = view.slot();
  const island = view.island();

  // Width changes without wrapping, then settles after a frame.
  view.setGeometry({ width: 520, height: 46 });
  await act(async () => {
    fireResize([{ target: slot, contentRect: { width: 520, height: 46 } }]);
    flushFrames();
  });
  assert.equal(slot.hasAttribute('data-motion'), false);

  // Content changes height at the new steady width (520px): snaps immediately with no data-motion.
  view.setGeometry({ height: 212 });
  await act(async () => {
    const approval = document.createElement('div');
    approval.className = 'composer-island-approval';
    island.setAttribute('data-mode', 'approval');
    island.append(approval);
  });
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '212px');
  assert.equal(slot.hasAttribute('data-motion'), false, 'content change at steady width snaps without easing');
});

test('while the dock or the slot eases, each frame leaves the island unmeasured; its size is read once at the end', async (t) => {
  const view = mountSlotFixture(t);
  await view.mount();
  const slot = view.slot();
  const island = view.island();
  const region = slot.closest('.composer-region');
  const animations = [];
  slot.animate = () => {
    const animation = { cancel() {}, pause() {}, onfinish: null };
    animations.push(animation);
    return animation;
  };
  let measured = 0;
  const setAttribute = slot.setAttribute.bind(slot);
  slot.setAttribute = (name, value) => {
    if (name === 'data-measuring') measured += 1;
    setAttribute(name, value);
  };
  const resized = (target, height) => ({ target, contentRect: { width: 600, height } });

  // A tray over the composer opens: only the dock grows.
  for (const height of [140, 150, 160]) await act(async () => fireResize([resized(region, height)]));
  assert.equal(measured, 0, 'a dock growing around the island');

  // A second line of segments: the slot eases to it, and the island is laid out in the height it has so far.
  view.setGeometry({ height: 72 });
  await act(async () => {
    island.querySelector('.composer-island-pill').append(document.createElement('button'));
  });
  assert.equal(animations.length, 1);
  measured = 0;
  for (const height of [50, 60, 70])
    await act(async () => fireResize([resized(slot, height), resized(island, height), resized(region, 114 + height)]));
  assert.equal(measured, 0, 'the easing of the slot itself');

  // The pill wrapped again on the way: the slot lands on what the island ended at.
  view.setGeometry({ height: 96 });
  await act(async () => animations[0].onfinish());
  assert.equal(measured, 1);
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '96px');
});

test('continuous A -> B drag and post-drag content changes all snap without motion easing', async (t) => {
  const view = mountSlotFixture(t, { initialWidth: 600, initialHeight: 46 });
  await view.mount();
  const slot = view.slot();
  const island = view.island();

  view.setGeometry({ width: 500, height: 46 });
  await act(async () => {
    fireResize([{ target: slot, contentRect: { width: 500, height: 46 } }]);
  });

  view.setGeometry({ width: 360, height: 72 });
  await act(async () => {
    flushFrames();
    island.setAttribute('data-fit', 'compact');
  });
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '72px');
  assert.equal(slot.hasAttribute('data-motion'), false, 'B wrap snaps without transition');

  view.setGeometry({ width: 320, height: 72 });
  await act(async () => {
    fireResize([{ target: slot, contentRect: { width: 320, height: 72 } }]);
  });
  view.setGeometry({ width: 280, height: 96 });
  await act(async () => {
    fireResize([{ target: slot, contentRect: { width: 280, height: 72 } }]);
    island.setAttribute('data-fit', 'tight');
  });
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '96px');
  assert.equal(slot.hasAttribute('data-motion'), false, 'rescheduled drag width C snaps on wrap');

  await act(async () => flushFrames());
  view.setGeometry({ height: 212 });
  await act(async () => {
    const approval = document.createElement('div');
    approval.className = 'composer-island-approval';
    island.setAttribute('data-mode', 'approval');
    island.append(approval);
  });
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '212px');
  assert.equal(slot.hasAttribute('data-motion'), false, 'content change after settling snaps without easing');
});

test('unrelated composer resize (data-card toggle) before ResizeObserver does not bounce the island slot to 0px', async (t) => {
  const animations = [];
  let regionHeight = 130; // 46px slot + 84px composer/model-line
  let slotHeight = 46;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    frames.clear();
  });

  function Harness() {
    const slotRef = useRef(null);
    const islandRef = useRef(null);
    const sessionIdRef = useRef('sub-1');
    const carriedHeightRef = useRef(0);
    useIslandSlotPresence(slotRef, islandRef, sessionIdRef, carriedHeightRef);
    return React.createElement(
      'div',
      {
        className: 'composer-region',
        ref: (node) => {
          if (node)
            node.getBoundingClientRect = () => ({
              height: regionHeight,
              width: 500,
              top: 0,
              left: 0,
              right: 500,
              bottom: regionHeight,
            });
        },
      },
      React.createElement(
        'div',
        {
          className: 'composer-island-slot',
          ref: (node) => {
            slotRef.current = node;
            if (node) {
              node.getBoundingClientRect = () => ({
                height: slotHeight,
                width: 500,
                top: 0,
                left: 0,
                right: 500,
                bottom: slotHeight,
              });
              node.animate = (keyframes) => {
                animations.push(keyframes);
                return { cancel() {}, pause() {}, onfinish: null };
              };
            }
          },
        },
        React.createElement(
          'div',
          {
            className: 'composer-island-stage',
            ref: (node) => {
              if (node) Object.defineProperty(node, 'offsetHeight', { configurable: true, get: () => 46 });
            },
          },
          React.createElement(
            'div',
            { className: 'composer-island', 'data-mode': 'pill', ref: islandRef },
            React.createElement(
              'div',
              { className: 'composer-island-pill' },
              React.createElement('button', { type: 'button', className: 'composer-island-seg' }, 'Todo 1/2')
            )
          )
        )
      )
    );
  }

  await act(async () => root.render(React.createElement(Harness)));
  await act(async () => flushFrames());
  const slot = host.querySelector('.composer-island-slot');
  const island = host.querySelector('.composer-island');
  assert.equal(slot.style.getPropertyValue('--island-slot-height'), '46px');
  assert.equal(animations.length, 0);

  // Composer flips data-card on (+46px, so region grows 130 -> 176) before ResizeObserver fires,
  // and a pill mutation lands in the same microtask turn.
  regionHeight = 176;
  await act(async () => {
    island.querySelector('.composer-island-seg').textContent = 'Todo 2/2';
  });
  assert.equal(slot.hasAttribute('data-motion'), false, 'unrelated composer growth must not animate the slot');
  assert.equal(animations.length, 0, 'slot must not bounce 46 -> 0 -> 46 on non-approval sibling resize');

  // An unsettled approval prompt hiding the composer (-130px) compensates by starting from painted + 130 = 176px.
  regionHeight = 46; // composer (130px) hidden via CSS display:none; only 46px slot remains before animation
  slotHeight = 46;
  const stage = host.querySelector('.composer-island-stage');
  Object.defineProperty(stage, 'offsetHeight', { configurable: true, get: () => 212 });
  await act(async () => {
    const wrap = document.createElement('div');
    wrap.className = 'composer-island-approval';
    const prompt = document.createElement('div');
    prompt.className = 'approval-prompt';
    wrap.append(prompt);
    island.setAttribute('data-mode', 'approval');
    island.append(wrap);
  });
  assert.equal(animations.length, 1, 'approval taking composer place animates smoothly');
  assert.deepEqual(
    animations[0],
    [{ '--island-slot-height': '176px' }, { '--island-slot-height': '212px' }],
    'approval entrance starts from painted slot + hidden composer height so total dock height holds'
  );
});

test('useIslandSlotPresence synchronously collapses the slot when routeSessionId clears before parent layout effects measure', async (t) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const observations = [];
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  function IslandChild({ routeSessionId, hasPill, slotRef }) {
    const islandRef = useRef(null);
    const sessionIdRef = useRef(routeSessionId);
    sessionIdRef.current = routeSessionId;
    const carriedHeightRef = useRef(0);
    useIslandSlotPresence(slotRef, islandRef, sessionIdRef, carriedHeightRef, routeSessionId);
    return React.createElement(
      'div',
      {
        className: 'composer-island-slot',
        ref: (node) => {
          slotRef.current = node;
          if (node) {
            node.getBoundingClientRect = () => ({
              height: hasPill ? 46 : 0,
              width: 500,
              top: 0,
              left: 0,
              right: 500,
              bottom: hasPill ? 46 : 0,
            });
          }
        },
      },
      React.createElement(
        'div',
        {
          className: 'composer-island-stage',
          ref: (node) => {
            if (node)
              Object.defineProperty(node, 'offsetHeight', { configurable: true, get: () => (hasPill ? 46 : 0) });
          },
        },
        React.createElement(
          'div',
          { className: 'composer-island', 'data-mode': hasPill ? 'pill' : 'empty', ref: islandRef },
          hasPill
            ? React.createElement(
                'div',
                { className: 'composer-island-pill' },
                React.createElement('button', { type: 'button', className: 'composer-island-seg' }, 'Git')
              )
            : null
        )
      )
    );
  }

  function Parent({ routeSessionId, hasPill }) {
    const slotRef = useRef(null);
    React.useLayoutEffect(() => {
      const slot = slotRef.current;
      observations.push({
        routeSessionId,
        presence: slot?.getAttribute('data-presence'),
        height: slot?.style.getPropertyValue('--island-slot-height'),
      });
    }, [routeSessionId]);
    return React.createElement(IslandChild, { routeSessionId, hasPill, slotRef });
  }

  await act(async () => root.render(React.createElement(Parent, { routeSessionId: 's1', hasPill: true })));
  assert.deepEqual(observations.at(-1), { routeSessionId: 's1', presence: 'open', height: '46px' });

  await act(async () => root.render(React.createElement(Parent, { routeSessionId: '', hasPill: false })));
  assert.deepEqual(
    observations.at(-1),
    { routeSessionId: '', presence: 'closed', height: '0px' },
    'parent layout effect must observe the collapsed slot in the same commit that hides the island'
  );
});

test('a pill built without its Git group fits through tiers that never name the Git steps', async (t) => {
  const { islandFitSteps, useIslandFit } = await import('./composer-island-layout.ts');
  const gitSteps = ['git-word', 'files-word', 'files-lines', 'branch-cap', 'branch-glyph'];
  assert.deepEqual(
    [...islandFitSteps(false)],
    ['shell-word', 'agents-word', 'resume-time', 'goal-time', 'resume-glyph', 'tight']
  );
  assert.deepEqual(
    islandFitSteps(true).filter((step) => !islandFitSteps(false).includes(step)),
    gitSteps
  );
  for (const gitSegments of [false, true]) {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    t.after(() => host.remove());
    function Island() {
      const island = useRef(null);
      const pill = useRef(null);
      useIslandFit(island, pill, true, gitSegments);
      const stage = (element) => {
        if (element) Object.defineProperty(element, 'clientWidth', { configurable: true, get: () => 120 });
      };
      // A pill wider than its room in every form: the fit takes every step it has.
      const wide = (element) => {
        pill.current = element;
        if (element) element.getBoundingClientRect = () => ({ width: 1000, height: 32 });
      };
      return React.createElement(
        'div',
        { className: 'composer-island-stage', ref: stage },
        React.createElement(
          'div',
          { ref: island, className: 'composer-island', 'data-mode': 'pill' },
          React.createElement('div', { ref: wide, className: 'composer-island-pill' })
        )
      );
    }
    await act(async () => root.render(React.createElement(Island)));
    const fit = host.querySelector('.composer-island').getAttribute('data-fit');
    assert.equal(fit, islandFitSteps(gitSegments).join(' '));
    assert.equal(
      gitSteps.some((step) => fit.split(' ').includes(step)),
      gitSegments,
      gitSegments ? 'with its Git group the fit names its steps' : 'without it the fit names none of them'
    );
    await act(async () => root.unmount());
  }
});

test('useIslandSlotPresence snaps closed on a new closeSnapKey, cancels grace/motion, and preserves ordinary closes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const animations = [];
  let stageHeight = 46;
  let slotHeight = 46;
  const regionHeight = 140;
  let snaps = 0;
  const observations = [];
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    frames.clear();
  });

  function IslandChild({ sessionId, hasPill, pending = false, closeSnapKey, slotRef }) {
    const islandRef = useRef(null);
    const sessionIdRef = useRef(sessionId);
    sessionIdRef.current = sessionId;
    const carriedHeightRef = useRef(0);
    useIslandSlotPresence(slotRef, islandRef, sessionIdRef, carriedHeightRef, sessionId, closeSnapKey, () => {
      snaps += 1;
    });
    return React.createElement(
      'div',
      {
        className: 'composer-region',
        ref: (node) => {
          if (node) {
            node.getBoundingClientRect = () => ({
              height: regionHeight,
              width: 500,
              top: 0,
              left: 0,
              right: 500,
              bottom: regionHeight,
            });
          }
        },
      },
      React.createElement(
        'div',
        {
          className: 'composer-island-slot',
          ref: (node) => {
            slotRef.current = node;
            if (node) {
              node.getBoundingClientRect = () => ({
                height: slotHeight,
                width: 500,
                top: 0,
                left: 0,
                right: 500,
                bottom: slotHeight,
              });
              node.animate = (keyframes) => {
                const anim = {
                  keyframes,
                  cancelled: false,
                  onfinish: null,
                  pause() {},
                  cancel() {
                    this.cancelled = true;
                  },
                };
                animations.push(anim);
                return anim;
              };
            }
          },
        },
        React.createElement(
          'div',
          {
            className: 'composer-island-stage',
            ref: (node) => {
              if (node) Object.defineProperty(node, 'offsetHeight', { configurable: true, get: () => stageHeight });
            },
          },
          React.createElement(
            'div',
            { className: 'composer-island', 'data-mode': 'pill', ref: islandRef },
            React.createElement(
              'div',
              { className: 'composer-island-pill' },
              hasPill
                ? React.createElement('button', { type: 'button', className: 'composer-island-seg' }, 'Goal')
                : null,
              pending ? React.createElement('span', { hidden: true, 'data-island-pending': 'files' }) : null
            )
          )
        )
      )
    );
  }

  function Parent({ sessionId, hasPill, pending, closeSnapKey }) {
    const slotRef = useRef(null);
    React.useLayoutEffect(() => {
      const slot = slotRef.current;
      observations.push({
        closeSnapKey,
        presence: slot?.getAttribute('data-presence'),
        height: slot?.style.getPropertyValue('--island-slot-height'),
        motion: slot?.hasAttribute('data-motion'),
        snaps,
      });
    });
    return React.createElement(IslandChild, { sessionId, hasPill, pending, closeSnapKey, slotRef });
  }

  const render = (props) => act(async () => root.render(React.createElement(Parent, props)));

  await render({ sessionId: 'snap-goal-1', hasPill: true, closeSnapKey: '' });
  await act(async () => flushFrames());
  assert.equal(observations.at(-1).presence, 'open');
  assert.equal(rememberedSlotHeight('snap-goal-1'), 46);

  // New closeSnapKey while content remains keeps the slot open.
  await render({ sessionId: 'snap-goal-1', hasPill: true, closeSnapKey: 'sub-keep' });
  assert.equal(observations.at(-1).presence, 'open');
  assert.equal(snaps, 0);

  // New closeSnapKey when the last segment leaves snaps closed synchronously before parent layout effects.
  stageHeight = 0;
  await render({ sessionId: 'snap-goal-1', hasPill: false, closeSnapKey: 'sub-1' });
  assert.deepEqual(observations.at(-1), {
    closeSnapKey: 'sub-1',
    presence: 'closed',
    height: '0px',
    motion: false,
    snaps: 1,
  });
  assert.equal(rememberedSlotHeight('snap-goal-1'), 0);

  // Ordinary close without changing closeSnapKey still enters grace and does not fire onCloseSnap.
  stageHeight = 46;
  await render({ sessionId: 'snap-goal-1', hasPill: true, closeSnapKey: '' });
  slotHeight = 46;
  stageHeight = 0;
  await render({ sessionId: 'snap-goal-1', hasPill: false, closeSnapKey: '' });
  assert.equal(observations.at(-1).presence, 'open', 'non-submit close waits for observer/grace');
  const slot = host.querySelector('.composer-island-slot');
  assert.equal(slot.getAttribute('data-presence'), 'grace');
  assert.equal(snaps, 1);

  // Let grace expire into an in-flight closing animation, then retry the same closeSnapKey ('sub-1'):
  // the animation is cancelled immediately and the slot closes synchronously.
  animations.length = 0;
  await act(async () => t.mock.timers.tick(ISLAND_COLLAPSE_GRACE_MS));
  assert.equal(slot.getAttribute('data-presence'), 'closing');
  assert.equal(animations.length, 1);
  assert.equal(animations[0].cancelled, false);
  await render({ sessionId: 'snap-goal-1', hasPill: false, closeSnapKey: 'sub-1' });
  assert.equal(animations[0].cancelled, true, 'in-flight closing motion must be cancelled on snap close');
  assert.equal(slot.getAttribute('data-presence'), 'closed');
  assert.equal(slot.hasAttribute('data-motion'), false);
  assert.equal(snaps, 2);

  // Already-closed slot does not fire onCloseSnap again on another closeSnapKey.
  await render({ sessionId: 'snap-goal-1', hasPill: false, closeSnapKey: 'sub-2' });
  assert.equal(snaps, 2);

  // Re-open, seed remembered height, then remount as a reserved slot with a pending late segment:
  // closeSnapKey must not drop the reservation before the pending segment resolves.
  stageHeight = 46;
  await render({ sessionId: 'snap-goal-reserve', hasPill: true, closeSnapKey: '' });
  await act(async () => flushFrames());
  assert.equal(rememberedSlotHeight('snap-goal-reserve'), 46);
  await act(async () => root.render(null));
  await render({ sessionId: 'snap-goal-reserve', hasPill: false, pending: true, closeSnapKey: '' });
  await act(async () => flushFrames());
  const reservedSlot = host.querySelector('.composer-island-slot');
  assert.equal(reservedSlot.getAttribute('data-presence'), 'grace');
  assert.equal(reservedSlot.hasAttribute('data-reserved'), true);
  await render({ sessionId: 'snap-goal-reserve', hasPill: false, pending: true, closeSnapKey: 'sub-3' });
  assert.equal(reservedSlot.getAttribute('data-presence'), 'grace');
  assert.equal(reservedSlot.hasAttribute('data-reserved'), true);
});

test('closeSnapKey collapses an emptied slot during cleanup before a preceding sibling layout effect runs', async (t) => {
  const { SessionGoalHost, useGoalAfterSubmission } = await import('./session-goal-submission.ts');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const siblingReads = [];
  const presenceWrites = [];
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
    frames.clear();
  });

  const completedGoal = { id: 'g-sibling', status: 'complete', title: 'Done' };
  function GoalSeg({ goal }) {
    const visible = useGoalAfterSubmission(goal, 'sib-s1');
    return visible ? React.createElement('div', { className: 'session-goal-island' }, visible.title) : null;
  }

  function PrecedingSibling({ closeSnapKey }) {
    React.useLayoutEffect(() => {
      const slot = host.querySelector('.composer-island-slot');
      siblingReads.push({
        closeSnapKey,
        presence: slot?.getAttribute('data-presence') ?? null,
        height: slot?.style.getPropertyValue('--island-slot-height') ?? null,
        motion: slot?.hasAttribute('data-motion') ?? false,
      });
    });
    return React.createElement('div', { className: 'transcript-probe' });
  }

  function IslandChild({ routeSessionId, closeSnapKey, goal, hasOther, pending = false }) {
    const slotRef = useRef(null);
    const islandRef = useRef(null);
    const sessionIdRef = useRef(routeSessionId);
    sessionIdRef.current = routeSessionId;
    const carriedHeightRef = useRef(0);
    useIslandSlotPresence(slotRef, islandRef, sessionIdRef, carriedHeightRef, routeSessionId, closeSnapKey);
    return React.createElement(
      'div',
      {
        className: 'composer-island-slot',
        ref: (node) => {
          slotRef.current = node;
          if (node && !node.__wrappedSetAttr) {
            node.__wrappedSetAttr = true;
            const orig = node.setAttribute.bind(node);
            node.setAttribute = (name, value) => {
              if (name === 'data-presence') presenceWrites.push(value);
              return orig(name, value);
            };
          }
        },
      },
      React.createElement(
        'div',
        {
          className: 'composer-island-stage',
          ref: (node) => {
            if (node) Object.defineProperty(node, 'offsetHeight', { configurable: true, get: () => 46 });
          },
        },
        React.createElement(
          'div',
          { className: 'composer-island', 'data-mode': 'pill', ref: islandRef },
          React.createElement(
            'div',
            { className: 'composer-island-pill' },
            React.createElement(
              SessionGoalHost,
              { submissionId: closeSnapKey },
              React.createElement(GoalSeg, { goal })
            ),
            hasOther
              ? React.createElement('button', { type: 'button', className: 'composer-island-seg' }, 'main')
              : null,
            pending ? React.createElement('span', { hidden: true, 'data-island-pending': 'branch' }) : null
          )
        )
      )
    );
  }

  const render = (props) =>
    act(async () =>
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(PrecedingSibling, { closeSnapKey: props.closeSnapKey }),
          React.createElement(IslandChild, props)
        )
      )
    );

  // When another segment remains, changing closeSnapKey must never write data-presence="closed" even momentarily.
  await render({ routeSessionId: 'sib-s1', closeSnapKey: '', goal: completedGoal, hasOther: true });
  await act(async () => flushFrames());
  presenceWrites.length = 0;
  await render({ routeSessionId: 'sib-s1', closeSnapKey: 'sub-keep', goal: completedGoal, hasOther: true });
  assert.equal(siblingReads.at(-1).presence, 'open');
  assert.equal(siblingReads.at(-1).height, '46px');
  assert.equal(presenceWrites.includes('closed'), false, 'remaining segment must prevent closing during cleanup');

  // When the retired completed goal is the last segment, the slot is already closed before PrecedingSibling setup runs.
  await render({ routeSessionId: 'sib-s1', closeSnapKey: '', goal: completedGoal, hasOther: false });
  assert.equal(siblingReads.at(-1).presence, 'open');
  await render({ routeSessionId: 'sib-s1', closeSnapKey: 'sub-close', goal: completedGoal, hasOther: false });
  assert.deepEqual(siblingReads.at(-1), {
    closeSnapKey: 'sub-close',
    presence: 'closed',
    height: '0px',
    motion: false,
  });

  // On a reserved slot waiting for a pending segment, cleanup leaves it reserved in grace.
  await render({ routeSessionId: 'sib-reserve', closeSnapKey: '', goal: completedGoal, hasOther: false });
  await act(async () => flushFrames());
  await act(async () => root.render(null));
  await render({ routeSessionId: 'sib-reserve', closeSnapKey: '', goal: null, hasOther: false, pending: true });
  await act(async () => flushFrames());
  await render({ routeSessionId: 'sib-reserve', closeSnapKey: 'sub-res', goal: null, hasOther: false, pending: true });
  assert.equal(siblingReads.at(-1).presence, 'grace');
  assert.equal(host.querySelector('.composer-island-slot').hasAttribute('data-reserved'), true);
});

test('ZoneFitter invalidates cached widths when only data-most changes on a usage limit', async (t) => {
  const { useZoneFit, syncZoneFits } = await import('./composer-zone-fit.ts');
  const { getComposerLayout } = await import('./composer-layout.ts');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.render(null));
    root.unmount();
    host.remove();
  });

  const base = getComposerLayout();
  const layout = {
    ...base,
    places: { ...base.places, 'below-left': [['model', 'usage']], 'below-right': [] },
    hiding: { ...base.hiding, below: 'usage' },
  };
  const view = { layout, keep: ['model'], wraps: null };
  let room = 450;
  let contentEl = null;
  let faceEl = null;
  const hiddenLog = [];
  const onHidden = (_zone, hidden) => hiddenLog.push([...hidden]);

  function ZoneFixture({ most }) {
    const ref = useRef(null);
    useZoneFit(ref, 'below', view, true, onHidden);
    return React.createElement(
      'div',
      {
        ref: (el) => {
          ref.current = el;
          contentEl = el;
          if (el) {
            Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => room });
            el.getClientRects = () => [{ width: room, height: 24 }];
          }
        },
      },
      React.createElement(
        'div',
        { className: 'composer-item', 'data-item': 'model' },
        React.createElement(
          'span',
          {
            ref: (el) => {
              if (el) {
                el.getClientRects = () => [{ width: 80, height: 20 }];
                el.getBoundingClientRect = () => ({ left: 0, right: 80, width: 80, top: 0, bottom: 20, height: 20 });
              }
            },
          },
          'Model'
        )
      ),
      React.createElement(
        'div',
        { className: 'composer-item', 'data-item': 'usage' },
        React.createElement(
          'span',
          {
            className: 'usage-face',
            ref: (el) => {
              faceEl = el;
              if (el) {
                el.getClientRects = () => [{ width: 1, height: 20 }];
                el.getBoundingClientRect = () => {
                  const step = Number(contentEl?.getAttribute('data-composer-fold') ?? '0');
                  const aIsMost = el.querySelector('[data-limit="a"]')?.hasAttribute('data-most');
                  const width = step >= 4 ? (aIsMost ? 220 : 90) : 310;
                  return { left: 0, right: width, width, top: 0, bottom: 20, height: 20 };
                };
              }
            },
          },
          React.createElement('span', { 'data-limit': 'a', ...(most === 'a' ? { 'data-most': '' } : {}) }, '5h 40%'),
          React.createElement('span', { 'data-limit': 'b', ...(most === 'b' ? { 'data-most': '' } : {}) }, '7d 40%')
        )
      )
    );
  }

  const itemFolded = () => contentEl.querySelector('[data-item="usage"]').hasAttribute('data-folded');

  // 1) Initial step-0 read with wide room and data-most on limit A.
  await act(async () => root.render(React.createElement(ZoneFixture, { most: 'a' })));
  assert.equal(contentEl.getAttribute('data-composer-fold'), null);
  assert.equal(itemFolded(), false);

  // 2) Switch data-most to limit B (no text or child changes) before narrowing to 190px.
  // Limit B measures 90px at step 4+ (80 + 90 + gap <= 190) so it fits without hiding; stale A widths (220px) would hide it.
  await act(async () => root.render(React.createElement(ZoneFixture, { most: 'b' })));
  room = 190;
  await act(async () => syncZoneFits());
  assert.equal(itemFolded(), false, 'narrow limit B must fit after data-most move');
  assert.equal(contentEl.getAttribute('data-composer-fold'), '4');

  // 3) Move data-most back to wide limit A while already narrow: MutationObserver must re-fit and hide usage.
  await act(async () => root.render(React.createElement(ZoneFixture, { most: 'a' })));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  assert.ok(faceEl);
  assert.equal(itemFolded(), true, 'wide limit A must re-fit and hide when data-most returns');
  assert.deepEqual(hiddenLog.at(-1), ['usage']);
});

test('ZoneFitter reads a usage graph again when only its form changes, and nothing for marks that move no box', async (t) => {
  const { useZoneFit, syncZoneFits } = await import('./composer-zone-fit.ts');
  const { getComposerLayout } = await import('./composer-layout.ts');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const base = getComposerLayout();
  const layout = {
    ...base,
    places: { ...base.places, 'below-left': [['model', 'usage']], 'below-right': [] },
    hiding: { ...base.hiding, below: 'usage' },
  };
  const view = { layout, keep: ['model'], wraps: null };
  let content;
  let graph;
  let reads = 0;
  const box = (width) => (el) => {
    if (!el) return;
    el.getClientRects = () => [{}];
    el.getBoundingClientRect = () => {
      reads += 1;
      return { left: 0, right: width() };
    };
  };
  const model = box(() => 80);
  const usage = box(() => (graph.dataset.graph === 'column' ? 6 : 200));
  function Zone() {
    const ref = useRef(null);
    useZoneFit(ref, 'below', view);
    const item = (id, child) => React.createElement('div', { className: 'composer-item', 'data-item': id }, child);
    return React.createElement(
      'div',
      {
        ref: (el) => {
          ref.current = el;
          content = el;
          if (!el) return;
          Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 190 });
          el.getClientRects = () => [{}];
        },
      },
      item('model', React.createElement('span', { ref: model }, 'Model')),
      item(
        'usage',
        React.createElement(
          'span',
          { className: 'usage-face', ref: usage },
          React.createElement('span', {
            'data-part': 'graph',
            'data-graph': 'bar',
            ref: (el) => {
              graph = el;
            },
          })
        )
      )
    );
  }
  const hidden = () => content.querySelector('[data-item="usage"]').hasAttribute('data-folded');
  const settled = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

  await act(async () => root.render(React.createElement(Zone)));
  assert.equal(hidden(), true, 'a bar has no room');
  graph.dataset.graph = 'column';
  await settled();
  assert.equal(hidden(), false, 'the column fits');
  graph.dataset.graph = 'bar';
  syncZoneFits();
  assert.equal(hidden(), true, 'a fit before the observer tells of the bar takes it in');

  reads = 0;
  graph.setAttribute('aria-label', '41% used');
  graph.setAttribute('data-percent', '41');
  await settled();
  assert.equal(reads, 0);

  for (const [name, value] of [
    ['style', '--usage-graph-share: 42%'],
    ['stroke-width', '3'],
    ['data-lit', 'true'],
    ['data-tone', 'warning'],
    ['data-open', 'true'],
  ]) {
    graph.setAttribute(name, value);
    await settled();
    syncZoneFits();
    assert.equal(reads, 0, name);
  }
  graph.dataset.graph = 'column';
  await settled();
  assert.equal(hidden(), false, 'the column still fits');
  assert.equal(reads, 0, 'the widths read of it before the marks hold');
  graph.dataset.graph = 'ring';
  await settled();
  assert.ok(reads > 0, 'a form not seen before is measured');
  assert.equal(hidden(), true);
});

test('ZoneFitter measures the same content again once the zone no longer shares its row', async (t) => {
  const { useZoneFit } = await import('./composer-zone-fit.ts');
  const { getComposerLayout } = await import('./composer-layout.ts');
  const { composerView } = await import('./composer-surface-layout.ts');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const layout = getComposerLayout('conversation', true);
  const sharing = composerView(layout, { phone: true });
  const ordered = composerView({ ...layout, hiding: { composer: ['route', 'model'] } }, { phone: true });
  assert.deepEqual([sharing.shares, ordered.shares], [true, false]);
  let content;
  const zone = (el) => {
    content = el;
    if (!el) return;
    Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 200 });
    el.getClientRects = () => [{}];
  };
  // As the stylesheet has it: a row that shares keeps the model's effort in its narrower forms, another drops it.
  const compact = () => content.dataset.fit?.includes('files-word') && !content.hasAttribute('data-shares');
  const box = (width) => (el) => {
    if (!el) return;
    el.getClientRects = () => [{}];
    el.getBoundingClientRect = () => ({ left: 0, right: width() });
  };
  const route = box(() => 80);
  const model = box(() => (compact() ? 100 : 140));
  function Zone({ view }) {
    const ref = useRef(null);
    useZoneFit(ref, 'composer', view);
    const item = (id, measured) =>
      React.createElement(
        'span',
        { className: 'composer-item', 'data-item': id },
        React.createElement('span', { ref: measured }, id)
      );
    return React.createElement(
      'div',
      {
        ref: (el) => {
          ref.current = el;
          zone(el);
        },
        'data-shares': view.shares || undefined,
      },
      item('route', route),
      item('model', model)
    );
  }
  const render = (view) => act(async () => root.render(React.createElement(Zone, { view })));
  const folded = () => [...content.querySelectorAll('[data-folded]')].map((item) => item.dataset.item);

  await render(sharing);
  assert.equal(content.dataset.composerFold, '5');
  assert.deepEqual(folded(), [], 'neither hides while they share the row');
  await render(ordered);
  assert.equal(content.hasAttribute('data-shares'), false);
  assert.equal(content.dataset.composerFold, '3', 'the route and the model without its effort fit');
  assert.deepEqual(folded(), []);
});
