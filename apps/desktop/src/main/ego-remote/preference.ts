import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The PC user's opt-in to let a paired phone use Ego Lite's signed-in profile. Off until they turn it on; a missing or
 *  unreadable file is off. */
export function createEgoRemotePreference(file: string) {
  const read = (): boolean => {
    try {
      return (JSON.parse(readFileSync(file, 'utf8')) as { enabled?: unknown }).enabled === true;
    } catch {
      return false;
    }
  };
  let enabled = read();
  return {
    get: (): boolean => enabled,
    set(next: boolean): boolean {
      // Turning it off takes effect before the file is touched: a failed write must not leave access granted.
      if (!next) enabled = false;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ enabled: next }), 'utf8');
      enabled = next;
      return enabled;
    },
  };
}

/** Applies the opt-in, then `afterChange` (end the worker, tell the windows) whether or not it could be stored. */
export async function applyEgoRemoteEnabled(
  preference: Pick<EgoRemotePreference, 'set'>,
  enabled: boolean,
  afterChange: () => Promise<void> | void
): Promise<boolean> {
  try {
    return preference.set(enabled);
  } finally {
    await afterChange();
  }
}

export type EgoRemotePreference = ReturnType<typeof createEgoRemotePreference>;
