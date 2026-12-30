import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activeSessionTerminalId,
  closeSessionTerminalTab,
  getSessionTerminalTabs,
  openSessionTerminalTab,
  releaseSessionTerminalTabs,
  selectSessionTerminalTab,
  sessionTerminalId,
} from './session-terminal-tabs.ts';
import { onTerminalCommandRequested, requestTerminalCommand } from './terminal-command-request.ts';

const collect = (terminalId) => {
  const entered = [];
  const stop = onTerminalCommandRequested(terminalId, (input) => entered.push(input));
  return { entered, stop };
};

test('a command request reopens a closed terminal and reaches the new tab', () => {
  const sid = 'tabs-reopen-command';
  closeSessionTerminalTab(sid, sessionTerminalId(sid));
  requestTerminalCommand(sid, 'pwd');
  const terminalId = activeSessionTerminalId(sid);
  assert.ok(terminalId.startsWith(`${sessionTerminalId(sid)}:`));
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

test('the PC and a phone show the terminals the core has', async () => {
  const [pc, phone] = await Promise.all(
    ['pc', 'phone'].map((name) => import(`./session-terminal-tabs.ts?device=${name}`))
  );
  const sid = 'tabs-shared';
  const first = sessionTerminalId(sid);
  const ids = [undefined, first];
  const row = (n) => ({ id: ids[n], terminal: { core: run, incarnation: n } });
  let run = 'run-1';
  const lists = (...rows) => {
    for (const device of [pc, phone]) device.followCoreTerminals(rows, run);
  };
  const shown = (device) => device.getSessionTerminalTabs(sid).tabs.map((tab) => tab.name ?? ids.indexOf(tab.id));
  ids.push(pc.openSessionTerminalTab(sid).id);
  pc.renameSessionTerminalTab(sid, ids[2], 'build');
  lists(row(1), row(2), { id: `${first}:9`, tab: false });
  assert.deepEqual(shown(phone), [1, 2]);

  ids.push(phone.openSessionTerminalTab(sid).id);
  lists(row(1), row(2), row(3));
  assert.deepEqual(shown(pc), [1, 'build', 3]);
  assert.equal(pc.activeSessionTerminalId(sid), ids[2]);
  ids.push(pc.openSessionTerminalTab(sid).id);
  lists(row(1), row(2), row(3), row(4));

  // The phone restarts its tab, then closes one: what the PC named keeps its name once it is there again.
  phone.endingTerminal(ids[2]);
  lists(row(1), row(3), row(4));
  assert.deepEqual(
    [shown(phone), shown(pc)],
    [
      [1, 2, 3, 4],
      [1, 3, 4],
    ]
  );
  lists(row(1), row(2), row(3), row(4));
  assert.deepEqual(shown(pc), [1, 'build', 3, 4]);
  phone.closeSessionTerminalTab(sid, ids[4]);
  lists(row(1), row(2), row(3), row(4));
  assert.deepEqual(shown(phone), [1, 2, 3], 'the list from before the close brings nothing back');
  lists(row(1), row(2), row(3));
  assert.deepEqual(shown(pc), [1, 'build', 3]);

  // A core that started again takes no tab away, and a session keeps its last one.
  run = 'run-2';
  lists(row(1));
  run = 'run-3';
  lists(row(2));
  assert.deepEqual(
    [shown(pc), shown(phone)],
    [
      [1, 'build', 3],
      [1, 2, 3],
    ]
  );
  lists(row(2), { id: 'session-terminal:alone' });
  lists(row(2));
  assert.equal(pc.getSessionTerminalTabs('alone').tabs.length, 1);
});

test('two devices that add a tab before either hears of the other each keep one of its own', async () => {
  const [pc, phone] = await Promise.all(
    ['pc-apart', 'phone-apart'].map((name) => import(`./session-terminal-tabs.ts?device=${name}`))
  );
  const sid = 'tabs-apart';
  const first = sessionTerminalId(sid);
  for (const device of [pc, phone]) device.followCoreTerminals([], 'run-1', true);
  const [onPc, onPhone] = [pc, phone].map((device) => device.openSessionTerminalTab(sid).id);
  assert.notEqual(onPc, onPhone);
  const row = (id, incarnation) => ({ id, terminal: { core: 'run-1', incarnation } });
  const third = await import('./session-terminal-tabs.ts?device=third-apart');
  const ids = [first, onPc, onPhone];
  for (const device of [pc, phone, third]) {
    device.followCoreTerminals([row(onPhone, 3), row(onPc, 2), row(first, 1)], 'run-1');
    const { tabs } = device.getSessionTerminalTabs(sid);
    assert.deepEqual(tabs.map((tab) => tab.id).sort(), [...ids].sort());
  }
  assert.deepEqual(
    third.getSessionTerminalTabs(sid).tabs.map((tab) => tab.id),
    ids,
    'a device that comes later has them in the order they were opened'
  );
});

/** A core's terminals: `terminal/ensure` and `terminal/dispose` as it answers them, and the `terminalTabs` list its devices follow. Until
 *  the test ends each device draws the lowest free number of a tab, so that two that have not heard of each other draw the same. */
function fakeCore(t) {
  const terminals = [];
  const pages = [];
  let run = 1;
  let incarnation = 0;
  let drawn = 0;
  t.mock.method(Math, 'random', () => (drawn++ + 0.5) / 998);
  const list = (page) => {
    drawn = 0;
    page.followCoreTerminals(
      terminals.length ? terminals.map(({ id, cwd, terminal }) => ({ id, cwd, shell: '', terminal })) : undefined,
      `run-${run}`
    );
  };
  const publish = () => pages.forEach(list);
  return {
    /** The tabs as another device's page keeps them. */
    async device() {
      devices += 1;
      const page = await import(`./session-terminal-tabs.ts?core-device=${devices}`);
      pages.push(page);
      list(page);
      return page;
    },
    openTab(page, sid, cwd) {
      drawn = 0;
      return page.openSessionTerminalTab(sid, '', cwd);
    },
    ensure(id, cwd, opener) {
      const base = id.replace(/:\d+$/, '');
      const own = opener ? terminals.find((row) => row.opener === opener) : undefined;
      let answered = own?.id ?? id;
      for (let n = 2; opener && !own && terminals.some((row) => row.id === answered); n += 1) answered = `${base}:${n}`;
      if (!terminals.some((row) => row.id === answered)) {
        incarnation += 1;
        terminals.push({ id: answered, cwd, opener, terminal: { core: `run-${run}`, incarnation } });
        publish();
      }
      drawn = 0;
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
    /** Its shells end with it, and the next run lists nothing yet. */
    restart() {
      run += 1;
      terminals.length = 0;
      publish();
    },
  };
}

let devices = 0;
/** By number: a tab stands where each device heard of it. */
const shown = (page, sid) =>
  [...page.getSessionTerminalTabs(sid).tabs].sort((a, b) => a.n - b.n).map((tab) => [tab.id, tab.cwd]);
/** The tab `page` opens, once its pane has asked the core for the terminal. */
function open(page, core, sid, cwd) {
  const asked = core.openTab(page, sid, cwd);
  return () => {
    const answered = core.ensure(asked.id, cwd, asked.opener);
    page.bindOpenedTerminal(asked.opener, answered);
    return answered;
  };
}

test("PC and phone work on one list: a new tab is never the other device's, keeps its folder, and is seen by a later device", async (t) => {
  const sid = 'tabs-devices';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
  const phone = await core.device();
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
  assert.deepEqual(shown(await core.device(), sid), all);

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

test('a tab remembered from before the core restarted keeps its folder and its waiting input when another device took its number', async (t) => {
  const sid = 'tabs-core-restart';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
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

test('two tabs opened before either has its terminal both stay, each with its input, when another device took a number', async (t) => {
  const sid = 'tabs-two-at-once';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
  const phone = await core.device();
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

test('a tab closed before the core answered leaves nothing behind for the terminal another device opens under its number', async (t) => {
  const sid = 'tabs-closed-early';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const phone = await core.device();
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

test('a tab closed on another device goes as soon as the person leaves it, by another tab or a new one', async (t) => {
  const sid = 'tabs-left-closed';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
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

test('closing a tab ends only the terminal it was given, not the one another device has started under its number since', async (t) => {
  const sid = 'tabs-number-reused';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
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

test('a shell the tab started anew itself is its own, whichever of the answer and the list comes first', async (t) => {
  const sid = 'tabs-own-respawn';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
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

test('a command waiting for a new tab reaches it under the number the core gave it', async (t) => {
  const sid = 'tabs-renamed-input';
  const first = sessionTerminalId(sid);
  const core = fakeCore(t);
  core.ensure(first, '/p');
  const pc = await core.device();
  const phone = await core.device();
  phone.getSessionTerminalTabs(sid);
  const onPhone = open(phone, core, sid, '/phone');
  phone.queueTerminalInput(`${first}:2`, 'ls\r');
  open(pc, core, sid, '/pc')();
  assert.equal(onPhone(), `${first}:3`);
  assert.deepEqual(phone.takePendingTerminalInput(`${first}:2`), []);
  assert.deepEqual(phone.takePendingTerminalInput(`${first}:3`), ['ls\r']);
});
