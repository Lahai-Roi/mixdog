import assert from 'node:assert/strict';
import test from 'node:test';
import { visitChangedHandoffVariants } from './agent-chat-place.ts';
import { TranscriptFlowModel } from './transcript-flow-virtualizer.ts';
import { transcriptRowVariant } from './transcript-list-estimates.ts';
import { appendLiveTranscriptRows, projectSettledTranscriptRows } from './transcript-rows.ts';

test('a live replacement and a measured resize preserve the unmeasured prefix until relearn', () => {
  const sessionKey = 's';
  const settled = projectSettledTranscriptRows({
    sessionKey,
    items: [{ id: 'u', kind: 'user', text: 'question' }, { id: 'a', kind: 'assistant', text: 'first' }],
    turnKeys: ['t', 't'],
    failedTurns: new Set(),
  });
  const frame = (text, prior) =>
    appendLiveTranscriptRows({ sessionKey, settled, prior, liveItem: { id: 'live', kind: 'assistant', text } });
  const model = new TranscriptFlowModel();
  const reads = [];
  let rows = frame('one');
  const estimate = (index) => {
    reads.push(index);
    return rows[index].item.text.length;
  };
  model.setRows(rows, estimate);
  assert.equal(model.totalRowsHeight(), 16);
  reads.length = 0;
  rows = frame('one two', rows);
  model.setRows(rows, estimate);
  assert.equal(model.totalRowsHeight(), 20);
  model.setMeasuredSize('s:u', 12);
  assert.equal(model.rowStart(2), 17);
  assert.equal(model.totalRowsHeight(), 24);
  assert.deepEqual(reads, [2]);
  model.invalidateEstimates();
  assert.equal(model.totalRowsHeight(), 24);
  assert.deepEqual(reads, [2, 1, 2]);
});

test('a live band takes the handoff line without invalidating unrelated estimates', () => {
  const round = {
    _tag: 'ToolActivity', key: 'round', turnKey: 't',
    items: [{
      id: 'call', kind: 'tool', name: 'session', args: { action: 'send', session_id: 'child' },
      result: JSON.stringify({ accepted: true, sendId: 'job', reportsBack: true }), status: 'done',
    }],
  };
  const band = { _tag: 'Thinking', key: 'band', turnKey: 't', active: true };
  const prompt = { _tag: 'UserMessage', key: 'u', turnKey: 't', item: { kind: 'user', text: 'ask' } };
  let rows = [prompt, round];
  const model = new TranscriptFlowModel();
  const reads = [];
  const waiting = new Set();
  const estimate = (index) => {
    reads.push(index);
    return transcriptRowVariant(rows, index, waiting) === 'lines:1' ? 50 : 10;
  };
  model.setRows(rows, estimate, visitChangedHandoffVariants);
  assert.equal(model.totalRowsHeight(), 60);
  reads.length = 0;
  rows = [...rows, band];
  model.setRows(rows, estimate, visitChangedHandoffVariants);
  assert.equal(model.rowStart(2), 20);
  assert.equal(model.totalRowsHeight(), 70);
  assert.deepEqual(reads, [1, 2]);
  rows = [prompt, round];
  model.setRows(rows, estimate, visitChangedHandoffVariants);
  assert.equal(model.totalRowsHeight(), 60);
});
