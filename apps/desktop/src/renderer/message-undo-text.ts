import type { DesktopUndoFileReason, DesktopUndoNotCoveredScope } from '../shared/contract';
import { t } from './i18n';

const FILE_REASON: Record<DesktopUndoFileReason, string> = {
  recordMissing: 'No record of this change was kept',
  reviewUnsealed: 'The change record is still being written',
  reviewStateUnknown: 'The change record could not be read',
  outsideRoot: 'Outside the workspace',
  binaryOrOversized: 'Binary or too large to restore',
  changedByUser: 'Changed after the agent edited it',
  patchMismatch: 'Its contents no longer match the change',
  renameDestinationExists: 'A file already has its earlier name',
  missingFingerprint: 'Its earlier state was not recorded',
  inherited: 'Changed in an earlier session',
  rootUnavailable: 'The workspace folder is not available',
  rootMismatch: 'The workspace folder is a different one',
  unsupportedFilesystem: 'This filesystem does not support safe file restore',
  unsafeReplacement: 'Restoring it would overwrite other content',
  invalidOperation: 'The recorded change is not valid',
};

/** Why a file cannot be reverted, in one line. */
export function fileReasonText(reason: DesktopUndoFileReason): string {
  return t(FILE_REASON[reason]);
}

const NOT_COVERED: Record<DesktopUndoNotCoveredScope['scope'], Record<DesktopUndoNotCoveredScope['reason'], string>> = {
  commandChanges: {
    sharedFolder: 'Command changes in a folder shared with another session were not tracked and are not undone.',
  },
};

/** What an undo did not reach because it was never recorded, one line per kind. */
export function notCoveredLines(scopes: readonly DesktopUndoNotCoveredScope[] | undefined): string[] {
  return [...new Set((scopes ?? []).map((entry) => t(NOT_COVERED[entry.scope][entry.reason])))];
}
