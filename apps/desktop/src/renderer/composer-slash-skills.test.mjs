import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

const BUILT_IN = [
  '/new',
  '/btw',
  '/resume',
  '/model',
  '/compact',
  '/context',
  '/usage',
  '/skills',
  '/goal',
  '/fork',
  '/stop',
  '/doctor',
  '/fast',
  '/persistent',
];

// The user's enabled custom skills; `compact` and `new` name built-in commands (`new` an alias) and `theme` a hidden
// one, so `/` never offers them as skills. `pptx` is shipped, so it is not a custom skill at all.
const STATUS = {
  skills: [
    { name: 'doc', state: 'inUse', description: 'Refresh project docs' },
    { name: 'moonshot', state: 'inUse', description: 'Hill-climb a stuck problem' },
    { name: 'handoff', state: 'inUse', description: 'Write the handoff note' },
    { name: 'code-review', state: 'inUse', description: 'Review the diff' },
    { name: 'theme-editor', state: 'inUse', description: 'Edit a colour theme' },
    { name: 'tmp-cleaner', state: 'inUse', description: 'Clean temporary files' },
    { name: 'tmp-archive', state: 'inUse', description: 'Archive temporary files' },
    { name: 'compact', state: 'inUse', description: 'A skill named like a command' },
    { name: 'new', state: 'inUse', description: 'A skill named like an alias' },
    { name: 'theme', state: 'inUse', description: 'A skill named like a hidden command' },
    { name: 'parked', state: 'off', description: 'Switched off' },
    { name: 'pptx', state: 'inUse', source: 'builtin', description: 'Shipped' },
  ],
};
const SKILL_ROWS = ['/doc', '/moonshot', '/handoff', '/code-review', '/theme-editor', '/tmp-cleaner', '/tmp-archive'];

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

let mounts = 0;

async function mountComposer() {
  // A fresh session per mount: the skill catalog is cached per session.
  const scope = `slash-skill-test-${++mounts}`;
  const { restore } = installTestDom(null, {
    html: '<!doctype html><body><main></main></body>',
    jsdom: { pretendToBeVisual: true },
    expose: ['navigator', 'Node', 'Element', 'HTMLElement', 'MutationObserver'],
    globals: {
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    },
  });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const { default: React, act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Composer } = await import('./Composer.tsx');
  const calls = [];
  // Mutable per mount: a test swaps the answer and signals a skill change to reload the list.
  const catalog = { status: STATUS };
  const toasts = [];
  window.addEventListener('mixdog:desktop-toast', (event) => toasts.push(event.detail.text));
  window.mixdogDesktop = {
    invokeCapability: async (request) => {
      if (request.capability === 'getVoiceStatus') return { value: { installed: false } };
      if (request.capability === 'skillsStatus') return { value: catalog.status };
      if (request.capability === 'listAgents') return { value: [] };
      calls.push([request.capability, request.args]);
      return { value: {} };
    },
    setFast: async (enabled, sessionId) => {
      calls.push(['fast', enabled, sessionId]);
      return { sessionId, fast: enabled };
    },
  };
  const props = {
    turnBusy: false,
    commandBusy: false,
    transitioning: false,
    focusRequest: 0,
    historyScope: scope,
    identityScope: scope,
    recoveryScope: scope,
    projectScope: '',
    sessionId: scope,
    hasConversation: true,
    provider: 'openai-oauth',
    model: 'test-model',
    effort: 'medium',
    fast: false,
    fastCapable: true,
    paneActive: true,
    submit: async (...args) => {
      calls.push(['submit', ...args]);
      return true;
    },
    abort: async () => {
      calls.push(['abort']);
    },
    invokeResult: (action) => action(),
    applySnapshot() {},
    onNewTask: () => calls.push(['new']),
    onClearToNewTask: () => calls.push(['new']),
    onResumeSession: (id) => calls.push(['resume', id]),
    onOpenSessions: () => calls.push(['sessions']),
    onOpenProjects() {},
    onOpenSettings: (section) => calls.push(['settings', section]),
    onOpenCommandSurface: (surface) => calls.push(['surface', surface]),
    dropTargetRef: { current: null },
  };
  const root = createRoot(document.querySelector('main'));
  const flush = (ms = 0) => act(async () => new Promise((resolve) => window.setTimeout(resolve, ms)));
  const render = async (extra = {}) => {
    await act(async () => root.render(React.createElement(Composer, { ...props, ...extra })));
    await flush();
  };
  await render();
  const input = document.querySelector('textarea');
  const palette = () => document.getElementById('composer-slash-palette');
  const options = () => Array.from(palette()?.querySelectorAll('[role="option"]') || []);
  const usages = () => options().map((node) => node.querySelector('code').textContent);
  const skillRows = () => options().filter((node) => node.classList.contains('composer-slash-skill'));
  const selected = () => palette().querySelector('[aria-selected="true"] code').textContent;
  const tokens = () =>
    Array.from(document.querySelectorAll('.composer-skill-highlight .skill-mention-token'), (node) => node.textContent);
  const type = async (value) => {
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(input, value);
      input.setSelectionRange(value.length, value.length);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  const key = async (name, options = {}) => {
    await act(async () => {
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options })
      );
      input.dispatchEvent(new window.KeyboardEvent('keyup', { key: name, bubbles: true, ...options }));
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  };
  return {
    act,
    calls,
    catalog,
    flush,
    input,
    key,
    options,
    palette,
    render,
    restore,
    root,
    selected,
    skillRows,
    toastText: () => toasts.join('\n'),
    tokens,
    type,
    usages,
  };
}

function composerTest(name, body) {
  test(name, async () => {
    const ui = await mountComposer();
    try {
      await body(ui);
    } finally {
      await ui.act(async () => ui.root.unmount());
      ui.restore();
    }
  });
}

/** The draft became `$name ` with the caret after it, nothing was sent or run, and no palette is open. */
function assertCompleted(ui, name) {
  assert.equal(ui.input.value, `$${name} `);
  assert.equal(ui.input.selectionStart, ui.input.value.length);
  assert.equal(ui.palette(), null);
  assert.equal(document.getElementById('composer-skill-mention-palette'), null);
  assert.deepEqual(ui.calls, []);
  assert.doesNotMatch(ui.toastText(), /Unknown command/);
  assert.deepEqual(ui.tokens(), [`$${name}`], 'the composer highlights the completed skill mention');
}

test('slash skill rows: matched like `$`, minus names a command already runs, an exact name first', async () => {
  const { restore } = installTestDom(null, { html: '<!doctype html><body></body>' });
  try {
    const { slashPaletteRows, slashPaletteSkills } = await import('./use-composer-palettes.ts');
    const { desktopComposerSlashCommands } = await import('./slash-commands.ts');
    const skills = [
      { name: 'doc', description: '' },
      { name: 'code-review', description: '' },
      { name: 'compact', description: '' },
      { name: 'quit', description: '' },
      { name: 'q', description: '' },
      { name: 'ask', description: '' },
      { name: 'home', description: '' },
      { name: 'theme-editor', description: '' },
    ];
    const names = (draft, room) => slashPaletteSkills(draft, skills, room).map(({ skill }) => skill.name);
    assert.deepEqual(names('/'), ['doc', 'code-review', 'ask', 'theme-editor']);
    assert.deepEqual(names('/them'), ['theme-editor']);
    assert.deepEqual(names('/theme'), [], 'a typed hidden command lists no skill to intercept it');
    assert.deepEqual(names('/q'), [], 'nor does a typed alias');
    assert.deepEqual(names('/ask', true), [], 'nor a room’s own /ask');
    assert.deepEqual(names('/DO'), ['doc'], 'case-insensitive like the commands');
    assert.deepEqual(names('/review'), ['code-review'], 'a contained match, as in the `$` palette');
    assert.deepEqual(names('/as', true), [], 'a room lists its own /ask, never a skill of that name');
    assert.deepEqual(names('/as'), ['ask']);
    for (const draft of ['', 'doc', '/doc x', ' /doc', '/doc/', '//', '$doc'])
      assert.deepEqual(names(draft), [], draft);
    const rows = (draft) =>
      slashPaletteRows(draft, desktopComposerSlashCommands(draft), slashPaletteSkills(draft, skills)).map((row) =>
        row.kind === 'skill' ? `$${row.skill.name}` : row.command.usage
      );
    assert.deepEqual(rows('/doc'), ['$doc', '/doctor'], 'the exact skill name leads');
    assert.deepEqual(rows('/do'), ['/doctor', '$doc'], 'commands lead a partial match');
    assert.deepEqual(rows('/co'), ['/compact', '/context', '$code-review']);
    assert.deepEqual(rows('/compact'), ['/compact'], 'a colliding skill never shadows its command');
  } finally {
    restore();
  }
});

composerTest('typing / lists the built-in commands, then the enabled custom skills', async (ui) => {
  const { input, skillRows, type, usages } = ui;
  await type('/');
  assert.deepEqual(usages(), [...BUILT_IN, ...SKILL_ROWS]);
  assert.deepEqual(
    skillRows().map((row) => row.dataset.skill),
    ['doc', 'moonshot', 'handoff', 'code-review', 'theme-editor', 'tmp-cleaner', 'tmp-archive']
  );
  const doc = skillRows()[0];
  assert.match(doc.textContent, /Refresh project docs/);
  assert.ok(doc.querySelector('.composer-slash-skill-tag'), 'a skill row carries its Skill tag');
  assert.equal(input.getAttribute('aria-controls'), 'composer-slash-palette');
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), 'composer-slash-option-0');
});

composerTest('a fragment only skills match keeps the palette open on those skills', async (ui) => {
  const { palette, selected, type, usages } = ui;
  await type('/moon');
  assert.ok(palette());
  assert.deepEqual(usages(), ['/moonshot']);
  assert.equal(selected(), '/moonshot');
  await type('/review');
  assert.deepEqual(usages(), ['/code-review']);
  await type('/nothing-matches');
  assert.equal(palette(), null);
});

composerTest('/doc lists the doc skill first and Enter completes it without running a command', async (ui) => {
  const { calls, key, selected, type, usages } = ui;
  await type('/doc');
  assert.deepEqual(usages(), ['/doc', '/doctor']);
  assert.equal(selected(), '/doc');
  await key('Enter');
  assertCompleted(ui, 'doc');
  // The completed mention is sent as typed on the next Enter: the core attaches the skill from `$doc`.
  await key('Enter');
  const submitted = calls.pop();
  assert.equal(submitted[0], 'submit');
  assert.match(String(submitted[1]), /^\$doc\b/);
  assert.deepEqual(calls, []);
  assert.doesNotMatch(ui.toastText(), /Unknown command/);
});

composerTest('Tab completes the highlighted skill row and arguments follow it', async (ui) => {
  const { calls, key, type } = ui;
  await type('/moon');
  await key('Tab');
  assertCompleted(ui, 'moonshot');
  await type('$moonshot speed up the build');
  await key('Enter');
  const submitted = calls.pop();
  assert.equal(submitted[0], 'submit');
  assert.equal(submitted[1], '$moonshot speed up the build');
});

composerTest('arrowing to a skill row below the commands lets Enter complete it', async (ui) => {
  const { key, selected, type, usages } = ui;
  await type('/co');
  assert.deepEqual(usages(), ['/compact', '/context', '/code-review']);
  await key('ArrowDown');
  await key('ArrowDown');
  assert.equal(selected(), '/code-review');
  await key('Enter');
  assertCompleted(ui, 'code-review');
});

composerTest('clicking a skill row keeps focus and completes it', async (ui) => {
  const { act, flush, input, skillRows, type } = ui;
  await type('/hand');
  const option = skillRows()[0];
  assert.equal(option.dataset.skill, 'handoff');
  await act(async () => {
    const down = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    option.dispatchEvent(down);
    assert.equal(down.defaultPrevented, true);
    option.click();
  });
  await flush();
  assertCompleted(ui, 'handoff');
  assert.equal(document.activeElement, input);
});

composerTest('built-in commands keep their behaviour beside skill rows', async (ui) => {
  const { calls, input, key, palette, selected, type, usages } = ui;
  await type('/compact');
  assert.deepEqual(usages(), ['/compact']);
  await key('Enter');
  assert.equal(calls.pop()[0], 'compact');
  await type('/new');
  assert.deepEqual(usages(), ['/new']);
  await key('Enter');
  assert.deepEqual(calls.pop(), ['new']);
  // A partial match without arrowing is sent as typed, as before.
  await type('/co');
  assert.equal(selected(), '/compact');
  await key('Enter');
  const literal = calls.pop();
  assert.deepEqual(literal.slice(0, 2), ['submit', '/co']);
  assert.deepEqual(calls, []);
  assert.equal(input.value, '');
  // Tab on a command still completes `/command `.
  await type('/mod');
  await key('Tab');
  assert.equal(input.value, '/model ');
  assert.equal(palette(), null);
  await key('Enter');
  assert.deepEqual(calls.pop(), ['settings', 'model']);
  // A hidden command whose name a skill shares still runs.
  await type('/theme');
  assert.equal(palette(), null);
  await key('Enter');
  assert.deepEqual(calls.pop(), ['settings', 'theme']);
  assert.doesNotMatch(ui.toastText(), /Unknown command/);
});

composerTest('/theme runs its hidden command even though a theme-editor skill matches it', async (ui) => {
  const { calls, input, key, palette, type, usages } = ui;
  await type('/them');
  assert.deepEqual(usages(), ['/theme-editor']);
  await type('/theme');
  assert.equal(palette(), null);
  await key('Enter');
  assert.deepEqual(calls.pop(), ['settings', 'theme']);
  assert.deepEqual(calls, []);
  assert.notEqual(input.value, '$theme-editor ');
});

composerTest('a partial skill match is sent as typed on Enter; Tab or an arrowed-to row completes it', async (ui) => {
  const { calls, input, key, selected, type, usages } = ui;
  await type('/tmp');
  assert.deepEqual(usages(), ['/tmp-cleaner', '/tmp-archive']);
  assert.equal(selected(), '/tmp-cleaner');
  await key('Enter');
  assert.deepEqual(calls.pop().slice(0, 2), ['submit', '/tmp']);
  assert.deepEqual(calls, []);
  assert.equal(input.value, '');
  // A lone partial match is not consent either.
  await type('/moon');
  await key('Enter');
  assert.deepEqual(calls.pop().slice(0, 2), ['submit', '/moon']);
  await type('/tmp');
  await key('Tab');
  assertCompleted(ui, 'tmp-cleaner');
  await type('/tmp');
  await key('ArrowDown');
  await key('ArrowUp');
  assert.equal(selected(), '/tmp-cleaner');
  await key('Enter');
  assertCompleted(ui, 'tmp-cleaner');
});

composerTest('on a phone, soft Enter on an exact skill name keeps its line break; Tab still completes', async (ui) => {
  const { calls, input, key, type } = ui;
  const target = globalThis.navigator;
  Object.defineProperty(target, 'userAgent', { configurable: true, get: () => ANDROID_UA });
  try {
    await type('/doc');
    await key('Enter');
    assert.equal(input.value, '/doc');
    assert.deepEqual(calls, []);
    await key('Tab');
    assertCompleted(ui, 'doc');
  } finally {
    delete target.userAgent;
  }
});

composerTest('a skill list that shrinks clamps the highlighted row and drops an arrowed selection', async (ui) => {
  const { act, calls, catalog, flush, input, key, selected, type } = ui;
  const { invalidateSkillCatalogForMutation } = await import('./composer-skill-mentions.tsx');
  const reload = async (skills) => {
    catalog.status = { skills };
    await act(async () => {
      invalidateSkillCatalogForMutation('setDisabledSkills');
    });
    await flush();
  };
  await type('/');
  await key('ArrowUp');
  assert.equal(selected(), '/tmp-archive');
  // Down to one skill: the highlight lands on its last row, and arrows step from there.
  await reload([{ name: 'doc', state: 'inUse', description: 'Refresh project docs' }]);
  assert.equal(selected(), '/doc');
  assert.equal(input.getAttribute('aria-activedescendant'), `composer-slash-option-${BUILT_IN.length}`);
  await key('ArrowUp');
  assert.equal(selected(), '/persistent');
  await key('ArrowDown');
  assert.equal(selected(), '/doc');
  // An arrowed selection made before the list shrank never runs the command it now lands on.
  await reload([]);
  assert.equal(selected(), '/persistent');
  await key('Enter');
  assert.deepEqual(calls.pop().slice(0, 2), ['submit', '/']);
  assert.deepEqual(calls, []);
});

composerTest('Escape dismisses a skills-only palette and keeps the text', async (ui) => {
  const { calls, input, key, palette, type } = ui;
  await type('/moon');
  await key('Escape');
  assert.equal(input.value, '/moon');
  assert.equal(palette(), null);
  assert.deepEqual(calls, []);
  await type('/moo');
  assert.ok(palette());
});

composerTest('a bot chat (plain mode) opens neither the commands nor the skills', async (ui) => {
  const { key, palette, render, type } = ui;
  await render({ agentMode: true });
  for (const value of ['/', '/doc', '/moon']) {
    await type(value);
    assert.equal(palette(), null, value);
  }
  await type('$');
  assert.equal(document.getElementById('composer-skill-mention-palette'), null);
  await type('/moon');
  await key('Tab');
  assert.equal(ui.input.value, '/moon');
});

composerTest('the `$` palette still lists skills unchanged', async (ui) => {
  const { key, palette, type } = ui;
  await type('$');
  assert.equal(palette(), null);
  const rows = () =>
    Array.from(
      document.querySelectorAll('#composer-skill-mention-palette [role="option"] .skill-mention-name'),
      (node) => node.textContent
    );
  assert.deepEqual(rows(), [
    '$doc',
    '$moonshot',
    '$handoff',
    '$code-review',
    '$theme-editor',
    '$tmp-cleaner',
    '$tmp-archive',
    '$compact',
    '$new',
    '$theme',
  ]);
  await type('$mo');
  await key('Enter');
  assert.equal(ui.input.value, '$moonshot ');
});
