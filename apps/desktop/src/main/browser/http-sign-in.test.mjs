import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createBrowserHttpSignIns } from './http-sign-in.ts';
import { createBrowserLocalPrompts } from './local-prompts.ts';

const ROUTER = 'http://192.168.0.1/';

function page(url = 'about:blank') {
  return Object.assign(new EventEmitter(), { url, getURL: () => url });
}

function fixture(guest = page()) {
  const agent = { moved: false };
  const signIns = createBrowserHttpSignIns(() => agent.moved);
  signIns.watch(guest);
  const prompts = createBrowserLocalPrompts({
    state: { for: () => ({}), blockingDialog: () => null },
    controller: () => 's1',
    dialogs: {},
    uploads: {},
    signIns,
  });
  /** The request Electron asks about: `answers` stays empty while it waits for a person. */
  const login = (url, { isMainFrame = true, firstAuthAttempt = true, realm = 'router', ...server } = {}) => {
    const asked = { held: false, answers: [] };
    const { host, port } = { host: new URL(url).hostname, port: Number(new URL(url).port) || 80, ...server };
    guest.emit(
      'login',
      { preventDefault: () => (asked.held = true) },
      { url, isMainFrame, firstAuthAttempt },
      { isProxy: false, scheme: 'basic', host, port, realm, ...server },
      (...given) => asked.answers.push(given)
    );
    return asked;
  };
  const shown = () => prompts.describe(guest).dialog;
  const answer = (extra) =>
    prompts.answer(guest, { type: 'answer-dialog', requestId: shown().id, accept: true, ...extra }, () => {});
  const navigate = (details = {}) =>
    guest.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, ...details });
  return { agent, guest, signIns, prompts, login, shown, answer, navigate };
}

test('a server that asks for a password itself is a prompt of the pane, asked again until it is right', async () => {
  const f = fixture();
  const first = f.login(ROUTER);
  assert.equal(first.held, true, 'Electron does not refuse it');
  assert.deepEqual(f.shown(), {
    ...{ id: f.shown().id, type: 'sign-in', message: '' },
    signIn: { host: '192.168.0.1', plain: true },
  });
  await assert.rejects(
    f.prompts.answer(f.guest, { type: 'answer-dialog', requestId: 'sign_in_9', accept: true }, () => {}),
    /prompt changed/
  );
  assert.deepEqual(first.answers, []);
  await f.answer({ username: 'admin', password: 'wrong' });
  assert.deepEqual(first.answers, [['admin', 'wrong']]);
  assert.equal(f.shown(), undefined);

  const again = f.login(ROUTER, { firstAuthAttempt: false });
  assert.deepEqual(f.shown().signIn, { host: '192.168.0.1', refused: true, plain: true }, 'refused by the server');
  await f.answer({ accept: false });
  assert.deepEqual(again.answers, [[]], 'the page goes on to what the server shows without one');

  const unnamed = f.login(ROUTER);
  await f.answer();
  assert.deepEqual(unnamed.answers, [[]], 'a client that knows no such prompt sends no name');
});

test('only the page itself and what it loads from its own origin may ask, once for one place', async () => {
  const f = fixture(page('http://nas.test:5000/home'));
  assert.equal(f.login('http://ads.test/pixel', { isMainFrame: false }).held, false, 'another site cannot ask');
  const picture = f.login('http://nas.test:5000/a.png', { isMainFrame: false });
  const data = f.login('http://nas.test:5000/data', { isMainFrame: false });
  const other = f.login('http://nas.test:5000/admin', { isMainFrame: false, realm: 'admin' });
  assert.equal(f.shown().signIn.host, 'nas.test:5000');
  await f.answer({ username: 'me', password: 'pw' });
  assert.deepEqual([picture.answers, data.answers, other.answers], [[['me', 'pw']], [['me', 'pw']], []]);
  assert.ok(f.shown(), 'the other area is asked for itself');

  const proxied = fixture();
  proxied.login('http://site.test/', { isProxy: true, host: 'proxy.lan', port: 3128 });
  assert.deepEqual(
    proxied.shown().signIn,
    { host: 'proxy.lan:3128', proxy: true },
    'the one that gets the password is named'
  );
});

test('a person is told that a password crosses the network readable, not where nobody could read it', () => {
  for (const [url, server, plain] of [
    ['http://nas.lan:5000/', {}, true],
    ['http://nas.lan:5000/', { scheme: 'digest' }, undefined],
    ['https://nas.lan:5001/', {}, undefined],
    ['http://localhost:8080/', {}, undefined],
    ['http://127.0.0.1:8080/', {}, undefined],
  ]) {
    const f = fixture();
    f.login(url, server);
    assert.equal(f.shown().signIn.plain, plain, `${url} ${server.scheme ?? 'basic'}`);
  }
});

test('a place the person declined does not ask again for what the page keeps loading, until the page is loaded anew', async () => {
  const f = fixture(page('http://nas.test:5000/home'));
  const poll = (realm) => f.login('http://nas.test:5000/state', { isMainFrame: false, realm });
  poll();
  await f.answer({ accept: false });
  assert.equal(poll().held, false, 'refused without a word');
  assert.equal(f.shown(), undefined);
  assert.equal(poll('admin').held, true, 'another area still asks');
  await f.answer({ username: 'me', password: 'wrong' });
  assert.equal(poll('admin').held, true, 'an answer that was wrong is no refusal to answer');
  assert.equal(f.login('http://nas.test:5000/home').held, true, 'the page itself asks');
  f.navigate();
  assert.equal(poll().held, true);
});

test('a request the page gave up takes its prompt along, not one that others still wait for', () => {
  const f = fixture(page('http://nas.test:5000/home'));
  const data = f.login('http://nas.test:5000/data', { isMainFrame: false });
  const picture = f.login('http://nas.test:5000/a.png', { isMainFrame: false });
  f.signIns.failed(f.guest, 'http://nas.test:5000/other');
  f.signIns.failed(f.guest, 'http://nas.test:5000/data');
  assert.deepEqual([data.answers, picture.answers], [[[]], []]);
  assert.ok(f.shown());
  f.signIns.failed(f.guest, 'http://nas.test:5000/a.png');
  assert.equal(f.shown(), undefined);
  f.signIns.failed(f.guest, 'http://nas.test:5000/a.png');
});

test('a page the agent moved is refused as before, and asks once the person loads it', () => {
  const f = fixture();
  f.agent.moved = true;
  assert.equal(f.login(ROUTER).held, false);
  assert.equal(f.shown(), undefined);
  f.agent.moved = false;
  assert.equal(f.login(ROUTER).held, true);
  assert.ok(f.shown());
});

test('a page left or stopped takes its prompt along; what a loaded page still asks for stays', () => {
  const f = fixture(page(ROUTER));
  const left = f.login(ROUTER);
  f.navigate({ isSameDocument: true });
  f.navigate({ isMainFrame: false });
  assert.ok(f.shown());
  f.navigate();
  assert.equal(f.shown(), undefined);
  assert.deepEqual(left.answers, [[]]);

  const stopped = f.login(ROUTER);
  f.guest.emit('did-stop-loading');
  assert.equal(f.shown(), undefined);
  assert.deepEqual(stopped.answers, [[]]);

  f.login(`${ROUTER}data`, { isMainFrame: false });
  f.guest.emit('did-stop-loading');
  assert.ok(f.shown(), 'a request of a page that finished loading still waits');
});
