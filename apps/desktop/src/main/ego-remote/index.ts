import { egoBrowserBinaryPath } from './binary';
import { createEgoRemote, type EgoRemote, type EgoRemoteDeps } from './remote';
import { startEgoWorkerBridge } from './worker-bridge';
import { isEgoLiteRunning } from './process';

export { applyEgoRemoteEnabled, createEgoRemotePreference, type EgoRemotePreference } from './preference';
export { createEgoRemote, type EgoRemote, type EgoRemoteDeps } from './remote';

/** The production wiring: the fixed binary and the process check; the rest comes from the host. */
export function createDesktopEgoRemote(deps: Omit<EgoRemoteDeps, 'isEgoRunning' | 'startBridge'>): EgoRemote {
  return createEgoRemote({
    ...deps,
    isEgoRunning: () => isEgoLiteRunning(),
    startBridge: () => startEgoWorkerBridge({ command: egoBrowserBinaryPath() }),
  });
}
