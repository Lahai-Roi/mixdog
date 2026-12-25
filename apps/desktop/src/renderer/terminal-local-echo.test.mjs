// Predictive local echo: validation gating, echo consumption, rollback, and
// carry across split frames.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { adapterWorld } from './phone-adapter-world.mjs';
import { TerminalLocalEcho } from './terminal-local-echo.ts';

function makeEcho(anchor = 10) {
  const writes = [];
  const clock = { time: 0 };
  const echo = new TerminalLocalEcho({
    write: (data) => writes.push(data),
    renderAnchor: () => anchor,
    cols: () => 80,
    now: () => clock.time,
  });
  return { echo, writes, clock };
}

function validate(echo) {
  echo.onInput('a');
  assert.equal(echo.onIncoming('a'), 'a');
  echo.onInput('b');
  assert.equal(echo.onIncoming('b'), 'b');
}

test('predictions stay invisible until the shell echoes canonically twice', () => {
  const { echo, writes } = makeEcho();
  echo.onInput('a');
  assert.deepEqual(writes, []);
  assert.equal(echo.onIncoming('a'), 'a');
  echo.onInput('b');
  assert.deepEqual(writes, []);
  assert.equal(echo.onIncoming('b'), 'b');
  echo.onInput('c');
  assert.deepEqual(writes, ['c']);
  assert.equal(echo.onIncoming('c'), '');
  echo.reset();
});

test('mismatch rolls back the rendered region and resets validation', () => {
  const { echo, writes } = makeEcho();
  validate(echo);
  echo.onInput('c');
  assert.deepEqual(writes, ['c']);
  assert.equal(echo.onIncoming('x'), '\x1b[11G\x1b[Kx');
  echo.onInput('d');
  assert.deepEqual(writes, ['c'], 'validation resets after a mismatch');
  echo.reset();
});

test('cursor-safe sequences pass through without breaking a match', () => {
  const { echo } = makeEcho();
  validate(echo);
  echo.onInput('c');
  assert.equal(echo.onIncoming('\x1b[31mc\x1b[0m'), '\x1b[31m\x1b[0m');
  echo.reset();
});

test('split frames carry until the sequence completes', () => {
  const { echo } = makeEcho();
  validate(echo);
  echo.onInput('c');
  assert.equal(echo.onIncoming('\x1b'), '');
  assert.equal(echo.onIncoming('[31m'), '\x1b[31m');
  assert.equal(echo.onIncoming('c'), '');
  echo.reset();
});

test('backspace erases a pending predicted character locally', () => {
  const { echo, writes } = makeEcho();
  validate(echo);
  echo.onInput('c');
  echo.onInput('\x7f');
  assert.deepEqual(writes, ['c', '\b \b']);
  assert.equal(echo.onIncoming('c\b\x1b[K'), '');
  echo.reset();
});

test('wide characters render, erase, and roll back with 2-cell widths', () => {
  const { echo, writes } = makeEcho();
  validate(echo);
  echo.onInput('한');
  echo.onInput('\x7f');
  assert.deepEqual(writes, ['한', '\b\b  \b\b']);
  assert.equal(echo.onIncoming('한\b\b  \b\b'), '');
  echo.reset();
});

test('a silent shell expires predictions and erases ghost glyphs', () => {
  const { echo, writes, clock } = makeEcho();
  validate(echo);
  echo.onInput('c');
  assert.deepEqual(writes, ['c']);
  clock.time += 3_000;
  echo.onInput('d');
  assert.equal(writes[1], '\x1b[11G\x1b[K');
  assert.ok(!writes.includes('d'), 'validation restarts after expiry');
  echo.reset();
});

test('cursor-moving output is a mismatch, never consumed', () => {
  const { echo } = makeEcho();
  validate(echo);
  echo.onInput('c');
  assert.equal(echo.onIncoming('\x1b[2Dabc'), '\x1b[11G\x1b[K\x1b[2Dabc');
  echo.reset();
});

/** `makeEcho` with `type`: each key of `text`, answered before the next one is typed. */
function makeTypedEcho() {
  const { echo, writes } = makeEcho();
  const type = (text, answer = (key) => key) => {
    for (const key of text) {
      echo.onInput(key);
      const echoed = answer(key);
      if (echoed) echo.onIncoming(echoed);
    }
  };
  return { echo, writes, type };
}

const silent = () => '';

test('a password typed after `ssh host` is never drawn, however the prompt comes', () => {
  // Typed line by line, each key echoed before the next.
  const prompt = makeTypedEcho();
  prompt.type('ssh host');
  assert.deepEqual(prompt.writes, [...' host'], 'the command itself is predicted');
  prompt.writes.length = 0;
  prompt.echo.onInput('\r');
  prompt.type('secret', silent);
  assert.deepEqual(prompt.writes, [], 'before the prompt is there');
  prompt.echo.onIncoming("\r\nuser@host's password: ");
  prompt.type('secret', silent);
  assert.deepEqual(prompt.writes, []);
  prompt.echo.reset();

  // The echo of the command is still on its way when the password is typed.
  const slow = makeTypedEcho();
  slow.type('ssh');
  slow.type(' host', silent);
  slow.writes.length = 0;
  slow.echo.onInput('\r');
  slow.echo.onIncoming(' host');
  slow.type('secret', silent);
  assert.deepEqual(slow.writes, []);
  slow.echo.reset();

  // The command came from the chat, or a running script asks: no Enter was typed here.
  const script = makeTypedEcho();
  script.type('ab');
  script.echo.onIncoming('[sudo] password for user: ');
  script.type('secret', silent);
  assert.deepEqual(script.writes, []);
  script.echo.reset();
});

test('a password in a masked field is never drawn, whatever the mask and also when the mask is part of it', () => {
  for (const mask of ['*', '#', 'x']) {
    const masked = makeTypedEcho();
    masked.echo.onIncoming('Password: ');
    masked.type(`${mask}b${mask}${mask}c`, () => mask);
    assert.deepEqual(masked.writes, [], `masked by ${mask}`);
    masked.echo.reset();
  }
});

test('a piece of a password prompt that happens to be the key typed confirms no echo', () => {
  const pieces = makeTypedEcho();
  pieces.type('ssh host');
  pieces.echo.onInput('\r');
  pieces.writes.length = 0;
  pieces.type('p');
  pieces.type('in', silent);
  assert.deepEqual(pieces.writes, []);
  pieces.echo.reset();
});

test('the next command line is predicted again once its first keys are echoed, also those typed faster than that', () => {
  const { echo, writes, type } = makeTypedEcho();
  const enter = () => {
    echo.onInput('\r');
    echo.onIncoming('\r\na.txt\r\n$ ');
    writes.length = 0;
  };
  type('ls');
  enter();
  type('cd s', (key) => `\x1b[93m${key}\x1b[0m`);
  assert.deepEqual(writes, [' ', 's']);

  enter();
  type('cd sf', silent);
  echo.onInput('\x7f');
  assert.equal(echo.onIncoming('cd'), 'cd');
  assert.deepEqual(writes, [], 'nothing is drawn before the echoes are back');
  type('r', silent);
  assert.deepEqual(writes, [' sf\b \br'], 'the next key draws what is still on its way');
  assert.equal(echo.onIncoming(' sf\b \br'), '', 'their echoes are not written a second time');
  type('c');
  assert.deepEqual(writes.slice(1), ['c']);
  echo.reset();
});

test('the shim announces a completed reconnection to mounted terminal panes, never the first connect', async () => {
  const { world } = await adapterWorld();
  const reconnected = () => world.events.filter((event) => event.ev === 'reconnected').length;
  assert.equal(reconnected(), 0);
  world.setRandom(() => 0);
  world.peerClose(world.sockets[0], 1006);
  await world.advance(0);
  await world.accept();
  await world.until(() => reconnected() === 1);
});
// Source-text on purpose: TerminalPane mounts xterm and a PTY, which a renderer test cannot run; the shim
// event above and terminal-connect-gate.test.mjs own the behaviour, this pins the pane's subscription wiring.
test('a mounted terminal pane re-ensures on reconnect through its connect gate and cleans up on unmount', async () => {
  const pane = await readFile(new URL('./TerminalPane.tsx', import.meta.url), 'utf8');
  // Every (re)connect goes through the gate, which starts none while one is in flight (terminal-connect-gate.test.mjs).
  assert.match(pane, /const attemptEnsure = \(\) => \{\s*if \(disposed[^}]*connectGate\.connect\(\);/);
  assert.match(pane, /addEventListener\(\s*['"]mixdog:remote-reconnected['"],\s*onRemoteReconnected\s*\)/);
  assert.match(pane, /removeEventListener\(\s*['"]mixdog:remote-reconnected['"],\s*onRemoteReconnected\s*\)/);
});
