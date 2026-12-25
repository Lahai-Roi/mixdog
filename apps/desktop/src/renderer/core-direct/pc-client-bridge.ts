import type { ProtocolClient, SessionFold } from '../../../../../packages/protocol-client/src/index.ts';

type PcCoreClientReader = () => ProtocolClient<SessionFold> | null;

let reader: PcCoreClientReader | null = null;

export function registerPcCoreClientReader(next: PcCoreClientReader): void {
  reader = next;
}

export function currentPcCoreClient(): ProtocolClient<SessionFold> | null {
  return reader ? reader() : null;
}
