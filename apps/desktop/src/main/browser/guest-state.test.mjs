import assert from 'node:assert/strict';
import test from 'node:test';

import { beginEdit, BrowserGuestStateStore } from './host-state.ts';

const guest = () => ({ id: Math.random() });

test('prompts and typed-in state end with the document, the renderer or the frame that owned them', () => {
  const store = new BrowserGuestStateStore();
  const page = guest();
  const record = store.for(page);
  const dialog = (sessionId) => ({ type: 'alert', message: 'x', defaultPrompt: '', openedAt: 0, sessionId });

  record.pendingDialog = dialog(undefined);
  record.userInput = true;
  record.actor = 'person';
  const action = store.agentActs(page);
  record.personDialogAnswerAt = 1;
  record.windowOpens.push({ url: 'https://pay.example/', userGesture: true, at: 1 });
  store.beginDocument(page, true);
  store.beginDocument(page);
  assert.ok(record.pendingDialog, 'a started navigation may still end as a download or be cancelled');
  assert.equal(record.userInput, true);
  assert.equal(record.actor, 'person');
  store.commitDocument(page);
  assert.equal(record.pendingDialog, null, 'the committed document has no dialog');
  assert.equal(record.userInput, false, 'nor anything typed into the old one');
  assert.equal(record.actor, undefined, "nobody has acted on the new document: the old one's gesture is gone");
  assert.equal(record.agentAction, action, 'the agent brought the page here: a file it now downloads by itself is his');
  store.personActed(page);
  assert.equal(record.agentAction, undefined);
  assert.equal(record.personDialogAnswerAt, undefined);
  assert.deepEqual(record.windowOpens, [], "nor the old document's window-open gestures");

  record.pendingDialog = dialog('frame-1');
  record.pendingFileChooser = { mode: 'selectSingle', sessionId: 'frame-1', openedAt: 0 };
  record.cdpSessions.set('frame-1', {});
  store.endTargetSession(page, 'frame-2');
  assert.ok(record.pendingDialog, "another frame's detach leaves it");
  store.endTargetSession(page, 'frame-1');
  assert.equal(record.pendingDialog, null, 'the detached frame took its dialog');
  assert.equal(record.pendingFileChooser, null);
  assert.equal(record.cdpSessions.has('frame-1'), false);

  record.pendingDialog = dialog(undefined);
  store.markCrashed(page, 'renderer crashed');
  assert.equal(record.pendingDialog, null, 'the dead renderer took its dialog');
});

test('crash marking records the fault once and clears on take', () => {
  const store = new BrowserGuestStateStore();
  const page = guest();
  store.for(page).refSet = { snapshotId: 'p1-s1' };
  assert.equal(store.takeCrashed(page), false);
  store.markCrashed(page, 'renderer crashed');
  assert.equal(store.for(page).fault, 'renderer crashed');
  assert.equal(store.for(page).refSet, undefined);
  assert.equal(store.takeCrashed(page), true);
  assert.equal(store.takeCrashed(page), false);
});

test('remembered secrets are redacted from guest text until forgotten', () => {
  const store = new BrowserGuestStateStore();
  const page = guest();
  const other = guest();
  store.rememberSecret(page, 'hunter2-secret');
  assert.doesNotMatch(store.redactText(page, 'password is hunter2-secret ok'), /hunter2-secret/);
  assert.match(store.redactText(other, 'password is hunter2-secret ok'), /hunter2-secret/);
  store.forgetSecret(page, 'hunter2-secret');
  assert.match(store.redactText(page, 'password is hunter2-secret ok'), /hunter2-secret/);
  assert.equal(store.for(page).sensitiveValues, undefined, 'forgetting the last secret releases the set');
});

test("a person's edit holds its document once taken, and only that document, turn or no turn", () => {
  const store = new BrowserGuestStateStore();
  const page = guest();
  const held = () => store.holdsUnfinishedWork(page, false);
  store.for(page).userInput = true;
  assert.equal(held(), false, 'a click or scroll is not work');

  const sent = beginEdit(store.for(page), 'userEdits');
  assert.equal(held(), false, 'not before the page took it');
  sent();
  assert.equal(held(), true);
  store.beginDocument(page, true);
  assert.equal(held(), true, 'an in-document move keeps it');
  store.beginDocument(page);
  assert.equal(held(), true, 'a navigation that only started keeps it');
  store.commitDocument(page);
  assert.equal(held(), false, 'a full navigation ends it');
  assert.equal(store.for(page).userInput, false);

  const late = beginEdit(store.for(page), 'userEdits');
  store.commitDocument(page);
  late();
  assert.equal(held(), false, 'an edit that left with the old document holds nothing');
});

test("the agent's own edits hold its page only while its session's turn is live, and are never the person's", () => {
  const store = new BrowserGuestStateStore();
  const page = guest();
  beginEdit(store.for(page), 'agentEdits')();
  assert.equal(store.holdsUnfinishedWork(page, true), true, 'running or waiting on the user');
  assert.equal(store.holdsUnfinishedWork(page, false), false, 'the turn ended');
  assert.equal(store.for(page).userEdits, false);
  store.commitDocument(page);
  assert.equal(store.holdsUnfinishedWork(page, true), false, 'a full navigation ends it');
});

test("a renderer crash ends the dead document's edits as a navigation does, an edit in flight included", () => {
  const store = new BrowserGuestStateStore();
  const page = guest();
  beginEdit(store.for(page), 'userEdits')();
  beginEdit(store.for(page), 'agentEdits')();
  const inFlight = beginEdit(store.for(page), 'agentEdits');
  store.markCrashed(page, 'renderer crashed');
  assert.equal(store.holdsUnfinishedWork(page, true), false);
  inFlight();
  assert.equal(store.holdsUnfinishedWork(page, true), false, 'the edit went with the dead renderer');
  assert.equal(store.takeCrashed(page), true, 'the crash is still reported');
});

test('a dialog, a file chooser or a sign-in secret holds the page; a person pressing in it does not', () => {
  const store = new BrowserGuestStateStore();
  const holds = (apply) => {
    const page = guest();
    apply(store.for(page), page);
    return store.holdsUnfinishedWork(page, false);
  };
  assert.equal(
    holds((record) => (record.userInput = true)),
    false
  );
  assert.equal(
    holds((record) => (record.pendingDialog = { type: 'alert', message: '', openedAt: 0 })),
    true
  );
  assert.equal(
    holds((record) => (record.pendingFileChooser = { mode: 'selectSingle', openedAt: 0 })),
    true
  );
  assert.equal(
    holds((_record, page) => store.rememberSecret(page, 'hunter2')),
    true
  );
  assert.equal(store.holdsUnfinishedWork(guest(), true), false, 'a page with no record holds nothing');
});
