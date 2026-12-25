import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvalQuestions,
  buildAnswers,
  emptyDraft,
  initQuestionState,
  pickOption,
  primaryAction,
  queuedPlainAnswer,
  questionAwareSubmit,
  relayedAnswer,
  steerQueuedAsAnswer,
  questionReducer,
  typeText,
} from './question-card-logic.ts';

const questions = [
  { question: 'a?', header: 'A', options: [{ label: 'x' }, { label: 'y' }] },
  { question: 'b?', header: 'B', options: [{ label: 'p' }, { label: 'q' }], multi_select: true },
];

const nothingPicked = () => false;
const tooLong = (max) => `over ${max}`;

test('a plain composer message answers the question and is not sent again', async () => {
  const calls = [];
  const submit = async (content, options) => {
    calls.push(['submit', content, options]);
    return 'sent';
  };
  const answer = async (reply) => {
    calls.push(['answer', reply]);
    return true;
  };
  const dismiss = async () => {
    calls.push(['dismiss']);
    return true;
  };
  const wrapped = questionAwareSubmit(submit, answer, dismiss, nothingPicked, tooLong);
  assert.equal(await wrapped('  hello  ', { id: 'x' }), true);
  assert.deepEqual(calls, [['answer', 'hello']]);
  // A refused answer (another device answered first) is not accepted.
  const refused = questionAwareSubmit(submit, async () => false, dismiss, nothingPicked, tooLong);
  assert.equal(await refused('hi'), false);
});

test('a reply over the 4000-character cap is refused (the composer keeps its draft) and the question stays open', async () => {
  const calls = [];
  const wrapped = questionAwareSubmit(
    async (content) => {
      calls.push(['submit', content.length]);
      return 'sent';
    },
    async (reply) => {
      calls.push(['answer', reply.length]);
      return true;
    },
    async () => {
      calls.push(['dismiss']);
      return true;
    },
    nothingPicked,
    tooLong
  );
  assert.equal(await wrapped('x'.repeat(4000)), true);
  await assert.rejects(wrapped('y'.repeat(4001)), /over 4000/);
  await assert.rejects(wrapped('y'.repeat(4001), { pastedTexts: { 1: { id: 1, text: 'lines' } } }), /over 4000/);
  assert.deepEqual(calls, [['answer', 4000]]);
});

function recorded(picked) {
  const calls = [];
  const wrapped = questionAwareSubmit(
    async (content, options) => {
      calls.push(['submit', content, options]);
      return 'sent';
    },
    async (reply) => {
      calls.push(['answer', reply]);
      return true;
    },
    async () => {
      calls.push(['dismiss']);
      return true;
    },
    () => picked,
    tooLong
  );
  return { calls, wrapped };
}

test('a message with attachments answers with its words, then its attachments go out alone', async () => {
  const image = { type: 'image', data: 'x', mimeType: 'image/png', pasteId: 1 };
  const pastedImages = { 1: { id: 1, metadataText: '[Image: source: shot.png, 10x10]' } };
  const metadata = { type: 'text', text: '[Image: source: shot.png, 10x10]' };
  const pastedTexts = { 2: { id: 2, text: 'lines' } };
  const token = '[Image #1: shot.png]';
  const file = { type: 'file', data: 'x', mimeType: 'application/pdf', filename: 'a.pdf' };
  for (const [content, options, reply, sent] of [
    [
      [{ type: 'text', text: `use this ${token} here` }, metadata, image],
      { id: 's1', displayText: `use this ${token} here`, pastedImages },
      `use this ${token} here`,
      [[{ type: 'text', text: token }, metadata, image], { id: 's1', pastedImages, displayText: token }],
    ],
    [
      'see [Pasted text #2 +9 lines]',
      { id: 's2', displayText: 'see [Pasted text #2 +9 lines]', pastedTexts },
      'see [Pasted text #2 +9 lines]',
      ['[Pasted text #2 +9 lines]', { id: 's2', pastedTexts, displayText: '[Pasted text #2 +9 lines]' }],
    ],
    [
      [{ type: 'text', text: 'read [PDF #3: a.pdf]' }, file],
      { id: 's3' },
      'read [PDF #3: a.pdf]',
      [[{ type: 'text', text: '[PDF #3: a.pdf]' }, file], { id: 's3', displayText: '[PDF #3: a.pdf]' }],
    ],
  ]) {
    for (const picked of [true, false]) {
      const { calls, wrapped } = recorded(picked);
      assert.equal(await wrapped(content, options), 'sent');
      assert.deepEqual(calls, [
        ['answer', reply],
        ['submit', ...sent],
      ]);
    }
  }
});

test('a text the composer did not take for a command is an answer, whatever it starts with', async () => {
  const { calls, wrapped } = recorded(true);
  assert.equal(await wrapped('/usr/local/bin'), true);
  assert.deepEqual(calls, [['answer', '/usr/local/bin']]);
});

test('a file alone answers nothing: it closes the question and goes out as a message', async () => {
  const { calls, wrapped } = recorded(false);
  const file = [{ type: 'file', data: 'x', mimeType: 'application/pdf', filename: 'a.pdf' }];
  assert.equal(await wrapped(file, { id: 's1' }), 'sent');
  assert.deepEqual(calls, [['dismiss'], ['submit', file, { id: 's1' }]]);
});

test('a message no answer can hold sends the picks as the answer first', async () => {
  const { calls, wrapped } = recorded(true);
  const long = 'y'.repeat(4001);
  assert.equal(await wrapped(long, { id: 's1' }), 'sent');
  assert.deepEqual(calls, [
    ['answer', ''],
    ['submit', long, { id: 's1' }],
  ]);
});

test('a handed-off question takes text alone', () => {
  const refusal = { tooLong: (max) => `over ${max}`, notText: () => 'text only' };
  assert.equal(relayedAnswer('  yes  ', undefined, refusal), 'yes');
  assert.throws(() => relayedAnswer('x'.repeat(4001), undefined, refusal), /over 4000/);
  assert.throws(() => relayedAnswer('look', { pastedTexts: { 1: { id: 1 } } }, refusal), /text only/);
  assert.throws(() => relayedAnswer('/ask gh look', undefined, refusal), /text only/);
});

test('send path: a failed or throwing answer never enqueues the text', async () => {
  for (const answer of [
    async () => false,
    async () => {
      throw new Error('offline');
    },
  ]) {
    const calls = [];
    const wrapped = questionAwareSubmit(
      async () => {
        calls.push('submit');
        return true;
      },
      answer,
      async () => {
        calls.push('dismiss');
        return true;
      },
      () => true,
      tooLong
    );
    const attached = { id: 'q1', pastedTexts: { 1: { id: 1 } } };
    for (const [content, options] of [
      ['plain', { id: 'q1' }],
      ['see [Pasted text #1]', attached],
      ['y'.repeat(4001), { id: 'q1' }],
    ]) {
      const outcome = await wrapped(content, options).catch((error) => error.message);
      assert.ok(outcome === false || outcome === 'offline');
    }
    assert.deepEqual(calls, [], 'the composer keeps the draft with its attachments');
  }
});

test('queue path: only plain queued follow-ups answer', () => {
  assert.equal(queuedPlainAnswer({ id: 'a', text: ' yes ' }), 'yes');
  assert.equal(queuedPlainAnswer({ id: 'a', text: '/model' }), null);
  assert.equal(queuedPlainAnswer({ id: 'a', text: 'look', images: [{ id: 1 }] }), null);
  assert.equal(queuedPlainAnswer({ id: 'a', text: 'look', pastedTexts: { 1: { id: 1 } } }), null);
  assert.equal(queuedPlainAnswer({ id: 'a', text: 'x', images: [], pastedImages: {} }), 'x');
});

test('steer path: Steer now answers the question instead of interrupting', async () => {
  const answers = [];
  const ok = await steerQueuedAsAnswer(
    async () => ' go ',
    async (reply) => {
      answers.push(reply);
      return true;
    }
  );
  assert.deepEqual(ok, { text: 'go', answered: true });
  assert.deepEqual(answers, ['go']);
  // A refused or throwing answer hands the text back for the composer.
  assert.deepEqual(
    await steerQueuedAsAnswer(
      async () => 'go',
      async () => false
    ),
    { text: 'go', answered: false }
  );
  assert.deepEqual(
    await steerQueuedAsAnswer(
      async () => 'go',
      async () => {
        throw new Error('x');
      }
    ),
    { text: 'go', answered: false }
  );
  // Nothing restored from the queue: nothing is answered.
  assert.deepEqual(
    await steerQueuedAsAnswer(
      async () => undefined,
      async () => true
    ),
    { text: '', answered: false }
  );
});

test('adaptive primary button', () => {
  let drafts = questions.map(emptyDraft);
  assert.equal(primaryAction(drafts, 0), 'skip');
  assert.equal(primaryAction(drafts, 1), 'close');
  drafts = [pickOption(drafts[0], 1, false), drafts[1]];
  assert.equal(primaryAction(drafts, 0), 'next');
  assert.equal(primaryAction(drafts, 1), 'send');
  assert.equal(primaryAction([emptyDraft()], 0), 'close');
});

test('picking clears text, typing clears picks, answers align by index', () => {
  let d = typeText(pickOption(emptyDraft(), 0, true), 'free');
  assert.deepEqual(d, { selected: [], text: 'free' });
  d = pickOption(d, 1, true);
  d = pickOption(d, 0, true);
  assert.deepEqual(d, { selected: [0, 1], text: '' });
  assert.deepEqual(buildAnswers(questions, [emptyDraft(), d]), [null, { selected: ['p', 'q'] }]);
  assert.deepEqual(buildAnswers(questions, [typeText(emptyDraft(), ' hi '), emptyDraft()]), [
    { selected: [], text: 'hi' },
    null,
  ]);
});

test('rapid multi-select picks all land (no lost updates)', () => {
  let state = initQuestionState(questions);
  state = questionReducer(state, { type: 'step', delta: 1 });
  // Two picks dispatched before any render both apply to the latest state.
  state = questionReducer(state, { type: 'pick', option: 0 });
  state = questionReducer(state, { type: 'pick', option: 1 });
  assert.deepEqual(state.drafts[1].selected, [0, 1]);
  assert.deepEqual(buildAnswers(questions, state.drafts), [null, { selected: ['p', 'q'] }]);
  state = questionReducer(state, { type: 'text', value: 'x' });
  assert.deepEqual(state.drafts[1], { selected: [], text: 'x' });
  assert.equal(questionReducer(state, { type: 'step', delta: 5 }).index, 1);
  assert.equal(questionReducer(state, { type: 'go', index: -3 }).index, 0);
});

test('approvalQuestions rejects missing questions', () => {
  assert.equal(approvalQuestions({}), null);
  assert.equal(approvalQuestions({ questions: questions }).length, 2);
});

test('approvalQuestions keeps each option tradeoff for the card', () => {
  const [q] = approvalQuestions({
    questions: [
      { question: 'Q?', header: 'h', options: [{ label: 'A', description: 'Fast, local only.' }, { label: 'B' }] },
    ],
  });
  assert.deepEqual(q.options, [
    { label: 'A', description: 'Fast, local only.' },
    { label: 'B', description: '' },
  ]);
});
