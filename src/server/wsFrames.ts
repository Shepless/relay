import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';

/** RFC 6455 / RFC 7692 frame helpers for `ws.ts`: close codes, frame encoding, deflate and the accept key. */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFLATE_TRAILER = Buffer.from([0x00, 0x00, 0xff, 0xff]);

/** RFC 6455 section 7.4.1 valid wire close codes (excludes 1004, 1005, 1006, 1015, <1000, >=5000). */
export function isValidWireCloseCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  );
}

/** Slices a UTF-8 string to at most `maxBytes` bytes without splitting a multi-byte codepoint. */
export function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return buf;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end);
}

/** Encodes one unmasked server-to-client RFC 6455 frame (optionally with RSV1 set for permessage-deflate). */
export function encodeFrame(opcode: number, payload: Buffer, rsv1 = false): Buffer {
  const len = payload.length;
  const firstByte = 0x80 | (rsv1 ? 0x40 : 0) | (opcode & 0x0f);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** RFC 7692 §7.2.1 raw deflate (strips trailing 0x00 0x00 0xff 0xff sync-flush marker). */
export function deflateWsPayload(raw: Buffer): Buffer {
  const out = zlib.deflateRawSync(raw, { level: 1, finishFlush: zlib.constants.Z_SYNC_FLUSH });
  if (out.length >= 4 && out[out.length - 4] === 0 && out[out.length - 3] === 0 && out[out.length - 2] === 0xff && out[out.length - 1] === 0xff) {
    return out.subarray(0, out.length - 4);
  }
  return out;
}

/** RFC 7692 §7.2.2 raw inflate with strict `maxOutputLength` zip-bomb cap. */
export function inflateWsPayload(compressed: Buffer, maxOutputBytes: number): Buffer {
  return zlib.inflateRawSync(Buffer.concat([compressed, DEFLATE_TRAILER]), {
    finishFlush: zlib.constants.Z_SYNC_FLUSH,
    maxOutputLength: maxOutputBytes,
  });
}

/** Computes the RFC 6455 `Sec-WebSocket-Accept` response header for a client key. */
export function acceptKey(clientKey: string): string {
  return createHash('sha1').update(`${clientKey.trim()}${WS_GUID}`).digest('base64');
}
