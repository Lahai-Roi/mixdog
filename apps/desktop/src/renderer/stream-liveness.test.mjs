import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import i18n from './i18n';
import {
  STREAM_SILENCE_AFTER_MS,
  anchorStreamDelta,
  streamLiveness,
  streamLivenessLabel,
} from './stream-liveness';

test('an older core without lastStreamDeltaAt shows no stream status', () => {
  assert.equal(anchorStreamDelta(null, undefined, undefined, 10_000), null);
  assert.equal(anchorStreamDelta(null, null, null, 10_000), null);
  assert.equal(streamLiveness('thinking', null, 10_000), null);
  assert.equal(streamLivenessLabel(null), '');
});

test('the status shows only while the model stream is the phase', () => {
  const anchor = anchorStreamDelta(null, 5_000_000, 0, 10_000);
  assert.equal(streamLiveness('tool-use', anchor, 10_000), null);
  assert.equal(streamLiveness('reconnecting', anchor, 10_000), null);
  assert.deepEqual(streamLiveness('responding', anchor, 10_000), { kind: 'receiving' });
});

test('silence is counted from receipt on the client clock, whatever the core clock says', () => {
  for (const coreStamp of [1_700_000_000_000, 1_700_000_000_000 + 60_000, 1_700_000_000_000 - 60_000]) {
    const anchor = anchorStreamDelta(null, coreStamp, 0, 1_000);
    assert.deepEqual(streamLiveness('thinking', anchor, 1_000 + STREAM_SILENCE_AFTER_MS - 1), { kind: 'receiving' });
    assert.deepEqual(streamLiveness('thinking', anchor, 1_000 + 12_400), { kind: 'silent', seconds: 12 });
  }
});

test('a value published late counts its age, and an unchanged value keeps its anchor', () => {
  const first = anchorStreamDelta(null, 7_000, 2_900, 10_000);
  assert.equal(first.silentSince, 7_100);
  assert.equal(anchorStreamDelta(first, 7_000, 2_900, 15_000), first);
  const next = anchorStreamDelta(first, 9_000, 0, 15_000);
  assert.equal(next.silentSince, 15_000);
  assert.equal(anchorStreamDelta(next, null, null, 16_000), null);
  assert.equal(anchorStreamDelta(null, 9_000, 0, 17_000).silentSince, 17_000, 'a cleared stamp does not bring the old anchor back');
});

test('labels name the wait without implying failure', () => {
  assert.equal(streamLivenessLabel({ kind: 'receiving' }), 'Receiving');
  assert.equal(streamLivenessLabel({ kind: 'silent', seconds: 12 }), 'Waiting for data 12s');
});

test('the Korean labels read as waiting, not failure', async () => {
  const catalog = JSON.parse(readFileSync(new URL('./locales/ko.json', import.meta.url), 'utf8'));
  i18n.addResourceBundle('ko', 'translation', catalog);
  try {
    await i18n.changeLanguage('ko');
    assert.equal(streamLivenessLabel({ kind: 'receiving' }), '수신 중');
    assert.equal(streamLivenessLabel({ kind: 'silent', seconds: 30 }), '30초째 응답 대기');
  } finally {
    await i18n.changeLanguage('en');
  }
});
