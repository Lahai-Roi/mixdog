import os from 'node:os';
import path from 'node:path';

/** The only Ego Lite binary this desktop runs: never taken from a phone, a request or a setting. */
export function egoBrowserBinaryPath(
  homedir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(
    homedir,
    '.local',
    'share',
    'ego',
    'active_version_dir',
    platform === 'win32' ? 'ego-browser.exe' : 'ego-browser'
  );
}
