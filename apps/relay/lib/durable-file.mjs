import { chmodSync, closeSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const WINDOWS = process.platform === 'win32';
const reported = new Set();

/** Replaces `path` by way of `temporary` (same directory), owner-only. It
 *  throws when the new content is not on disk and in place, and `path` is then
 *  the old file. After a power cut `path` is the old or the new file, complete;
 *  it is surely the new one only when the disk also confirmed the rename, and a
 *  disk that does not is logged once per file. */
export function replaceDurably(temporary, path, text) {
  const file = openSync(temporary, 'w', 0o600);
  try {
    writeFileSync(file, text);
    // Not the `flush` option: Node 24 ignores it for a UTF-8 string.
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  try {
    // Windows cannot flush a directory; there the renamed file is flushed again.
    const renamed = WINDOWS ? openSync(path, 'r+') : openSync(dirname(path), 'r');
    try {
      fsyncSync(renamed);
    } finally {
      closeSync(renamed);
    }
  } catch (error) {
    // Not thrown: the new file is live, and a caller that rolled back would differ from what the next start loads.
    if (reported.has(path)) return;
    reported.add(path);
    console.error(`[relay] a power cut now could bring back the previous ${basename(path)}:`, error.message);
  }
}
