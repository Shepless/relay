// The worker's side of the wire. Every connection is opened from here (the worker listens on nothing). The socket is
// the session: when it closes its signal aborts, so whatever that session was asked to do is dropped, never resumed.
import {
  parseServerFrame, WORKER_LINK_ACCEPTS, WORKER_LINK_FEATURES, WORKER_PATHS, workerIdentity, workerJoinAnswer, workerJoinRequest, workerPairRequest, type ServerFrame,
  type WorkerCapabilities, type WorkerFrame, type WorkerIdentity, type WorkerJoinAnswer, type WorkerJoinRequest, type WorkerTelemetry,
} from '@relay-v3/contract';
import { createMacMemorySampler, type MemorySampler } from '@relay-v3/storage/host-memory';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import * as os from 'node:os';
import type { PairedWorker } from './credential';

const HANDSHAKE_MS = 10_000;
/** Well inside the 20 seconds of silence after which the server drops a worker. */
const HEARTBEAT_MS = 5_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Unsent bytes beyond this mean the connection is dead but not yet closed. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Where plain HTTP is accepted: this machine, private networks and Tailscale (100.64/10), all encrypted or local. */
const PRIVATE = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');
PRIVATE.addSubnet('fe80::', 10, 'ipv6');

export type Lookup = (host: string) => Promise<readonly string[]>;
const resolveHost: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((found) => found.address);

/** The server's address, refused unless it is HTTPS, or plain HTTP to a name that resolves only to private addresses. */
export async function serverUrl(server: string, path: string, lookup: Lookup = resolveHost): Promise<URL> {
  const url = new URL(path, server);
  if (url.username !== '' || url.password !== '') throw new Error('The server address must not carry a user name or password');
  if (url.protocol === 'https:') return url;
  if (url.protocol !== 'http:') throw new Error('The server address must start with https:// or http://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : await lookup(host);
  if (addresses.length > 0 && addresses.every((address) => PRIVATE.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4'))) return url;
  throw new Error(`Plain HTTP is only allowed to a private or Tailscale address; use https:// for ${url.host}`);
}

/** One step of knock-to-join: asking to join, or asking how the owner answered. */
export async function askToJoin(
  server: string, request: WorkerJoinRequest, fetchFn: typeof fetch = fetch, lookup: Lookup = resolveHost,
): Promise<WorkerJoinAnswer> {
  const url = await serverUrl(server, WORKER_PATHS.join, lookup);
  const answer = await fetchFn(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(HANDSHAKE_MS),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(workerJoinRequest.parse(request)),
  });
  if (!answer.ok) throw new Error(`The server refused the join request (HTTP ${answer.status})`);
  return workerJoinAnswer.parse(await answer.json());
}

/** Trades a single-use pairing code for this worker's identity. Redirects are refused so the code goes nowhere else. */
export async function redeemPairingCode(
  server: string, code: string, fetchFn: typeof fetch = fetch, lookup: Lookup = resolveHost,
): Promise<WorkerIdentity> {
  const url = await serverUrl(server, WORKER_PATHS.pair, lookup);
  const answer = await fetchFn(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(HANDSHAKE_MS),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(workerPairRequest.parse({ code })),
  });
  if (!answer.ok) throw new Error(`The server refused the pairing code (HTTP ${answer.status}); codes work once and expire`);
  return workerIdentity.parse(await answer.json());
}

const MB = 1024 * 1024;

interface HostReader extends Pick<typeof os, 'cpus' | 'totalmem' | 'loadavg'> {
  /** Bytes the machine can hand out before it is under pressure. */
  readonly availableMemory: MemorySampler;
}

/**
 * Available memory on `platform`: `os.freemem()` is `MemAvailable` on Linux, but on macOS it counts free pages alone,
 * so an idle Mac whose memory sits in file cache would read as full and never get work. There it is the cached
 * `vm_stat` sampler, so a slow reading never delays a heartbeat.
 */
export function availableMemoryOf(platform: NodeJS.Platform, read: { freemem: () => number; mac: () => MemorySampler }): MemorySampler {
  if (platform === 'darwin') return read.mac();
  return { read: read.freemem, dispose: () => undefined };
}

const thisHost = (): HostReader => ({
  cpus: os.cpus, totalmem: os.totalmem, loadavg: os.loadavg,
  availableMemory: availableMemoryOf(process.platform, { freemem: os.freemem, mac: () => createMacMemorySampler({ freemem: os.freemem }) }),
});

interface TelemetrySampler {
  sample(): WorkerTelemetry;
  dispose(): void;
}

/**
 * Reads live load on any host `node:os` supports. CPU is the busy share since the previous call (the first call covers
 * uptime). Memory in use is total minus {@link availableMemoryOf}, so it means "memory under pressure" on Linux and macOS.
 */
export function createTelemetrySampler(host: HostReader = thisHost()): TelemetrySampler {
  let previous = cpuTimes(host);
  const sample = (): WorkerTelemetry => {
    const now = cpuTimes(host);
    const total = now.total - previous.total;
    const busy = total > 0 ? 1 - (now.idle - previous.idle) / total : 0;
    previous = now;
    const totalBytes = host.totalmem();
    const memTotalMb = Math.max(1, Math.round(totalBytes / MB));
    return {
      cpuPercent: Math.min(100, Math.max(0, Math.round(busy * 1000) / 10)),
      memUsedMb: Math.min(memTotalMb, Math.max(0, Math.round((totalBytes - host.availableMemory.read()) / MB))),
      memTotalMb,
      load1m: Math.max(0, Math.round((host.loadavg()[0] ?? 0) * 100) / 100),
    };
  };
  return { sample, dispose: () => host.availableMemory.dispose() };
}

function cpuTimes(host: HostReader): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const { times } of host.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

/** One authenticated connection, as the code handling its frames sees it. */
export interface WorkerSession {
  /** Aborts when the connection ends: everything started for this session stops then. */
  readonly signal: AbortSignal;
  /** Does nothing once the session has ended, so a late result never reaches a newer connection. */
  send(frame: WorkerFrame): void;
}

export interface LinkOptions {
  readonly pairing: PairedWorker;
  /** Asked before each connection. */
  readonly capabilities: () => Promise<WorkerCapabilities>;
  readonly onFrame: (frame: ServerFrame, session: WorkerSession) => void;
  readonly log: (line: string) => void;
  /** Ends the link for good. */
  readonly signal: AbortSignal;
  readonly open?: (url: string) => WebSocket;
  readonly lookup?: Lookup;
  /** Live load sent with each heartbeat, opened per connection and disposed with it; defaults to reading this machine. */
  readonly openTelemetry?: () => TelemetrySampler;
}

/** `frame` without the capability fields this server has not accepted: one from before them closes the connection on any it does not know. */
function fitFrame(frame: WorkerFrame, accepts: readonly string[]): WorkerFrame {
  if (!('capabilities' in frame)) return frame;
  const capabilities = { ...frame.capabilities };
  for (const feature of WORKER_LINK_FEATURES) if (!accepts.includes(feature)) delete capabilities[feature];
  return { ...frame, capabilities };
}

/** Runs one connection until it ends; true when the server accepted this worker on it. */
function connect(url: string, capabilities: WorkerCapabilities, options: LinkOptions): Promise<boolean> {
  const { pairing, signal, log } = options;
  return new Promise((done) => {
    const socket = (options.open ?? ((to) => new WebSocket(to)))(url);
    const ended = new AbortController();
    let accepted = false;
    /** The capability fields this server named in `auth.ok`; none until then. */
    let accepts: readonly string[] = [];
    let heartbeat: NodeJS.Timeout | undefined;
    const telemetry = (options.openTelemetry ?? createTelemetrySampler)();
    const send = (frame: WorkerFrame): void => {
      if (!ended.signal.aborted) socket.send(JSON.stringify(fitFrame(frame, accepts)));
    };
    const session: WorkerSession = { signal: ended.signal, send };
    const end = (why: string): void => {
      if (ended.signal.aborted) return;
      ended.abort();
      clearTimeout(deadline);
      clearInterval(heartbeat);
      telemetry.dispose();
      signal.removeEventListener('abort', stop);
      socket.close();
      if (!signal.aborted) log(why);
      done(accepted);
    };
    const stop = (): void => end('Stopping');
    const deadline = setTimeout(() => end('The server did not answer in time'), HANDSHAKE_MS);
    const beat = (): void => {
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return end('The connection stopped accepting data');
      send({ type: 'heartbeat', telemetry: telemetry.sample() });
    };
    const receive = (data: unknown): void => {
      if (ended.signal.aborted) return;
      const read = parseServerFrame(String(data));
      if (!read.ok) return end(`The server sent something this worker cannot read: ${read.reason}`);
      if (accepted) return options.onFrame(read.frame, session);
      if (read.frame.type !== 'auth.ok') return end('The server sent work before accepting this worker');
      accepted = true;
      accepts = read.frame.accepts ?? [];
      clearTimeout(deadline);
      heartbeat = setInterval(beat, HEARTBEAT_MS);
      // what the sign-in had to leave out, now that this server takes it
      if (accepts.some((feature) => feature in capabilities)) send({ type: 'reprobed', requestId: randomUUID(), capabilities });
      log('Connected');
    };
    signal.addEventListener('abort', stop, { once: true });
    socket.addEventListener('open', () => send({ type: 'auth', protocol: 1, workerId: pairing.workerId, credential: pairing.credential, capabilities }));
    socket.addEventListener('message', (event) => receive(event.data));
    socket.addEventListener('close', (event) => end(`Disconnected (${event.code})`));
    socket.addEventListener('error', () => end('The connection failed'));
  });
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal.aborted) return done();
    const wake = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
      done();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener('abort', wake, { once: true });
  });
}

/** Stays connected until `signal` aborts, waiting longer after each failure up to 30 seconds. */
export async function runLink(options: LinkOptions): Promise<void> {
  let failures = 0;
  while (!options.signal.aborted) {
    let accepted = false;
    try {
      const capabilities = await options.capabilities();
      const url = await serverUrl(options.pairing.server, WORKER_PATHS.link, options.lookup);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set(WORKER_LINK_ACCEPTS, WORKER_LINK_FEATURES.join(','));
      if (!options.signal.aborted) accepted = await connect(url.href, capabilities, options);
    } catch (error) {
      options.log(error instanceof Error ? error.message : String(error));
    }
    failures = accepted ? 0 : failures + 1;
    await pause(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1)), options.signal);
  }
}
