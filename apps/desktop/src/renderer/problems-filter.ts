export interface ProblemsPanelFilter {
  query: string;
  showErrors: boolean;
  showWarnings: boolean;
  showInfos: boolean;
  activeFileOnly: boolean;
  sort: 'severity' | 'position';
  view: 'tree' | 'table';
}

export const DEFAULT_PROBLEMS_PANEL_FILTER: ProblemsPanelFilter = Object.freeze({
  query: '',
  showErrors: true,
  showWarnings: true,
  showInfos: true,
  activeFileOnly: false,
  sort: 'severity',
  view: 'tree',
});
