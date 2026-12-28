// Where remote worker daemons connect. A worker opens one WebSocket outward to this server, signs in with its own
// credential in the first frame and then heartbeats; the socket is the session, so nothing of it outlives the socket.
// No user sign-in applies here: the credential is the only way in.
import {
  parseWorkerFrame, WORKER_LIMITS, WORKER_LINK_ACCEPTS, WORKER_LINK_FEATURES, missingInstallableTools, WORKER_BASE_PROVISION_TOOLS, type ServerFrame, type WorkerCapabilities, type WorkerFrame,
  type WorkerInstallableAiTool, type WorkerJobFrame, type WorkerProvisionableTool, type WorkerTelemetry,
} from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { isForwarded } from '../auth/provider';
import { refuseUpgrade } from '../previews/proxy';
import { CodedError } from '../ws/project-served';
import { acceptWebSocket, type Peer } from '../ws/socket';

/** How long a new connection has to sign in. */
const AUTH_MS = 10_000;
/** A signed-in worker heard nothing from for this long is gone. */
const SILENCE_MS = 20_000;
/** Connections that may be waiting to sign in at once; anyone on the network can open one. */
const MAX_PENDING = 32;
/** How long a worker has to scan itself again: past its slowest probe, a minute's build after its version. */
const REPROBE_MS = 180_000;
/** How long it has to send its log. */
const LOGS_MS = 15_000;
/** How long an install and the scan after it have: past the worker's own limit on the install. */
const INSTALL_MS = 180_000;
/** How long removing the admin rule and the scan after it have: past the worker's own budgets for both. */
const ADMIN_MS = 60_000;
/** How long an update has: past the worker's own download limit. */
const UPDATE_MS = 600_000;
/** How long provisioning has: several installs in a row, a compiler and a browser among them. */
const PROVISION_MS = 15 * 60_000;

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
type DiagnosticsReply = Extract<WorkerFrame, { type: 'reprobed' | 'logs_result' | 'tool_installed' | 'update_result' | 'provision_result' | 'admin_dropped' }>;
/** What a listener hears. Each kind rules out the others' ids, so matching its own id is all a listener needs to tell them apart. */
type WorkerReply =
  | (SignInReply & { readonly jobId?: undefined; readonly requestId?: undefined })
  | (WorkerJobFrame & { readonly signInId?: undefined; readonly requestId?: undefined })
  | (DiagnosticsReply & { readonly jobId?: undefined; readonly signInId?: undefined });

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

type Provisioned = Pick<Extract<WorkerFrame, { type: 'provision_result' }>, 'ok' | 'results'>;

/** Whether any base tool is not ready on a worker. */
const lacksTools = (found: WorkerCapabilities): boolean => missingInstallableTools(found, WORKER_BASE_PROVISION_TOOLS).length > 0;

/** What a frame says a fresh scan of the machine found, for the frames that carry one. */
const scanOf = (frame: WorkerFrame): WorkerCapabilities | undefined =>
  (frame.type === 'signin.checked' || frame.type === 'reprobed' || frame.type === 'tool_installed' || frame.type === 'provision_result' || frame.type === 'admin_dropped' ? frame.capabilities : undefined);

/** The address the socket's other end connects from, without the IPv6 wrapper around an IPv4 one. */
const peerAddressOf = (socket: Duplex): string | undefined => {
  const raw = 'remoteAddress' in socket && typeof socket.remoteAddress === 'string' ? socket.remoteAddress : undefined;
  return raw?.replace(/^::ffff:/, '') || undefined;
};

/** The `WORKER_LINK_FEATURES` a worker asked about in its link URL and this server takes; an older worker asks about none. */
const acceptedFeatures = (url: string | undefined): readonly string[] => {
  const asked = URL.parse(url ?? '/', 'http://relay')?.searchParams.get(WORKER_LINK_ACCEPTS)?.split(',') ?? [];
  return WORKER_LINK_FEATURES.filter((feature) => asked.includes(feature));
};

/** One connection from its upgrade to its end. */
interface Connection {
  readonly peer: Peer;
  readonly socket: Duplex;
  /** Named back in `auth.ok`, and only to a worker that asked, so an older worker never reads a field it would reject. */
  readonly accepts: readonly string[];
  session?: Session;
  /** Provisioning was started for it unasked: once per connection, so a failure never loops. */
  autoProvisioned?: boolean;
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
  /** The latest live load each signed-in worker reported; gone with its session. */
  const telemetries = new Map<string, WorkerTelemetry>();
  const signedInListeners = new Set<(workerId: string, version: string | undefined) => void>();
  /** The provisioning under way for each worker, and the connection it was asked over. */
  const provisions = new Map<string, { readonly connection: Connection; readonly asked: readonly WorkerProvisionableTool[]; readonly done: Promise<Provisioned> }>();
  const provisionEndedListeners = new Set<(workerId: string) => void>();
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
      telemetries.delete(session.id);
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

  /** What the worker reported, with the address the server sees it connect from when the worker named none. */
  const withAddress = (connection: Connection, found: WorkerCapabilities): WorkerCapabilities => {
    const address = found.address ?? peerAddressOf(connection.socket);
    return address === undefined ? found : { ...found, address };
  };

  const signIn = (connection: Connection, { workerId, credential, capabilities }: AuthFrame): void => {
    if (!workers.authenticate(workerId, credential)) return drop(connection, CLOSE.unauthorized, 'Not authorized');
    const previous = sessions.get(workerId);
    pending -= 1;
    connection.session = { peer: connection.peer, socket: connection.socket, credential, id: workerId };
    // taken over before the old one is closed, so its end does not mark the worker offline
    sessions.set(workerId, connection);
    if (previous) drop(previous, CLOSE.replaced, 'Replaced by a newer connection');
    armSilence(connection);
    connection.peer.send(JSON.stringify(connection.accepts.length > 0 ? { type: 'auth.ok', accepts: connection.accepts } : { type: 'auth.ok' }));
    // before the writes announce the worker, so no waiting job is placed on it while its tools install
    const known = withAddress(connection, capabilities);
    autoProvision(connection, known);
    workers.setCapabilities(workerId, known);
    workers.setStatus(workerId, 'online');
    for (const hear of [...signedInListeners]) hear(workerId, capabilities.version);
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
    if (frame.type === 'heartbeat') {
      if (frame.telemetry && connection.session) telemetries.set(connection.session.id, frame.telemetry);
      return;
    }
    // stored on arrival, so an answer that comes after the asker gave up is not lost
    const scanned = scanOf(frame);
    if (scanned && connection.session) {
      const known = withAddress(connection, scanned);
      autoProvision(connection, known);
      workers.setCapabilities(connection.session.id, known);
    }
    for (const hear of [...connection.listeners]) hear(frame);
  };

  const open = (peer: Peer, socket: Duplex, accepts: readonly string[]) => {
    const connection: Connection = { peer, socket, accepts, cancelTimer: () => undefined, gone: new AbortController(), listeners: new Set() };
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

  /** One question to a signed-in worker and its answer of type `reply`, given up on after `ms` or with the connection. */
  const ask = <T extends DiagnosticsReply['type']>(
    workerId: string, question: (requestId: string) => ServerFrame, reply: T, ms: number,
  ): Promise<Extract<DiagnosticsReply, { type: T }>> => {
    const connection = sessions.get(workerId);
    if (!connection) return Promise.reject(new CodedError('conflict', 'That worker is offline; try again once it has reconnected'));
    const requestId = randomUUID();
    return new Promise((done, fail) => {
      const settle = (): void => {
        cancel();
        connection.listeners.delete(hear);
        connection.gone.signal.removeEventListener('abort', lost);
      };
      const giveUp = (why: string): void => {
        settle();
        fail(new CodedError('conflict', why));
      };
      const lost = (): void => giveUp('The worker disconnected before answering');
      const hear = (frame: WorkerReply): void => {
        if (frame.type !== reply || frame.requestId !== requestId) return;
        settle();
        done(frame as Extract<DiagnosticsReply, { type: T }>);
      };
      const cancel = schedule(() => giveUp('The worker did not answer in time'), ms);
      connection.listeners.add(hear);
      connection.gone.signal.addEventListener('abort', lost, { once: true });
      connection.peer.send(JSON.stringify(question(requestId)));
    });
  };

  /** The provisioning asked over the worker's current connection; one asked over an earlier one is as good as gone. */
  const provisioningNow = (workerId: string) => {
    const running = provisions.get(workerId);
    return running && running.connection === sessions.get(workerId) ? running : undefined;
  };

  /** Has a worker install what it is missing of `tools` (the base ones when left out); a run already covering them is shared. */
  const provision = (workerId: string, tools: readonly WorkerProvisionableTool[] = WORKER_BASE_PROVISION_TOOLS): Promise<Provisioned> => {
    const wanted = [...new Set(tools)];
    const running = provisioningNow(workerId);
    if (running) {
      if (wanted.every((tool) => running.asked.includes(tool))) return running.done;
      return Promise.reject(new CodedError('conflict', 'That worker is already installing other tools; try again once it has finished'));
    }
    const connection = sessions.get(workerId);
    const done = ask(workerId, (requestId) => ({ type: 'provision', requestId, tools: wanted }), 'provision_result', PROVISION_MS)
      .then(({ ok, results }) => ({ ok, results }));
    if (!connection) return done;
    const entry = { connection, asked: wanted, done };
    provisions.set(workerId, entry);
    // The answer's capabilities write is announced before this runs, while the worker still reads as provisioning,
    // and a timeout writes nothing; so its end is announced here, for placement to offer it waiting work.
    const forget = (): void => {
      if (provisions.get(workerId) !== entry) return;
      provisions.delete(workerId);
      for (const hear of [...provisionEndedListeners]) hear(workerId);
    };
    void done.then(forget, forget);
    return done;
  };

  /** Starts provisioning a worker that can and lacks something, unless its owner paused it. */
  const autoProvision = (connection: Connection, capabilities: WorkerCapabilities): void => {
    const id = connection.session?.id;
    if (id === undefined || connection.autoProvisioned || capabilities.provision !== true || !lacksTools(capabilities)) return;
    if (workers.list().find((worker) => worker.id === id)?.paused !== false) return;
    connection.autoProvisioned = true;
    provision(id).catch((error: unknown) => console.warn('relay-server: could not provision a worker:', error));
  };

  return {
    provision,
    /** Whether missing tools are being installed on a worker now. */
    isProvisioning(workerId: string): boolean {
      return provisioningNow(workerId) !== undefined;
    },
    /** Has a worker scan its machine again and stores what it found. */
    async reprobe(workerId: string): Promise<void> {
      await ask(workerId, (requestId) => ({ type: 'reprobe', requestId }), 'reprobed', REPROBE_MS);
    },
    /** Has a worker install an AI tool; what it then finds is stored whether or not the install worked. */
    async installTool(workerId: string, tool: WorkerInstallableAiTool): Promise<{ ok: boolean; error: string | null }> {
      const answer = await ask(workerId, (requestId) => ({ type: 'install_tool', requestId, tool }), 'tool_installed', INSTALL_MS);
      return { ok: answer.ok, error: answer.error };
    },
    /**
     * Has a worker replace Relay's old permanent admin rule; what it then finds is stored whether or not that worked, and
     * its admin rights are answered too (`none` when unreported, as only a daemon that reports them is asked).
     */
    async dropAdmin(workerId: string): Promise<{ ok: boolean; error: string | null; admin: NonNullable<WorkerCapabilities['admin']> }> {
      const answer = await ask(workerId, (requestId) => ({ type: 'drop_admin', requestId }), 'admin_dropped', ADMIN_MS);
      return { ok: answer.ok, error: answer.error, admin: answer.capabilities.admin ?? 'none' };
    },
    /** Has a worker switch to Relay release `version`. A worker that updates restarts, so it may answer `ok` just before its connection ends. */
    async update(workerId: string, version: string): Promise<{ ok: boolean; error: string | null; retryable: boolean }> {
      const answer = await ask(workerId, (requestId) => ({ type: 'update', requestId, version }), 'update_result', UPDATE_MS);
      return { ok: answer.ok, error: answer.error, retryable: answer.retryable === true };
    },
    /** Hears each worker that signs in, with the release it reports (undefined when it reports none); returns the call that stops. */
    onSignedIn(hear: (workerId: string, version: string | undefined) => void): () => void {
      signedInListeners.add(hear);
      return () => void signedInListeners.delete(hear);
    },
    /** Hears each worker whose provisioning ended, however it ended; returns the call that stops. */
    onProvisioningEnded(hear: (workerId: string) => void): () => void {
      provisionEndedListeners.add(hear);
      return () => void provisionEndedListeners.delete(hear);
    },
    /** A worker's latest daemon log lines. */
    async logs(workerId: string, lines: number = WORKER_LIMITS.logLines): Promise<{ lines: readonly string[]; truncated: boolean }> {
      const answer = await ask(workerId, (requestId) => ({ type: 'logs', requestId, lines }), 'logs_result', LOGS_MS);
      return { lines: answer.lines, truncated: answer.truncated };
    },
    /** Takes over a `/worker` upgrade, refusing an unsafe transport before the worker sends its credential. */
    accept(req: IncomingMessage, socket: Duplex, head: Buffer): void {
      if (!workerTransportAllowed(req.headers, req.socket.remoteAddress)) return refuseUpgrade(socket, 403);
      if (pending >= MAX_PENDING) return refuseUpgrade(socket, 503);
      acceptWebSocket(req, socket, head, (peer) => open(peer, socket, acceptedFeatures(req.url)));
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
    /** A signed-in worker's latest reported load; undefined while offline or before its first report. */
    telemetry(workerId: string): WorkerTelemetry | undefined {
      return telemetries.get(workerId);
    },
    /** Every signed-in worker's latest reported load, live. */
    telemetries(): ReadonlyMap<string, WorkerTelemetry> {
      return telemetries;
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
