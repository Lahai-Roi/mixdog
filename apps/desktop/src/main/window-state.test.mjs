import assert from 'node:assert/strict';
import test from 'node:test';

import { clampBoundsToWorkArea, keepWindowOnDisplays, persistWindowState } from './window-state.ts';
import { EventEmitter } from 'node:events';

const workArea = { x: 0, y: 0, width: 1280, height: 760 };

test('saved bounds are moved inside the work area', () => {
  const clamped = clampBoundsToWorkArea({ x: 900, y: 500, width: 1200, height: 800 }, workArea);
  assert.deepEqual(clamped, { width: 1200, height: 760, x: 80, y: 0 });
});

test('a window restored with its title bar above the work area is brought back where it can be moved', () => {
  const area = { x: 0, y: 40, width: 1280, height: 760 };
  const screen = { getAllDisplays: () => [{ workArea: area }], getDisplayMatching: () => ({ workArea: area }) };
  const restoredAt = (y) => {
    const window = Object.assign(new EventEmitter(), {
      bounds: { x: 100, y, width: 1000, height: 700 },
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      getBounds: () => window.bounds,
      getNormalBounds: () => window.bounds,
      setBounds(next) {
        window.bounds = next;
      },
    });
    keepWindowOnDisplays(window, screen);
    window.emit('restore');
    return window.bounds.y;
  };
  assert.equal(restoredAt(-300), 40);
  assert.equal(restoredAt(0), 40, 'the whole bar is under what is docked at the top');
  assert.equal(restoredAt(32), 32, 'most of the bar is there: a maximized window reaches a frame past the area');
  assert.equal(restoredAt(90), 90);
});

test('a window shown or restored after its monitor is gone comes to a monitor that is there; one on screen stays', () => {
  const other = { x: 1280, y: 0, width: 1920, height: 1040 };
  let areas = [workArea, other];
  const screen = {
    getAllDisplays: () => areas.map((area) => ({ workArea: area })),
    getDisplayMatching: () => ({ workArea: areas.at(-1) }),
  };
  const make = (maximized) => {
    const window = Object.assign(new EventEmitter(), {
      calls: [],
      bounds: { x: 1500, y: 100, width: 1200, height: 700 },
      maximized,
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => window.maximized,
      getBounds: () => window.bounds,
      getNormalBounds: () => window.bounds,
      setBounds(next) {
        window.calls.push('move');
        window.bounds = next;
      },
      unmaximize() {
        window.calls.push('unmaximize');
        window.maximized = false;
      },
      maximize() {
        window.calls.push('maximize');
        window.maximized = true;
      },
    });
    keepWindowOnDisplays(window, screen);
    return window;
  };
  for (const event of ['show', 'restore']) {
    for (const maximized of [false, true]) {
      areas = [workArea, other];
      const window = make(maximized);
      window.emit(event);
      assert.deepEqual(window.calls, [], 'on a monitor that is there');
      areas = [workArea];
      window.emit(event);
      assert.deepEqual(window.calls, maximized ? ['unmaximize', 'move', 'maximize'] : ['move'], event);
      assert.deepEqual(window.bounds, { x: 80, y: 60, width: 1200, height: 700 });
    }
  }
});
