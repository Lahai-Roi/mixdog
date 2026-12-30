import assert from 'node:assert/strict';
import test from 'node:test';

import { gitActionFailureText } from './source-control-action-failure.ts';

// The client library's failure for an op whose outcome it could not learn (packages/protocol-client ClientFailure).
const unknown = () =>
  Object.assign(new Error('opOutcomeUnknown'), {
    name: 'ClientError',
    detail: { kind: 'opOutcomeUnknown', opId: 'op-1', state: 'statusFailed' },
  });

test('an unknown outcome tells the person the Git action may have run', () => {
  const text = gitActionFailureText(unknown());
  assert.match(text, /may have run/);
  assert.match(text, /Check the repository status before trying it again/);
  assert.doesNotMatch(text, /opOutcomeUnknown/);
});

test('a Git action the core has no record of may have run: the core records none', () => {
  const fenced = Object.assign(new Error('nothing changed. Try it again.'), {
    detail: { kind: 'opNotApplied', opId: 'op-1' },
  });
  assert.equal(gitActionFailureText(fenced), gitActionFailureText(unknown()));
});
