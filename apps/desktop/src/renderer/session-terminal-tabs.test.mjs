import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activeSessionTerminalId,
  adoptSessionTerminalTabs,
  closeSessionTerminalTab,
  followSessionTerminalRoot,
  getSessionTerminalTabs,
  openSessionTerminalTab,
  releaseSessionTerminalTabs,
  selectSessionTerminalTab,
  sessionTerminalId,
} from './session-terminal-tabs.ts';
import { installSectionStore } from './section-store-model.ts';
import { loadShellProfiles } from './terminal-shell-profiles.ts';
import { onTerminalCommandRequested, requestTerminalCommand } from './terminal-command-request.ts';

const collect = (terminalId) => {
  const entered = [];
  const stop = onTerminalCommandRequested(terminalId, (input) => entered.push(input));
  return { entered, stop };
};

test('tabs use the fixed id contract and never reuse a number', () => {
  const sid = 'tabs-ids';
  const first = sessionTerminalId(sid);
  assert.deepEqual(
    getSessionTerminalTabs(sid).tabs.map((tab) => tab.id),
    [first]
  );
  const second = openSessionTerminalTab(sid, 'pwsh');
  const third = openSessionTerminalTab(sid);
  assert.equal(second.id, `${first}:2`);
  assert.equal(second.shell, 'pwsh');
  assert.equal(third.id, `${first}:3`);
  assert.equal(getSessionTerminalTabs(sid).activeId, third.id);
  assert.equal(closeSessionTerminalTab(sid, second.id), second.id);
  assert.equal(openSessionTerminalTab(sid).id, `${first}:4`);
  assert.deepEqual(releaseSessionTerminalTabs(sid), [first, third.id, `${first}:4`]);
});

test('closing the last tab leaves no tabs until explicitly reopened', () => {
  const sid = 'tabs-last';
  const first = sessionTerminalId(sid);
  assert.equal(closeSessionTerminalTab(sid, first), first);
  const { tabs, activeId } = getSessionTerminalTabs(sid);
  assert.equal(tabs.length, 0);
  assert.equal(activeId, '');
  assert.equal(closeSessionTerminalTab(sid, 'unknown'), null);
  // A closed terminal is not re-created by following the execution root.
  followSessionTerminalRoot(sid, '/p');
  assert.equal(getSessionTerminalTabs(sid).tabs.length, 0);
  const reopened = openSessionTerminalTab(sid, '', '/p');
  assert.equal(reopened.id, `${first}:2`);
  assert.equal(reopened.cwd, '/p');
  assert.equal(activeSessionTerminalId(sid), reopened.id);
  releaseSessionTerminalTabs(sid);
});

test('a command request reopens a closed terminal and reaches the new tab', () => {
  const sid = 'tabs-reopen-command';
  closeSessionTerminalTab(sid, sessionTerminalId(sid));
  requestTerminalCommand(sid, 'pwd');
  const terminalId = activeSessionTerminalId(sid);
  assert.equal(terminalId, `${sessionTerminalId(sid)}:2`);
  const input = collect(terminalId);
  assert.deepEqual(input.entered, ['pwd\r']);
  input.stop();
  releaseSessionTerminalTabs(sid);
});

test('closing a tab or releasing its session discards commands not yet taken by the shell', () => {
  const sid = 'tabs-discard-commands';
  const first = sessionTerminalId(sid);
  requestTerminalCommand(sid, 'echo first');
  const second = openSessionTerminalTab(sid);
  requestTerminalCommand(sid, 'echo second');
  closeSessionTerminalTab(sid, second.id);
  releaseSessionTerminalTabs(sid);
  const entered = [];
  for (const id of [second.id, first]) onTerminalCommandRequested(id, (input) => entered.push(input))();
  assert.deepEqual(entered, []);
});

test('closing the active tab activates its neighbour', () => {
  const sid = 'tabs-neighbour';
  const first = sessionTerminalId(sid);
  const second = openSessionTerminalTab(sid);
  const third = openSessionTerminalTab(sid);
  closeSessionTerminalTab(sid, third.id);
  assert.equal(activeSessionTerminalId(sid), second.id);
  selectSessionTerminalTab(sid, first);
  closeSessionTerminalTab(sid, second.id);
  assert.equal(activeSessionTerminalId(sid), first);
  releaseSessionTerminalTabs(sid);
});

test('terminal command requests are delivered to the active tab', () => {
  const sid = 'tabs-route';
  const first = sessionTerminalId(sid);
  const one = collect(first);
  const second = openSessionTerminalTab(sid);
  const two = collect(second.id);
  requestTerminalCommand(sid, 'ls');
  assert.deepEqual(one.entered, []);
  assert.deepEqual(two.entered, ['ls\r']);
  selectSessionTerminalTab(sid, first);
  requestTerminalCommand(sid, 'pwd');
  assert.deepEqual(one.entered, ['pwd\r']);
  assert.deepEqual(two.entered, ['ls\r']);

  // Input for a tab whose pane is not attached yet waits for that pane.
  const third = openSessionTerminalTab(sid);
  requestTerminalCommand(sid, 'whoami');
  const late = collect(third.id);
  assert.deepEqual(late.entered, ['whoami\r']);
  for (const sub of [one, two, late]) sub.stop();
  releaseSessionTerminalTabs(sid);
});

test('shell profiles distinguish failed, empty-ready and ready, and a failure retries', async () => {
  const previous = globalThis.window;
  let answer;
  globalThis.window = { mixdogDesktop: { termProfiles: () => answer() } };
  try {
    answer = () => Promise.reject(new Error('ipc'));
    assert.deepEqual(await loadShellProfiles(), { status: 'failed' });
    answer = () => Promise.resolve(null);
    assert.deepEqual(await loadShellProfiles(), { status: 'failed' });
    answer = () => Promise.resolve([]);
    assert.deepEqual(await loadShellProfiles(), { status: 'ready', profiles: [] });
    const list = [{ id: 'pwsh', label: 'PowerShell', path: 'pwsh', default: true }];
    answer = () => Promise.resolve(list);
    assert.deepEqual(await loadShellProfiles(), { status: 'ready', profiles: list });
    answer = () => Promise.reject(new Error('cached answer must win'));
    assert.deepEqual(await loadShellProfiles(), { status: 'ready', profiles: list });
  } finally {
    globalThis.window = previous;
  }
});

test('terminal cwd follows the workspace root; a root change opens a new tab, never re-roots', async () => {
  const { resolveTerminalCwd, followSessionTerminalRoot } = await import('./session-terminal-tabs.ts');
  assert.equal(resolveTerminalCwd('P:.wta', '/p'), 'P:.wta');
  assert.equal(resolveTerminalCwd(null, '/p'), '/p');
  assert.equal(resolveTerminalCwd('', ''), null);
  const sid = 'tabs-root';
  followSessionTerminalRoot(sid, '/p', false);
  const first = sessionTerminalId(sid);
  assert.equal(getSessionTerminalTabs(sid).tabs[0].cwd, '/p');
  followSessionTerminalRoot(sid, 'P:.wta');
  const moved = getSessionTerminalTabs(sid);
  assert.equal(moved.tabs.length, 2);
  assert.equal(moved.tabs[0].cwd, '/p');
  assert.equal(moved.tabs[1].cwd, 'P:.wta');
  assert.notEqual(moved.tabs[1].id, first);
  assert.equal(moved.activeId, moved.tabs[1].id);
  followSessionTerminalRoot(sid, '/p');
  const back = getSessionTerminalTabs(sid);
  assert.equal(back.tabs.length, 2);
  assert.equal(back.activeId, first);
  releaseSessionTerminalTabs(sid);
});

test("adopting main's terminals adds the missing tabs in order with their shells, keeps an existing tab's shell, and keeps the active tab", () => {
  const sid = 'tabs-adopt';
  const first = sessionTerminalId(sid);
  adoptSessionTerminalTabs(sid, [
    { id: `${first}:3`, tab: 3, shell: 'git-bash', cwd: '/c' },
    { id: first, tab: 1, shell: 'pwsh', cwd: '/a' },
    { id: `${first}:3`, tab: 3 },
    { id: 'session-terminal:other', tab: 2 },
    { id: `${first}:0`, tab: 0 },
  ]);
  const { tabs, activeId, nextN } = getSessionTerminalTabs(sid);
  assert.deepEqual(
    tabs.map((tab) => [tab.id, tab.shell, tab.cwd]),
    [
      [first, '', undefined],
      [`${first}:3`, 'git-bash', '/c'],
    ]
  );
  assert.equal(activeId, first);
  assert.equal(nextN, 4);
  assert.equal(openSessionTerminalTab(sid).id, `${first}:4`);
  releaseSessionTerminalTabs(sid);
});

/** A core's terminals: `terminal/ensure` and `terminal/dispose` as it answers them, and the `terminalTabs` list it publishes. */
function fakeCore() {
  const terminals = [];
  let run = 1;
  const listeners = new Set();
  let incarnation = 0;
  let revision = 0;
  const entry = () => ({
    section: 'terminalTabs',
    key: null,
    revision,
    value: terminals.map(({ id, tab, cwd, terminal }) => ({ id, tab, cwd, shell: '', terminal })),
  });
  const publish = () => {
    revision += 1;
    for (const listener of [...listeners])
      listener({ kind: 'sections', changes: [{ section: 'terminalTabs', key: null, entry: entry() }] });
  };
  return {
    source: {
      snapshot: async () => ({ status: { state: 'ready' }, entries: revision ? [entry()] : [] }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    ensure(id, cwd, opener) {
      const base = id.replace(/:\d+$/, '');
      const own = opener ? terminals.find((row) => row.opener === opener) : undefined;
      let answered = own?.id ?? id;
      for (let n = 2; opener && !own && terminals.some((row) => row.id === answered); n += 1) answered = `${base}:${n}`;
      if (!terminals.some((row) => row.id === answered)) {
        incarnation += 1;
        const tab = answered === base ? 1 : Number(answered.slice(base.length + 1));
        terminals.push({ id: answered, tab, cwd, opener, terminal: { core: `run-${run}`, incarnation } });
        publish();
      }
      return answered;
    },
    /** Starts a shell anew in an exited terminal; the list says so once the returned function is called. */
    respawn(id) {
      incarnation += 1;
      terminals.find((row) => row.id === id).terminal = { core: `run-${run}`, incarnation };
      return publish;
    },
    dispose(id) {
      terminals.splice(0, terminals.length, ...terminals.filter((row) => row.id !== id));
      publish();
    },
    /** Its shells end with it, and the pages' store is replaced by the empty one of the next run. */
    restart() {
      run += 1;
      revision = 0;
      terminals.length = 0;
      for (const stage of ['begin', 'commit'])
        for (const listener of [...listeners]) listener({ kind: 'replace', stage, epoch: `run-${run}` });
    },
  };
}

let devices = 0;
/** The tabs as another device's page (or this one's after a reload) keeps them. */
const device = () => {
  devices += 1;
  return import(`./session-terminal-tabs.ts?device=${devices}`);
};
const shown = (page, sid) => page.getSessionTerminalTabs(sid).tabs.map((tab) => [tab.id, tab.cwd]);
/** The tab `page` opens, once its pane has asked the core for the terminal. */
function open(page, core, sid, cwd) {
  const asked = page.openSessionTerminalTab(sid, '', cwd);
  return () => {
    const answered = core.ensure(asked.id, cwd, asked.opener);
    page.bindOpenedTerminal(asked.opener, answered);
    return answered;
  };
}

test("PC and phone work on one list: a new tab is never the other device's, keeps its folder, and is seen by a later device", async () => {
  const sid = 'tabs-devices';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  const phone = await device();
  assert.deepEqual(shown(pc, sid), [[first, '/p']]);
  assert.deepEqual(shown(phone, sid), [[first, '/p']]);

  // Both open a tab before either has its terminal: both ask for the same number.
  const onPc = open(pc, core, sid, '/pc');
  const onPhone = open(phone, core, sid, '/phone');
  assert.equal(onPc(), `${first}:2`);
  assert.equal(onPhone(), `${first}:3`);
  const all = [
    [first, '/p'],
    [`${first}:2`, '/pc'],
    [`${first}:3`, '/phone'],
  ];
  assert.deepEqual(shown(pc, sid), all);
  assert.deepEqual(shown(phone, sid), all);
  assert.equal(pc.activeSessionTerminalId(sid), `${first}:2`);
  assert.equal(phone.activeSessionTerminalId(sid), `${first}:3`);
  assert.deepEqual(shown(await device(), sid), all);

  // A number is free for a new tab only once every device's list is past it.
  assert.equal(open(pc, core, sid, '/pc')(), `${first}:4`);

  // Closed on one device it is gone on the other, but not from under a person looking at it.
  const left = phone.holdShownSessionTerminal(sid);
  pc.closeSessionTerminalTab(sid, `${first}:2`);
  core.dispose(`${first}:2`);
  pc.closeSessionTerminalTab(sid, `${first}:3`);
  core.dispose(`${first}:3`);
  assert.deepEqual(shown(pc, sid), [
    [first, '/p'],
    [`${first}:4`, '/pc'],
  ]);
  assert.deepEqual(shown(phone, sid), [
    [first, '/p'],
    [`${first}:3`, '/phone'],
    [`${first}:4`, '/pc'],
  ]);
  left();
  assert.deepEqual(shown(phone, sid), shown(pc, sid));
});

test('a tab remembered from before the core restarted keeps its folder and its waiting input when another device took its number', async () => {
  const sid = 'tabs-core-restart';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  open(pc, core, sid, '/pc')();

  core.restart();
  const remembered = [
    [first, '/p'],
    [`${first}:2`, '/pc'],
  ];
  assert.deepEqual(shown(pc, sid), remembered, 'a new run closes no tab: its shell starts anew when it is shown');
  core.ensure(first, '/p');
  assert.deepEqual(shown(pc, sid), remembered);
  pc.queueTerminalInput(`${first}:2`, 'npm test\r');
  core.ensure(`${first}:2`, '/phone');
  assert.deepEqual(shown(pc, sid), [
    [first, '/p'],
    [`${first}:2`, '/phone'],
    [`${first}:3`, '/pc'],
  ]);
  assert.equal(pc.activeSessionTerminalId(sid), `${first}:3`);
  assert.deepEqual(pc.takePendingTerminalInput(`${first}:2`), [], "the other device's terminal gets none of the input");

  // The next number is only asked for as well: the other device takes it too, before the tab has its terminal.
  core.ensure(`${first}:3`, '/phone', 'the phone');
  const mine = `${first}:4`;
  assert.deepEqual(shown(pc, sid).slice(2), [
    [`${first}:3`, '/phone'],
    [mine, '/pc'],
  ]);
  assert.equal(pc.activeSessionTerminalId(sid), mine);
  const opener = pc.terminalOpener(mine);
  core.ensure(mine, '/pc', 'the phone again');
  const answered = core.ensure(mine, '/pc', opener);
  assert.equal(answered, `${first}:5`, 'it asks for a terminal of its own, not for the one of that number');
  pc.bindOpenedTerminal(opener, answered);
  assert.deepEqual(shown(pc, sid).slice(3), [
    [mine, '/pc'],
    [answered, '/pc'],
  ]);
  for (const id of [`${first}:2`, `${first}:3`, mine]) assert.deepEqual(pc.takePendingTerminalInput(id), []);
  assert.deepEqual(pc.takePendingTerminalInput(answered), ['npm test\r']);
});

test('two tabs opened before either has its terminal both stay, each with its input, when another device took a number', async () => {
  const sid = 'tabs-two-at-once';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  const phone = await device();
  const one = open(phone, core, sid, '/one');
  phone.queueTerminalInput(`${first}:2`, 'one\r');
  const two = open(phone, core, sid, '/two');
  phone.queueTerminalInput(`${first}:3`, 'two\r');
  open(pc, core, sid, '/pc')();
  assert.equal(one(), `${first}:3`);
  assert.deepEqual(
    shown(phone, sid).map(([, cwd]) => cwd),
    ['/p', '/pc', '/one', '/two']
  );
  assert.equal(two(), `${first}:4`);
  assert.deepEqual(shown(phone, sid), [
    [first, '/p'],
    [`${first}:2`, '/pc'],
    [`${first}:3`, '/one'],
    [`${first}:4`, '/two'],
  ]);
  assert.equal(phone.activeSessionTerminalId(sid), `${first}:4`);
  assert.deepEqual(phone.takePendingTerminalInput(`${first}:3`), ['one\r']);
  assert.deepEqual(phone.takePendingTerminalInput(`${first}:4`), ['two\r']);
});

test('a tab closed before the core answered leaves nothing behind for the terminal another device opens under its number', async () => {
  const sid = 'tabs-closed-early';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const phone = await device();
  const early = phone.openSessionTerminalTab(sid, '', '/phone');
  phone.closeSessionTerminalTab(sid, early.id);
  core.ensure(early.id, '/pc', 'the pc');
  assert.deepEqual(shown(phone, sid), [
    [first, '/p'],
    [early.id, '/pc'],
  ]);
  assert.equal(phone.terminalOpener(early.id), undefined);
  // What the core answers it with is known to whoever ends the closed tab's terminal, once.
  phone.bindOpenedTerminal(early.opener, `${first}:3`);
  assert.equal(phone.takeUnansweredTerminal(early.id)?.answered, `${first}:3`);
  assert.equal(phone.takeUnansweredTerminal(early.id), undefined);
});

test('a tab closed on another device goes as soon as the person leaves it, by another tab or a new one', async () => {
  const sid = 'tabs-left-closed';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  pc.getSessionTerminalTabs(sid);
  const left = pc.holdShownSessionTerminal(sid);
  const ids = () => pc.getSessionTerminalTabs(sid).tabs.map((tab) => tab.id);

  const second = open(pc, core, sid, '/pc')();
  core.dispose(second);
  assert.deepEqual(ids(), [first, second], 'not from under the person looking at it');
  pc.selectSessionTerminalTab(sid, first);
  assert.deepEqual([ids(), pc.activeSessionTerminalId(sid)], [[first], first]);

  const third = open(pc, core, sid, '/pc')();
  core.dispose(third);
  const fourth = pc.openSessionTerminalTab(sid, '', '/pc');
  assert.deepEqual([ids(), pc.activeSessionTerminalId(sid)], [[first, fourth.id], fourth.id]);

  // A run names its terminal before the list has it.
  const run = `${first}:9`;
  pc.adoptSessionTerminalTabs(sid, [{ id: run, tab: 9 }]);
  pc.selectSessionTerminalTab(sid, run);
  assert.equal(pc.activeSessionTerminalId(sid), run);
  left();
});

test('closing a tab ends only the terminal it was given, not the one another device has started under its number since', async () => {
  const sid = 'tabs-number-reused';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  pc.getSessionTerminalTabs(sid);
  const id = open(pc, core, sid, '/pc')();
  pc.renameSessionTerminalTab(sid, id, 'Build server');
  const left = pc.holdShownSessionTerminal(sid);
  const releasePane = pc.holdTerminalPane(id);
  const names = () => pc.getSessionTerminalTabs(sid).tabs.map((tab) => tab.name);

  // Closed on another device, whose next tab gets the number again.
  core.dispose(id);
  core.ensure(id, '/pc', 'the phone');
  assert.equal(pc.closeSessionTerminalTab(sid, id), null, 'there is nothing of this tab to end');
  assert.deepEqual(
    [shown(pc, sid).at(-1), names().at(-1)],
    [[id, '/pc'], undefined],
    "the tab is the other device's now"
  );
  assert.equal(pc.closeSessionTerminalTab(sid, id), null, 'and is not shown yet');
  pc.giveTerminal(id, {});
  core.respawn(id)();
  assert.equal(pc.terminalReplaced(id), true, 'restarted on the other device');
  releasePane();
  assert.equal(pc.closeSessionTerminalTab(sid, id), id, 'without a pane the tab is what the list says');
  left();
});

test('a shell the tab started anew itself is its own, whichever of the answer and the list comes first', async () => {
  const sid = 'tabs-own-respawn';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  pc.getSessionTerminalTabs(sid);
  const releasePane = pc.holdTerminalPane(first);

  const list = core.respawn(first);
  pc.giveTerminal(first, { spawned: true });
  assert.equal(pc.terminalReplaced(first), false);
  list();
  assert.equal(pc.terminalReplaced(first), false, 'the answer came first, without the name');

  core.respawn(first)();
  pc.giveTerminal(first, { spawned: true });
  assert.equal(pc.terminalReplaced(first), false, 'the list came first');

  const later = core.respawn(first);
  pc.giveTerminal(first, { spawned: true, terminal: { core: 'run-1', incarnation: 4 } });
  assert.equal(pc.terminalReplaced(first), false, 'an answer that names it is ahead of the list');
  later();
  assert.equal(pc.closeSessionTerminalTab(sid, first), first);
  releasePane();
});

test('a tab number stays one the core takes, however many tabs were opened', () => {
  const sid = 'tabs-many';
  const first = sessionTerminalId(sid);
  adoptSessionTerminalTabs(sid, [{ id: `${first}:999`, tab: 999 }]);
  assert.equal(openSessionTerminalTab(sid).id, `${first}:2`);
  assert.equal(openSessionTerminalTab(sid).id, `${first}:3`);
  closeSessionTerminalTab(sid, `${first}:2`);
  assert.equal(openSessionTerminalTab(sid).id, `${first}:2`);
  releaseSessionTerminalTabs(sid);
});

test('a command waiting for a new tab reaches it under the number the core gave it', async () => {
  const sid = 'tabs-renamed-input';
  const first = sessionTerminalId(sid);
  const core = fakeCore();
  core.ensure(first, '/p');
  await installSectionStore(core.source).ready();
  const pc = await device();
  const phone = await device();
  phone.getSessionTerminalTabs(sid);
  const onPhone = open(phone, core, sid, '/phone');
  phone.queueTerminalInput(`${first}:2`, 'ls\r');
  open(pc, core, sid, '/pc')();
  assert.equal(onPhone(), `${first}:3`);
  assert.deepEqual(phone.takePendingTerminalInput(`${first}:2`), []);
  assert.deepEqual(phone.takePendingTerminalInput(`${first}:3`), ['ls\r']);
});
