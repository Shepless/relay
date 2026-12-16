// The dedicated loopback proxy ports of a local-only install: one `node:http` server per running web preview, bound to
// `127.0.0.1` alone, so the app runs at the true root `/` of an origin of its own (its own storage, no path rewriting).
// The pool owns the listeners and their guards; what a request is proxied to is the manager's, over `LoopbackHandlers`.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { isDirectLocal } from '../auth/provider';
import { json } from '../http/router';
import { PreviewError } from './errors';
import { isOwnOrigin, refuseUpgrade } from './proxy';

const PROXY_HOST = '127.0.0.1';
const PROXY_PORT_MIN = 4200;
/** 4200..4999 inclusive. */
const PROXY_PORT_SPAN = 800;
const MAX_PROBE_ATTEMPTS = 32;
/** Why a port could not be taken: another process has it, or the OS does not let this one. */
const TAKEN = new Set(['EADDRINUSE', 'EACCES']);

/** What the pool hands an admitted request or upgrade to: the proxying itself. */
interface LoopbackHandlers {
  /** Proxies a vetted HTTP request for `projectId` at the preview's root. */
  readonly onRequest: (projectId: string, req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Proxies a vetted WebSocket upgrade for `projectId` at the preview's root. */
  readonly onUpgrade: (projectId: string, req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
}

interface Entry {
  readonly server: Server;
  readonly port: number;
  /** Upgraded sockets leave the HTTP server's own bookkeeping, so closing it would not end them. */
  readonly sockets: Set<Duplex>;
}

/** Relay's own origins on this machine, the only pages that may frame a loopback preview or be its Dev Bridge's parent. */
export function localRelayOrigins(relayPort: number, bindHost?: string): readonly string[] {
  const origins = [`http://127.0.0.1:${relayPort}`, `http://localhost:${relayPort}`];
  return bindHost === '::1' ? [...origins, `http://[::1]:${relayPort}`] : origins;
}

/** Where a project's proxy port starts being looked for: the same slot every time, so its origin survives restarts. */
const preferredPort = (projectId: string): number => PROXY_PORT_MIN + (createHash('sha256').update(projectId).digest().readUInt32BE(0) % PROXY_PORT_SPAN);

function listenOn(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, PROXY_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export class LoopbackProxyPool {
  private readonly entries = new Map<string, Entry>();
  /** Binds under way, so concurrent callers of one project share a single listener; the token tells a bind whether a release has since cancelled it. */
  private readonly pending = new Map<string, { readonly token: symbol; readonly promise: Promise<number> }>();
  /** Listeners released but not yet closed, which `closeAll` waits for. */
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly handlers: LoopbackHandlers) {}

  /** The project's proxy port, bound now if it was not (idempotent). `excludePorts` are never taken, a port already held among them is given up. */
  ensure(projectId: string, excludePorts: ReadonlySet<number> = new Set()): Promise<number> {
    const bound = this.entries.get(projectId);
    if (bound && !excludePorts.has(bound.port)) return Promise.resolve(bound.port);
    if (bound) this.release(projectId);
    const joined = this.pending.get(projectId);
    if (joined) return joined.promise;
    const token = Symbol(projectId);
    const promise = this.bind(projectId, excludePorts, () => this.pending.get(projectId)?.token === token).finally(() => {
      if (this.pending.get(projectId)?.token === token) this.pending.delete(projectId);
    });
    this.pending.set(projectId, { token, promise });
    return promise;
  }

  portOf(projectId: string): number | null {
    return this.entries.get(projectId)?.port ?? null;
  }

  /** Closes the project's listener and every socket it upgraded, and cancels a bind still under way. */
  release(projectId: string): void {
    this.pending.delete(projectId);
    const entry = this.entries.get(projectId);
    if (!entry) return;
    this.entries.delete(projectId);
    for (const socket of entry.sockets) socket.destroy();
    this.close(entry.server);
  }

  /**
   * Releases the project holding `port`, for Relay itself to bind it, and resolves once its listener has closed: the
   * project it was, or null when none held it. A bind under way settles first, as it may be about to take `port`.
   */
  async vacatePort(port: number): Promise<string | null> {
    await Promise.allSettled([...this.pending.values()].map((bind) => bind.promise));
    for (const [projectId, entry] of this.entries) {
      if (entry.port !== port) continue;
      this.release(projectId);
      await Promise.all([...this.closing]);
      return projectId;
    }
    // a bind cancelled while it settled, or a listener released just before, may still be closing on `port`
    await Promise.all([...this.closing]);
    return null;
  }

  /** Releases every listener and resolves once all of them have closed, including binds still under way. */
  async closeAll(): Promise<void> {
    const binding = [...this.pending.values()].map((bind) => bind.promise);
    for (const projectId of new Set([...this.entries.keys(), ...this.pending.keys()])) this.release(projectId);
    await Promise.allSettled(binding);
    await Promise.all([...this.closing]);
  }

  private close(server: Server): void {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    this.closing.add(closed);
    void closed.then(() => this.closing.delete(closed));
  }

  private async bind(projectId: string, excludePorts: ReadonlySet<number>, wanted: () => boolean): Promise<number> {
    const taken = new Set([...excludePorts, ...[...this.entries.values()].map((entry) => entry.port)]);
    const preferred = preferredPort(projectId);
    const candidates = Array.from({ length: MAX_PROBE_ATTEMPTS }, (_, step) => PROXY_PORT_MIN + ((preferred - PROXY_PORT_MIN + step) % PROXY_PORT_SPAN));
    for (const port of [...candidates.filter((candidate) => !taken.has(candidate)), 0]) {
      const entry = await this.tryBind(projectId, port);
      if (entry === null) continue;
      if (!wanted()) {
        this.close(entry.server);
        throw new PreviewError('failed', 'The local preview proxy was released while it was binding');
      }
      this.entries.set(projectId, entry);
      return entry.port;
    }
    throw new PreviewError('failed', 'Could not bind a local preview proxy port: every candidate port is in use');
  }

  /** A listener on `port` (0: any free one), or null when that port is taken; any other failure is thrown. */
  private async tryBind(projectId: string, port: number): Promise<Entry | null> {
    const server = createServer();
    try {
      await listenOn(server, port);
    } catch (error) {
      server.close();
      if (TAKEN.has((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw new PreviewError('failed', `Could not bind a local preview proxy port: ${error instanceof Error ? error.message : String(error)}`);
    }
    const bound = (server.address() as { port: number }).port;
    const entry: Entry = { server, port: bound, sockets: new Set() };
    server.on('error', (error) => console.error(`relay-server: the preview proxy of ${projectId} failed:`, error));
    server.on('request', (req, res) => this.serve(projectId, entry, req, res));
    server.on('upgrade', (req, socket, head) => this.upgrade(projectId, entry, req, socket, head));
    return entry;
  }

  private serve(projectId: string, entry: Entry, req: IncomingMessage, res: ServerResponse): void {
    if (!admitted(req, entry.port)) return json(res, 403, { error: 'Forbidden' });
    this.handlers.onRequest(projectId, req, res).catch((error: unknown) => {
      console.error(`relay-server: the preview proxy of ${projectId} failed a request:`, error);
      if (res.headersSent) res.destroy();
      else json(res, 502, { error: 'The preview could not be reached' });
    });
  }

  private upgrade(projectId: string, entry: Entry, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // a page of another origin must not open the app's socket with the owner's browser (cross-site WebSocket hijacking)
    if (!admitted(req, entry.port) || (req.headers.origin !== undefined && !isOwnOrigin(req.headers.origin, req.headers.host))) return refuseUpgrade(socket, 403);
    entry.sockets.add(socket);
    socket.once('close', () => entry.sockets.delete(socket));
    this.handlers.onUpgrade(projectId, req, socket, head).catch(() => refuseUpgrade(socket, 502));
  }
}

/** Only this machine, directly, by the proxy's own address: a rebound DNS name or a forwarding proxy in front is refused. */
const admitted = (req: IncomingMessage, port: number): boolean =>
  isDirectLocal({ headers: req.headers, remoteAddress: req.socket.remoteAddress }) && (req.headers.host ?? '').toLowerCase() === `${PROXY_HOST}:${port}`;
