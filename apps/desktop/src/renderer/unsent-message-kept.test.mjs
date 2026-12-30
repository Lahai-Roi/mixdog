import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { mountConversation as mountPane } from './test-support/conversation-mount.mjs';

const DRAFTS_KEY = 'mixdog.composer-drafts';
const running = { busy: true, turnId: 'turn-1' };
const offline = async () => {
  throw new Error('PC offline');
};

async function mountConversation(t, options) {
  const mounted = await mountPane(t, options);
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: mounted.window.localStorage, configurable: true });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  });
  return mounted;
}
const stored = (window) => JSON.parse(window.localStorage.getItem(DRAFTS_KEY) ?? '[]');
const hide = (window) => act(async () => window.dispatchEvent(new window.Event('pagehide')));
const sendAgain = (document) =>
  [...document.querySelectorAll('.message-steer[data-steer="failed"] .message-steer-action')].map((button) => button);
const cancelButton = (document) => document.querySelector('.message-steer[data-steer="failed"] .message-steer-cancel');
/** The attachment payloads one profile keeps across its pages (composer-parked-payloads.ts), previews aside. */
function payloadProfile() {
  const rows = new Map();
  return {
    rows,
    store: {
      write: async (data) => {
        const id = `page/${rows.size + 1}`;
        rows.set(id, data);
        return id;
      },
      read: async (id) => rows.get(id) ?? Promise.reject(new Error('not stored')),
      has: async (id) => rows.has(id),
      remove: async (id) => void rows.delete(id),
      preview: async () => ({ meta: '', chars: 0 }),
    },
  };
}
const PICTURE = {
  chip: { id: 1, name: 'shot.png', kind: 'image', mimeType: 'image/png', data: 'UElDVFVSRQ==', token: '' },
  text: '',
  images: [{ id: 1, name: 'shot.png', mimeType: 'image/png', bytes: 7 }],
  content: [{ type: 'image', data: 'UElDVFVSRQ==', mimeType: 'image/png', pasteId: 1 }],
  options: {
    pastedImages: { 1: { id: 1, type: 'image', sizeBytes: 7, mediaType: 'image/png', filename: 'shot.png' } },
  },
};
const PDF = {
  chip: {
    id: 2,
    name: 'spec.pdf',
    kind: 'pdf',
    mimeType: 'application/pdf',
    data: 'JVBERi0xLjQ=',
    token: '[PDF #2: spec.pdf]',
    chipOnly: true,
  },
  text: '[PDF #2: spec.pdf]',
  content: [
    { type: 'text', text: '[PDF #2: spec.pdf]' },
    { type: 'file', data: 'JVBERi0xLjQ=', mimeType: 'application/pdf', filename: 'spec.pdf' },
  ],
  options: {},
};
const PASTE = {
  chip: {
    id: 3,
    name: 'Pasted text',
    kind: 'text',
    mimeType: 'text/plain',
    data: 'private one\nprivate two\nprivate three',
    token: '[Pasted text #3 +2 lines]',
    source: 'paste',
    chipOnly: true,
  },
  text: 'read this\n[Pasted text #3 +2 lines]',
  content: 'read this\n[Pasted text #3 +2 lines]',
  options: { pastedTexts: { 3: { id: 3, text: 'private one\nprivate two\nprivate three', source: 'paste' } } },
};
/** `page` sends the attachment `sent` alone behind a running turn of `scope`, and fails. */
function failAlone(page, scope, id, { chip, text, images, content, options }) {
  page.retainComposerSubmissionRecovery({ id, scope: 'pane', identity: scope, text: '', attachments: [chip] }, scope);
  const retry = { content, options: { ...options, id } };
  const shown = { id, kind: 'user', text, ...(images ? { images } : {}), submittedAt: 9 };
  const unsent = { ...shown, pending: true, accepted: false, queuedBehindTurn: true, steer: 'failed', retry };
  page.noteUnsentPrompt(unsent);
  page.keepUnsentPrompt(scope, unsent);
  return retry;
}
const written = () => new Promise((resolve) => setImmediate(resolve));
const shownTexts = (document) => [...document.querySelectorAll('.message.user')].map((row) => row.textContent);

test('a message stored as sent but unanswered comes back after a restart as its Not sent bubble, once', async (t) => {
  const mounted = await mountConversation(t, { rows: true });
  const { window, document, show, submits, click, frame } = mounted;
  const imageNotStored = {
    content: [
      { type: 'text', text: 'look at this' },
      { ...PICTURE.content[0], data: '' },
    ],
    options: { ...PICTURE.options, id: 'sub-3' },
  };
  // What the page before this one stored as it went, before this page read its storage.
  window.localStorage.setItem(
    DRAFTS_KEY,
    JSON.stringify([
      [
        'sess_restart',
        'typed since',
        [
          {
            id: 'sub-1',
            text: 'was on its way',
            at: 5,
            retry: { content: 'was on its way', options: { id: 'sub-1' } },
          },
        ],
      ],
      [
        'sess_landed',
        '',
        [{ id: 'sub-2', text: 'did arrive', at: 6, retry: { content: 'did arrive', options: { id: 'sub-2' } } }],
      ],
      ['sess_image', '', [{ id: 'sub-3', text: 'look at this', at: 7, images: PICTURE.images, retry: imageNotStored }]],
    ])
  );
  await show({ shown: 'sess_restart', selected: 'sess_restart' });
  await frame();
  assert.ok(shownTexts(document).some((text) => text.includes('was on its way')));
  assert.equal(mounted.input().value, 'typed since', 'the draft holds its own text alone');
  assert.equal(sendAgain(document).length, 1);
  await click(sendAgain(document)[0]);
  assert.deepEqual(
    submits.map(({ to, text, options }) => [to, text, options.id]),
    [['sess_restart', 'was on its way', 'sub-1']],
    'sent again under its own id: one that did arrive is answered, not posted twice'
  );
  assert.equal(sendAgain(document).length, 0);
  assert.ok(!stored(window).some(([scope, , sends]) => scope === 'sess_restart' && sends), 'and is stored no more');

  // The transcript holds the message: its bubble does not stand beside it.
  await show({
    shown: 'sess_landed',
    selected: 'sess_landed',
    lane: { items: [{ kind: 'user', id: 'sub-2', text: 'did arrive' }] },
  });
  await frame();
  assert.equal(sendAgain(document).length, 0);
  assert.equal(shownTexts(document).filter((text) => text.includes('did arrive')).length, 1);
  assert.ok(!stored(window).some(([scope]) => scope === 'sess_landed'));

  // Its picture went with the page: the words return to the editor rather than go out without it.
  await show({ shown: 'sess_image', selected: 'sess_image' });
  await frame();
  await click(sendAgain(document)[0]);
  assert.equal(submits.length, 1, 'nothing is sent without the picture');
  assert.equal(mounted.input().value, 'look at this');
});

test('a Not sent message outlives its pane, a switch and a reload until it is sent again', async (t) => {
  const mounted = await mountConversation(t, { rows: true });
  const { window, document, host, show, close, type, press, click, submits, frame, input } = mounted;
  host.submit = offline;
  await show({ shown: 'sess_kept', selected: 'sess_kept', lane: running });
  await type('do not lose me');
  await press();
  await frame();
  assert.equal(sendAgain(document).length, 1, 'the bubble says so');
  const { id } = submits[0].options;

  await show({ shown: 'sess_other', selected: 'sess_other' });
  await frame();
  assert.equal(sendAgain(document).length, 0, 'another conversation does not show it');
  await show({ shown: 'sess_kept', selected: 'sess_kept', lane: running });
  await frame();
  assert.equal(sendAgain(document).length, 1, 'the same pane, back from another conversation');

  await close();
  assert.equal((await import('./composer-draft.ts')).persistComposerDrafts(), true);
  assert.deepEqual(
    stored(window)
      .filter(([scope]) => scope === 'sess_kept')
      .map(([, text, sends]) => [text, sends.map((send) => [send.id, send.text, send.retry.content])]),
    [['', [[id, 'do not lose me', 'do not lose me']]]],
    'a reload finds it'
  );
  await show({ shown: 'sess_kept', selected: 'sess_kept' });
  await frame();
  assert.equal(sendAgain(document).length, 1, 'a pane mounted anew');
  assert.equal(input().value, '', 'and not in the editor as well');

  host.submit = async () => true;
  await click(sendAgain(document)[0]);
  assert.deepEqual([submits.length, submits.at(-1).text, submits.at(-1).options.id], [2, 'do not lose me', id]);
  await close();
  await show({ shown: 'sess_kept', selected: 'sess_kept' });
  await frame();
  assert.equal(sendAgain(document).length, 0, 'sent: it does not come back');
  assert.ok(!stored(window).some(([scope]) => scope === 'sess_kept'));
});

test('a send that fails while its conversation is not shown leaves its message there', async (t) => {
  const { document, host, show, type, press, click, frame, input } = await mountConversation(t, { rows: true });
  const answer = Promise.withResolvers();
  host.submit = () => answer.promise;
  await show({ shown: 'sess_away', selected: 'sess_away', lane: running });
  await type('sent, then left');
  await press();
  await show({ shown: 'sess_elsewhere', selected: 'sess_elsewhere' });
  await act(async () => answer.reject(new Error('PC offline')));
  await show({ shown: 'sess_away', selected: 'sess_away', lane: running });
  await frame();
  assert.equal(sendAgain(document).length, 1);
  await click(cancelButton(document));
  await frame();
  assert.equal(input().value, 'sent, then left', 'taken back into the empty editor');
  // The row eases out of the transcript.
  for (let turn = 0; turn < 60 && sendAgain(document).length; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await frame();
  }
  assert.equal(sendAgain(document).length, 0);
  await show({ shown: 'sess_elsewhere', selected: 'sess_elsewhere' });
  await show({ shown: 'sess_away', selected: 'sess_away', lane: running });
  await frame();
  assert.equal(sendAgain(document).length, 0, 'and gone from its bubble for good');
  assert.equal(input().value, 'sent, then left');
});

test('a picture or a PDF sent alone that failed outlives a reload, and goes out again whole', async (t) => {
  const mounted = await mountConversation(t, { rows: true });
  const { window, document, host, show, click, frame } = mounted;
  const profile = payloadProfile();
  const page = await import('./composer-draft.ts?page=alone-before');
  page.setParkedPayloadStore(profile.store);
  const picture = failAlone(page, 'sess_picture', 'sub-picture', PICTURE);
  const pdf = failAlone(page, 'sess_pdf', 'sub-pdf', PDF);
  await written();
  assert.equal(page.persistComposerDrafts(), true);

  const next = await import('./composer-draft.ts?page=alone-after');
  next.setParkedPayloadStore(profile.store);
  const [shownPicture] = next.unsentPromptsFor('sess_picture');
  const [shownPdf] = next.unsentPromptsFor('sess_pdf');
  assert.deepEqual([shownPicture?.id, shownPicture?.images], ['sub-picture', PICTURE.images], 'the picture’s bubble');
  assert.deepEqual([shownPdf?.id, shownPdf?.text], ['sub-pdf', PDF.text], 'the PDF’s bubble');
  const inStorage = JSON.stringify(stored(window));
  assert.ok(!inStorage.includes(PICTURE.chip.data) && !inStorage.includes(PDF.chip.data), 'no payload in the drafts');
  assert.deepEqual(next.storedPayloadIds(), new Set(profile.rows.keys()), 'a window that starts leaves these alone');
  assert.deepEqual(await next.unsentRetry(shownPicture), { ...picture, whole: true });
  assert.deepEqual(await next.unsentRetry(shownPdf), { ...pdf, whole: true });
  // It fails again and the page goes once more: still the same message.
  next.noteUnsentPrompt({ ...shownPicture, retry: picture });
  next.keepUnsentPrompt('sess_picture', { ...shownPicture, retry: picture });
  assert.equal(next.persistComposerDrafts(), true);
  const third = await import('./composer-draft.ts?page=alone-third');
  third.setParkedPayloadStore(profile.store);
  assert.deepEqual(await third.unsentRetry(third.unsentPromptsFor('sess_picture')[0]), { ...picture, whole: true });
  third.unsentPromptsFor('sess_pdf');
  third.releaseUnsentPrompt('sub-pdf');
  await written();
  assert.deepEqual([...profile.rows.values()], [PICTURE.chip.data], 'taken back: its payload goes');

  // The pane: the bubble shows across a switch, and Send again sends the picture under its id.
  const live = await import('./composer-draft.ts');
  live.setParkedPayloadStore(profile.store);
  t.after(() => live.setParkedPayloadStore(null));
  failAlone(live, 'sess_alone', 'sub-alone', PICTURE);
  await show({ shown: 'sess_elsewhere', selected: 'sess_elsewhere' });
  await show({ shown: 'sess_alone', selected: 'sess_alone' });
  await frame();
  assert.equal(sendAgain(document).length, 1);
  const contents = [];
  host.submit = async (content, options) => {
    contents.push([content, options.id]);
    return true;
  };
  await click(sendAgain(document)[0]);
  await act(written);
  assert.deepEqual(contents, [[PICTURE.content, 'sub-alone']]);
  assert.equal(sendAgain(document).length, 0);
});

test('where no payload can be kept (the phone), a picture sent alone still shows as not sent after a reload', async (t) => {
  await mountConversation(t);
  const page = await import('./composer-draft.ts?page=phone-before');
  failAlone(page, 'sess_phone', 'sub-phone', PICTURE);
  assert.equal(page.persistComposerDrafts(), true);
  const next = await import('./composer-draft.ts?page=phone-after');
  const [bubble] = next.unsentPromptsFor('sess_phone');
  assert.deepEqual([bubble?.id, bubble?.images], ['sub-phone', PICTURE.images]);
  assert.equal((await next.unsentRetry(bubble)).whole, false, 'it is never sent without its picture');
});

test('a pasted text or text file is never written to the phone; on the desktop it comes back whole', async (t) => {
  // This page is the phone's (catalog-storage-scope.ts).
  const { window } = await mountConversation(t);
  const page = await import('./composer-draft.ts?page=paste-before');
  const retry = failAlone(page, 'sess_paste', 'sub-paste', PASTE);
  const first = {
    id: 'sub-first',
    scope: 'pane',
    identity: 'draft:mx-paste',
    text: 'start',
    attachments: [PASTE.chip],
  };
  page.retainComposerSubmissionRecovery(first);
  page.rejectComposerSubmissionRecovery('sub-first');
  assert.equal(page.persistComposerDrafts(), true);
  assert.ok(!window.localStorage.getItem(DRAFTS_KEY).includes('private'), 'nothing of the paste is on the phone');

  const next = await import('./composer-draft.ts?page=paste-after');
  const [bubble] = next.unsentPromptsFor('sess_paste');
  assert.equal(bubble?.text, PASTE.text, 'the bubble names it');
  const held = await next.unsentRetry(bubble);
  assert.deepEqual([held.content, held.whole], ['read this', false], 'never sent without it; the words are left');
  const [returned] = next.takeRejectedComposerSubmissionRecoveries('pane', 'draft:mx-paste');
  assert.deepEqual([returned.text, returned.attachments[0].name], ['start', 'Pasted text']);
  await assert.rejects(next.readParkedPayload(returned.attachments[0].parked.id));

  const phone = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: undefined, configurable: true });
  try {
    assert.equal(page.persistComposerDrafts(), true);
  } finally {
    Object.defineProperty(globalThis, 'window', phone);
  }
  const desktop = await import('./composer-draft.ts?page=paste-desktop');
  assert.deepEqual(await desktop.unsentRetry(desktop.unsentPromptsFor('sess_paste')[0]), { ...retry, whole: true });
});

test('Send again whose picture is still read as the pane moves on sends nothing; the message waits where it was', async (t) => {
  const { document, host, show, click, frame, submits } = await mountConversation(t, { rows: true });
  const live = await import('./composer-draft.ts');
  const read = Promise.withResolvers();
  live.setParkedPayloadStore({ ...payloadProfile().store, read: () => read.promise });
  t.after(() => live.setParkedPayloadStore(null));
  const { data, ...chip } = PICTURE.chip;
  const parked = { id: 'page/slow', length: data.length, preview: { meta: '', chars: 0 } };
  const content = [{ ...PICTURE.content[0], data: '', payload: parked.id }];
  failAlone(live, 'sess_slow', 'sub-slow', { ...PICTURE, chip: { ...chip, data: '', parked }, content });
  await show({ shown: 'sess_slow', selected: 'sess_slow' });
  await frame();
  await click(sendAgain(document)[0]);
  await show({ shown: 'sess_next', selected: 'sess_next' });
  const contents = [];
  host.submit = async (sent) => {
    contents.push(sent);
    return true;
  };
  await act(async () => {
    read.resolve(data);
    await written();
  });
  assert.deepEqual(submits, [], 'never into the conversation shown now');

  await show({ shown: 'sess_slow', selected: 'sess_slow' });
  await frame();
  assert.equal(sendAgain(document).length, 1, 'still not sent, in its own conversation');
  await click(sendAgain(document)[0]);
  await act(written);
  assert.deepEqual(
    submits.map(({ to, options }) => [to, options.id]),
    [['sess_slow', 'sub-slow']]
  );
  assert.deepEqual(contents, [PICTURE.content]);
});

test('the first prompt of a New task, a picture alone, returns to its draft with the picture after a reload', async (t) => {
  await mountConversation(t);
  const profile = payloadProfile();
  const page = await import('./composer-draft.ts?page=task-before');
  page.setParkedPayloadStore(profile.store);
  const key = page.submissionRetryKey(['', ''], [PICTURE.chip]);
  page.retainComposerSubmissionRecovery({
    id: 'sub-task',
    scope: 'pane',
    identity: 'draft:mx-picture',
    text: '',
    attachments: [PICTURE.chip],
    submission: { id: 'sub-task', text: '', chips: 1, key },
  });
  page.noteUnsentPrompt({ id: 'sub-task', text: '', retry: { content: PICTURE.content } });
  await key;
  await written();
  assert.equal(page.persistComposerDrafts(), true);

  const next = await import('./composer-draft.ts?page=task-after');
  next.setParkedPayloadStore(profile.store);
  next.stashedComposerDraft('draft:mx-picture');
  const [returned] = next.takeRejectedComposerSubmissionRecoveries('pane', 'draft:mx-picture');
  assert.deepEqual(
    returned?.attachments.map(({ name, kind }) => [name, kind]),
    [['shot.png', 'image']]
  );
  assert.equal(await next.readParkedPayload(returned.attachments[0].parked.id), PICTURE.chip.data);
  assert.equal(next.takeSubmissionId('pane', 'draft:mx-picture', await key), 'sub-task', 'the same message');
});

test('an answer too long for the question that waits stays in the editor, and the question stays open', async (t) => {
  const { show, type, press, input, answers, submits, toasts } = await mountConversation(t, { rows: true });
  const args = { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] };
  const toolApproval = { id: 'ap-long', kind: 'question', name: 'ask_user', args, sessionId: 'sess_asks' };
  await show({ shown: 'sess_asks', selected: 'sess_asks', lane: { ...running, toolApproval } });
  const long = 'x'.repeat(4001);
  await type(long);
  await press();
  assert.deepEqual([answers, submits], [[], []], 'neither closed nor sent beside it');
  assert.equal(input().value, long);
  assert.match(JSON.stringify(toasts), /too long for the question \(up to 4000 characters\)/);
  await type('x'.repeat(4000));
  await press();
  assert.deepEqual(
    answers.map(({ id, decision }) => [id, decision.approved, decision.reply.length]),
    [['ap-long', true, 4000]]
  );
});

test('a page that goes during a send stores the message until the send is answered', async (t) => {
  const { window, host, show, type, press } = await mountConversation(t);
  const answer = Promise.withResolvers();
  host.submit = () => answer.promise;
  await show({ shown: 'sess_send', selected: 'sess_send' });
  await type('on its way');
  await press();
  await hide(window);
  const kept = () => stored(window).filter(([scope]) => scope === 'sess_send');
  assert.deepEqual(
    kept().map(([, text, sends]) => [text, sends.map((send) => [send.text, send.retry.content])]),
    [['', [['on its way', 'on its way']]]]
  );
  await act(async () => answer.resolve(true));
  assert.deepEqual(kept(), [], 'answered: stored nowhere, before any other hide');
});

test('the first prompt of a New task stored during its send returns to its draft under its own id', async (t) => {
  const { window } = await mountConversation(t);
  const page = await import('./composer-draft.ts?page=before');
  const key = page.textRetryKey(['', 'start here']);
  page.retainComposerSubmissionRecovery({
    id: 'sub-new',
    scope: 'pane',
    identity: 'draft:mx-1',
    text: 'start here',
    attachments: [],
    submission: { id: 'sub-new', text: 'start here', chips: 0, key },
  });
  page.stashComposerDraft('draft:mx-1', 'typed since');
  assert.equal(page.persistComposerDrafts(), true);

  const next = await import('./composer-draft.ts?page=after');
  assert.equal(next.stashedComposerDraft('draft:mx-1'), 'typed since');
  assert.deepEqual(
    next.takeRejectedComposerSubmissionRecoveries('pane', 'draft:mx-1').map(({ text }) => text),
    ['start here']
  );
  assert.equal(next.takeSubmissionId('pane', 'draft:mx-1', key), 'sub-new', 'a resend unchanged joins the first send');
  next.dropComposerDraft('draft:mx-1');
  assert.ok(!stored(window).some(([scope]) => scope === 'draft:mx-1'), 'sent or cleared: stored nowhere');
});
