import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { CodedError } from '../ws/project-served';

type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** A same-port rebind may find the old listening handle not yet released by the kernel; it is retried this often. */
const BIND_RETRIES = 5;
const BIND_RETRY_MS = 50;
/** How long a client may take to send its headers, and how long it may then go quiet in the middle of a body. */
const HEADERS_MS = 60_000;
const BODY_IDLE_MS = 120_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Listening {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
}

/**
 * The server's one HTTP listener, which can move to another host or port while running. Rebinds are serialized, so two
 * saves never race, and a bind that fails leaves the previous listener serving. Open `/ws` sockets survive every move:
 * an upgraded socket outlives its server's listening handle.
 */
export class LiveHttpServer {
  private current: Listening | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly handler: RequestListener,
    private readonly upgrade: UpgradeListener,
    private readonly bodyIdleMs = BODY_IDLE_MS,
  ) {}

  /** The address now served, once {@link listen} has run. */
  address(): { readonly host: string; readonly port: number } | null {
    return this.current && { host: this.current.host, port: this.current.port };
  }

  /** The first bind; a failure is thrown to the caller. */
  async listen(host: string, port: number): Promise<void> {
    this.current = await this.bind(host, port);
  }

  /**
   * Moves the listener to `(host, port)`. `commit` runs once the new address is bound and persists the choice; if it
   * throws, the previous listener is restored, so the stored settings and the live listener never disagree.
   */
  rebind(host: string, port: number, commit: () => void): Promise<void> {
    const run = this.queue.then(() => this.move(host, port, commit));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Stops listening; sockets already upgraded are left to the caller. */
  async close(): Promise<void> {
    await this.queue;
    const previous = this.current;
    this.current = null;
    if (previous) this.release(previous.server);
  }

  private async move(host: string, port: number, commit: () => void): Promise<void> {
    const previous = this.current;
    if (!previous) throw new CodedError('failed', 'The server is not listening');
    if (previous.host === host && previous.port === port) return commit();
    // another port: the new one is bound first, so a refusal costs nothing; the same port frees its handle first
    const samePort = previous.port === port;
    try {
      if (samePort) this.release(previous.server);
      this.current = await this.bind(host, port, samePort ? BIND_RETRIES : 0);
      commit();
    } catch (error) {
      await this.rollback(previous, samePort);
      throw new CodedError('failed', `Could not listen on ${host}:${port}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!samePort) this.release(previous.server);
  }

  private async rollback(previous: Listening, samePort: boolean): Promise<void> {
    if (this.current && this.current !== previous) this.discard(this.current.server);
    // a same-port move released `previous` already; nothing is served until the restore succeeds
    this.current = samePort ? null : previous;
    if (samePort) this.current = await this.restore(previous);
  }

  /** Stops accepting new connections on `server`; connections already upgraded stay open. */
  private release(server: Server): void {
    server.close();
    server.closeIdleConnections();
  }

  /** Drops a listener that never took over: its connections go too, since nothing was told of it. */
  private discard(server: Server): void {
    this.release(server);
    server.closeAllConnections();
  }

  private async restore(previous: Listening): Promise<Listening> {
    try {
      return await this.bind(previous.host, previous.port, BIND_RETRIES);
    } catch (error) {
      throw new CodedError('failed', `The previous address ${previous.host}:${previous.port} could not be restored: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Serves one request, cutting it if its body stalls. An answer may take as long as it needs: listening for the timeout
   * also stops Node from closing the quiet socket itself.
   */
  private readonly serve: RequestListener = (req, res) => {
    res.setTimeout(this.bodyIdleMs, () => {
      if (!req.complete) req.socket.destroy(); // to the handler, the same as a client that left
    });
    this.handler(req, res);
  };

  private async bind(host: string, port: number, retries = 0): Promise<Listening> {
    for (let attempt = 0; ; attempt++) {
      // Node's `requestTimeout` caps a whole body however steadily it arrives, which would cut a large upload; `serve` bounds
      // stalls instead. Turning it off also turns off the headers' limit unless that is set.
      const server = createServer({ requestTimeout: 0, headersTimeout: HEADERS_MS }, this.serve);
      server.on('upgrade', this.upgrade);
      try {
        const bound = await new Promise<number>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, () => {
            server.off('error', reject);
            resolve((server.address() as { port: number }).port);
          });
        });
        return { server, host, port: bound };
      } catch (error) {
        server.close();
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= retries) throw error;
        await sleep(BIND_RETRY_MS);
      }
    }
  }
}
