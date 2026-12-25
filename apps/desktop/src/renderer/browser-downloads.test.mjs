import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installTestDom } from './test-support/test-dom.mjs';
import { BrowserDownloads } from './BrowserDownloads.tsx';
import { t } from './i18n.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const MB = 1024 * 1024;

test('a download shows how far it is, how it ended, and offers only what can be done with it', async (context) => {
  const { dom } = installTestDom(null, {
    html: '<!doctype html><html><body><main></main></body></html>',
    expose: ['HTMLElement', 'Node'],
    actEnvironment: false,
  });
  const root = createRoot(document.querySelector('main'));
  context.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
  });
  const sent = [];
  const control = async (action) => void sent.push(action);
  const show = (row) =>
    act(async () =>
      root.render(
        React.createElement(BrowserDownloads, {
          downloads: row && [
            { id: 'd1', name: 'film.mkv', folder: 'D:/Files', received: 300 * MB, total: 600 * MB, ...row },
          ],
          control,
        })
      )
    );
  const status = () => document.querySelector('.file-download-status').textContent;
  const labels = () => [...document.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'));
  const press = (index) => act(async () => document.querySelectorAll('button')[index].click());
  const name = { name: 'film.mkv' };

  await show({ state: 'running' });
  assert.equal(status(), '300 MB / 600 MB');
  assert.equal(document.querySelector('progress').value / document.querySelector('progress').max, 0.5);
  assert.deepEqual(labels(), [t('Cancel download of {{name}}', name)]);
  await press(0);

  await show({ state: 'running', total: 0 });
  assert.equal(status(), '300 MB');
  assert.equal(document.querySelector('progress').hasAttribute('value'), false, 'the site did not say how large it is');

  await show({ state: 'stopped' });
  assert.equal(status(), t('Connection lost'));
  assert.equal(document.querySelector('progress'), null);
  assert.deepEqual(labels(), [t('Retry download of {{name}}', name), t('Cancel download of {{name}}', name)]);
  await press(0);

  await show({ state: 'done' });
  assert.equal(status(), t('Saved to {{path}}', { path: 'D:/Files' }));
  assert.deepEqual(labels(), [t('Dismiss {{name}}', name)]);
  await press(0);

  await show({ state: 'failed' });
  assert.equal(document.querySelector('[role="alert"]').textContent, t('Unable to download the file'));
  assert.deepEqual(labels(), [t('Dismiss {{name}}', name)]);

  assert.deepEqual(
    sent,
    ['cancel', 'resume', 'dismiss'].map((what) => ({ type: 'download', downloadId: 'd1', act: what }))
  );
  await show(undefined);
  assert.equal(document.querySelector('.browser-downloads'), null);
});
