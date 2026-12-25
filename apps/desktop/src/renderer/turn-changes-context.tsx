import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { TranscriptRowModel } from './transcript-rows';
import type { DrawnTurnChanges, TurnRecord } from './turn-changes-model';

/** What the transcript hands every card: its session, whether that session is
 *  busy, whether its latest turn is still running, and the pane's routes. */
export type TurnChangesSurface = {
  sessionId: string;
  busy: boolean;
  turnRunning: boolean;
  trailingCheckpointShown?: boolean;
  onOpenSessionDiff?: () => void;
  onOpenFile?: (project: string, rel: string, line?: number, accessToken?: string) => void;
};

export const TurnChangesContext = createContext<TurnChangesSurface | null>(null);
export const TurnCardsWithheldContext = createContext<Set<string> | null>(null);
export const TurnCardsDrawnContext = createContext<DrawnTurnChanges | null>(null);
export const TurnRowsContext = createContext<(() => readonly TranscriptRowModel[]) | null>(null);

export type ToolTurn = TurnRecord & { visualized?: readonly string[] };

const ToolTurnContext = createContext<ToolTurn>({ checkpointId: '', boundary: '' });

export const useToolTurn = () => useContext(ToolTurnContext);

export function ToolTurnProvider({ checkpointId, boundary, visualized, children }: ToolTurn & { children: ReactNode }) {
  const turn = useMemo(() => ({ checkpointId, boundary, visualized }), [checkpointId, boundary, visualized]);
  return <ToolTurnContext.Provider value={turn}>{children}</ToolTurnContext.Provider>;
}
