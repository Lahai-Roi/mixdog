import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

// What the mounted Composer hands back, and to which conversation: the text typed across a switch, a Stop's prompt, a
// refused command, a steer message sent again, the rewind picker's prompts, and the line break of an Enter the IME takes.
const { restore } = installTestDom(null, {
  html: '<!doctype html><body><main></main></body>',
  jsdom: { pretendToBeVisual: true },
  expose: ['navigator', 'Node', 'Element', 'HTMLElement', 'MutationObserver', 'sessionStorage', 'localStorage'],
  globals: {
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  },
});
test.after(() => restore());
Object.defineProperty(window.navigator, 'userAgent', { value: 'Electron' });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.HTMLElement.prototype.scrollIntoView = () => {};

const toasts = [];
window.addEventListener('mixdog:desktop-toast', (event) => toasts.push(event.detail.text));
window.mixdogDesktop = {
  invokeCapability: async (request) => {
    if (request.capability === 'skillsStatus') return { value: { skills: [] } };
    return request.capability === 'getVoiceStatus' ? { value: { installed: false } } : { value: {} };
  },
  readCapabilities: async (requests) => requests.map(() => ({ ok: true, value: { skills: [] } })),
  searchProjectFiles: async () => [],
  rendererDiagnostic() {},
};

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Composer } = await import('./Composer.tsx');
const { SteerContext, useSteerActions } = await import('./steer-actions.ts');

const scopeProps = (id) => ({ historyScope: id, identityScope: id, recoveryScope: id, sessionId: id });
const baseProps = {
  turnBusy: false,
  commandBusy: false,
  transitioning: false,
  focusRequest: 0,
  projectScope: 'C:/project',
  hasConversation: true,
  provider: 'openai-oauth',
  model: 'test-model',
  effort: 'medium',
  fast: false,
  fastCapable: false,
  paneActive: true,
  submit: async () => true,
  abort: async () => ({}),
  invokeResult: (action) => action(),
  applySnapshot() {},
  onNewTask() {},
  onResumeSession() {},
  onOpenSessions() {},
  onOpenProjects() {},
  onOpenSettings() {},
  onOpenCommandSurface() {},
  dropTargetRef: { current: null },
};

const input = () => document.querySelector('textarea');
const typeText = (text) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(input(), text);
    input().dispatchEvent(new window.Event('input', { bubbles: true }));
  });
const chipCount = () => document.querySelectorAll('.composer-attachments > *').length;
const sendForm = () =>
  act(async () => {
    document
      .querySelector('form.composer')
      .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
const press = (init) =>
  act(async () => {
    input().dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });

function mount(t, element) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  return (props) => act(async () => root.render(element(props)));
}

test('text typed live in one session never shows in another, whether or not either lane is loaded', async (t) => {
  // As the pane's dock gives them: the session is the identity from the first frame, its id arrives with its lane.
  const render = mount(t, ({ id, loaded }) =>
    React.createElement(Composer, {
      ...baseProps,
      historyScope: id,
      identityScope: id,
      recoveryScope: id,
      sessionId: loaded ? id : '',
    })
  );
  // Cold A, typed into with focus in the field, to B without a blur.
  await render({ id: 'cold-a', loaded: false });
  input().focus();
  await typeText('000');
  await render({ id: 'cold-b', loaded: false });
  assert.equal(input().value, '', "A's text does not follow into B");
  await render({ id: 'cold-b', loaded: true });
  assert.equal(input().value, '', "nor once B's lane is read");
  await render({ id: 'cold-a', loaded: true });
  assert.equal(input().value, '000', 'A gets it back');
  // The mirror: warm A, typed into live, to a B whose lane is not read yet.
  input().focus();
  await typeText('000 again');
  await render({ id: 'cold-c', loaded: false });
  assert.equal(input().value, '', "warm A's text does not follow into cold C");
  await render({ id: 'cold-c', loaded: true });
  assert.equal(input().value, '');
  await render({ id: 'cold-a', loaded: true });
  assert.equal(input().value, '000 again');
});

test('after a draft becomes its session, the still-focused field opens the slash palette on the next key', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const render = mount(t, (id) => React.createElement(Composer, { ...baseProps, ...scopeProps(id) }));
  await render('draft:first-send');
  input().focus();
  noteDraftPromotion('first-send', 'first-send-session');
  await render('first-send-session');
  assert.equal(document.activeElement, input(), 'the field kept its focus');
  await typeText('/');
  assert.ok(document.querySelector('.slash-palette'), 'the slash palette opens without a click out and back');
});

test('a Stop answered after the composer moved to another session hands its prompt back to the stopped one', async (t) => {
  const answer = Promise.withResolvers();
  const render = mount(t, (id) =>
    React.createElement(Composer, { ...baseProps, turnBusy: true, abort: () => answer.promise, ...scopeProps(id) })
  );
  await render('stop-a');
  await press({ key: 'Escape' });
  await render('stop-b');
  await act(async () => {
    answer.resolve({
      aborted: true,
      restoreText: 'look at [Pasted text #1 +3 lines]',
      pastedTexts: { 1: { id: 1, text: 'one\ntwo\nthree\nfour', source: 'paste' } },
      restoredSubmissionIds: [],
    });
    await answer.promise;
  });
  assert.equal(input().value, '', "B's draft is not written");
  assert.equal(chipCount(), 0, 'no chip of A shows in B');
  await render('stop-a');
  assert.equal(input().value, 'look at');
  assert.equal(chipCount(), 1, 'the pasted text comes back with it');
  await render('stop-b');
  assert.equal(chipCount(), 0);
});

test('a refused slash command answered after the composer moved to another session goes back to its own', async (t) => {
  const refusal = Promise.withResolvers();
  const render = mount(t, (id) =>
    React.createElement(Composer, { ...baseProps, onInherit: () => refusal.promise, ...scopeProps(id) })
  );
  await render('slash-a');
  await typeText('/fork');
  await sendForm();
  assert.equal(input().value, '', 'the command left the editor while it runs');
  await render('slash-b');
  await act(async () => {
    refusal.resolve(false);
    await refusal.promise;
  });
  assert.equal(input().value, '', "B's draft is not written");
  await render('slash-a');
  assert.equal(input().value, '/fork', 'A gets its command back');
});

/** A paste long enough to become a card. */
const paste = (letter = 'x') =>
  act(async () => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        files: [],
        types: ['text/plain'],
        getData: (type) => (type === 'text/plain' ? letter.repeat(1001) : ''),
      },
    });
    input().dispatchEvent(event);
  });

/** A composer whose `/fork` waits for `refuse()`; `render` takes the scopes it shows. */
function mountRefusing(t) {
  const refusal = Promise.withResolvers();
  const render = mount(t, (props) =>
    React.createElement(Composer, {
      ...baseProps,
      promptHistoryList: ['an earlier prompt'],
      onInherit: () => refusal.promise,
      ...props,
    })
  );
  const refuse = () =>
    act(async () => {
      refusal.resolve(false);
      await refusal.promise;
    });
  return { render, refuse };
}

test('a refused slash command comes back before what was typed and pasted meanwhile, with its own chips', async (t) => {
  const { render, refuse } = mountRefusing(t);
  await render(scopeProps('slash-joined'));
  await paste();
  await typeText('/fork');
  await sendForm();
  assert.equal(input().value, '');
  assert.equal(chipCount(), 0);
  await typeText('typed since');
  await paste();
  await refuse();
  assert.equal(input().value, '/fork\ntyped since');
  assert.equal(chipCount(), 2);
});

test('a refused slash command keeps its chips when newer ones took their places', async (t) => {
  const { render, refuse } = mountRefusing(t);
  await render(scopeProps('slash-full'));
  for (let count = 0; count < 5; count += 1) await paste();
  await typeText('/fork');
  await sendForm();
  for (let count = 0; count < 5; count += 1) await paste('y');
  await refuse();
  assert.equal(chipCount(), 10);
});

test('a slash command refused during a history walk keeps the paste waiting behind the recalled prompt', async (t) => {
  const { render, refuse } = mountRefusing(t);
  await render(scopeProps('slash-walk'));
  await typeText('/fork');
  await sendForm();
  await paste();
  await press({ key: 'ArrowUp' });
  assert.equal(input().value, 'an earlier prompt');
  await refuse();
  assert.equal(input().value, '/fork');
  assert.equal(chipCount(), 1);
});

test('a command refused in one New task does not land in another of the same pane, and waits for its own', async (t) => {
  const { render, refuse } = mountRefusing(t);
  const draft = (id, recoveryScope) => ({
    historyScope: 'new-task:local',
    identityScope: `draft:${id}`,
    recoveryScope,
    sessionId: '',
  });
  await render(draft('refused-a', 'draft-pane'));
  await paste();
  await typeText('/fork');
  await sendForm();
  await typeText('since');
  await paste();
  await render(draft('refused-b', 'draft-pane'));
  await refuse();
  assert.equal(input().value, '');
  assert.equal(chipCount(), 0);
  // The pane was another session's meanwhile, so the draft shows under a new recovery scope.
  await render(draft('refused-a', 'draft-pane-again'));
  assert.equal(input().value, '/fork\nsince');
  assert.equal(chipCount(), 2);
});

test('a command refused after its composer went away opens with it, beside the chips parked there', async (t) => {
  const refusal = Promise.withResolvers();
  const render = mount(t, (shown) =>
    shown
      ? React.createElement(Composer, { ...baseProps, onInherit: () => refusal.promise, ...scopeProps('slash-gone') })
      : null
  );
  await render(true);
  await paste();
  await typeText('/fork');
  await sendForm();
  await paste();
  await render(false);
  await act(async () => {
    refusal.resolve(false);
    await refusal.promise;
  });
  await render(true);
  assert.equal(input().value, '/fork');
  assert.equal(chipCount(), 2);
});

test('a paste waiting behind a recalled prompt survives a new history scope', async (t) => {
  const { render } = mountRefusing(t);
  const scoped = (historyScope) => ({ ...scopeProps('draft:staged'), sessionId: '', historyScope });
  await render(scoped('new-task:local'));
  await paste();
  await press({ key: 'ArrowUp' });
  assert.equal(chipCount(), 0);
  await render(scoped('new-task:C:/other'));
  assert.equal(input().value, '');
  assert.equal(chipCount(), 1);
  // A recalled prompt with nothing behind it is the draft.
  await press({ key: 'Escape' });
  await act(async () => document.querySelector('.attachment-card-remove').click());
  await press({ key: 'ArrowUp' });
  await render(scoped('new-task:local'));
  assert.equal(input().value, 'an earlier prompt');
});

test('leaving a conversation during a history walk parks the paste, not the recalled prompt', async (t) => {
  const { render } = mountRefusing(t);
  await render(scopeProps('walk-a'));
  input().focus();
  await paste();
  await press({ key: 'ArrowUp' });
  await render(scopeProps('walk-b'));
  assert.equal(input().value, '');
  assert.equal(chipCount(), 0);
  await render(scopeProps('walk-a'));
  assert.equal(input().value, '');
  assert.equal(chipCount(), 1);
});

test('a paste waiting behind a recalled prompt goes with its draft into the session', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const { render } = mountRefusing(t);
  await render({ ...scopeProps('draft:walk-sent'), sessionId: '' });
  input().focus();
  await paste();
  await press({ key: 'ArrowUp' });
  noteDraftPromotion('walk-sent', 'walk-sent-session');
  await render(scopeProps('walk-sent-session'));
  assert.equal(input().value, '');
  assert.equal(chipCount(), 1);
});

test('a line break is in the message sent, or the draft left, before the next frame', async (t) => {
  const sent = [];
  const render = mount(t, (id) =>
    React.createElement(Composer, {
      ...baseProps,
      ...scopeProps(id),
      submit: async (content) => {
        sent.push(content);
        return true;
      },
    })
  );
  await render('break-send');
  await typeText('one two');
  input().setSelectionRange(4, 4);
  await act(async () => {
    input().dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    );
    document
      .querySelector('form.composer')
      .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(sent, ['one \ntwo']);
});

test('a steer message whose resend failed again goes out from the editor under its own id', async (t) => {
  const refusal = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const failed = {
    kind: 'user',
    id: 'f1',
    text: 'steer words',
    steer: 'failed',
    steerLocal: true,
    retry: { content: 'steer words', options: { id: 'desktop-submit-f1', displayText: 'steer words' } },
  };
  const view = {};
  function Pane() {
    const { context } = useSteerActions({
      steerItems: [failed],
      turnId: 'turn-1',
      sessionId: 'steer-a',
      invokeResult: (action) => action(),
      applySnapshot() {},
      submit: () => refusal.promise,
      answerQuestion: { current: null },
      onTaken() {},
    });
    view.actions = context.actions;
    return React.createElement(
      SteerContext.Provider,
      { value: context },
      React.createElement(Composer, {
        ...baseProps,
        ...scopeProps('steer-a'),
        submit: async (_content, options) => {
          sent.resolve(options.id);
          return true;
        },
      })
    );
  }
  const render = mount(t, () => React.createElement(Pane));
  await render();
  await act(async () => {
    view.actions.retry('f1');
    refusal.reject(new Error('connection interrupted'));
    await refusal.promise.catch(() => {});
  });
  assert.equal(input().value, 'steer words', 'the message is back in the editor');
  let sentId;
  await act(async () => {
    document
      .querySelector('form.composer')
      .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    sentId = await sent.promise;
  });
  assert.equal(sentId, 'desktop-submit-f1', 'an earlier attempt that landed is acknowledged, not posted twice');
});

test('Esc Esc asks the stored history even when the rows held show no prompt, and again after an empty answer', async (t) => {
  let stored = [];
  const answers = [];
  window.mixdogDesktop.listRewindTargets = () => {
    const answer = Promise.resolve({ data: stored });
    answers.push(answer);
    return answer;
  };
  t.after(() => {
    delete window.mixdogDesktop.listRewindTargets;
  });
  const render = mount(t, () =>
    React.createElement(Composer, { ...baseProps, ...scopeProps('rewind-a'), userMessages: [] })
  );
  await render();
  const now = Date.now;
  Date.now = () => 5_000;
  t.after(() => {
    Date.now = now;
  });
  const escEsc = () =>
    act(async () => {
      const asked = answers.length;
      for (let count = 0; count < 2; count += 1) {
        input().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
      assert.equal(answers.length, asked + 1, 'the second Esc asks the stored history');
      await answers.at(-1);
    });
  await escEsc();
  assert.equal(document.querySelector('.message-selector'), null);
  assert.ok(toasts.includes('No message to jump back to.'), 'an empty history says so');
  stored = [{ position: 'p1', text: 'an earlier prompt' }];
  await escEsc();
  assert.match(document.querySelector('.message-selector')?.textContent ?? '', /an earlier prompt/);
});

test('Esc Esc over a draft opens the picker and keeps the draft; a pick opens the undo preview', async (t) => {
  const { MessageUndoProvider } = await import('./message-undo.tsx');
  const previews = [];
  window.mixdogDesktop.listRewindTargets = async () => ({ data: [{ position: 'p1', text: 'an earlier prompt' }] });
  window.mixdogDesktop.previewUndo = (sessionId, position) => {
    previews.push([sessionId, position]);
    return new Promise(() => {});
  };
  window.mixdogDesktop.undoToPoint = async () => ({});
  const now = Date.now;
  Date.now = () => 5_000;
  t.after(() => {
    Date.now = now;
    delete window.mixdogDesktop.listRewindTargets;
    delete window.mixdogDesktop.previewUndo;
    delete window.mixdogDesktop.undoToPoint;
  });
  const render = mount(t, () =>
    React.createElement(
      MessageUndoProvider,
      { steer: null, sessionId: 'undo-a', enabled: true },
      React.createElement(Composer, { ...baseProps, ...scopeProps('undo-a'), userMessages: [] })
    )
  );
  await render();
  await typeText('a draft in progress');
  await press({ key: 'Escape' });
  await press({ key: 'Escape' });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(input().value, 'a draft in progress', 'Esc Esc no longer clears the draft');
  assert.match(document.querySelector('.message-selector')?.textContent ?? '', /an earlier prompt/);
  await press({ key: 'Enter' });
  assert.deepEqual(previews, [['undo-a', 'p1']], 'the pick asks for the undo preview, not the old rewind');
  assert.equal(document.querySelector('[role="alertdialog"] h2')?.textContent, 'Undo');
  assert.equal(input().value, 'a draft in progress');
});

test('Esc Esc clears a draft when the conversation has no earlier prompt, though the host can list them', async (t) => {
  window.mixdogDesktop.listRewindTargets = async () => ({ data: [] });
  const now = Date.now;
  Date.now = () => 5_000;
  t.after(() => {
    Date.now = now;
    delete window.mixdogDesktop.listRewindTargets;
  });
  const render = mount(t, () =>
    React.createElement(Composer, { ...baseProps, ...scopeProps('clear-a'), userMessages: [] })
  );
  await render();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await typeText('a draft to throw away');
  await press({ key: 'Escape' });
  await press({ key: 'Escape' });
  assert.equal(input().value, '');
  assert.equal(document.querySelector('.message-selector'), null);
});

test('while an undo holds the conversation, no key recalls history into the draft or clears it', async (t) => {
  const { MessageUndoProvider } = await import('./message-undo.tsx');
  const now = Date.now;
  Date.now = () => 5_000;
  t.after(() => {
    Date.now = now;
  });
  const render = mount(t, (pendingUndo) =>
    React.createElement(
      MessageUndoProvider,
      { steer: null, sessionId: 'locked-a', enabled: true, pendingUndo },
      React.createElement(Composer, {
        ...baseProps,
        ...scopeProps('locked-a'),
        userMessages: [],
        promptHistoryList: ['an earlier prompt'],
      })
    )
  );
  const stopping = { opId: 'op-locked', position: 'p1', mode: 'conversationOnly', phase: 'stopping' };
  await render(stopping);
  await press({ key: 'ArrowUp' });
  assert.equal(input().value, '', 'history is not recalled');
  await render(null);
  await typeText('a draft in progress');
  await render(stopping);
  await press({ key: 'Escape' });
  await press({ key: 'Escape' });
  assert.equal(input().value, 'a draft in progress', 'Esc Esc does not clear it');
});

test('an Enter the IME takes (Windows: key Process, code Enter) commits without a line break', async (t) => {
  const sent = [];
  const render = mount(t, () =>
    React.createElement(Composer, {
      ...baseProps,
      ...scopeProps('ime-a'),
      submit: async (content) => {
        sent.push(content);
        return true;
      },
    })
  );
  await render();
  input().focus();
  await act(async () => input().dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })));
  await typeText('안녕');
  await press({ key: 'Process', code: 'Enter', keyCode: 229 });
  await act(async () => input().dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true })));
  const lineBreak = new window.InputEvent('beforeinput', {
    inputType: 'insertLineBreak',
    bubbles: true,
    cancelable: true,
  });
  await act(async () => input().dispatchEvent(lineBreak));
  assert.equal(lineBreak.defaultPrevented, true, 'no blank line follows the commit');
  assert.deepEqual(sent, []);
  await press({ key: 'Enter', code: 'Enter', keyCode: 13 });
  assert.deepEqual(sent, ['안녕'], 'the next Enter sends the committed text');
});

const nextTask = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const compose = (type, data) =>
  act(async () => input().dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data })));

test('Shift+Enter on a composing syllable breaks the line once, after the IME commits it', async (t) => {
  const render = mount(t, (id) => React.createElement(Composer, { ...baseProps, ...scopeProps(id) }));
  await render('ime-newline');
  input().focus();
  await compose('compositionstart', '');
  await typeText('안녕하세요');
  await press({ key: 'Process', code: 'Enter', keyCode: 229, shiftKey: true });
  // Windows delivers the commit in a later task than the keydown.
  await nextTask();
  assert.equal(input().value, '안녕하세요', 'the open composition is left as it is');
  await compose('compositionend', '요');
  const lineBreak = new window.InputEvent('beforeinput', {
    inputType: 'insertLineBreak',
    bubbles: true,
    cancelable: true,
  });
  await act(async () => input().dispatchEvent(lineBreak));
  await act(async () =>
    input().dispatchEvent(new window.KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }))
  );
  await nextTask();
  assert.equal(lineBreak.defaultPrevented, true, "the IME's own line break is not added");
  assert.equal(input().value, '안녕하세요\n');
  assert.equal(input().selectionStart, '안녕하세요\n'.length, 'the caret is on the new line');

  // Chromium's other order: the committing keydown, then the same Enter again once committed.
  await compose('compositionstart', '');
  await typeText('안녕하세요\n네');
  await press({ key: 'Enter', code: 'Enter', isComposing: true, shiftKey: true });
  await compose('compositionend', '네');
  await press({ key: 'Enter', code: 'Enter', shiftKey: true });
  await act(async () =>
    input().dispatchEvent(new window.KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }))
  );
  await nextTask();
  assert.equal(input().value, '안녕하세요\n네\n', 'one press, one line break');
  await press({ key: 'Enter', code: 'Enter', shiftKey: true });
  await nextTask();
  assert.equal(input().value, '안녕하세요\n네\n\n', 'the next press breaks the line again');

  // A switch to another conversation before the commit, the field still focused.
  await compose('compositionstart', '');
  await typeText('안녕하세요\n네\n\n다');
  await press({ key: 'Process', code: 'Enter', keyCode: 229, shiftKey: true });
  await render('ime-newline-b');
  assert.equal(document.activeElement, input());
  assert.equal(input().value, '');
  await compose('compositionstart', '');
  await typeText('B');
  await compose('compositionend', 'B');
  await nextTask();
  assert.equal(input().value, 'B', "A's line break does not follow into B");
});

/** A New task and a session of one pane, which share its transcript namespace. */
const paneDraft = (id, recoveryScope) => ({
  historyScope: 'new-task:local',
  identityScope: `draft:${id}`,
  recoveryScope,
  sessionId: '',
});
const paneSession = (id, recoveryScope) => ({ ...scopeProps(id), recoveryScope });

/** A composer whose first send waits for `fail()`. */
function mountFailing(t) {
  const answer = Promise.withResolvers();
  const submit = () => answer.promise;
  const render = mount(t, (props) => React.createElement(Composer, { ...baseProps, submit, ...props }));
  const fail = () =>
    act(async () => {
      answer.reject(new Error('connection interrupted'));
      await answer.promise.catch(() => {});
    });
  return { render, fail };
}

for (const [name, from, to] of [
  ['a New task, with a session of the same pane open', paneDraft('own-a', 'own-1'), paneSession('own-b', 'own-1')],
  [
    'a session, with another under the same namespace open',
    paneSession('own-c', 'own-2'),
    paneSession('own-d', 'own-2'),
  ],
  ['a session, with a New task of the same pane open', paneSession('own-e', 'own-3'), paneDraft('own-f', 'own-3')],
]) {
  test(`a failed send returns only where it was typed: ${name}`, async (t) => {
    const { render, fail } = mountFailing(t);
    await render(from);
    await typeText('my prompt');
    await sendForm();
    await render(to);
    await fail();
    assert.equal(input().value, '');
    await render(from);
    assert.equal(input().value, 'my prompt');
  });
}

test('another New task of the pane becoming a session takes no prompt of this one', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const { render, fail } = mountFailing(t);
  await render(paneDraft('kept-a', 'kept'));
  await typeText('my prompt');
  await sendForm();
  await render(paneDraft('kept-b', 'kept'));
  noteDraftPromotion('kept-b', 'kept-b-session');
  await render(paneSession('kept-b-session', 'kept'));
  await fail();
  assert.equal(input().value, '');
  await render(paneDraft('kept-a', 'kept'));
  assert.equal(input().value, 'my prompt');
});

test('deleting a session keeps the refused prompt of a New task that shared its namespace', async () => {
  const { forgetComposerScope, takeRejectedComposerSubmissionRecoveries } = await import('./composer-draft.ts');
  const { parkComposerRecovery } = await import('./use-composer-submission.ts');
  parkComposerRecovery('gone-session', 'the draft’s', [], 'draft:gone-a');
  parkComposerRecovery('gone-session', 'the session’s', [], 'gone-session');
  forgetComposerScope('gone-session');
  const left = (identity) => takeRejectedComposerSubmissionRecoveries('gone-session', identity).map(({ text }) => text);
  assert.deepEqual(left('gone-session'), []);
  assert.deepEqual(left('draft:gone-a'), ['the draft’s']);
});

for (const refused of ['before', 'after']) {
  test(`a follow-up left in a New task that becomes its session unseen is there once it is opened, a refusal ${refused} that included`, async (t) => {
    const { noteDraftPromotion, stashComposerTags, takeStashedComposerTags } = await import('./composer-draft.ts');
    const { render, refuse } = mountRefusing(t);
    const id = `unseen-${refused}`;
    const session = `${id}-session`;
    await render(paneDraft(id, 'unseen-pane'));
    await paste();
    await typeText('/fork');
    await sendForm();
    await typeText('follow-up');
    await paste();
    await render(paneSession('unseen-other', 'unseen-pane'));
    stashComposerTags(`draft:${id}`, ['member']);
    if (refused === 'before') await refuse();
    noteDraftPromotion(id, session);
    if (refused === 'after') await refuse();
    assert.equal(input().value, '');
    assert.equal(chipCount(), 0);
    assert.deepEqual(takeStashedComposerTags(session), ['member']);
    for (let visit = 0; visit < 2; visit += 1) {
      await render(paneSession(session, 'unseen-ns'));
      assert.equal(input().value, '/fork\nfollow-up');
      assert.equal(chipCount(), 2);
      await render(paneSession('unseen-other', 'unseen-pane'));
      assert.equal(input().value, '');
    }
  });
}

test('a New task opened under the id of one that became a session is not that session', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const { render } = mountRefusing(t);
  await render(paneDraft('reused', 'reused-pane'));
  noteDraftPromotion('reused', 'reused-session');
  await render(paneSession('reused-session', 'reused-pane'));
  await render(paneDraft('reused', 'reused-next'));
  await typeText('another task');
  await render(paneSession('reused-session', 'reused-pane'));
  assert.equal(input().value, '');
  await render(paneDraft('reused', 'reused-next'));
  assert.equal(input().value, 'another task');
});

const { nextComposerSubmissionId } = await import('./composer-draft.ts');
const PASTED = { 1: { id: 1, text: 'one\ntwo\nthree\nfour', source: 'paste' } };
const RETURNED = 'returned [Pasted text #1 +3 lines]';

/** One composer with every road a prompt comes back by; each returns 'returned' (with a paste, `chips` of them). */
function mountRoads(t) {
  const answer = Promise.withResolvers();
  const settle = (value) =>
    act(async () => {
      answer.resolve(value);
      await answer.promise;
    });
  const view = {};
  const failed = {
    kind: 'user',
    id: 'r1',
    text: RETURNED,
    steer: 'failed',
    steerLocal: true,
    retry: { content: RETURNED, options: { id: 'desktop-submit-r1', pastedTexts: PASTED } },
  };
  function Pane(props) {
    const { context } = useSteerActions({
      steerItems: [failed],
      turnId: 'turn-1',
      sessionId: props.sessionId,
      recoveryScope: props.recoveryScope,
      invokeResult: (action) => action(),
      applySnapshot() {},
      submit: () => answer.promise,
      answerQuestion: { current: null },
      onTaken() {},
    });
    view.actions = context.actions;
    return React.createElement(
      SteerContext.Provider,
      { value: context },
      React.createElement(Composer, {
        ...baseProps,
        turnBusy: true,
        promptHistoryList: ['an earlier prompt'],
        abort: () => answer.promise,
        ...props,
      })
    );
  }
  const render = mount(t, (props) => React.createElement(Pane, props));
  const offer = { id: `restore-${nextComposerSubmissionId()}`, text: 'returned', device: 'desktop-1', at: 1 };
  offer.ids = [offer.id.slice('restore-'.length)];
  let shown;
  return {
    view,
    show: (props) => {
      shown = props;
      return render(props);
    },
    roads: {
      stop: {
        chips: 1,
        start: () => press({ key: 'Escape' }),
        land: () => settle({ aborted: true, restoreText: RETURNED, pastedTexts: PASTED, restoredSubmissionIds: [] }),
      },
      'steer edit': { chips: 1, start: () => {}, land: () => act(async () => view.actions.edit('r1')) },
      'steer retry': {
        chips: 1,
        start: () => act(async () => view.actions.retry('r1')),
        land: () => settle(false),
      },
      'prompt restore': { chips: 0, start: () => {}, land: () => render({ ...shown, promptRestore: offer }) },
    },
  };
}

for (const road of ['stop', 'steer edit', 'steer retry', 'prompt restore']) {
  const id = road.replace(' ', '-');

  test(`${road}: a prompt that comes back during a history walk joins the draft waiting behind it`, async (t) => {
    const { show, roads } = mountRoads(t);
    await show(scopeProps(`walked-${id}`));
    await paste();
    await roads[road].start();
    await press({ key: 'ArrowUp' });
    assert.equal(input().value, 'an earlier prompt');
    await roads[road].land();
    assert.equal(input().value, 'returned');
    assert.equal(chipCount(), 1 + roads[road].chips);
  });

  test(`${road}: a prompt that comes back waits for the open composition to end`, async (t) => {
    const { show, roads } = mountRoads(t);
    await show(scopeProps(`composed-${id}`));
    await roads[road].start();
    input().focus();
    let blurs = 0;
    input().addEventListener('blur', () => {
      blurs += 1;
    });
    await compose('compositionstart', '');
    await typeText('하');
    await roads[road].land();
    await nextTask();
    assert.equal(input().value, '하');
    assert.equal(chipCount(), 0);
    await typeText('한');
    input().setSelectionRange(0, 0);
    await compose('compositionend', '한');
    assert.equal(input().value, 'returned\n한');
    assert.equal(chipCount(), roads[road].chips);
    assert.equal(input().selectionStart, 'returned\n'.length, 'the caret stays in the words typed');
    assert.equal(blurs, 0);
  });
}

for (const road of ['stop', 'steer edit', 'steer retry']) {
  test(`${road}: a ninth chip comes back, and the notice says what is over`, async (t) => {
    const { show, roads } = mountRoads(t);
    await show(scopeProps(`ninth-${road.replace(' ', '-')}`));
    await roads[road].start();
    for (let count = 0; count < 8; count += 1) await paste();
    toasts.length = 0;
    await roads[road].land();
    assert.equal(chipCount(), 9);
    assert.ok(toasts.some((text) => /8/.test(text)));
  });
}

test('a command refused during a composition waits for its conversation across a switch and an unmount', async (t) => {
  const refusal = Promise.withResolvers();
  const render = mount(t, (id) =>
    id ? React.createElement(Composer, { ...baseProps, onInherit: () => refusal.promise, ...scopeProps(id) }) : null
  );
  await render('ime-return-a');
  await typeText('/fork');
  await sendForm();
  input().focus();
  await compose('compositionstart', '');
  await typeText('하');
  await act(async () => {
    refusal.resolve(false);
    await refusal.promise;
  });
  assert.equal(input().value, '하');
  await render('ime-return-b');
  assert.equal(input().value, '');
  await render('');
  await render('ime-return-a');
  assert.equal(input().value, '/fork\n하');
});

test('a send that ends the composition takes only what was typed; the prompt waiting for it follows', async (t) => {
  const refusal = Promise.withResolvers();
  const sent = [];
  const landed = Promise.withResolvers();
  const render = mount(t, () =>
    React.createElement(Composer, {
      ...baseProps,
      ...scopeProps('ime-send-return'),
      onInherit: () => refusal.promise,
      submit: async (content) => {
        sent.push(content);
        landed.resolve();
        return true;
      },
    })
  );
  await render();
  await typeText('/fork');
  await sendForm();
  await paste();
  input().focus();
  await compose('compositionstart', '');
  await typeText('한');
  await act(async () => {
    refusal.resolve(false);
    await refusal.promise;
  });
  await act(async () => {
    document
      .querySelector('form.composer')
      .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await landed.promise;
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^한\n\[Pasted text #1/);
  assert.equal(input().value, '/fork');
  assert.equal(chipCount(), 0);
});

test('a line break in a recalled prompt is an edit: it is what a switch parks', async (t) => {
  const { render } = mountRefusing(t);
  await render(scopeProps('edited-a'));
  input().focus();
  await press({ key: 'ArrowUp' });
  await nextTask();
  input().setSelectionRange(3, 3);
  await press({ key: 'Enter', shiftKey: true });
  await render(scopeProps('edited-b'));
  await render(scopeProps('edited-a'));
  assert.equal(input().value, 'an \nearlier prompt');
});

test('the caret follows a line break at once, and a key after it stays behind it', async (t) => {
  const { render } = mountRefusing(t);
  await render(scopeProps('caret-a'));
  await typeText('one two');
  input().focus();
  input().setSelectionRange(3, 3);
  await act(async () => {
    input().dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    );
    assert.equal(input().selectionStart, 4);
    input().setRangeText('x', 4, 4, 'end');
    input().dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await nextTask();
  assert.equal(input().value, 'one\nx two');
  assert.equal(input().selectionStart, 5);
});

test('Tab on a slash command puts it in the field at once', async (t) => {
  const { render } = mountRefusing(t);
  await render(scopeProps('tab-a'));
  input().focus();
  await typeText('/for');
  await act(async () => {
    input().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(input().value, '/fork ');
  });
});

for (const first of ['answer', 'offer']) {
  test(`a prompt stopped in a New task that became its session comes back once, the ${first} first`, async (t) => {
    const { noteDraftPromotion } = await import('./composer-draft.ts');
    const answer = Promise.withResolvers();
    const render = mount(t, (props) =>
      React.createElement(Composer, { ...baseProps, turnBusy: true, abort: () => answer.promise, ...props })
    );
    const submission = nextComposerSubmissionId();
    const id = `restore-${submission}`;
    const settle = () =>
      act(async () => {
        answer.resolve({ aborted: true, restoreText: 'stopped', restoreId: id, restoredSubmissionIds: [submission] });
        await answer.promise;
      });
    await render(paneDraft(`once-${first}`, `once-pane-${first}`));
    await press({ key: 'Escape' });
    if (first === 'answer') await settle();
    noteDraftPromotion(`once-${first}`, `once-session-${first}`);
    await render({
      ...paneSession(`once-session-${first}`, `once-pane-${first}`),
      promptRestore: { id, ids: [submission], text: 'stopped', device: 'desktop-1', at: 1 },
    });
    if (first === 'offer') await settle();
    assert.equal(input().value, 'stopped');
  });
}

/** A payload store in memory: what is parked leaves its chips as in the app. */
function memoryPayloads() {
  const held = new Map();
  let sequence = 0;
  return {
    held,
    write: async (data) => {
      const id = `payload-${++sequence}`;
      held.set(id, data);
      return id;
    },
    read: async (id) => held.get(id),
    has: async (id) => held.has(id),
    remove: async (id) => {
      held.delete(id);
    },
    preview: async () => ({ meta: '', chars: 0 }),
  };
}

const storedDrafts = () => Object.fromEntries(JSON.parse(localStorage.getItem('mixdog.composer-drafts') ?? '[]'));
const hidePage = () => act(async () => window.dispatchEvent(new window.Event('pagehide')));

/** A composer whose every send waits for its `answers` entry. */
function mountAnswered(t) {
  const sends = [];
  const submit = (content, options) => {
    const answer = Promise.withResolvers();
    sends.push({ content, id: options.id, answer });
    return answer.promise;
  };
  const render = mount(t, (props) => React.createElement(Composer, { ...baseProps, submit, ...props }));
  const settle = (index, accepted) =>
    act(async () => {
      sends[index].answer.resolve(accepted);
      await sends[index].answer.promise;
    });
  return { sends, render, settle };
}

for (const refused of ['before', 'after']) {
  test(`a retry id stays with its conversation, refused ${refused} the switch: another sending the same text has its own`, async (t) => {
    const { sends, render, settle } = mountAnswered(t);
    await render(scopeProps(`retry-a-${refused}`));
    await typeText('continue');
    await sendForm();
    if (refused === 'before') await settle(0, false);
    await render(scopeProps(`retry-b-${refused}`));
    if (refused === 'after') await settle(0, false);
    await typeText('continue');
    await sendForm();
    assert.notEqual(sends[1].id, sends[0].id);
    await settle(1, true);
    for (let visit = 0; visit < 2; visit += 1) {
      await render(scopeProps(`retry-a-${refused}`));
      assert.equal(input().value, 'continue');
      await render(scopeProps(`retry-b-${refused}`));
      assert.equal(input().value, '');
    }
    await render(scopeProps(`retry-a-${refused}`));
    await sendForm();
    assert.equal(sends[2].id, sends[0].id);
    await settle(2, true);
    await typeText('continue');
    await sendForm();
    assert.notEqual(sends[3].id, sends[0].id, 'a message that landed gives its id to no other');
    await settle(3, true);
  });
}

test('a retry id follows a New task into the session it becomes', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const { sends, render, settle } = mountAnswered(t);
  await render(paneDraft('retry-draft', 'retry-pane'));
  await typeText('continue');
  await sendForm();
  await settle(0, false);
  noteDraftPromotion('retry-draft', 'retry-session');
  await render(paneSession('retry-session', 'retry-pane'));
  await sendForm();
  assert.equal(sends[1].id, sends[0].id);
  await settle(1, true);
});

test('a message returned with its payload in the store keeps its id when sent again unchanged', async (t) => {
  const { setParkedPayloadStore } = await import('./composer-draft.ts');
  const payloads = memoryPayloads();
  setParkedPayloadStore(payloads);
  t.after(() => setParkedPayloadStore(null));
  const sent = Promise.withResolvers();
  const submit = async (_content, options) => {
    sent.resolve(options.id);
    return true;
  };
  const { show, roads } = mountRoads(t);
  await show({ ...scopeProps('stored-a'), submit });
  await roads['steer retry'].start();
  await show({ ...scopeProps('stored-b'), submit });
  await roads['steer retry'].land();
  await nextTask();
  assert.equal(payloads.held.size, 1);
  await show({ ...scopeProps('stored-a'), submit });
  await nextTask();
  assert.equal(input().value, 'returned');
  await sendForm();
  let id;
  await act(async () => {
    id = await sent.promise;
  });
  assert.equal(id, 'desktop-submit-r1');
});

test('a composition open while a New task becomes its session goes on: a return waits for it', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const { render, refuse } = mountRefusing(t);
  await render(paneDraft('ime-promoted', 'ime-pane'));
  await typeText('/fork');
  await sendForm();
  input().focus();
  await compose('compositionstart', '');
  await typeText('하');
  noteDraftPromotion('ime-promoted', 'ime-promoted-session');
  await render(paneSession('ime-promoted-session', 'ime-pane'));
  await refuse();
  assert.equal(input().value, '하');
  await typeText('한');
  await compose('compositionend', '한');
  assert.equal(input().value, '/fork\n한');
});

for (const road of ['stop', 'steer edit', 'steer retry', 'prompt restore']) {
  for (const [tag, taken] of [
    ['textarea', false],
    ['button', true],
  ]) {
    test(`${road}: a prompt that comes back ${taken ? 'takes focus from a button' : 'leaves it in a field the user types in'}`, async (t) => {
      const { show, roads } = mountRoads(t);
      const element = document.createElement(tag);
      document.body.append(element);
      t.after(() => element.remove());
      await show(scopeProps(`focus-${tag}-${road.replace(' ', '-')}`));
      const own = document.querySelector('form.composer textarea');
      await roads[road].start();
      element.focus();
      await roads[road].land();
      await nextTask();
      assert.equal(own.value, 'returned');
      assert.equal(document.activeElement === own, taken);
      assert.equal(document.activeElement === element, !taken);
    });
  }
}
test('a file that finishes loading takes no focus from a field the user types in', async (t) => {
  const render = mount(t, () => React.createElement(Composer, { ...baseProps, ...scopeProps('focus-file') }));
  await render();
  const field = document.createElement('textarea');
  document.body.append(field);
  t.after(() => field.remove());
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  await act(async () => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'text/plain', getAsFile: () => file }],
        files: [file],
        types: ['Files'],
        getData: () => '',
      },
    });
    document.querySelector('form.composer textarea').dispatchEvent(event);
    field.focus();
  });
  for (let turn = 0; chipCount() === 0 && turn < 50; turn += 1) await nextTask();
  await nextTask();
  assert.equal(chipCount(), 1);
  assert.equal(document.activeElement, field);
});

test('a waiting return is stored in front of the draft of its conversation, once, and leaves with it', async (t) => {
  const { sends, render, settle } = mountAnswered(t);
  await render(scopeProps('kept-return-a'));
  await typeText('my prompt');
  await sendForm();
  await typeText('typed since');
  await render(scopeProps('kept-return-b'));
  await hidePage();
  assert.equal(storedDrafts()['kept-return-a'], 'typed since', 'a prompt still being sent is no draft');
  await settle(0, false);
  for (let hide = 0; hide < 2; hide += 1) await hidePage();
  assert.equal(storedDrafts()['kept-return-a'], 'my prompt\ntyped since');
  assert.equal(storedDrafts()['kept-return-b'], undefined);
  await render(scopeProps('kept-return-a'));
  assert.equal(input().value, 'my prompt\ntyped since');
  await hidePage();
  assert.equal(storedDrafts()['kept-return-a'], 'my prompt\ntyped since');
  await sendForm();
  assert.equal(storedDrafts()['kept-return-a'], undefined);
  await settle(1, true);
  assert.equal(sends.length, 2);
});

test('a return stored for a conversation with no draft leaves storage once it was sent', async (t) => {
  const { render, settle } = mountAnswered(t);
  await render(scopeProps('kept-alone-a'));
  await typeText('my prompt');
  await sendForm();
  await render(scopeProps('kept-alone-b'));
  await settle(0, false);
  await hidePage();
  assert.equal(storedDrafts()['kept-alone-a'], 'my prompt');
  await render(scopeProps('kept-alone-a'));
  await sendForm();
  assert.equal(storedDrafts()['kept-alone-a'], undefined);
  await settle(1, true);
});

test('a return that waits for a composition is stored, as is one that comes to a page in the background', async (t) => {
  const { render, refuse } = mountRefusing(t);
  await render(scopeProps('kept-ime'));
  await typeText('/fork');
  await sendForm();
  input().focus();
  await compose('compositionstart', '');
  await typeText('하');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
  await refuse();
  delete document.visibilityState;
  assert.equal(storedDrafts()['kept-ime'], '/fork\n하');
  await render(scopeProps('kept-ime-b'));
  await render(scopeProps('kept-ime'));
  assert.equal(input().value, '/fork\n하');
});

test('a prompt that comes back after its session was deleted goes, its payload included', async (t) => {
  const { forgetComposerScope, noteDraftPromotion, setParkedPayloadStore, stashComposerAttachments } = await import(
    './composer-draft.ts'
  );
  const payloads = memoryPayloads();
  setParkedPayloadStore(payloads);
  t.after(() => setParkedPayloadStore(null));
  const refusal = Promise.withResolvers();
  const render = mount(t, (props) =>
    React.createElement(Composer, { ...baseProps, onInherit: () => refusal.promise, ...props })
  );
  await render(paneDraft('deleted', 'deleted-pane'));
  await paste();
  // Its payload was stored by an earlier visit elsewhere.
  await render(scopeProps('deleted-other'));
  await nextTask();
  await render(paneDraft('deleted', 'deleted-pane'));
  await nextTask();
  assert.equal(payloads.held.size, 1);
  await typeText('/fork');
  await sendForm();
  await render(scopeProps('deleted-other'));
  noteDraftPromotion('deleted', 'deleted-session');
  forgetComposerScope('deleted-session');
  await act(async () => {
    refusal.resolve(false);
    await refusal.promise;
  });
  await nextTask();
  assert.equal(payloads.held.size, 0);
  stashComposerAttachments('deleted-other', []);
});

const { SurfaceActiveContext } = await import('./surface-activity.ts');

/** A composer in a surface that can be hidden. */
function mountSurface(t, id, props) {
  const render = mount(t, (shown) =>
    shown === null
      ? null
      : React.createElement(
          SurfaceActiveContext.Provider,
          { value: shown },
          React.createElement(Composer, { ...baseProps, ...scopeProps(id), ...props })
        )
  );
  return render;
}
const fields = () => [...document.querySelectorAll('form.composer textarea')].map((field) => field.value);
const typeInto = (index, text) =>
  act(async () => {
    const field = document.querySelectorAll('form.composer textarea')[index];
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, text);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  });

test('a prompt sent from a composer since hidden comes back in the one the user sees, else once one is seen', async (t) => {
  const answers = [];
  const submit = () => {
    const answer = Promise.withResolvers();
    answers.push(answer);
    return answer.promise;
  };
  const refuse = (index) =>
    act(async () => {
      answers[index].resolve(false);
      await answers[index].promise;
    });
  const hidden = mountSurface(t, 'seen', { submit });
  await hidden(true);
  await typeInto(0, 'my prompt');
  await sendForm();
  await hidden(false);
  const panel = mountSurface(t, 'seen', {});
  await panel(true);
  await refuse(0);
  assert.deepEqual(fields(), ['', 'my prompt']);
  await typeInto(1, '');
  await panel(null);
  await hidden(true);
  await typeInto(0, 'another');
  await sendForm();
  await hidden(false);
  await refuse(1);
  assert.deepEqual(fields(), ['']);
  await hidden(true);
  assert.deepEqual(fields(), ['another']);
});

for (const typed of [0, 1]) {
  test(`text typed in composer ${typed} of two on one conversation is stored, and seen in the one that stays`, async (t) => {
    const id = `both-${typed}`;
    const renders = [mountSurface(t, id, {}), mountSurface(t, id, {})];
    // Each stores as the page goes, in the order they were mounted.
    await renders[0](typed === 0);
    await renders[1](typed === 1);
    await typeInto(typed, 'half a reply');
    await hidePage();
    assert.equal(storedDrafts()[id], 'half a reply');
    await renders[typed](null);
    await renders[1 - typed](true);
    assert.deepEqual(fields(), ['half a reply']);
    await renders[1 - typed](null);
    await hidePage();
    assert.equal(storedDrafts()[id], 'half a reply');
  });
}

for (const [name, leave] of [
  [
    'cleared',
    async () => {
      await typeText('');
    },
  ],
  [
    'typed over',
    async () => {
      await typeText('something else');
    },
  ],
]) {
  test(`the words of a returned message ${name} are a message of their own when typed again`, async (t) => {
    const { sends, render, settle } = mountAnswered(t);
    await render(scopeProps(`left-${name}`));
    await typeText('continue');
    await sendForm();
    await settle(0, false);
    await typeText('continue, please');
    await typeText('continue');
    await leave();
    await typeText('continue');
    await sendForm();
    assert.notEqual(sends[1].id, sends[0].id);
    await settle(1, true);
  });
}

test('a returned message keeps its id through a history walk and an edit taken back', async (t) => {
  const sends = [];
  const render = mount(t, () =>
    React.createElement(Composer, {
      ...baseProps,
      ...scopeProps('walked-id'),
      promptHistoryList: ['an earlier prompt'],
      submit: async (_content, options) => {
        sends.push(options.id);
        return sends.length > 1;
      },
    })
  );
  const send = async () => {
    const count = sends.length;
    await sendForm();
    for (let turn = 0; sends.length === count && turn < 50; turn += 1) await nextTask();
  };
  await render();
  await paste();
  await send();
  assert.equal(chipCount(), 1);
  input().focus();
  await press({ key: 'ArrowUp' });
  assert.equal(input().value, 'an earlier prompt');
  assert.equal(chipCount(), 0);
  await press({ key: 'ArrowDown' });
  assert.equal(chipCount(), 1);
  await typeText('and more');
  await typeText('');
  await send();
  assert.equal(sends[1], sends[0]);
});

for (const way of ['a new composer', 'one that showed another conversation', 'one that was hidden']) {
  test(`a returned message moved in one commit to ${way} comes as last edited, and keeps its id when sent again`, async (t) => {
    const id = `moved-${way}`;
    const sends = [];
    const submit = async (_content, options) => {
      sends.push(options.id);
      return sends.length > 1;
    };
    const composer = (key, scope, shown = true) =>
      React.createElement(
        SurfaceActiveContext.Provider,
        { value: shown, key },
        React.createElement(Composer, { ...baseProps, ...scopeProps(scope), submit })
      );
    const render = mount(t, (children) => children);
    const before = {
      'a new composer': [],
      'one that showed another conversation': [composer('tab', `${id}-other`)],
      'one that was hidden': [composer('tab', id, false)],
    }[way];
    await render([composer('panel', id), ...before]);
    await paste();
    await typeText('continue');
    await sendForm();
    for (let turn = 0; sends.length === 0 && turn < 50; turn += 1) await nextTask();
    await nextTask();
    assert.equal(fields()[0], 'continue');
    await hidePage();
    await typeText('continue, please');
    await render([composer('tab', id)]);
    await nextTask();
    assert.deepEqual(fields(), ['continue, please']);
    assert.equal(chipCount(), 1);
    await typeText('continue');
    await sendForm();
    for (let turn = 0; sends.length === 1 && turn < 50; turn += 1) await nextTask();
    assert.equal(sends[1], sends[0]);
  });
}

test('a page that goes to the background in a history walk stores the draft behind it, and the walk goes on', async (t) => {
  const render = mount(t, (props) =>
    React.createElement(Composer, { ...baseProps, promptHistoryList: ['an earlier prompt'], ...props })
  );
  await render(scopeProps('walk-hidden'));
  await paste();
  input().focus();
  await press({ key: 'ArrowUp' });
  await hidePage();
  assert.equal(storedDrafts()['walk-hidden'], undefined);
  assert.equal(input().value, 'an earlier prompt');
  await press({ key: 'ArrowDown' });
  assert.equal(input().value, '');
  assert.equal(chipCount(), 1);
  await press({ key: 'ArrowUp' });
  await hidePage();
  await render(scopeProps('walk-hidden-other'));
  await render(scopeProps('walk-hidden'));
  assert.equal(input().value, '');
  assert.equal(chipCount(), 1);
});

test('a returned message whose key cannot be worked out stops no later send with attachments', async (t) => {
  const { rejectComposerSubmissionRecovery, retainComposerSubmissionRecovery } = await import('./composer-draft.ts');
  const { sends, render, settle } = mountAnswered(t);
  await render(scopeProps('no-key'));
  await act(async () => {
    retainComposerSubmissionRecovery({
      id: 'no-key-1',
      scope: 'no-key',
      identity: 'no-key',
      text: 'back',
      attachments: [],
    });
    rejectComposerSubmissionRecovery('no-key-1', {
      id: 'no-key-1',
      text: 'back',
      chips: 0,
      key: Promise.reject(new Error('digest unavailable')),
    });
  });
  assert.equal(input().value, 'back');
  await paste();
  await sendForm();
  for (let turn = 0; sends.length === 0 && turn < 50; turn += 1) await nextTask();
  assert.equal(sends.length, 1);
  await settle(0, true);
});

test('a New task with a waiting return hands its stored text to the session it becomes, once', async (t) => {
  const { noteDraftPromotion } = await import('./composer-draft.ts');
  const { render, refuse } = mountRefusing(t);
  await render(paneDraft('stored-return', 'stored-return-pane'));
  await typeText('/fork');
  await sendForm();
  await typeText('typed since');
  await render(paneSession('stored-return-other', 'stored-return-pane'));
  await refuse();
  await hidePage();
  assert.equal(storedDrafts()['draft:stored-return'], '/fork\ntyped since');
  noteDraftPromotion('stored-return', 'stored-return-session');
  assert.equal(storedDrafts()['draft:stored-return'], undefined);
  assert.equal(storedDrafts()['stored-return-session'], '/fork\ntyped since');
  await render(paneSession('stored-return-session', 'stored-return-ns'));
  assert.equal(input().value, '/fork\ntyped since');
  await typeText('');
  assert.equal(storedDrafts()['stored-return-session'], undefined);
});

test('on a touch device, or in an inert surface, a return does not take focus', async (t) => {
  const { show, roads } = mountRoads(t);
  await show(scopeProps('touch-return'));
  await roads.stop.start();
  document.activeElement?.blur?.();
  // jsdom takes a page with nothing focused for one in the background.
  document.hasFocus = () => true;
  t.after(() => {
    delete document.hasFocus;
  });
  const { matchMedia } = window;
  window.matchMedia = (query) => ({ ...matchMedia(query), matches: query.includes('coarse') });
  t.after(() => {
    window.matchMedia = matchMedia;
  });
  await roads.stop.land();
  await nextTask();
  assert.equal(input().value, 'returned');
  assert.equal(document.activeElement, document.body);
  window.matchMedia = matchMedia;
  input().closest('main').setAttribute('inert', '');
  await act(async () => roads['steer edit'].land());
  await nextTask();
  assert.equal(document.activeElement, document.body);
});

for (const [name, outcome] of [
  ['refused', false],
  ['accepted', true],
]) {
  test(`single tab: a New task whose command runs keeps its tab until the command is ${name}`, async (t) => {
    const { useAppSubmitRouting } = await import('./use-app-submit-routing.ts');
    const { singleTabReplaceKey } = await import('./pane-workspace-state.ts');
    const { openTabInPaneLeaf } = await import('./pane-layout.ts');
    const { setSessionTabMode } = await import('./session-tab-mode.ts');
    setSessionTabMode('single');
    t.after(() => setSessionTabMode('multiple'));
    const draft = { kind: 'new', draftId: `command-${name}` };
    const key = `new:command-${name}`;
    const other = { kind: 'session', id: 'command-other' };
    const leaves = { current: [{ type: 'leaf', id: 'leaf-1', tabs: [draft], activeKey: key }] };
    function Routing() {
      useAppSubmitRouting({
        paneLeavesRef: leaves,
        promoteSelectionInLeaf: (leafId, selection, replaceKey) => {
          leaves.current = [openTabInPaneLeaf(leaves.current[0], leafId, selection, replaceKey)];
        },
        activateSelection() {},
      });
      return null;
    }
    await mount(t, () => React.createElement(Routing))();
    const answer = Promise.withResolvers();
    const render = mount(t, (props) =>
      React.createElement(Composer, { ...baseProps, onInherit: () => answer.promise, ...props })
    );
    await render(paneDraft(`command-${name}`, 'command-pane'));
    await typeText('/fork');
    await sendForm();
    assert.equal(input().value, '');
    assert.equal(singleTabReplaceKey(leaves.current, 'leaf-1', other), '');
    leaves.current = [{ type: 'leaf', id: 'leaf-1', tabs: [draft, other], activeKey: 'session:command-other' }];
    await render(paneSession('command-other', 'command-pane'));
    await act(async () => {
      answer.resolve(outcome);
      await answer.promise;
    });
    assert.deepEqual(
      leaves.current[0].tabs.map((tab) => tab.kind),
      outcome ? ['session'] : ['new', 'session']
    );
    assert.equal(leaves.current[0].activeKey, 'session:command-other');
    if (outcome) return;
    await render(paneDraft(`command-${name}`, 'command-pane'));
    assert.equal(input().value, '/fork');
    leaves.current = [{ type: 'leaf', id: 'leaf-1', tabs: [other], activeKey: 'session:command-other' }];
    toasts.length = 0;
    await sendForm();
    assert.deepEqual(toasts, ['The message was not sent. It has been kept for retry.']);
  });
}
