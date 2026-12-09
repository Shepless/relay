// Which sandbox the host gives AI runners, fail-closed (M42 Decision #2): `os-full` runs them as `relay-agent` under
// Landlock, `os-landlock` under Landlock as Relay's own UID, and `fallback` keeps look-only shells on the allowlist of
// `acp/fallback-shell.ts`. Bash is never lifted while a Docker socket is reachable or local sign-in is on (Gates 1 and
// 6, a `DOCKER_HOST` counting as a Docker socket), nor when the Landlock probe fails or its ABI is below 4 (truncate(2)
// and loopback TCP, Gate 2); every fact that could not be read counts against the sandbox.
import type { RpcOutput } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import { access, constants, readFile, stat } from 'node:fs/promises';
import { locateSandbox, probeSandbox, type SandboxProbe } from './relay-sandbox';

export type SandboxStatus = NonNullable<RpcOutput<'global.server.status'>['sandbox']>;

/** The Docker sockets whose reach would let a runner out of any sandbox. */
const DOCKER_SOCKETS: readonly string[] = ['/run/docker.sock', '/var/run/docker.sock'];
/** `relay-agent`'s home: it must outlive the container, or `os-full` runners lose their sign-ins on every update. */
export const AGENT_HOME = '/home/relay-agent';
/** The system runner `os-full` starts as `relay-agent`: never one from Relay's own (per-user) installs. */
export const SYSTEM_RUNNER = '/usr/local/bin/agy';
/**
 * The lowest Landlock ABI that may hold a look-only runner with bash lifted: ABI 3 is the first to refuse truncate(2)
 * on read-only paths, ABI 4 the first to restrict TCP, which keeps runners off loopback services (M42 Gate 2).
 */
const EXECUTE_ABI = 4;
/** Filesystems that vanish with the container. */
const EPHEMERAL_FS = new Set(['overlay', 'fuse-overlayfs', 'aufs', 'tmpfs', 'ramfs']);

type AgentHome = 'persistent' | 'ephemeral' | 'missing' | 'unknown';

/** What the host was found to offer; each field as read, an unreadable one at its least trusting. */
export interface SandboxFacts {
  readonly linux: boolean;
  /** The `relay-sandbox` helper's path, or null when it is not installed. */
  readonly helper: string | null;
  /** The helper's `probe`, or null when it failed or there is no helper. */
  readonly probe: SandboxProbe | null;
  /** The Docker sockets Relay's UID can reach (or whose reach could not be ruled out). */
  readonly dockerSockets: readonly string[];
  /** `DOCKER_HOST` is set at all (any scheme, socket present or not): a runner could reach whatever it names, so it fails closed. */
  readonly dockerRemote: string | null;
  /** The server lets in whoever reaches it from this machine (`localProvider()`), so a runner could act as the owner. */
  readonly localProvider: boolean;
  readonly agentHome: AgentHome;
  /** `sudo -n -u relay-agent true` succeeded. */
  readonly sudoAgent: boolean;
  /** `SYSTEM_RUNNER` is an executable file. */
  readonly systemRunner: boolean;
}

/** Why bash must stay on the allowlist, one line each; none means Landlock may hold look-only runners. */
function blockers(facts: SandboxFacts): string[] {
  const { probe } = facts;
  const reasons: string[] = [];
  if (!facts.linux) reasons.push('Not Linux: no Landlock');
  else if (facts.helper === null) reasons.push('relay-sandbox helper not installed (/usr/local/bin/relay-sandbox)');
  else if (probe === null) reasons.push('relay-sandbox probe failed');
  else if (probe.abi < 1) reasons.push('Kernel has no Landlock (ABI 0)');
  else if (!probe.enforced) reasons.push(`Landlock ABI ${probe.abi} probe was not enforced`);
  else if (probe.abi < EXECUTE_ABI) reasons.push(abiTooLow(probe.abi));
  for (const socket of facts.dockerSockets) reasons.push(`Docker socket reachable at ${socket}: bash stays on the allowlist`);
  if (facts.dockerRemote !== null) reasons.push(`DOCKER_HOST is set (points at ${facts.dockerRemote}): bash stays on the allowlist`);
  if (facts.localProvider) reasons.push('Local sign-in (localProvider) is active: bash stays on the allowlist');
  return reasons;
}

function abiTooLow(abi: number): string {
  const lacks = abi < 3 ? 'refuse truncate(2) on read-only files nor restrict TCP' : 'restrict loopback TCP';
  return `Landlock ABI ${abi} cannot ${lacks} (bash needs ABI ${EXECUTE_ABI}+): bash stays on the allowlist`;
}

const HOME_LACKS = {
  missing: 'is missing',
  ephemeral: 'is on an ephemeral filesystem (overlay/tmpfs), not a persistent mount',
  unknown: 'could not be checked for a persistent mount',
} as const;

/** What `os-full` still lacks beyond Landlock, one line each. */
function missingForFull(facts: SandboxFacts): string[] {
  const reasons: string[] = [];
  if (facts.agentHome !== 'persistent') reasons.push(`${AGENT_HOME} ${HOME_LACKS[facts.agentHome]}`);
  if (!facts.sudoAgent) reasons.push('sudo -n -u relay-agent is not allowed');
  if (!facts.systemRunner) reasons.push(`${SYSTEM_RUNNER} is not installed`);
  return reasons;
}

/** The sandbox `facts` allow, fail-closed: `unrestrictedExecute` only when nothing blocks Landlock. */
export function decideSandbox(facts: SandboxFacts): SandboxStatus {
  const landlockAbi = facts.probe?.abi ?? null;
  const blocked = blockers(facts);
  const missing = missingForFull(facts);
  if (blocked.length > 0) return { mode: 'fallback', landlockAbi, unrestrictedExecute: false, reasons: [...blocked, ...missing] };
  return { mode: missing.length === 0 ? 'os-full' : 'os-landlock', landlockAbi, unrestrictedExecute: true, reasons: missing };
}

/**
 * The status reported when detection itself failed (it threw): `fallback`, bash never lifted, nothing wrapped, with
 * why. The engine sends this rather than leaving the server showing its last good verdict.
 */
export function failedDetection(error: unknown): SandboxStatus {
  const why = error instanceof Error ? error.message : String(error);
  return { mode: 'fallback', landlockAbi: null, unrestrictedExecute: false, reasons: [`Sandbox detection failed: ${why}`] };
}

/** `\040`-style octal escapes of `/proc/self/mountinfo` undone. */
const unescape = (field: string): string => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

interface Mount {
  readonly point: string;
  readonly fs: string;
}

/** One `mountinfo` line's mount point (field 5) and filesystem type (first field after ` - `), or null if it has neither. */
function mountOf(line: string): Mount | null {
  const [left = '', right = ''] = line.split(' - ');
  const point = unescape(left.split(' ')[4] ?? '');
  const fs = right.split(' ')[0] ?? '';
  return point === '' || fs === '' ? null : { point, fs };
}

/** Whether `path` sits on a mount that outlives the container: the filesystem of its deepest mount point, from `mountinfo`. */
export function mountKind(mountinfo: string, path: string): 'persistent' | 'ephemeral' | 'unknown' {
  let best: Mount | null = null;
  for (const mount of mountinfo.split('\n').map(mountOf)) {
    const covers = mount !== null && (mount.point === '/' || path === mount.point || path.startsWith(`${mount.point}/`));
    if (covers && (best === null || mount.point.length >= best.point.length)) best = mount;
  }
  if (best === null) return 'unknown';
  return EPHEMERAL_FS.has(best.fs) ? 'ephemeral' : 'persistent';
}

/** How the facts are read; each part replaceable in tests. */
export interface SandboxHost {
  readonly platform: string;
  /** The `DOCKER_HOST` Relay (and so its runners) would use, or undefined when unset. */
  readonly dockerHost?: string | undefined;
  locate(): string | null;
  probe(binary: string): Promise<SandboxProbe>;
  /** Whether Relay's UID may connect to the socket at `path`: false only when it is surely absent or refused. */
  reaches(path: string): Promise<boolean>;
  /** `/proc/self/mountinfo`, or null when unreadable. */
  mountinfo(): Promise<string | null>;
  isDirectory(path: string): Promise<boolean>;
  isExecutable(path: string): Promise<boolean>;
  sudoAgent(): Promise<boolean>;
}

const NOT_THERE = new Set(['ENOENT', 'ENOTDIR']);
const REFUSED = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Whether Relay's UID may connect to the Unix socket at `path`: connect(2) needs only write permission on a socket, so
 * `W_OK` alone decides (a `0220` socket is reachable though unreadable). False only when it is surely absent or refused.
 */
export async function socketReachable(path: string): Promise<boolean> {
  try {
    await access(path, constants.W_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    return !NOT_THERE.has(code) && !REFUSED.has(code); // an unexplained error cannot rule the socket out
  }
}

/** sudo at its fixed path: never PATH. */
const SUDO = '/usr/bin/sudo';

function nodeSandboxHost(): SandboxHost {
  return {
    platform: process.platform,
    dockerHost: process.env['DOCKER_HOST'],
    locate: () => locateSandbox(),
    probe: probeSandbox,
    reaches: socketReachable,
    mountinfo: () => readFile('/proc/self/mountinfo', 'utf8').catch(() => null),
    isDirectory: (path) => stat(path).then((entry) => entry.isDirectory(), () => false),
    isExecutable: (path) => access(path, constants.X_OK).then(() => stat(path)).then((entry) => entry.isFile(), () => false),
    sudoAgent: () => new Promise((resolve) => {
      execFile(SUDO, ['-n', '-u', 'relay-agent', 'true'], { timeout: 5_000 }, (error) => resolve(error === null));
    }),
  };
}

/** Where `DOCKER_HOST` points: a `unix://` socket path to check, or anything else as a daemon that cannot be ruled out. */
export function dockerHostOf(value: string | undefined): { socket: string } | { remote: string } | null {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return null;
  if (trimmed.startsWith('unix://')) return { socket: trimmed.slice('unix://'.length) };
  return trimmed.startsWith('/') ? { socket: trimmed } : { remote: trimmed };
}

/** Reads the host's facts through `host`; any one that throws reads as its least trusting value. */
async function sandboxFacts(localProvider: boolean, host: SandboxHost = nodeSandboxHost()): Promise<SandboxFacts> {
  const linux = host.platform === 'linux';
  const helper = linux ? safe(() => host.locate(), null) : null;
  const dockerHost = dockerHostOf(host.dockerHost);
  const sockets = dockerHost !== null && 'socket' in dockerHost && !DOCKER_SOCKETS.includes(dockerHost.socket) ? [...DOCKER_SOCKETS, dockerHost.socket] : DOCKER_SOCKETS;
  // Any non-empty DOCKER_HOST fails closed, whatever its scheme and whether its socket exists now: a runner inheriting
  // it (or a socket created later) could reach a daemon, so it is never taken as ruled out.
  const named = host.dockerHost?.trim() ?? '';
  const dockerRemote = named === '' ? null : named;
  const [probe, dockerSockets, agentHome, sudoAgent, systemRunner] = await Promise.all([
    helper === null ? null : host.probe(helper).catch(() => null),
    Promise.all(sockets.map(async (path) => ((await host.reaches(path).catch(() => true)) ? [path] : []))).then((found) => found.flat()),
    agentHomeOf(host),
    host.sudoAgent().catch(() => false),
    host.isExecutable(SYSTEM_RUNNER).catch(() => false),
  ]);
  return { linux, helper, probe, dockerSockets, dockerRemote, localProvider, agentHome, sudoAgent, systemRunner };
}

async function agentHomeOf(host: SandboxHost): Promise<AgentHome> {
  if (!(await host.isDirectory(AGENT_HOME).catch(() => false))) return 'missing';
  const mountinfo = await host.mountinfo().catch(() => null);
  return mountinfo === null ? 'unknown' : mountKind(mountinfo, AGENT_HOME);
}

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The host's sandbox, fail-closed. `localProvider`: the server signs in whoever reaches it locally (passed down by it). */
export async function detectSandbox(localProvider: boolean, host?: SandboxHost): Promise<SandboxStatus> {
  return decideSandbox(await sandboxFacts(localProvider, host));
}
