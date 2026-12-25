import { hasControlCharacter } from '../main/ipc-control-chars';

export function sessionDisplayName(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('title must be a string.');
  const text = value.trim();
  if (!text || text.length > 1_024 || hasControlCharacter(text)) {
    throw new TypeError('title is invalid.');
  }
  return text;
}
