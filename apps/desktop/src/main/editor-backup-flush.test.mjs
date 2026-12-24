import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWindowReload } from './editor-backup-flush.ts';
import { backupWindow } from './test-support/editor-backup-window.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A window whose reload only counts, as `events`. */
function reloading(t) {
  const events = [];
  const own = backupWindow('own', events);
  t.after(own.leave);
  own.load();
  return { own, events, reload: createWindowReload(own.window, () => events.push('reload')) };
}

test('a live window loads again once its own backups are written', async (t) => {
  const { own, events, reload } = reloading(t);
  const other = backupWindow('other', events);
  t.after(other.leave);
  other.load();
  reload();
  await flush();
  assert.deepEqual(events, ['flush:own']);
  own.answer();
  await flush();
  assert.deepEqual(events, ['flush:own', 'reload']);
  own.load();
  reload();
  own.answer();
  await flush();
  assert.deepEqual(events, ['flush:own', 'reload', 'flush:own', 'reload'], 'the page loaded again can ask again');
});

test('asked again while its backups are not written, a window loads at once, and only once', async (t) => {
  const { own, events, reload } = reloading(t);
  reload();
  await flush();
  reload();
  assert.deepEqual(events, ['flush:own', 'reload']);
  own.answer();
  await flush();
  assert.deepEqual(events, ['flush:own', 'reload']);
});

test('a page that crashed or went elsewhere meanwhile is left to its recovery; one only slow to answer is loaded', async (t) => {
  for (const [reloads, event, ...details] of [
    [0, 'render-process-gone', {}, { reason: 'crashed' }],
    [0, 'did-start-navigation', { isMainFrame: true, isSameDocument: false }],
    [1, 'unresponsive'],
  ]) {
    const { own, events, reload } = reloading(t);
    reload();
    own.contents.emit(event, ...details);
    await flush();
    assert.equal(events.filter((name) => name === 'reload').length, reloads, event);
    own.load();
    reload();
    await flush();
    assert.equal(events.at(-1), 'flush:own', 'the page loaded after it is asked first');
  }
});
