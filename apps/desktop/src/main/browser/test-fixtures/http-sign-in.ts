/**
 * Fixture for http-sign-in.electron.test.mjs: a hidden page of the Browser Use
 * partition on a server that asks for a name and password over HTTP itself.
 * Prints `HTTP_SIGN_IN_RESULT <json>`: the prompt after each request of the
 * page, and what the page got.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';

import { app, BrowserWindow, session, webContents } from 'electron';

import { createBrowserHttpSignIns } from '../http-sign-in';
import { createBrowserPartition } from '../partition';

// Electron would show an uncaught error in a dialog on the screen.
const fail = (error: unknown) => {
  process.stderr.write(`${(error as Error)?.stack ?? error}\n`);
  app.exit(1);
};
process.on('uncaughtException', fail);
const directory = String(process.env.HTTP_SIGN_IN_DIRECTORY);
app.setPath('userData', directory);
app.commandLine.appendSwitch('no-proxy-server');

const RIGHT = `Basic ${Buffer.from('me:right').toString('base64')}`;

async function run(): Promise<void> {
  const server = createServer((request, response) => {
    const open = request.url === '/';
    if (open || request.headers.authorization === RIGHT) {
      response.end(open ? '<!doctype html><title>nas</title>' : 'files');
      return;
    }
    response.writeHead(401, { 'WWW-Authenticate': `Basic realm="${request.url}"` }).end('no');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const signIns = createBrowserHttpSignIns(() => false);
  const partition = createBrowserPartition({
    windowSession: session.defaultSession,
    assertResolvedResourceUrlAllowed: async () => {},
    downloadsDirectory: () => directory,
    sessionIdForGuest: () => undefined,
    defaultSessionId: 'default',
    onRequestFailed: (id, url) => {
      const page = webContents.fromId(id);
      if (page) signIns.failed(page, url);
    },
  });
  const window = new BrowserWindow({
    show: false,
    webPreferences: { session: partition.session, sandbox: true, contextIsolation: true },
  });
  const page = window.webContents;
  signIns.watch(page);
  const { port } = server.address() as AddressInfo;
  await page.loadURL(`http://127.0.0.1:${port}/`);
  /** The prompt once it is there, or once it is gone; null when neither comes in time. */
  const prompt = async (there: boolean) => {
    for (let turn = 0; turn < 100; turn += 1) {
      const pending = signIns.pending(page);
      if (Boolean(pending) === there) return pending ?? 'none';
      await pause(50);
    }
    return null;
  };
  const answer = async (given?: { username: string; password: string }) => {
    const pending = signIns.pending(page);
    if (pending) signIns.answer(page, pending.id, given);
  };
  const told = async () => {
    const pending = await prompt(true);
    return pending === null || pending === 'none' ? null : pending.prompt.refused === true;
  };
  const results: Record<string, unknown> = {};

  await page.executeJavaScript(`globalThis.stop = new AbortController();
    void fetch('/poll', { signal: stop.signal }).catch(() => undefined); 0`);
  results.asked = await told();
  await page.executeJavaScript('stop.abort()');
  results.abandoned = await prompt(false);

  const load = () => page.executeJavaScript("fetch('/poll').then((response) => response.status)");
  const declined = load();
  await prompt(true);
  await answer();
  results.declined = await declined;
  results.polled = await Promise.race([load(), pause(5_000, 'asks again')]);

  const files = page.executeJavaScript("fetch('/files').then((response) => response.text())");
  results.first = await told();
  await answer({ username: 'me', password: 'wrong' });
  results.again = await told();
  await answer({ username: 'me', password: 'right' });
  results.files = await files;

  window.destroy();
  partition.dispose();
  server.close();
  process.stdout.write(`HTTP_SIGN_IN_RESULT ${JSON.stringify(results)}\n`);
  app.exit(0);
}

app.whenReady().then(run).catch(fail);
