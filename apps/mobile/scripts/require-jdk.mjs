import { spawnSync } from 'node:child_process';

for (const tool of ['javac', 'java']) {
  if (spawnSync(tool, ['-version'], { stdio: 'ignore' }).error?.code !== 'ENOENT') continue;
  console.error(`test:java needs a JDK: ${tool} is not on the PATH.`);
  process.exit(1);
}
