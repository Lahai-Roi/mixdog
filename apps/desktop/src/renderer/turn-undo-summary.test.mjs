import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decodeTurnChangesReply, turnUndoSummary, turnUndoToastText } from './turn-changes-model.ts';

const reply = (extra = {}) =>
  decodeTurnChangesReply({
    status: 'ready',
    checkpointId: 'cp',
    revision: 3,
    root: 'C:/p',
    files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0, state: 'applied', revertable: true }],
    canUndo: true,
    canReapply: false,
    ...extra,
  });

test('a row a shell command changed keeps the core’s revertable flag', () => {
  const decoded = reply({
    files: [
      { path: 'gen/out.js', status: 'A', outsideTools: true, revertable: true, state: 'applied' },
      { path: 'gen/kept.js', status: 'M', outsideTools: true, revertable: false, reason: 'not captured' },
    ],
  });
  assert.deepEqual(
    decoded.files.map((file) => [file.path, file.outsideTools, file.revertable]),
    [
      ['gen/out.js', true, true],
      ['gen/kept.js', true, false],
    ]
  );
});

test('the undo result decodes as the core sends it', () => {
  const decoded = reply({
    notCoveredScopes: ['ignored_files', 'non_git_folders', 'future_scope'],
    undoResult: {
      status: 'partial',
      outcomes: [
        { path: 'a.ts', status: 'restored_in_place', exactness: 'exact_raw' },
        {
          path: 'src\\new.ts',
          oldPath: 'src\\old.ts',
          status: 'left_untouched_changed_after_turn',
          earlierVersionAvailable: true,
          earlierBlobId: 'sha-1',
          detail: 'edited later',
        },
        { path: 'big.bin', status: 'not_captured', excludedReason: 'over_size_limit' },
        { path: 'odd.txt', status: 'some_new_status' },
      ],
      notCoveredScopes: ['ignored_files', 'ignored_files', 'git_directory'],
    },
  });
  assert.deepEqual(decoded.notCoveredScopes, ['ignored_files', 'non_git_folders']);
  assert.deepEqual(decoded.undoResult, {
    status: 'partial',
    outcomes: [
      { path: 'a.ts', status: 'restored_in_place', exactness: 'exact_raw' },
      {
        path: 'src/new.ts',
        oldPath: 'src/old.ts',
        status: 'left_untouched_changed_after_turn',
        earlierVersionAvailable: true,
        earlierBlobId: 'sha-1',
        detail: 'edited later',
      },
      { path: 'big.bin', status: 'not_captured', excludedReason: 'over_size_limit' },
    ],
    notCoveredScopes: ['ignored_files', 'git_directory'],
  });
});

test('a read with neither field decodes without them', () => {
  const decoded = reply();
  assert.equal('undoResult' in decoded, false);
  assert.equal('notCoveredScopes' in decoded, false);
});

test('a whole turn undone in a shared folder does not claim its command changes', () => {
  const shared = reply({
    notCoveredScopes: ['ignored_files', 'shared_folder_command_changes'],
    undoResult: {
      status: 'complete',
      outcomes: [{ path: 'a.ts', status: 'restored_in_place' }],
      notCoveredScopes: ['ignored_files', 'shared_folder_command_changes'],
    },
  });
  const whole = turnUndoSummary(shared, false, 'Changes undone', true);
  assert.equal(whole.tone, 'warn');
  assert.equal(whole.text, 'Edits undone \u00b7 command changes not tracked');
  assert.match(whole.notCovered, /shared with another session were not tracked/);
  assert.equal(turnUndoToastText(whole), whole.text, 'the toast, which shows no details, says it too');
  assert.equal(turnUndoSummary(shared, false, 'Reverted a.ts').text, 'Reverted a.ts');
  assert.equal(turnUndoSummary(shared, true, 'Changes reapplied', true).text, 'Changes reapplied');
});

test('the size limit the card names is the one the core keeps files under', () => {
  const core = readFileSync(
    new URL('../../../../native/core/crates/mixdog-core-review/src/turn_review/shadow.rs', import.meta.url),
    'utf8'
  );
  const mib = /MAX_UNTRACKED_FILE_BYTES: usize = (\d+) \* 1024 \* 1024;/.exec(core)?.[1];
  const left = turnUndoSummary(
    reply({
      undoResult: {
        status: 'unchanged',
        outcomes: [{ path: 'big.bin', status: 'not_captured', excludedReason: 'over_size_limit' }],
        notCoveredScopes: ['untracked_over_limit'],
      },
    }),
    false,
    'Changes undone'
  );
  assert.equal(left.leftAlone[0].reason, `over the ${mib} MiB file limit`);
  assert.ok(left.notCovered.includes(`new files over ${mib} MiB`), left.notCovered);
});

test('a file left alone reads with the specific reason the core gave', () => {
  const summary = turnUndoSummary(
    reply({
      undoResult: {
        status: 'partial',
        outcomes: [
          { path: 'a.ts', status: 'restored_in_place' },
          {
            path: 'big.bin',
            status: 'not_captured',
            excludedReason: 'over_size_limit',
            detail: 'exceeded 10 MiB raw file limit',
          },
          { path: 'odd.txt', status: 'not_captured', excludedReason: 'some_future_reason' },
          {
            path: 'Case.ts',
            status: 'left_untouched_conflict',
            detail: 'Windows case-insensitive alias conflict: expected Case.ts, found case.ts',
          },
        ],
        notCoveredScopes: [],
      },
    }),
    false,
    'Changes undone'
  );
  assert.deepEqual(summary.leftAlone, [
    { path: 'big.bin', reason: 'over the 10 MiB file limit' },
    { path: 'odd.txt', reason: 'not captured' },
    {
      path: 'Case.ts',
      reason: 'conflicts with a later change',
      detail: 'Windows case-insensitive alias conflict: expected Case.ts, found case.ts',
    },
  ]);
});
