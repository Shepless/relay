// Newline-delimited JSON-RPC 2.0 over a pair of streams: the one wire both ACP (engine ↔ runner) and MCP stdio
// (runner ↔ relay-mcp) speak. Either side may call the other; answers are paired with calls by id.
import { isUtf8 } from 'node:buffer';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export type MessageId = number | string;

interface Message {
  readonly jsonrpc?: string;
  readonly id?: MessageId | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

/** An error answered to the caller with its JSON-RPC code. */
export class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** What the other side may ask of this one: requests are answered with what `request` returns or throws. */
export interface RpcHandlers {
  /** `id` is the caller's own id for the request, which a later notification (MCP's `notifications/cancelled`) may name. */
  request(method: string, params: unknown, id: MessageId): Promise<unknown> | unknown;
  notification(method: string, params: unknown): void;
  /** A bounded peer can fail between requests, even after delivering its final response. */
  wireError?(error: WireError): void;
}

const METHOD_NOT_FOUND = -32601;
const PARSE_ERROR = -32700;
const INTERNAL_ERROR = -32603;

/** The message on `line`, or null when it is not JSON or not a JSON object (`null`, a number, an array…). */
function parseMessage(line: string): Message | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Message) : null;
  } catch {
    return null;
  }
}

/** All four limits count encoded bytes, including line endings. */
export interface WireLimits {
  readonly maxInboundFrameBytes: number;
  readonly maxInboundTotalBytes: number;
  readonly maxOutboundFrameBytes: number;
  readonly maxOutboundTotalBytes: number;
}

export class WireError extends Error {
  constructor(readonly code: 'frame_limit' | 'aggregate_limit' | 'invalid_reply' | 'invalid_message') {
    super(code === 'invalid_message' ? 'Cannot encode JSON-RPC message' :
      code === 'invalid_reply' ? 'Invalid JSON-RPC input' :
      code === 'frame_limit' ? 'JSON-RPC frame too large' : 'JSON-RPC traffic limit reached');
  }
}

/** Keep the frame private until its final LF fits. Only stringify primitives and bounded string slices. */
function encodeFrame(message: Message, frameLimit: number, remaining: number): Buffer {
  const capacity = Math.min(frameLimit, remaining);
  const overflow = capacity === frameLimit ? 'frame_limit' : 'aggregate_limit';
  let frame = Buffer.allocUnsafe(Math.min(1024, capacity));
  let used = 0;

  function append(text: string): void {
    const end = used + Buffer.byteLength(text);
    if (end > capacity) throw new WireError(overflow);
    if (end > frame.length) {
      const next = Buffer.allocUnsafe(Math.min(capacity, Math.max(end, frame.length * 2)));
      frame.copy(next, 0, 0, used);
      frame = next;
    }
    used += frame.write(text, used);
  }

  function quoted(text: string): void {
    // Every UTF-16 code unit needs at least one byte, even before escaping.
    if (text.length + 2 > capacity - used) throw new WireError(overflow);
    append('"');
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 1024, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      append(JSON.stringify(text.slice(start, end)).slice(1, -1));
      start = end;
    }
    append('"');
  }

  function member(value: unknown, key: string): unknown {
    if (value && typeof value === 'object' && 'toJSON' in value) {
      const convert = value.toJSON;
      if (typeof convert === 'function') value = convert.call(value, key);
    }
    return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  }

  const ancestors = new Set<object>();
  function encode(value: unknown): void {
    if (typeof value === 'string') return quoted(value);
    if (value === null || typeof value !== 'object') return append(JSON.stringify(value ?? null));
    if (ancestors.has(value)) throw new WireError('invalid_message');
    ancestors.add(value);
    if (Array.isArray(value)) {
      append('[');
      const length = value.length;
      for (let i = 0; i < length; i++) {
        if (i) append(',');
        encode(member(value[i], String(i)));
      }
      append(']');
    } else {
      append('{');
      let first = true;
      for (const key of Object.keys(value)) {
        const item = member((value as Record<string, unknown>)[key], key);
        if (item === undefined) continue;
        if (!first) append(',');
        first = false;
        quoted(key);
        append(':');
        encode(item);
      }
      append('}');
    }
    ancestors.delete(value);
  }

  encode(message);
  append('\n');
  return frame.subarray(0, used);
}

function validMessage(message: Message): boolean {
  if (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') return false;
  if (message.id != null && typeof message.id !== 'number' && typeof message.id !== 'string') return false;
  if ('method' in message) return typeof message.method === 'string' && !('result' in message || 'error' in message);
  return validResponse(message);
}

function validResponse(message: Message): boolean {
  if (message.id === undefined) return false;
  if (!('error' in message)) return 'result' in message && message.id !== null;
  return !('result' in message) && typeof message.error?.code === 'number' && typeof message.error.message === 'string';
}

/** One end of a JSON-RPC connection. Every pending call is rejected once the input ends or `close` is called. */
export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<MessageId, { resolve(value: unknown): void; reject(error: Error): void }>();
  private closedWith: Error | null = null;

  private outboundBytes = 0;
  private stopReading?: () => void;

  constructor(
    input: Readable, private readonly output: Writable, private readonly handlers: RpcHandlers,
    private readonly wireLimits?: WireLimits,
  ) {
    if (wireLimits) {
      for (const limit of [wireLimits.maxInboundFrameBytes, wireLimits.maxInboundTotalBytes,
        wireLimits.maxOutboundFrameBytes, wireLimits.maxOutboundTotalBytes]) {
        if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid JSON-RPC byte limit');
      }
      this.readBounded(input, wireLimits);
      return;
    }
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => this.receive(line));
    lines.on('close', () => this.close(new Error('the connection closed')));
  }

  private readBounded(input: Readable, limits: WireLimits): void {
    // One reusable frame even for one-byte chunks. Never retain a slice of a larger input buffer.
    const frame = Buffer.allocUnsafe(Math.min(limits.maxInboundFrameBytes, limits.maxInboundTotalBytes));
    let used = 0;
    let total = 0;
    const invalid = (): void => this.close(new WireError('invalid_reply'));
    const end = (): void => used ? invalid() : this.close(new Error('the connection closed'));
    const read = (chunk: Buffer): void => {
      if (!Buffer.isBuffer(chunk)) return invalid();
      let start = 0;
      while (start < chunk.length && !this.closedWith) {
        const room = Math.min(limits.maxInboundFrameBytes - used, limits.maxInboundTotalBytes - total);
        const part = chunk.subarray(start, start + room);
        const newline = part.indexOf(10);
        const size = newline < 0 ? part.length : newline + 1;
        // Without LF, even one more delimiter would exceed the remaining budget.
        if (newline < 0 && size === room) {
          return this.close(new WireError(used + size === limits.maxInboundFrameBytes ? 'frame_limit' : 'aggregate_limit'));
        }
        chunk.copy(frame, used, start, start + size);
        total += size;
        used += size;
        start += size;
        if (newline < 0) return;
        if (!isUtf8(frame.subarray(0, used))) return invalid();
        const line = frame.toString('utf8', 0, used);
        used = 0;
        this.receive(line);
      }
    };
    this.stopReading = () => {
      input.pause();
      input.off('data', read).off('end', end).off('close', end).off('error', invalid);
    };
    input.once('end', end).once('close', end).once('error', invalid).on('data', read);
  }

  /** Calls `method` on the other side and resolves with its result. */
  request(method: string, params: unknown): Promise<unknown> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closedWith) this.write({ jsonrpc: '2.0', method, params });
  }

  /** Ends the connection: every call still waiting is rejected with `reason`. */
  close(reason: Error): void {
    if (this.closedWith) return;
    this.closedWith = reason;
    this.stopReading?.();
    delete this.stopReading;
    for (const call of this.pending.values()) call.reject(reason);
    this.pending.clear();
    if (reason instanceof WireError) this.handlers.wireError?.(reason);
  }

  private receive(line: string): void {
    if (!this.wireLimits && line.trim() === '') return;
    const message = parseMessage(line);
    if (this.wireLimits && (!message || !validMessage(message))) return this.close(new WireError('invalid_reply'));
    if (!message) {
      this.write({ jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'Not a JSON-RPC message' } });
      return;
    }
    if (typeof message.method === 'string') {
      if (message.id == null) this.handlers.notification(message.method, message.params);
      else void this.answer(message.id, message.method, message.params);
      return;
    }
    if (message.id == null) return;
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    if (message.error) call.reject(new RpcError(message.error.code, message.error.message));
    else call.resolve(message.result);
  }

  private async answer(id: MessageId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.request(method, params, id);
      this.write({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (error) {
      const code = error instanceof RpcError ? error.code : INTERNAL_ERROR;
      this.write({ jsonrpc: '2.0', id, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private write(message: Message): void {
    if (!this.output.writable || (this.wireLimits && this.closedWith)) return;
    if (!this.wireLimits) {
      this.output.write(`${JSON.stringify(message)}\n`);
      return;
    }
    const { maxOutboundFrameBytes, maxOutboundTotalBytes } = this.wireLimits;
    let frame: Buffer;
    try {
      frame = encodeFrame(message, maxOutboundFrameBytes, maxOutboundTotalBytes - this.outboundBytes);
    } catch (error) {
      return this.close(error instanceof WireError ? error : new WireError('invalid_message'));
    }
    // A getter or toJSON hook can itself send a message or close the peer.
    if (this.closedWith) return;
    if (frame.length > maxOutboundTotalBytes - this.outboundBytes) return this.close(new WireError('aggregate_limit'));
    this.outboundBytes += frame.length;
    this.output.write(frame);
  }
}

/** The answer to a method this side does not serve. */
export function methodNotFound(method: string): RpcError {
  return new RpcError(METHOD_NOT_FOUND, `No method ${method}`);
}
