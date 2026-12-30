import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: [
    'navigator',
    'Element',
    'HTMLElement',
    'Node',
    'window',
    'sessionStorage',
    'MouseEvent',
    'Event',
    'CustomEvent',
  ],
});
window.mixdogDesktop = {};
const cards = await import('./visualize-card-model.ts');
const tweaks = await import('./visualize-tweaks-store.ts');
const pages = await import('./visualize-page-memory.ts');
const { runIdleReclaim } = await import('./idle-reclaim.ts');
await import('./visualize-store.ts');

test('visualize cards: the conversations and versions remembered are bounded; idle keeps which card is the newest', () => {
  for (let session = 0; session < 200; session += 1) {
    const calls = Array.from({ length: 30 }, (_, index) => ({
      id: `c${index}`,
      callId: `c${index}`,
      tabId: `t${index}`,
    }));
    cards.noteVisualizeCards(`v${session}`, calls);
    for (const call of calls) cards.visualizeCardOwnVersion(`v${session}`, call, 2, true);
  }
  const held = cards.visualizeCardMemoryStats();
  assert.equal(held.sessions, 64);
  assert.ok(held.versions <= 64 * 30 && held.versions <= 2_000);
  assert.equal(cards.visualizeCardOwnVersion('v199', { id: 'c1', tabId: 't1' }, 0, false), 2, 'the newest is known');
  runIdleReclaim();
  assert.deepEqual(cards.visualizeCardMemoryStats(), held, 'the rows on screen cannot tell it again');
  cards.resetVisualizeCardMemory();
});

test('visualize controls: bounded declarations and values; idle drops the declarations, never a value', () => {
  const block = JSON.stringify([{ id: 'size', type: 'range', var: '--size', min: 10, max: 20, step: 2, default: 14 }]);
  tweaks.setVisualizeTweakDefs('k', 't0', 0, block);
  const [size] = tweaks.visualizePaneTweaks('k', 't0', 0);
  for (let tab = 0; tab < 400; tab += 1) {
    tweaks.setVisualizeTweakDefs('k', `t${tab}`, 0, block);
    tweaks.setVisualizeTweakValue('k', `t${tab}`, 0, 0, size, '18');
  }
  assert.deepEqual(tweaks.visualizeTweakStats(), { defs: 64, values: 256 });
  runIdleReclaim();
  assert.deepEqual(tweaks.visualizeTweakStats(), { defs: 0, values: 256 });
  assert.deepEqual(tweaks.visualizeTweakValues('k', 't399', 0, 0), { size: '18' });
  tweaks.resetVisualizeTweakStore();
});

test('visualize pages: their number and the characters of what the user filled in are bounded', () => {
  pages.resetVisualizePageMemory();
  const key = (n) => pages.visualizePageKey('p', `t${n}`, 0, { target: 'a.html' });
  for (let n = 0; n < 200; n += 1) pages.rememberVisualizePage(key(n), { y: n });
  assert.equal(pages.visualizePageMemoryStats().pages, 64);
  assert.equal(pages.visualizePageRecord(key(199)).y, 199);
  const text = 'x'.repeat(4_000);
  const fields = Array.from({ length: 64 }, (_, index) => ({ selector: `#f${index}`, value: text }));
  for (let n = 0; n < 40; n += 1) pages.rememberVisualizePage(key(n), { fields });
  assert.ok(pages.visualizePageMemoryStats().chars <= 512 * 1024 + 64 * 200);
  assert.equal(pages.visualizePageRecord(key(39)).fields.length, 64);
  const before = pages.visualizePageMemoryStats();
  runIdleReclaim();
  assert.deepEqual(pages.visualizePageMemoryStats(), before, 'nothing of the user’s goes at the idle reclaim');
  pages.resetVisualizePageMemory();
});
