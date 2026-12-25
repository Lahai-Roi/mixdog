/** `window.localStorage`, or null where it is absent or access throws. */
export function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Choices the storage refused (full, or absent): each holds for this window while the storage keeps the value it had then. */
const unsaved = new Map<string, { value: string; over: string | null }>();

const stored = (key: string): string | null => safeLocalStorage()?.getItem(key) ?? null;

/** The user's choice under `key`, as {@link writeChoice} left it. */
export function readChoice(key: string): string | null {
  const saved = stored(key);
  const held = unsaved.get(key);
  return held && held.over === saved ? held.value : saved;
}

/** Stores the user's choice, or keeps it for this window when the storage refuses it; null removes it. */
export function writeChoice(key: string, value: string | null): void {
  unsaved.delete(key);
  const storage = safeLocalStorage();
  if (value === null) {
    storage?.removeItem(key);
    return;
  }
  try {
    if (storage) {
      storage.setItem(key, value);
      return;
    }
  } catch {
    // Kept below.
  }
  unsaved.set(key, { value, over: stored(key) });
}
