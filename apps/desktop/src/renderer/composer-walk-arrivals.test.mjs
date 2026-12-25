import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

// What joins the draft while Up shows an earlier prompt: it belongs to the draft waiting behind that prompt, and Down
// takes nothing away again.
const { restore } = installTestDom(null, {
  html: '<!doctype html><body></body>',
  jsdom: { pretendToBeVisual: true },
  expose: [
    'navigator',
    'CustomEvent',
    'Node',
    'Element',
    'HTMLElement',
    'MutationObserver',
    'sessionStorage',
    'localStorage',
  ],
  globals: {
    // A take is read as Node's Blob (jsdom's has no arrayBuffer).
    FileReader: class {
      readAsDataURL(blob) {
        void blob.arrayBuffer().then((buffer) => {
          this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
          this.onload?.();
        });
      }
    },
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
window.mixdogDesktop = {
  invokeCapability: async (request) => {
    if (request.capability === 'getVoiceStatus') return { value: { installed: true, enabled: true } };
    if (request.capability === 'transcribeAudio') return { value: 'spoken words' };
    return { value: {} };
  },
  readCapabilities: async (requests) => requests.map(() => ({ ok: true, value: { skills: [] } })),
  searchProjectFiles: async () => [],
  rendererDiagnostic() {},
};

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Composer } = await import('./Composer.tsx');
const { sendTextToComposer } = await import('./composer-text-inbox.ts');
const { publishSharedIntake } = await import('./share-target-intake.ts');
const { OPEN_MODEL_PICKER_EVENT } = await import('./model-picker-event.ts');
const { _setDictationClockForTest } = await import('./use-composer-dictation.ts');

const input = () => document.querySelector('textarea');
const chips = () => document.querySelectorAll('.composer-attachments > *').length;
const settle = (ms = 20) => act(async () => new Promise((resolve) => window.setTimeout(resolve, ms)));
const press = (key) =>
  act(async () => {
    input().dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
const paste = ({ text = '', files = [] }) =>
  act(async () => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    const items = files.length
      ? files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file }))
      : [{ kind: 'string', type: 'text/plain', getAsFile: () => null }];
    const types = files.length ? ['Files'] : ['text/plain'];
    Object.defineProperty(event, 'clipboardData', { value: { items, files, types, getData: () => text } });
    input().dispatchEvent(event);
  });

/** A composer whose draft is a pasted card, unless `empty`: Up walks from a field without text only. */
async function mountDrafted(t, id, { empty = false, ...props } = {}) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () =>
    root.render(
      React.createElement(Composer, {
        turnBusy: false,
        commandBusy: false,
        transitioning: false,
        focusRequest: 0,
        historyScope: id,
        identityScope: id,
        recoveryScope: id,
        sessionId: id,
        projectScope: 'C:/project',
        hasConversation: true,
        provider: 'openai-oauth',
        model: 'test-model',
        effort: 'medium',
        fast: false,
        fastCapable: false,
        paneActive: true,
        promptHistoryList: ['an earlier prompt'],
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
        ...props,
      })
    )
  );
  await settle();
  input().focus();
  if (!empty) await paste({ text: 'x'.repeat(1001) });
  assert.equal(chips(), empty ? 0 : 1);
}
const walkUp = async (shown = 'an earlier prompt') => {
  await press('ArrowUp');
  assert.equal(input().value, shown);
  assert.equal(chips(), 0);
};
/** The draft and what joined it stand, and the walk is over: Down changes nothing. */
const stands = async (value, cards) => {
  assert.deepEqual([input().value, chips()], [value, cards]);
  await press('ArrowDown');
  assert.deepEqual([input().value, chips()], [value, cards], 'after Down');
};

/** A microphone whose take is started, spoken and ended by the test. */
function fakeMicrophone(t) {
  let clock = 0;
  _setDictationClockForTest(() => (clock += 1_000));
  const track = { muted: false, stop() {}, addEventListener() {}, removeEventListener() {} };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  let recorder;
  globalThis.MediaRecorder = class {
    static isTypeSupported() {
      return true;
    }
    mimeType = 'audio/webm;codecs=opus';
    state = 'inactive';
    constructor() {
      recorder = this;
    }
    start() {
      this.state = 'recording';
      this.ondataavailable({ data: new Blob(['spoken words']) });
    }
    stop() {
      this.state = 'inactive';
      this.onstop();
    }
  };
  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => stream },
  });
  t.after(() => {
    delete globalThis.MediaRecorder;
    delete window.navigator.mediaDevices;
    _setDictationClockForTest();
  });
  return {
    async record() {
      await act(async () => document.querySelector('.composer-mic').click());
      await act(async () => recorder.onstart());
      await settle();
    },
  };
}

test('a shared note joins the draft waiting behind a recalled prompt', async (t) => {
  await mountDrafted(t, 'walk-share');
  await walkUp();
  await act(async () => publishSharedIntake({ text: 'a shared note', files: [] }));
  await stands('a shared note', 1);
});

test('with no draft waiting, the recalled prompt is the draft a shared note joins', async (t) => {
  await mountDrafted(t, 'walk-share-empty', { empty: true });
  await walkUp();
  await act(async () => publishSharedIntake({ text: 'a shared note', files: [] }));
  await stands('an earlier prompt\na shared note', 0);
});

test('text sent to the composer joins the draft waiting behind a recalled prompt', async (t) => {
  await mountDrafted(t, 'walk-inbox');
  await walkUp();
  await act(async () => sendTextToComposer('src/app.ts'));
  await stands('src/app.ts', 1);
});

test('dictated words join the draft waiting behind a recalled prompt', async (t) => {
  const microphone = fakeMicrophone(t);
  await mountDrafted(t, 'walk-voice');
  await microphone.record();
  await walkUp();
  await act(async () => document.querySelector('.composer-mic').click());
  await settle(60);
  await stands('spoken words', 1);
});

test('a take sent with a recalled prompt that cannot go out stays with that prompt', async (t) => {
  const microphone = fakeMicrophone(t);
  const answerPicker = (event) => event.preventDefault();
  window.addEventListener(OPEN_MODEL_PICKER_EVENT, answerPicker);
  t.after(() => window.removeEventListener(OPEN_MODEL_PICKER_EVENT, answerPicker));
  const submit = async () => assert.fail('a message without a model is not sent');
  await mountDrafted(t, 'walk-voice-send', { model: '', submit });
  await walkUp();
  await microphone.record();
  await act(async () => document.querySelector('.send-button').click());
  await settle(60);
  await stands('an earlier prompt spoken words', 0);
});

test('a file that finishes loading joins the draft waiting behind a recalled prompt', async (t) => {
  await mountDrafted(t, 'walk-file');
  const gate = Promise.withResolvers();
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  const read = file.arrayBuffer.bind(file);
  file.arrayBuffer = () => gate.promise.then(read);
  file.text = () => gate.promise.then(() => 'notes');
  await paste({ files: [file] });
  await walkUp();
  await act(async () => gate.resolve());
  for (let turn = 0; chips() === 0 && turn < 50; turn += 1) await settle();
  await stands('', 2);
});

test('a command picked for a recalled prompt is an edit of it', async (t) => {
  await mountDrafted(t, 'walk-pick', { empty: true, promptHistoryList: ['/bt'] });
  await walkUp('/bt');
  const row = [...document.querySelectorAll('.slash-palette button')].find((button) =>
    /\/btw/.test(button.textContent)
  );
  await act(async () => row.click());
  await stands('/btw ', 0);
});
