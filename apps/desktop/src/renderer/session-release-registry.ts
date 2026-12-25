type SessionReleaseHandler = (sessionId: string) => void;

const handlers = new Set<SessionReleaseHandler>();

/** Registers a per-session cleanup callback invoked when a session is deleted.
 *  Lazy modules register on load so the shell does not eagerly import them just to clean up state they never created. */
export function registerSessionRelease(handler: SessionReleaseHandler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

export function runSessionReleases(sessionId: string): void {
  for (const handler of handlers) {
    try {
      handler(sessionId);
    } catch {
      /* isolate cleanup failures across modules */
    }
  }
}
