import { useEffect, useMemo, useState } from 'react';

import { t } from '../i18n';
import { ActionButton } from './capability-controls';
import type { PanelContext } from './capability-data';
import {
  type HarnessBlock,
  LEAD_ROLE,
  leadPresetId,
  MIXDOG_PRESET,
  parseHarnessListing,
  parseHarnessPreset,
  presetAppliesToRole,
  presetModels,
  presetReplacesText,
} from './harness-contract';

export interface PresetReach {
  /** Whether new Lead conversations read the preset's text in place of this global one. */
  replaces(group: 'shared' | 'role', id: string, custom?: boolean): boolean;
  presetLabel: string;
  /** The model patterns the preset is limited to; empty when it serves every model. */
  models: readonly string[];
  openEditor(): void;
}

/** What the preset of new Lead conversations takes over from the global instruction texts. */
export function usePresetReach({ data, run, openCategory }: PanelContext): PresetReach {
  const preset = useMemo(() => {
    const { active, presets } = parseHarnessListing(data.instructionFiles);
    const chosen = presets.find((entry) => entry.id === leadPresetId(active));
    return chosen && presetAppliesToRole(chosen, LEAD_ROLE, false) ? chosen : undefined;
  }, [data.instructionFiles]);
  const key = preset && preset.id !== MIXDOG_PRESET ? `${preset.id}\n${preset.contentRevision}` : '';
  const [read, setRead] = useState<{ key: string; blocks: HarnessBlock[] }>();
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    void run('getInstructionFile', ['harness', key.split('\n')[0]], 'harness-read', false, true, 'throw').then(
      (value) => {
        if (live) setRead({ key, blocks: parseHarnessPreset(value)?.blocks ?? [] });
      },
      () => {}
    );
    return () => {
      live = false;
    };
  }, [run, key]);
  const blocks = key && read?.key === key ? read.blocks : undefined;
  return {
    replaces: (group, id, custom) => Boolean(blocks && presetReplacesText(blocks, group, id, custom)),
    presetLabel: preset?.label ?? '',
    models: preset ? presetModels(preset) : [],
    openEditor: () => openCategory?.('harness'),
  };
}

/** Above the texts the preset replaces: where the text new conversations read is edited. */
export function PresetReachNotice({ reach }: { reach: PresetReach }) {
  return (
    <div className="harness-preset-reach">
      <p>
        {t(
          'New conversations run on the {{preset}} preset, which has its own text in place of the items marked "Replaced by preset". Edits to those reach only conversations on Mixdog default.',
          { preset: reach.presetLabel }
        )}
      </p>
      {reach.models.length > 0 && (
        <p>
          {t(
            'It serves only the models it lists ({{models}}); with any other model, new conversations run on Mixdog default.',
            { models: reach.models.join(', ') }
          )}
        </p>
      )}
      <ActionButton onClick={reach.openEditor}>{t('Open preset editor')}</ActionButton>
    </div>
  );
}

export function ReplacedByPresetBadge() {
  return <span className="settings-status settings-status--warning">{t('Replaced by preset')}</span>;
}
