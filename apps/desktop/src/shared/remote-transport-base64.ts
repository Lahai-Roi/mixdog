import { base64Encode } from './remote-e2ee';

export const REMOTE_TRANSPORT_PREFIX_BYTES = 5;
export const REMOTE_TRANSPORT_CHUNK_HEADER_BYTES = REMOTE_TRANSPORT_PREFIX_BYTES + 8 + 4 + 4 + 4;
export const REMOTE_TRANSPORT_MAX_MESSAGE_BYTES = 64 * 1024 - 6 - 64;
export const REMOTE_TRANSPORT_CHUNK_BYTES = REMOTE_TRANSPORT_MAX_MESSAGE_BYTES - REMOTE_TRANSPORT_CHUNK_HEADER_BYTES;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value);

export function mapRemoteTransportBytes(
  payload: unknown,
  write: (bytes: Uint8Array, member: string, field: string) => unknown
): unknown {
  if (!isFields(payload)) return payload;
  let out: Fields | null = null;
  for (const member of Object.keys(payload)) {
    const inner = payload[member];
    if (!isFields(inner)) continue;
    let copy: Fields | null = null;
    for (const field of Object.keys(inner)) {
      const value = inner[field];
      if (!(value instanceof Uint8Array)) continue;
      copy ??= { ...inner };
      copy[field] = write(value, member, field);
    }
    if (copy) {
      out ??= { ...payload };
      out[member] = copy;
    }
  }
  return out ?? payload;
}

export function remoteTransportWithBase64(payload: unknown): unknown {
  return mapRemoteTransportBytes(payload, (bytes) => base64Encode(bytes));
}
