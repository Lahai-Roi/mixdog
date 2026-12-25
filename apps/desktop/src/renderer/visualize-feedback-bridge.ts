import { useSyncExternalStore } from 'react';
import { deferredModule } from './deferred-module';
import type {
  VisualizeFeedback,
  consumeVisualizeFeedback as ConsumeVisualizeFeedbackFn,
  visualizeFeedbackPrompt as VisualizeFeedbackPromptFn,
} from './visualize-feedback-store';

/** Leads a tweaks line in message text; the transcript draws an icon instead (the emoji has no glyph on Windows). */
export const VISUALIZE_TWEAKS_MARK = '🎚';

export const VISUALIZE_FEEDBACK_STORAGE_KEY = 'mixdog:visualize-feedback:v1';
const EMPTY: VisualizeFeedback = Object.freeze({ pins: [], choices: [], tweaks: [] }) as VisualizeFeedback;

type VisualizeFeedbackBridgeImpl = {
  getFor(sessionId: string | undefined): VisualizeFeedback;
  subscribe(listener: () => void): () => void;
  consume: typeof ConsumeVisualizeFeedbackFn;
  prompt: typeof VisualizeFeedbackPromptFn;
};

let impl: VisualizeFeedbackBridgeImpl | null = null;
const pendingListeners = new Set<() => void>();
const wiredListeners = new Map<() => void, () => void>();
const storeModule = deferredModule(() => import('./visualize-feedback-store'));

/** Feedback queued before a reload is still stored (visualize-feedback-store.ts keeps it in sessionStorage). */
function hasStoredFeedback(): boolean {
  try {
    const raw = sessionStorage.getItem(VISUALIZE_FEEDBACK_STORAGE_KEY);
    return Boolean(raw && raw !== '[]');
  } catch {
    return false;
  }
}

export function registerVisualizeFeedbackBridge(next: VisualizeFeedbackBridgeImpl): void {
  if (impl) return;
  impl = next;
  for (const listener of [...pendingListeners]) {
    pendingListeners.delete(listener);
    if (!wiredListeners.has(listener)) {
      wiredListeners.set(listener, next.subscribe(listener));
    }
    listener();
  }
}

function subscribeBridge(listener: () => void): () => void {
  if (impl) return impl.subscribe(listener);
  pendingListeners.add(listener);
  if (hasStoredFeedback()) void storeModule.load().catch(() => undefined);
  return () => {
    pendingListeners.delete(listener);
    const off = wiredListeners.get(listener);
    if (off) {
      wiredListeners.delete(listener);
      off();
    }
  };
}

export function visualizeFeedbackFor(sessionId: string | undefined): VisualizeFeedback {
  return impl ? impl.getFor(sessionId) : EMPTY;
}

export function useVisualizeFeedback(sessionId: string | undefined): VisualizeFeedback {
  return useSyncExternalStore(
    subscribeBridge,
    () => visualizeFeedbackFor(sessionId),
    () => EMPTY
  );
}

export function visualizeFeedbackPending(value: VisualizeFeedback): boolean {
  return value.pins.length > 0 || value.choices.length > 0 || value.tweaks.length > 0;
}

export function consumeVisualizeFeedback(sessionId: string, sent: VisualizeFeedback): void {
  impl?.consume(sessionId, sent);
}

export function visualizeFeedbackPrompt(
  value: VisualizeFeedback,
  firstImageId: number
): ReturnType<typeof VisualizeFeedbackPromptFn> {
  if (impl) return impl.prompt(value, firstImageId);
  return { text: '', display: '', images: [] };
}

export type { VisualizeFeedback };
