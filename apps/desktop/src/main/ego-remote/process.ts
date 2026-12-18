import { execFile } from 'node:child_process';

/** Whether Ego Lite's own app is running. The phone never starts it, so this decides before any worker is launched. */
export function isEgoLiteRunning(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const windows = platform === 'win32';
  const file = windows ? 'tasklist.exe' : 'pgrep';
  const args = windows ? ['/FI', 'IMAGENAME eq ego.exe', '/FO', 'CSV', '/NH'] : ['-xi', 'ego'];
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      resolve(windows ? /"ego\.exe"/iu.test(String(stdout)) : !error);
    });
  });
}
