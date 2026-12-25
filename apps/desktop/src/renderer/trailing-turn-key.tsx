import { createContext, type ComponentProps } from 'react';
import type { TranscriptItem } from './desktop-types';
import type { TranscriptRowModel } from './transcript-rows';
import { deferredModule, useDeferredModule } from './deferred-module';
import type * as TranscriptVisualizeCardModule from './transcript-visualize-card';

function isCompletedTurnBoundary(row: TranscriptRowModel): boolean {
  if (row._tag === 'Error') return true;
  if (row._tag === 'AssistantPart') {
    return Boolean(row.completion) || row.item.kind === 'turndone' || Boolean(row.turnChanges);
  }
  return false;
}

export function trailingOpenTurnKey(rows: readonly TranscriptRowModel[]): string {
  let openTurnKey = '';
  let lastOpenIndex = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row._tag === 'Thinking' || row._tag === 'BandRest' || row._tag === 'TurnGap') continue;
    if (row._tag === 'UserMessage' && (row.item.steered || row.item.steer)) continue;
    if (isCompletedTurnBoundary(row)) break;
    if (!openTurnKey) openTurnKey = row.turnKey;
    lastOpenIndex = index;
    if (row._tag === 'UserMessage') break;
  }
  return openTurnKey ? `${openTurnKey}#${lastOpenIndex}` : '';
}

export const TrailingTurnKeyContext = createContext<string | null>(null);

export function isTrailingTurnTools(rows: readonly TranscriptRowModel[], items: readonly TranscriptItem[]): boolean {
  const probe = items[items.length - 1];
  if (!probe) return false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row._tag === 'UserMessage' && !row.item.steered && !row.item.steer) return false;
    if (isCompletedTurnBoundary(row)) return false;
    if (row._tag === 'ToolActivity' && row.items.includes(probe)) return true;
    if ('item' in row && row.item === probe) return true;
  }
  return false;
}

/** Turn context needed to exclude automatic visualize previews from `TurnChangesCard` synchronously on render. */
export type TurnPreviewContext = {
  readonly sessionId: string;
  readonly toolItems: readonly TranscriptItem[];
  readonly replyText: string;
};

type ToolVisualizeCardsComponent = typeof TranscriptVisualizeCardModule.ToolVisualizeCards;
let registeredToolVisualizeCards: ToolVisualizeCardsComponent | null = null;
const visualizeCardModule = deferredModule<{ ToolVisualizeCards: ToolVisualizeCardsComponent }>(
  () => import('./transcript-visualize-card')
);

export function registerToolVisualizeCards(component: ToolVisualizeCardsComponent): void {
  registeredToolVisualizeCards = component;
}

export function preloadTranscriptVisualizeCards(): void {
  if (!registeredToolVisualizeCards) void visualizeCardModule.load().catch(() => undefined);
}

export function LazyToolVisualizeCards(props: ComponentProps<ToolVisualizeCardsComponent>) {
  const loaded = useDeferredModule(visualizeCardModule, { retry: true, load: !registeredToolVisualizeCards });
  const Component = registeredToolVisualizeCards ?? loaded?.ToolVisualizeCards;
  if (!Component) return null;
  return <Component {...props} />;
}
