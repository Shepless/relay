// Where remote worker daemons connect. A worker opens one WebSocket outward to this server, signs in with its own
// credential in the first frame and then heartbeats; the socket is the session, so nothing of it outlives the socket.
// No user sign-in applies here: the credential is the only way in.
import { parseWorkerFrame, type ServerFrame, type WorkerFrame, type WorkerJobFrame } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { isForwarded } from '../auth/provider';
import { refuseUpgrade } from '../previews/proxy';
import { acceptWebSocket, type Peer } from '../ws/socket';

/** How long a new connection has to sign in. */
const AUTH_MS = 10_000;
/** A signed-in worker heard nothing from for this long is gone. */
const SILENCE_MS = 20_000;
/** Connections that may be waiting to sign in at once; anyone on the network can open one. */
const MAX_PENDING = 32;

/** Why the server closed a worker's socket. */
const CLOSE = { violation: 4400, unauthorized: 4401, silent: 4408, replaced: 4409, shutdown: 1001 } as const;

/** Loopback, the private LAN ranges, and Tailscale's (100.64/10; its IPv6 range lies inside fc00::/7). */
const PRIVATE = new BlockList();
for (const [net, prefix] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(net, prefix, 'ipv6');

const isPrivate = (address: string): boolean => {
  const family = isIP(address);
  return family !== 0 && PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

/** What each proxy on the way says the client used: `X-Forwarded-Proto`, or `proto=` in `Forwarded`. */
function forwardedProtocols(headers: IncomingHttpHeaders): string[] {
  const listed = [headers['x-forwarded-proto'] ?? []].flat().join(',').split(',');
  const standard = [...(headers.forwarded ?? '').matchAll(/proto="?([a-z]+)/gi)].map((match) => match[1] as string);
  return [...listed, ...standard].map((protocol) => protocol.trim().toLowerCase()).filter((protocol) => protocol !== '');
}

/**
 * Whether a worker's connection is safe to carry its credential. This server speaks plain HTTP, so the hop into it must
 * be over loopback, a private LAN or Tailscale; and when a proxy forwarded the request, it must say the worker used
 * HTTPS. Every listed protocol counts, so a client cannot vouch for itself by prefixing one.
 */
export function workerTransportAllowed(headers: IncomingHttpHeaders, remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined || !isPrivate(remoteAddress)) return false;
  const protocols = forwardedProtocols(headers);
  if (protocols.length === 0) return !isForwarded(headers);
  return protocols.every((protocol) => protocol === 'https' || protocol === 'wss');
}

type AuthFrame = Extract<WorkerFrame, { type: 'auth' }>;
type SignInReply = Extract<WorkerFrame, { type: `signin.${string}` }>;
/** What a listener hears. Each kind rules out the other's id, so matching its own id is all a listener needs to tell them apart. */
type WorkerReply = (SignInReply & { readonly jobId?: undefined }) | (WorkerJobFrame & { readonly signInId?: undefined });

/** One signed-in worker's connection, as whatever asks it to do something sees it. */
export interface WorkerChannel {
  /** Aborts when this connection ends: nothing asked over it is answered after that. */
  readonly signal: AbortSignal;
  send(frame: ServerFrame): void;
  /** Hears the worker's sign-in and job frames; returns the call that stops. */
  listen(hear: (frame: WorkerReply) => void): () => void;
}

interface Session {
  readonly peer: Peer;
  readonly socket: Duplex;
  /** Kept only to ask the store again whether it is still good, after the worker's row changes. */
  readonly credential: string;
  readonly id: AuthFrame['workerId'];
}

/** One connection from its upgrade to its end. */
interface Connection {
  readonly peer: Peer;
  readonly socket: Duplex;
  session?: Session;
  cancelTimer: () => void;
  readonly gone: AbortController;
  readonly listeners: Set<(frame: WorkerReply) => void>;
}

interface WorkerLinkOptions {
  readonly workers: GlobalStore['workers'];
  /** Runs `run` once after `ms`; returns the call that cancels it. */
  readonly schedule?: (run: () => void, ms: number) => () => void;
}

const scheduleTimeout = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export type WorkerLink = ReturnType<typeof createWorkerLink>;

export function createWorkerLink({ workers, schedule = scheduleTimeout }: WorkerLinkOptions) {
  const connections = new Set<Connection>();
  /** The one live session of each signed-in worker. */
  const sessions = new Map<string, Connection>();
  let pending = 0;

  // no socket survives a restart, so a worker still marked online is left over from one that ended uncleanly
  for (const worker of workers.list()) if (worker.status === 'online') workers.setStatus(worker.id, 'offline');

  /** Forgets a connection; the worker goes offline only if this was still its session, not one since replaced. */
  const ended = (connection: Connection): void => {
    if (!connections.delete(connection)) return;
    connection.cancelTimer();
    const { session } = connection;
    if (!session) pending -= 1;
    else if (sessions.get(session.id) === connection) {
      sessions.delete(session.id);
      workers.setStatus(session.id, 'offline');
    }
    connection.gone.abort();
  };

  /** Ends a connection now: a peer that is gone or unwelcome is not waited on to close its side. */
  const drop = (connection: Connection, code: number, reason: string): void => {
    connection.peer.close(code, reason);
    connection.socket.destroy();
  };

  const armSilence = (connection: Connection): void => {
    connection.cancelTimer();
    connection.cancelTimer = schedule(() => drop(connection, CLOSE.silent, 'Silent too long'), SILENCE_MS);
  };

  const signIn = (connection: Connection, { workerId, credential, capabilities }: AuthFrame): void => {
    if (!workers.authenticate(workerId, credential)) return drop(connection, CLOSE.unauthorized, 'Not authorized');
    const previous = sessions.get(workerId);
    pending -= 1;
    connection.session = { peer: connection.peer, socket: connection.socket, credential, id: workerId };
    // taken over before the old one is closed, so its end does not mark the worker offline
    sessions.set(workerId, connection);
    if (previous) drop(previous, CLOSE.replaced, 'Replaced by a newer connection');
    workers.setCapabilities(workerId, capabilities);
    workers.setStatus(workerId, 'online');
    armSilence(connection);
    connection.peer.send(JSON.stringify({ type: 'auth.ok' }));
  };

  const receive = (connection: Connection, text: string): void => {
    const parsed = parseWorkerFrame(text);
    // the first frame signs in and no later one may
    if (!parsed.ok || (parsed.frame.type === 'auth') === (connection.session !== undefined)) {
      return drop(connection, CLOSE.violation, 'Protocol violation');
    }
    if (parsed.frame.type === 'auth') return signIn(connection, parsed.frame);
    armSilence(connection);
    const { frame } = parsed;
    if (frame.type === 'heartbeat') return; // only needs to be heard
    if (frame.type === 'signin.checked' && connection.session) workers.setCapabilities(connection.session.id, frame.capabilities);
    for (const hear of [...connection.listeners]) hear(frame);
  };

  const open = (peer: Peer, socket: Duplex) => {
    const connection: Connection = { peer, socket, cancelTimer: () => undefined, gone: new AbortController(), listeners: new Set() };
    connections.add(connection);
    // An upgraded socket stays half open when the worker's process dies; without this only the silence timer would notice.
    socket.once('end', () => socket.destroy());
    pending += 1;
    connection.cancelTimer = schedule(() => drop(connection, CLOSE.silent, 'Did not sign in in time'), AUTH_MS);
    return {
      message: (text: string): void => {
        try {
          receive(connection, text);
        } catch (error) {
          // a failed store write must not take the server down from a socket's data event
          console.error('relay-server: a worker message failed:', error);
          drop(connection, CLOSE.shutdown, 'Server error');
        }
      },
      closed: (): void => ended(connection),
    };
  };

  return {
    /** Takes over a `/worker` upgrade, refusing an unsafe transport before the worker sends its credential. */
    accept(req: IncomingMessage, socket: Duplex, head: Buffer): void {
      if (!workerTransportAllowed(req.headers, req.socket.remoteAddress)) return refuseUpgrade(socket, 403);
      if (pending >= MAX_PENDING) return refuseUpgrade(socket, 503);
      acceptWebSocket(req, socket, head, (peer) => open(peer, socket));
    },
    /** The live connection of a signed-in worker; null while it is offline. */
    channel(workerId: string): WorkerChannel | null {
      const connection = sessions.get(workerId);
      if (!connection) return null;
      return {
        signal: connection.gone.signal,
        send: (frame) => {
          if (!connection.gone.signal.aborted) connection.peer.send(JSON.stringify(frame));
        },
        listen: (hear) => {
          connection.listeners.add(hear);
          return () => void connection.listeners.delete(hear);
        },
      };
    },
    /** Called when a worker's row changes: one revoked or removed is disconnected at once. */
    recheck(workerId: string): void {
      const connection = sessions.get(workerId);
      const session = connection?.session;
      if (session && !workers.authenticate(session.id, session.credential)) drop(connection, CLOSE.unauthorized, 'Revoked');
    },
    /** Ends every connection, marking signed-in workers offline; run before the database closes. */
    close(): void {
      for (const connection of [...connections]) drop(connection, CLOSE.shutdown, 'Server stopping');
    },
  };
}
