// A minimal Chrome DevTools Protocol client over Node 22's built-in WebSocket: numbered commands, flattened-session
// events, and every waiter failed once the socket closes. Node built-ins only, so any package can share it.

export type CdpParams = Record<string, unknown>;
type CdpListener = (params: CdpParams, sessionId: string | undefined) => void;
interface Pending {
  readonly method: string;
  resolve(result: CdpParams): void;
  reject(error: Error): void;
  /** Cleared once the call settles, so a finished command never leaves a timer behind. */
  timer?: NodeJS.Timeout;
}

/** Reads `keys` down through nested CDP objects; undefined when any step is missing. */
export function cdpField(value: unknown, ...keys: string[]): unknown {
  let node = value;
  for (const key of keys) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

export class CdpClient {
  readonly #socket: WebSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Map<string, Set<CdpListener>>();
  readonly #closeHooks = new Set<(error: Error) => void>();
  #nextId = 1;
  #closed: Error | null = null;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener('message', (event) => this.#receive(event.data));
    socket.addEventListener('close', () => this.#fail(new Error('The browser connection closed')));
    socket.addEventListener('error', () => this.#fail(new Error('The browser connection failed')));
  }

  /** Opens `url`; aborting `signal` closes the client and fails everything in flight. */
  static async connect(url: string, signal: AbortSignal, open = (to: string) => new WebSocket(to)): Promise<CdpClient> {
    signal.throwIfAborted();
    const socket = open(url);
    const client = new CdpClient(socket);
    const onAbort = () => client.close();
    signal.addEventListener('abort', onAbort, { once: true });
    socket.addEventListener('close', () => signal.removeEventListener('abort', onAbort));
    await new Promise<void>((resolve, reject) => {
      client.#closeHooks.add(reject);
      socket.addEventListener('open', () => {
        client.#closeHooks.delete(reject);
        resolve();
      }, { once: true });
    });
    return client;
  }

  /**
   * Sends `method`. With `timeoutMs`, only this call is rejected when the browser stays silent (a paused page, a hidden
   * tab); the socket and every other command stay alive.
   */
  send(method: string, params: CdpParams = {}, sessionId?: string, timeoutMs?: number): Promise<CdpParams> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const pending: Pending = { method, resolve, reject };
      if (timeoutMs !== undefined) {
        pending.timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`${method}: timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.timer.unref();
      }
      this.#pending.set(id, pending);
      this.#socket.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }));
    });
  }

  /** Calls `listener` for each `method` event; returns the unsubscribe. */
  on(method: string, listener: CdpListener): () => void {
    const set = this.#listeners.get(method) ?? new Set();
    set.add(listener);
    this.#listeners.set(method, set);
    return () => set.delete(listener);
  }

  /** The next `method` event on `sessionId`; rejects if the client closes first. */
  waitFor(method: string, sessionId: string | undefined): Promise<CdpParams> {
    if (this.#closed) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => {
      const done = () => { off(); this.#closeHooks.delete(reject); };
      const off = this.on(method, (params, from) => {
        if (from !== sessionId) return;
        done();
        resolve(params);
      });
      this.#closeHooks.add(reject);
    });
  }

  /** Calls `hook` once the connection ends (immediately when it already has); returns the unsubscribe. */
  onClose(hook: (error: Error) => void): () => void {
    if (this.#closed) {
      hook(this.#closed);
      return () => undefined;
    }
    this.#closeHooks.add(hook);
    return () => this.#closeHooks.delete(hook);
  }

  close(): void {
    this.#fail(new Error('The browser connection was closed'));
    this.#socket.close();
  }

  #receive(data: unknown): void {
    let message: unknown;
    try {
      message = JSON.parse(String(data));
    } catch {
      return; // CDP only sends JSON; anything else is not ours to act on
    }
    const id = cdpField(message, 'id');
    if (typeof id === 'number') return this.#settle(id, message);
    const method = cdpField(message, 'method');
    if (typeof method !== 'string') return;
    const sessionId = cdpField(message, 'sessionId');
    const params = (cdpField(message, 'params') ?? {}) as CdpParams;
    for (const listener of [...(this.#listeners.get(method) ?? [])]) listener(params, typeof sessionId === 'string' ? sessionId : undefined);
  }

  #settle(id: number, message: unknown): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    const error = cdpField(message, 'error', 'message');
    if (typeof error === 'string') pending.reject(new Error(`${pending.method}: ${error}`));
    else pending.resolve((cdpField(message, 'result') ?? {}) as CdpParams);
  }

  #fail(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const hook of this.#closeHooks) hook(error);
    this.#closeHooks.clear();
    this.#listeners.clear();
  }
}
