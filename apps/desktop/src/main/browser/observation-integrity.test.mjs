import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { BrowserGuestStateStore } from './host-state.ts';
import { observationActions } from './actions/observe.ts';
import { createBrowserPageState } from './page-state.ts';
import { normalizeAgentUrl, assertResolvedAddressAllowed } from './url-policy.ts';
import { createBrowserDownloads } from './downloads.ts';

const page = () =>
  Object.assign(new EventEmitter(), {
    getURL: () => 'https://fixture.example/',
    getTitle: () => 'Fixture',
    getZoomFactor: () => 1,
    isLoading: () => false,
  });
test('canonical IPv4-mapped private and metadata addresses are rejected', () => {
  for (const address of ['::ffff:192.168.1.1', '::ffff:c0a8:101', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:0a00:0001']) {
    assert.throws(() => normalizeAgentUrl(`http://[${address}]/`), /private|metadata/);
  }
  assert.match(normalizeAgentUrl('http://[::ffff:8.8.8.8]/'), /808:808/);
  assert.throws(() => normalizeAgentUrl('http://[::ffff:a9fe:a9fe]/', { allowPrivateNetwork: true }), /metadata/);
  assert.throws(
    () => assertResolvedAddressAllowed('::ffff:a9fe:a9fe', 'fixture.example', { allowPrivateNetwork: true }),
    /metadata/
  );
});

test('cookie values stay private and known secrets remain masked in reads after navigation', async () => {
  const guest = page();
  const state = new BrowserGuestStateStore();
  const secret = 'opaque-credential-fixture-1234';
  state.rememberSecret(guest, secret);
  state.for(guest).refSet = { snapshotId: 'old' };
  state.beginDocument(guest);
  assert.equal(state.for(guest).refSet, undefined);
  const read = await observationActions.read({
    guest,
    command: { action: 'read' },
    services: {
      state,
      documents: {
        readPage: async () => ({
          url: guest.getURL(),
          title: 'Fixture',
          text: secret,
          total: secret.length,
          offset: 0,
        }),
      },
    },
  });
  assert.ok(!read.text.includes(secret));
  const cookies = createBrowserPageState({
    partitionSession: { cookies: { get: async () => [{ name: 'sid', value: secret, httpOnly: true }] } },
    urlPolicy: () => ({}),
  });
  assert.ok(!(await cookies.cookiesResult(guest, { action: 'cookies' })).text.includes(secret));
});

test("a wait takes the download the agent's last action started, never another one", async () => {
  const at = (id, state, fromLastAction) => ({
    ...{ id, file: `${id}.csv`, path: id, url: '', total: 1, mimeType: 'text/csv', state, fromLastAction },
  });
  const wait = (entries, poll, command) =>
    createBrowserDownloads({
      downloads: () => entries,
      pause: async () => poll(entries),
      attachMaxBytes: 1,
    }).listDownloads('s', { wait: true, timeoutMs: 500, ...command });

  let polls = 0;
  await wait([at('old', 'completed')], (entries) => {
    polls += 1;
    if (polls === 1) entries.unshift(at('new', 'in_progress', true));
    else entries[0].state = 'completed';
  });
  assert.equal(polls, 2, 'the export had not begun when the wait started');

  polls = 0;
  await wait([at('theirs', 'completed'), at('new', 'in_progress', true), at('old', 'completed')], (entries) => {
    polls += 1;
    entries[1].state = 'completed';
  });
  assert.equal(polls, 1, 'a file of the person that ended first is not it');

  await wait([at('new', 'completed', true)], () => assert.fail('already there'));

  for (const state of ['completed', 'in_progress']) {
    for (const command of [{}, { attach: true }]) {
      const finishing = async (entries) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        entries[0].state = 'completed';
      };
      await assert.rejects(
        wait([at('old', state)], finishing, command),
        /no download started within 500ms .* old old\.csv \(completed\), was not started by the last action/
      );
    }
  }
  await wait([at('old', 'completed')], () => assert.fail('already there'), { downloadId: 'old' });
});

