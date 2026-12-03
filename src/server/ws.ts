import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import * as zlib from 'node:zlib';

/**
 * Zero-dependency RFC 6455 + RFC 7692 (permessage-deflate) WebSocket connection over a Node HTTP
 * `upgrade` socket. Supports text frames, client unmasking, 7/16/64-bit lengths, fragmented
 * messages, stateless per-message deflate compression (>1 KiB), ping/pong heartbeats, TCP_NODELAY,
 * clean close handshakes, and a 16 MiB message cap (with inflate zip-bomb protection).
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_BUFFER_BYTES = 24 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;
const DEFLATE_MIN_BYTES = 1024;
const DEFLATE_TRAILER = Buffer.from([0x00, 0x00, 0xff, 0xff]);

/** RFC 6455 section 7.4.1 valid wire close codes (excludes 1004, 1005, 1006, 1015, <1000, >=5000). */
function isValidWireCloseCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  );
}

/** Slices a UTF-8 string to at most `maxBytes` bytes without splitting a multi-byte codepoint. */
function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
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

export interface WsConnection {
  send(text: string): void;
  sendJson(value: unknown): void;
  ping(): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (text: string) => void): () => void;
  onClose(listener: (code: number) => void): () => void;
  readonly closed: boolean;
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

/** Upgrades an incoming HTTP request to a `WsConnection`, or rejects with HTTP 400. */
export function upgradeWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options?: { heartbeatMs?: number; maxMessageBytes?: number },
): WsConnection | null {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  const version = String(req.headers['sec-websocket-version'] ?? '');
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim() || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = acceptKey(key);
  const clientExt = String(req.headers['sec-websocket-extensions'] ?? '');
  const deflateEnabled = /\bpermessage-deflate\b/i.test(clientExt);
  (socket as { setNoDelay?: (noDelay: boolean) => void }).setNoDelay?.(true);
  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    ...(deflateEnabled ? ['Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover'] : []),
    '',
    '',
  ];
  socket.write(responseHeaders.join('\r\n'));

  const maxBytes = options?.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const heartbeatMs = options?.heartbeatMs ?? HEARTBEAT_MS;
  const messageListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(code: number) => void>();

  let isClosed = false;
  let alive = true;
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let buffer: Buffer = Buffer.alloc(0);
  let fragOpcode: number | null = null;
  let fragCompressed = false;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;

  const coalesce = () => {
    if (!pendingChunks.length) {
      return;
    }
    buffer = buffer.length ? Buffer.concat([buffer, ...pendingChunks], buffer.length + pendingBytes) : pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
    pendingChunks = [];
    pendingBytes = 0;
  };

  const finish = (code: number) => {
    if (isClosed) {
      return;
    }
    isClosed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
    }
    for (const listener of [...closeListeners]) {
      try {
        listener(code);
      } catch {
        // (close listeners must not break teardown)
      }
    }
    messageListeners.clear();
    closeListeners.clear();
  };

  const writeRaw = (frame: Buffer) => {
    if (!isClosed && socket.writable) {
      if (socket.writableLength > MAX_WRITE_BUFFER_BYTES) {
        // Stalled slow client exceeding 24 MiB send buffer: disconnect cleanly so server memory stays bounded
        socket.destroy();
        finish(1008);
        return;
      }
      try {
        socket.write(frame);
      } catch {
        socket.destroy();
        finish(1006);
      }
    }
  };

  const close = (code = 1000, reason = '') => {
    if (isClosed) {
      return;
    }
    const wireCode = isValidWireCloseCode(code) ? code : 1000;
    const reasonBuf = truncateUtf8Bytes(reason, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(wireCode, 0);
    reasonBuf.copy(payload, 2);
    writeRaw(encodeFrame(0x8, payload));
    socket.end();
    finish(wireCode);
  };

  const fail = (code: number, reason: string) => {
    close(code, reason);
    socket.destroy();
  };

  const drain = () => {
    coalesce();
    while (!isClosed && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      // RSV2/RSV3 are never supported; RSV1 is valid only on the initial data frame when permessage-deflate was negotiated
      const rsv1 = (rsv & 0x40) !== 0;
      if ((rsv & 0x30) !== 0 || (rsv1 && (!deflateEnabled || opcode === 0x0 || opcode >= 0x8))) {
        return fail(1002, 'Unsupported RSV bits');
      }
      // RFC 6455 section 5.1: client-to-server frames MUST be masked
      if (!masked) {
        return fail(1002, 'Client frame must be masked');
      }

      if (length === 126) {
        if (buffer.length < offset + 2) {
          return;
        }
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) {
          return;
        }
        const big = buffer.readBigUInt64BE(offset);
        if (big > BigInt(maxBytes)) {
          return fail(1009, 'Message too large');
        }
        length = Number(big);
        offset += 8;
      }

      if (length > maxBytes) {
        return fail(1009, 'Message too large');
      }
      if (buffer.length < offset + 4 + length) {
        return;
      }

      const mask = buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) {
        payload[i] = buffer[offset + i] ^ mask[i & 3];
      }
      const nextOffset = offset + length;
      buffer = nextOffset >= buffer.length ? Buffer.alloc(0) : buffer.subarray(nextOffset);
      alive = true;

      // Control frames (close, ping, pong)
      if (opcode >= 0x8) {
        if (!fin || length > 125) {
          return fail(1002, 'Invalid control frame');
        }
        if (opcode === 0x8) {
          if (payload.length === 1) {
            return fail(1002, 'Invalid close frame');
          }
          if (payload.length >= 2) {
            const code = payload.readUInt16BE(0);
            if (!isValidWireCloseCode(code)) {
              return fail(1002, 'Invalid close code');
            }
            close(code);
            return;
          }
          close(1000);
          return;
        }
        if (opcode === 0x9) {
          writeRaw(encodeFrame(0xA, payload));
        }
        // (0xA pong simply marks alive = true above)
        continue;
      }

      // Data frames (text / continuation; reject binary)
      if (opcode === 0x0) {
        if (fragOpcode === null) {
          return fail(1002, 'Unexpected continuation frame');
        }
        fragBytes += payload.length;
        if (fragBytes > maxBytes) {
          return fail(1009, 'Message too large');
        }
        fragChunks.push(payload);
        if (fin) {
          let merged: Buffer = Buffer.concat(fragChunks);
          const wasCompressed = fragCompressed;
          fragOpcode = null;
          fragCompressed = false;
          fragChunks = [];
          fragBytes = 0;
          if (wasCompressed) {
            try {
              merged = inflateWsPayload(merged, maxBytes);
            } catch {
              return fail(1007, 'Invalid compressed payload');
            }
          }
          const text = merged.toString('utf8');
          for (const listener of [...messageListeners]) {
            try {
              listener(text);
            } catch {
              // (listener error must not wedge frame draining)
            }
          }
        }
      } else if (opcode === 0x1) {
        if (fragOpcode !== null) {
          return fail(1002, 'Interleaved data frame');
        }
        if (fin) {
          let decoded: Buffer = payload;
          if (rsv1) {
            try {
              decoded = inflateWsPayload(payload, maxBytes);
            } catch {
              return fail(1007, 'Invalid compressed payload');
            }
          }
          const text = decoded.toString('utf8');
          for (const listener of [...messageListeners]) {
            try {
              listener(text);
            } catch {
              // (listener error must not wedge frame draining)
            }
          }
        } else {
          fragOpcode = opcode;
          fragCompressed = rsv1;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else {
        return fail(1003, 'Unsupported frame opcode');
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    if (isClosed) {
      return;
    }
    if (buffer.length + pendingBytes + chunk.length > maxBytes + 64) {
      fail(1009, 'Message too large');
      return;
    }
    pendingChunks.push(chunk);
    pendingBytes += chunk.length;
    drain();
  });
  socket.on('close', () => finish(1006));
  socket.on('end', () => finish(1000));
  socket.on('error', () => finish(1006));

  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          if (isClosed) {
            return;
          }
          if (!alive) {
            socket.destroy();
            finish(1006);
            return;
          }
          alive = false;
          writeRaw(encodeFrame(0x9, Buffer.alloc(0)));
        }, heartbeatMs)
      : null;
  heartbeat?.unref?.();

  if (head.length) {
    buffer = Buffer.from(head);
    queueMicrotask(() => drain());
  }

  const sendTextBuffer = (raw: Buffer) => {
    if (deflateEnabled && raw.length >= DEFLATE_MIN_BYTES) {
      const compressed = deflateWsPayload(raw);
      if (compressed.length < raw.length) {
        writeRaw(encodeFrame(0x1, compressed, true));
        return;
      }
    }
    writeRaw(encodeFrame(0x1, raw));
  };

  return {
    send(text: string) {
      sendTextBuffer(Buffer.from(text, 'utf8'));
    },
    sendJson(value: unknown) {
      sendTextBuffer(Buffer.from(JSON.stringify(value), 'utf8'));
    },
    ping() {
      writeRaw(encodeFrame(0x9, Buffer.alloc(0)));
    },
    close,
    onMessage(listener) {
      messageListeners.add(listener);
      return () => void messageListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => void closeListeners.delete(listener);
    },
    get closed() {
      return isClosed;
    },
  };
}
