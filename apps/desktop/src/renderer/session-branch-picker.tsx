import { ChevronDown, GitBranch } from 'lucide-react';
import { useMemo } from 'react';
import type { DesktopSessionWorkspace } from '../shared/contract';
import { useSessionDiffOpeners } from './ComposerDock';
import { type ComposerIslandFlash, useBranchSwitchLocked } from './ComposerIsland';
import { t } from './i18n';
import { showDesktopToast } from './notifications';
import { ProgressSpinner } from './ProgressSpinner';
import { BranchIslandSegment } from './WorktreeIslandSegment';

const flashToast = (flash: ComposerIslandFlash) => showDesktopToast(flash.text, 'info');

/** The session's branch as a chip under the composer, off while the session works. */
export function SessionBranchPicker({
  sessionId,
  reviewSessionId,
  workspace,
  projectPath,
  workBusy,
  onOpenSessionDiff,
}: {
  sessionId: string;
  reviewSessionId: string;
  workspace: DesktopSessionWorkspace | null;
  projectPath: string;
  /** A turn runs or a sent message waits: no branch switch. */
  workBusy: boolean;
  onOpenSessionDiff?: () => void;
}) {
  const locked = useBranchSwitchLocked(sessionId, workBusy);
  const { openChanges } = useSessionDiffOpeners(reviewSessionId, onOpenSessionDiff);
  return useMemo(
    () => (
      <BranchIslandSegment
        chip
        sessionId={sessionId}
        workspace={workspace}
        projectPath={projectPath}
        locked={locked}
        onViewChanges={openChanges}
        onFlash={flashToast}
        renderTrigger={(button, view) => (
          <div className="composer-branch-context">
            <button {...button} type="button" className="branch-chip-trigger" disabled={locked}>
              {view.pending ? (
                <ProgressSpinner size={14} aria-hidden="true" />
              ) : (
                <GitBranch size={14} aria-hidden="true" />
              )}
              <span className="sr-only">{t('Branch')}</span>
              <span className="branch-chip-label">{view.branch}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </div>
        )}
      />
    ),
    [sessionId, workspace, projectPath, locked, openChanges]
  );
}
