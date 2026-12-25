import type { DesktopModelOption } from '../shared/contract';
import type { RecordValue } from './desktop-types';
import { record } from './record-utils';

export function providerSetupEntries(value: unknown): Array<RecordValue & { group: 'api' | 'oauth' | 'local' }> {
  const setup = record(value);
  return (['api', 'oauth', 'local'] as const).flatMap((group) => {
    const entries = setup[group];
    return Array.isArray(entries)
      ? entries.map(record).map((entry) => ({ ...entry, group }) as RecordValue & { group: typeof group })
      : [];
  });
}

/** Resolve generated provider ids to their setup names. */
export function customProviderDisplayNames(providerSetup: unknown): Record<string, string> {
  if (providerSetup == null) return {};
  const names: Record<string, string> = {};
  for (const entry of providerSetupEntries(providerSetup)) {
    const id = String(entry.id || entry.provider || '').trim();
    const name = String(entry.name || entry.label || '').trim();
    if (id && name) names[id] = name;
  }
  return names;
}

/** Provider names: setup names win, then the name carried on catalog rows
 *  (usable before/without the setup load). Custom providers only. */
export function catalogProviderNames(
  models: ReadonlyArray<{ provider: string; providerName?: string }> | null | undefined,
  setupNames?: Record<string, string>
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const model of models || []) {
    if (model.provider.startsWith('custom-') && model.providerName) names[model.provider] = model.providerName;
  }
  return { ...names, ...setupNames };
}

/** Whether a setup entry can run its models: signed in, keyed, or detected. */
export function providerEntryUsable(provider: RecordValue, providerSetup: unknown): boolean {
  if (record(providerSetup).managedByClient === true) return provider.usable === true;
  if (provider.custom === true) {
    if (provider.usable === false || provider.configError) return false;
    return provider.enabled !== false && (provider.authenticated !== false || provider.auth === 'none');
  }
  return provider.group === 'local'
    ? provider.detected === true && provider.enabled === true
    : provider.authenticated === true;
}

/** An external agent's entry: it runs its own loop instead of a provider's model. */
export function agentEntry(option: DesktopModelOption): boolean {
  return option.runner === 'acp';
}

export function filterConfiguredModels(
  models: DesktopModelOption[],
  providerSetup: unknown,
  providerSetupError = ''
): DesktopModelOption[] {
  if (providerSetup == null || providerSetupError) return models;
  const entries = providerSetupEntries(providerSetup);
  return models.filter((model) => {
    if (agentEntry(model)) return true;
    const provider = entries.find((entry) => String(entry.id || entry.provider || '') === model.provider);
    if (!provider) return false;
    const hidden =
      provider.custom === true &&
      ((Array.isArray(provider.models) &&
        provider.models.map(record).some((row) => row.id === model.model && row.hidden === true)) ||
        (Object.hasOwn(record(provider.modelOverrides), model.model) &&
          record(record(provider.modelOverrides)[model.model]).hidden === true));
    return !hidden && providerEntryUsable(provider, providerSetup);
  });
}
