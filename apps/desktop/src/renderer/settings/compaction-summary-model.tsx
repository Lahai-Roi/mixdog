import { useMemo, useState } from 'react';

import type { DesktopModelOption, DesktopModelSelection } from '../../shared/contract';
import { t } from '../i18n';
import { customProviderDisplayNames, filterConfiguredModels } from '../model-catalog';
import { ModelRouteEditor } from '../ModelRouteEditor';
import { normalizeModelOptions } from '../provider-display';
import { record } from '../record-utils';
import { SelectRow } from './capability-controls';
import type { PanelContext } from './capability-data';
import './compaction-summary-model.css';

interface SummaryRoute {
  provider: string;
  model: string;
  effort?: string;
}

function summaryRouteOf(value: unknown): SummaryRoute | null {
  const route = record(value);
  const provider = String(route.provider || '').trim();
  const model = String(route.model || '').trim();
  if (!provider || !model) return null;
  const effort = typeof route.effort === 'string' ? route.effort.trim() : '';
  return { provider, model, ...(effort ? { effort } : {}) };
}

// The runtime's compaction call effort when the route names none (`CallShape::compaction`).
const COMPACTION_DEFAULT_EFFORT = 'low';

/** Configured models for the custom route, without external agents and without the controls the route cannot store. */
function summaryRouteModels(models: unknown, providerSetup: unknown): DesktopModelOption[] {
  const catalog = Array.isArray(models) ? (models as DesktopModelOption[]) : [];
  return filterConfiguredModels(normalizeModelOptions(catalog), providerSetup)
    .filter((option) => option.runner !== 'acp')
    .map((option) => ({ ...option, fastCapable: false, autoEffortCapable: false, modelParameterOptions: [] }));
}

export function CompactionSummaryModelRows({
  data,
  busy,
  run,
  openCategory,
}: Pick<PanelContext, 'data' | 'run' | 'openCategory'> & { busy: boolean }) {
  const compaction = record(data.compaction);
  const savedMode = String(compaction.summaryMode || 'smart');
  const savedRoute = summaryRouteOf(compaction.summaryRoute);
  // The runtime refuses `custom` without a model, so picking it with none saved
  // shows the model row first and saves once a model is chosen. The draft holds
  // only while the saved mode it was picked over stays unchanged.
  const [draftOver, setDraftOver] = useState<string | null>(null);
  if (draftOver !== null && draftOver !== savedMode) setDraftOver(null);
  const mode = draftOver === null ? savedMode : 'custom';
  const models = useMemo(() => summaryRouteModels(data.models, data.providerSetup), [data.models, data.providerSetup]);
  const providerNames = useMemo(() => customProviderDisplayNames(data.providerSetup), [data.providerSetup]);
  const saveRoute = (selection: DesktopModelSelection) => {
    const route = summaryRouteOf(selection);
    if (route) void run('setCompactionSettings', [{ summaryMode: 'custom', summaryRoute: route }]);
  };
  return (
    <>
      <SelectRow
        title={t('Compaction summary model')}
        description={t(
          'Smart reuses the conversation’s cache while it is warm, otherwise the Maintainer or a lighter model. Custom model always uses the model you choose, with no fallback.'
        )}
        value={mode}
        disabled={busy}
        options={[
          { value: 'smart', label: t('Smart') },
          { value: 'maintainer', label: t('Maintainer') },
          { value: 'self', label: t('Conversation model') },
          { value: 'custom', label: t('Custom model') },
        ]}
        onChange={(summaryMode) => {
          if (summaryMode !== 'custom') {
            setDraftOver(null);
            if (summaryMode !== savedMode) void run('setCompactionSettings', [{ summaryMode }]);
          } else if (savedMode !== 'custom') {
            if (savedRoute) void run('setCompactionSettings', [{ summaryMode, summaryRoute: savedRoute }]);
            else setDraftOver(savedMode);
          }
        }}
      />
      {mode === 'custom' && (
        <div className="mixdog-settings__row compaction-summary-route-row">
          <div className="mixdog-settings__copy">
            <span className="mixdog-settings__row-title">{t('Custom compaction model')}</span>
            <span className="mixdog-settings__row-desc">{t('Summaries always use this model, with no fallback.')}</span>
          </div>
          <div className="settings-row-control">
            <ModelRouteEditor
              ariaLabel={t('Custom compaction model')}
              models={models}
              providerNames={providerNames}
              value={
                savedRoute
                  ? { ...savedRoute, effectiveEffort: savedRoute.effort ?? COMPACTION_DEFAULT_EFFORT }
                  : { provider: '', model: '' }
              }
              disabled={busy}
              catalogLoaded={Array.isArray(data.models)}
              // Main's saved effort for a model is not this route's.
              ignoreSavedEffort
              dropdown
              onChange={saveRoute}
              onOpenProviders={openCategory && (() => openCategory('providers'))}
            />
          </div>
        </div>
      )}
    </>
  );
}
