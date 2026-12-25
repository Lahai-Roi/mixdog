import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FEED_GONE_REASONS } from '../src/feed-gone.ts';

test('the exported final refusals are the ones the client gives a feed up for', () => {
  const source = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8');
  const own = /const FEED_GONE\b[^=]*= new Set\(\[([^\]]*)\]\)/.exec(source)?.[1] ?? '';
  assert.deepEqual(
    [...own.matchAll(/'([^']+)'/g)].map((match) => match[1]),
    [...FEED_GONE_REASONS]
  );
});
