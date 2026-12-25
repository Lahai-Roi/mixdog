export interface RemoteTransportPeerTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export function remoteTransportOptIn(
  challenge: { transportWebrtc?: unknown; binaryFrames?: unknown },
  webrtcAvailable: boolean = typeof RTCPeerConnection === 'function'
): boolean {
  return challenge.transportWebrtc === 1 && challenge.binaryFrames === 1 && webrtcAvailable;
}

const REMOTE_TRANSPORT_DEPARTURE_LOOK_MS = 50;

export class CarrierDeparture {
  private enqueued = 0;
  private waiters: Array<{ after: number; resolve(): void; reject(error: Error): void }> = [];
  private timer: unknown = null;
  constructor(
    private readonly read: () => number,
    private readonly usable: () => boolean,
    private readonly timers: RemoteTransportPeerTimers,
    private readonly everyMs: number = REMOTE_TRANSPORT_DEPARTURE_LOOK_MS
  ) {}

  position(): number {
    return this.enqueued;
  }

  enqueue(bytes: number): void {
    this.enqueued += bytes;
    this.check();
  }

  since(position: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ after: position, resolve, reject });
      this.check();
    });
  }

  check(): void {
    if (this.waiters.length === 0) return;
    if (!this.usable()) {
      this.stop();
      for (const waiter of this.waiters.splice(0))
        waiter.reject(new Error('The carrier closed before the frame left it.'));
      return;
    }
    const buffered = this.read();
    while (this.waiters.length > 0 && buffered <= this.enqueued - this.waiters[0].after)
      this.waiters.shift()!.resolve();
    if (this.waiters.length === 0) {
      this.stop();
      return;
    }
    if (this.timer === null) {
      this.timer = this.timers.setTimeout(() => {
        this.timer = null;
        this.check();
      }, this.everyMs);
    }
  }

  private stop(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  end(): void {
    this.stop();
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('Relay transport session ended.'));
  }
}
