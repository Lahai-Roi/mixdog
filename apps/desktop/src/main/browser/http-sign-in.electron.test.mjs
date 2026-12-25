import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { bundleElectronEntry, withTempWorkspace } from '../../../scripts/electron-harness.mjs';
import { runElectronFixture } from './electron-fixture.test-helper.mjs';

test('Chromium tells of a refused password and of a request the page gave up, and a declined one is refused in silence', async () => {
  const result = await withTempWorkspace(
    'mixdog-http-sign-in-',
    async (directory) => {
      const outfile = join(directory, 'index.mjs');
      await bundleElectronEntry({
        entry: new URL('./test-fixtures/http-sign-in.ts', import.meta.url),
        outfile,
        external: ['electron', 'ws'],
      });
      return runElectronFixture(outfile, 'HTTP_SIGN_IN', { HTTP_SIGN_IN_DIRECTORY: directory });
    },
    { maxRetries: 5, retryDelay: 200 }
  );
  assert.deepEqual(result, {
    ...{ asked: false, abandoned: 'none' },
    ...{ first: false, again: true, files: 'files' },
    ...{ declined: 401, polled: 401 },
  });
});
