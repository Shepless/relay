// Newline-delimited JSON-RPC 2.0 over a pair of streams: the one wire both ACP (engine ↔ runner) and MCP stdio
// (runner ↔ relay-mcp) speak. Either side may call the other; answers are paired with calls by id.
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

/** One end of a JSON-RPC connection. Every pending call is rejected once the input ends or `close` is called. */
export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<MessageId, { resolve(value: unknown): void; reject(error: Error): void }>();
  private closedWith: Error | null = null;

  constructor(input: Readable, private readonly output: Writable, private readonly handlers: RpcHandlers) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => this.receive(line));
    lines.on('close', () => this.close(new Error('the connection closed')));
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
    for (const call of this.pending.values()) call.reject(reason);
    this.pending.clear();
  }

  private receive(line: string): void {
    if (line.trim() === '') return;
    const message = parseMessage(line);
    if (!message) {
      this.write({ jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'Not a JSON-RPC message' } });
      return;
    }
    if (typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) this.handlers.notification(message.method, message.params);
      else void this.answer(message.id, message.method, message.params);
      return;
    }
    if (message.id === undefined || message.id === null) return;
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
    if (this.output.writable) this.output.write(`${JSON.stringify(message)}\n`);
  }
}

/** The answer to a method this side does not serve. */
export function methodNotFound(method: string): RpcError {
  return new RpcError(METHOD_NOT_FOUND, `No method ${method}`);
}
