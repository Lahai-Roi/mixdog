import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalDataBufferer } from './terminal-data-buffer.ts';

test('leading-edge delivery still respects the acknowledgement window and resumes producers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const flow = [];
  const buffer = new TerminalDataBufferer((event) => delivered.push(event), { delayMs: 16, leadingEdge: true }, 4, {
    pause: (id) => flow.push(['pause', id]),
    resume: (id) => flow.push(['resume', id]),
  });
  buffer.push({ id: 'term', data: '1234' });
  buffer.push({ id: 'term', data: '56' });
  t.mock.timers.tick(16);
  assert.deepEqual(delivered, [{ id: 'term', data: '1234' }]);
  assert.deepEqual(flow, [['pause', 'term']]);
  buffer.acknowledge('term', 4);
  assert.equal(delivered[1].data, '56');
  buffer.acknowledge('term', 2);
  assert.deepEqual(flow, [
    ['pause', 'term'],
    ['resume', 'term'],
  ]);
  buffer.dispose();
});

test('M6: partial acks over a multi-chunk backlog do not rejoin the untouched backlog per acknowledgement', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const highWatermark = 100;
  const buffer = new TerminalDataBufferer((event) => delivered.push(event.data), 5, highWatermark);

  // Fill the in-flight window (100 chars), then queue 200 chunks of 100 chars (20,000 chars backlog).
  buffer.push({ id: 'term', data: '0'.repeat(100) });
  t.mock.timers.tick(5);
  assert.equal(delivered.length, 1);

  const expectedParts = ['0'.repeat(100)];
  for (let i = 0; i < 200; i += 1) {
    const chunk = String.fromCharCode(65 + (i % 26)).repeat(100);
    expectedParts.push(chunk);
    buffer.push({ id: 'term', data: chunk });
  }

  // Spy on Array.prototype.join to count total characters joined across 400 partial acks (50 chars each).
  const origJoin = Array.prototype.join;
  let joinedChars = 0;
  Array.prototype.join = function (sep) {
    const out = origJoin.call(this, sep);
    if (sep === '') joinedChars += out.length;
    return out;
  };
  try {
    for (let ack = 0; ack < 400; ack += 1) {
      buffer.acknowledge('term', 50);
    }
    buffer.acknowledge('term', 100);
  } finally {
    Array.prototype.join = origJoin;
  }

  assert.equal(delivered.join(''), expectedParts.join(''), 'delivered stream matches exact input order and bytes');
  // Before M6, joining the remaining backlog per ack joined ~2,000,000+ chars; now each 50-char slice comes from one chunk with 0 joins.
  assert.equal(joinedChars, 0, `expected 0 backlog join chars for single-chunk partial slices, got ${joinedChars}`);
  buffer.dispose();
});
