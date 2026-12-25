import { isCatalogConnectorId } from '../shared/core-src/runtime/shared/connector-ids.mjs';
import type { TranscriptItem } from './desktop-types';
import { flattenedToolActivityItems } from './transcript-tool-core';

/** The catalog ids a tool round asks to connect (setup connect_connector). */
export function connectorCardIds(items: readonly TranscriptItem[]): string[] {
  const ids: string[] = [];
  for (const item of flattenedToolActivityItems(items)) {
    if (item.name !== 'setup') continue;
    const args = (item.args && typeof item.args === 'object' ? item.args : {}) as Record<string, unknown>;
    const id = typeof args.connector === 'string' ? args.connector : '';
    if (args.action === 'connect_connector' && isCatalogConnectorId(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
