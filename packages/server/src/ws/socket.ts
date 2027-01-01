import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { isDirectLocal } from '../auth/provider';

/** The RFC 6455 key suffix a server hashes with the client's key to accept an upgrade. */
const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** A client message larger than this closes the socket: no RPC or subscription comes near it. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
// Leave room for a full base64 terminal snapshot and concurrent view updates.
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
// One 2 MiB chat.files read can expand to 12 MiB of JSON escapes plus its envelope.
const MAX_REPLY_BYTES = 16 * 1024 * 1024;

/** How often a quiet socket is pinged; one that has sent nothing by the next ping is gone. */
const KEEP_ALIVE_MS = 30_000;

const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

/** One browser tab's socket, as the multiplexer sees it: text out, and a way to end it. */
export interface Peer {
  /** Whether it connected directly from this machine (no proxy in front), so a network-to-local switch leaves it be. */
  readonly isLocal: boolean;
  /**
   * A text too large for one message is replaced by what `instead` answers, so its sender can say so on a socket that
   * stays open; without `instead`, it ends the socket.
   */
  send(text: string, instead?: () => string): void;
  /** Ends the socket, telling the client `code` and `reason` when given. */
  close(code?: number, reason?: string): void;
}

interface SocketEvents {
  message(text: string): void;
  closed(): void;
}

/**
 * Accepts a WebSocket upgrade on `socket` (the caller has already authenticated the request) and speaks RFC 6455 text
 * frames over it: `connect` is given the socket's sending side and answers where its messages go. `head` is whatever
 * the client sent after its upgrade request in the same packet. Each whole text message goes to `message`, pings are
 * answered, and `closed` runs once when either side ends it; nothing is read after that. A socket that breaks the
 * protocol, or misses a keep-alive ping, is destroyed. A request that is not a valid upgrade is answered 400.
 */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, connect: (peer: Peer) => SocketEvents): void {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  const accept = createHash('sha1').update(key + ACCEPT_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

  let open = true;
  /** Whether the client has sent anything since the last keep-alive ping. */
  let heard = true;
  /** Filled by `connect` once the peer exists; empty only if `connect` itself closes the socket. */
  const events: Partial<SocketEvents> = {};
  const finish = (): void => {
    if (!open) return;
    open = false;
    clearInterval(keepAlive);
    events.closed?.();
  };
  let largeReplyBytes = 0;
  // the header and payload go out as one write, without copying the payload into a frame buffer
  const write = (opcode: number, payload: Buffer | string): void => {
    if (!open || !socket.writable) return;
    const length = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length;
    const header = frameHeader(opcode, length);
    const bytes = header.length + length;
    const large = bytes > MAX_QUEUED_BYTES;
    if (large) {
      if (bytes > MAX_REPLY_BYTES || largeReplyBytes > 0 || socket.writableLength > MAX_QUEUED_BYTES) return destroy();
      largeReplyBytes = bytes;
    } else if (socket.writableLength + bytes > MAX_QUEUED_BYTES + largeReplyBytes) return destroy();
    socket.cork();
    try {
      socket.write(header);
      if (large) socket.write(payload, () => { largeReplyBytes = 0; });
      else if (length > 0) socket.write(payload);
    } finally {
      socket.uncork();
    }
  };
  const close = (code?: number, reason = ''): void => {
    write(OP.close, closePayload(code, reason));
    finish();
    socket.end();
  };
  const destroy = (): void => {
    finish();
    socket.destroy();
  };
  // a tab that vanished without closing (a phone off the network) is noticed, so its subscriptions let the engine sleep
  const keepAlive = setInterval(() => {
    if (!heard) return destroy();
    heard = false;
    write(OP.ping, Buffer.alloc(0));
  }, KEEP_ALIVE_MS).unref();
  const reader = new FrameReader({
    message: (text) => {
      events.message?.(text);
      return open;
    },
    ping: (payload) => write(OP.pong, payload),
    close,
    violation: destroy,
  });
  const receive = (chunk: Buffer): void => {
    heard = true;
    if (open) reader.push(chunk);
  };
  socket.on('close', finish);
  socket.on('error', destroy);
  Object.assign(events, connect({ isLocal: isDirectLocal({ headers: req.headers, remoteAddress: req.socket.remoteAddress }), send: (text, instead) => {
    // 10 bytes: the header of a frame this long
    write(OP.text, instead && Buffer.byteLength(text) + 10 > MAX_REPLY_BYTES ? instead() : text);
  }, close }));
  socket.on('data', receive);
  if (head.length > 0) receive(head);
}

/** A close frame's body: the status code and a reason cut to the 123 bytes a control frame may carry. */
function closePayload(code: number | undefined, reason: string): Buffer {
  if (code === undefined) return Buffer.alloc(0);
  const text = Buffer.from(reason, 'utf8').subarray(0, 123);
  const body = Buffer.alloc(2 + text.length);
  body.writeUInt16BE(code, 0);
  text.copy(body, 2);
  return body;
}

/** A server frame's header: never masked, never fragmented. */
function frameHeader(opcode: number, length: number): Buffer {
  const head = length < 126 ? Buffer.alloc(2) : length < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65_536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return head;
}

interface ReaderEvents {
  /** A whole text message; answers whether to keep reading (false once the socket closed). */
  message(text: string): boolean;
  ping(payload: Buffer): void;
  /** The client closed, or sent what the server does not take (binary): an orderly close. */
  close(): void;
  /** The client broke the protocol (an unmasked or oversized frame or message). */
  violation(): void;
}

/** Reassembles a client's masked frames (split across chunks, a message across continuation frames) into text messages. */
class FrameReader {
  private buffered: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private partBytes = 0;

  constructor(private readonly events: ReaderEvents) {}

  push(chunk: Buffer): void {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    for (let frame = this.next(); frame; frame = this.next()) {
      if (frame === 'violation') return this.events.violation();
      if (!this.handle(frame.fin, frame.opcode, frame.payload)) return;
    }
  }

  /** The next whole frame, unmasked, or null until more bytes arrive; an unmasked or oversized one is a violation (RFC 6455 §5.1). */
  private next(): { fin: boolean; opcode: number; payload: Buffer } | 'violation' | null {
    const data = this.buffered;
    if (data.length < 2) return null;
    const first = data[0] as number;
    const second = data[1] as number;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (data.length < 4) return null;
      length = data.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (data.length < 10) return null;
      const big = data.readBigUInt64BE(2);
      length = big > BigInt(MAX_MESSAGE_BYTES) ? MAX_MESSAGE_BYTES + 1 : Number(big);
      offset = 10;
    }
    const masked = (second & 0x80) !== 0;
    if (!masked || length > MAX_MESSAGE_BYTES) return 'violation';
    if (data.length < offset + 4 + length) return null;
    const mask = data.subarray(offset, offset + 4);
    const payload = Buffer.from(data.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (mask[i & 3] as number);
    this.buffered = data.subarray(offset + 4 + length);
    return { fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload };
  }

  /** False once the socket is closing: no further frame is read. */
  private handle(fin: boolean, opcode: number, payload: Buffer): boolean {
    if (opcode === OP.close || opcode === OP.binary) {
      this.events.close();
      return false;
    }
    if (opcode === OP.ping) this.events.ping(payload);
    if (opcode !== OP.text && opcode !== OP.continuation) return true;
    this.parts.push(payload);
    this.partBytes += payload.length;
    if (this.partBytes > MAX_MESSAGE_BYTES) {
      this.events.violation();
      return false;
    }
    if (!fin) return true;
    const text = Buffer.concat(this.parts).toString('utf8');
    this.parts = [];
    this.partBytes = 0;
    return this.events.message(text);
  }
}
