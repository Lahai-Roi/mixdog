// The phone's side of the desktop's visualize changes: its lane is registered on every connection, so no change goes to nobody.
// What a change says is read by remote-protocol-visualize.ts, which the start of the page does without.
import type { ProtocolClient, SessionFold } from '../../../../packages/protocol-client/src/index.ts';
import type { DesktopVisualizeEvent } from '../shared/visualize';
import { type LazyModule, rpcClient } from './remote-rpc-helpers';
import type { PhoneProtocolHost } from './remote-shim-protocol';

type Client = ProtocolClient<SessionFold>;
type EventReader = (params: unknown) => DesktopVisualizeEvent | null;
/** Makes the reader of one connection's notifications. */
type EventReaderFactory = (resync: () => void) => EventReader;

export function installVisualizeLane(host: PhoneProtocolHost, reader: LazyModule<EventReaderFactory>): () => void {
  const { ctx } = host;
  let unwire: (() => void) | undefined;
  let stopped = false;
  const wire = (client: Client): void => {
    if (stopped) return;
    unwire?.();
    /** False once this connection was retired (another took its place, or its pairing ended): what it still loads or asks
     *  for then says nothing. */
    let active = true;
    const resync = (): void => ctx.requestResync();
    let read: EventReader | undefined;
    /** Changes that arrived before their reader did, in order. */
    const waiting: unknown[] = [];
    const deliver = (): void => {
      if (!active) return;
      const make = reader.peek();
      if (!make) {
        // Still waiting after a failed load, they are tried again with the next change or connection.
        if (waiting.length > 0) void reader.load().then(deliver, () => undefined);
        return;
      }
      read ??= make(resync);
      for (const params of waiting.splice(0)) {
        const event = read(params);
        if (event) ctx.fanOut(ctx.visualizeListeners, event);
      }
    };
    // Notifications flow only while the current connection holds the lane registration; otherwise the section drives a read.
    let notifications = false;
    let registering = 0;
    const register = (): void => {
      const attempt = ++registering;
      notifications = false;
      void rpcClient(client, 'visualize/command', { action: 'lane', input: { on: true } }).then(
        () => {
          if (!active || attempt !== registering) return;
          notifications = true;
          // Changes between the connection's read and its registration went to nobody.
          resync();
          deliver();
        },
        () => undefined
      );
    };
    if (client.status.state === 'ready') register();
    const offStatus = client.on((incoming) => {
      if (incoming.type !== 'status') return;
      registering++;
      notifications = false;
      if (incoming.status.state === 'ready') register();
    });
    const offStore = client.store.subscribe((change) => {
      if (
        change.type !== 'section' ||
        change.section !== ('hostState' as never) ||
        change.key !== 'visualize' ||
        !client.store.appLive()
      )
        return;
      if (!notifications) resync();
    });
    const offEvents = client.on((incoming) => {
      if (incoming.type !== 'notification') return;
      const { method, params } = incoming.notification as { method: string; params?: unknown };
      if (method !== 'visualize/changed') return;
      waiting.push(params);
      deliver();
    });
    unwire = () => {
      active = false;
      registering++;
      waiting.length = 0;
      offStatus();
      offStore();
      offEvents();
    };
  };
  const off = host.onClient?.(wire);
  // A re-pairing retires the client before another is there.
  const offReset = host.onPairingReset?.(() => unwire?.());
  if (!off)
    void ctx.phone.start().then(
      () => wire(host.client()),
      () => undefined
    );
  return () => {
    stopped = true;
    off?.();
    offReset?.();
    unwire?.();
  };
}
