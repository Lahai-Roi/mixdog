import type React from 'react';
import { BottomPanel, type useBottomPanelState } from './BottomPanel';
import { bottomPanelOpenForPane } from './bottom-panel-pane-state';
import { WORKBENCH_PANEL_REGISTRY } from './workbench-panel-registry';
import type { ProblemsPanelFilter } from './problems-filter';
import { deferredModule, useDeferredModule } from './deferred-module';
import { paneActiveSelection, type PaneLeaf } from './pane-layout';
import type { EditorNavigationState } from './use-editor-navigation';

const workbenchProblemsModule = deferredModule(() => import('./WorkbenchProblems'));

interface PaneProblemsRendererProps {
  bottomPanel: ReturnType<typeof useBottomPanelState>;
  problemsFilter: ProblemsPanelFilter;
  setProblemsFilter: (filter: ProblemsPanelFilter) => void;
  problemsCollapseNonce: number;
  setProblemsCollapseNonce: React.Dispatch<React.SetStateAction<number>>;
  openFileTab: (project: string, rel: string, line?: number, accessToken?: string) => void;
  openProblemQuickFix: EditorNavigationState['openProblemQuickFix'];
}

function LazyPaneProblems({
  leafId,
  project,
  rel,
  bottomPanel,
  problemsFilter,
  setProblemsFilter,
  problemsCollapseNonce,
  setProblemsCollapseNonce,
  openFileTab,
  openProblemQuickFix,
}: PaneProblemsRendererProps & { leafId: string; project: string; rel: string }) {
  const mod = useDeferredModule(workbenchProblemsModule);
  if (!mod) return null;
  const { ProjectProblemCount, WorkbenchProblemsFilter, WorkbenchProblemsPane, WorkbenchProblemsSeverityActions } = mod;
  const open = bottomPanelOpenForPane(bottomPanel.openPaneIds, leafId);
  return (
    <BottomPanel
      open={open}
      height={bottomPanel.height}
      motion={bottomPanel.motion}
      onHeightChange={bottomPanel.setHeight}
      tabs={WORKBENCH_PANEL_REGISTRY.map((panel) => ({
        id: panel.id,
        label: panel.label,
        ...(panel.id === 'problems' ? { badge: <ProjectProblemCount projectPath={project} /> } : {}),
      }))}
      activeTab="problems"
      onSelectTab={() => {}}
      onClose={() => bottomPanel.setOpenFor(leafId, false)}
      headerActions={<WorkbenchProblemsFilter filter={problemsFilter} onFilter={setProblemsFilter} />}
      actions={
        <WorkbenchProblemsSeverityActions
          projectPath={project}
          filter={problemsFilter}
          onFilter={setProblemsFilter}
          onCollapseAll={() => setProblemsCollapseNonce((value) => value + 1)}
        />
      }
    >
      {open && (
        <div
          className="workbench-panel-surface utility-dock-pane stable-surface-layer"
          data-tab="problems"
          data-surface-active="true"
        >
          <WorkbenchProblemsPane
            projectPath={project}
            active={open}
            activeFileRel={rel}
            filter={problemsFilter}
            collapseNonce={problemsCollapseNonce}
            onOpenFile={openFileTab}
            onQuickFix={openProblemQuickFix}
          />
        </div>
      )}
    </BottomPanel>
  );
}

export function renderPaneProblemsView(leaf: PaneLeaf, props: PaneProblemsRendererProps): React.ReactNode {
  const active = paneActiveSelection(leaf);
  if (active?.kind !== 'file') return null;
  return <LazyPaneProblems leafId={leaf.id} project={active.project} rel={active.rel} {...props} />;
}
