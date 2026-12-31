// What the `relay` CLI learns about the machine it runs on: the Node it needs, how Relay was installed, where its files
// live, whether a running Relay answers, and a best-effort browser opener. Every read of the machine is injected.
import { WORKER_HOME } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

export const MIN_NODE = [22, 20, 0] as const;
const INSTALL_MODES = ['native-systemd', 'native-launchd', 'native-direct', 'homebrew', 'docker'] as const;
export type InstallMode = (typeof INSTALL_MODES)[number];
export const SERVICE_UNIT = 'relay.service';
export const WORKER_UNIT = 'relay-worker.service';
export const LAUNCHD_LABEL = 'dev.relay.server';
export const WORKER_LAUNCHD_LABEL = 'dev.relay.worker';
const DEFAULT_PORT = 4170;
const HOMEBREW_PREFIXES = ['/opt/homebrew/', '/usr/local/Cellar/', '/home/linuxbrew/.linuxbrew/'];

type Env = Readonly<Record<string, string | undefined>>;

/** Search Relay's tools first, then the inherited PATH and finally any service fallbacks. */
export function prependToolsPath(toolsDir: string, currentPath: string, extraDirs: readonly string[] = [], sep: string = delimiter): string {
  const dirs = [join(toolsDir, 'bin'), join(toolsDir, 'cargo', 'bin'), ...currentPath.split(sep), ...extraDirs];
  return [...new Set(dirs.filter(Boolean))].join(sep);
}

/** Whether `version` (`process.versions.node`) is at least {@link MIN_NODE}. */
export function nodeVersionOk(version: string): boolean {
  const parts = version.split('.').map(Number);
  for (let at = 0; at < MIN_NODE.length; at++) {
    const have = parts[at] ?? 0;
    if (have !== MIN_NODE[at]) return have > (MIN_NODE[at] ?? 0);
  }
  return true;
}

/** The paths of a native install under `~/.relay` (or `RELAY_INSTALL_DIR`), and the data home the server owns. */
export interface Layout {
  readonly installDir: string;
  readonly versionsDir: string;
  readonly currentLink: string;
  readonly lockFile: string;
  readonly stateFile: string;
  readonly pidFile: string;
  readonly backupsDir: string;
  /** The npm prefix Relay installs AI CLIs into, so no `sudo` or Node-version-specific global path is involved. */
  readonly toolsDir: string;
  readonly toolsBinDir: string;
  /** Relay's data home: `global.db`, `integrations.key` and `projects/`. */
  readonly dataHome: string;
  /** The host database's file name in `dataHome`: `global.db` unless `RELAY_GLOBAL_DB` names another. */
  readonly globalDbName: string;
}

export function layoutOf(env: Env, home: string = homedir()): Layout {
  const installDir = env['RELAY_INSTALL_DIR'] || join(home, '.relay');
  const globalDb = env['RELAY_GLOBAL_DB'];
  const dataHome = globalDb ? dirname(globalDb) : join(home, '.relay-v3');
  return {
    installDir,
    versionsDir: join(installDir, 'versions'),
    currentLink: join(installDir, 'current'),
    lockFile: join(installDir, 'update.lock'),
    stateFile: join(installDir, 'update-state.json'),
    pidFile: join(installDir, 'relay.pid'),
    backupsDir: join(installDir, 'backups'),
    toolsDir: join(installDir, 'tools'),
    toolsBinDir: join(installDir, 'tools', 'bin'),
    dataHome,
    globalDbName: globalDb ? basename(globalDb) : 'global.db',
  };
}

/** The file a paired worker keeps its credential in; it exists only while this machine is paired. */
export const workerPairingFile = (env: Env, home: string = homedir()): string => join(env[WORKER_HOME.variable] || join(home, WORKER_HOME.folder), WORKER_HOME.pairing);

export const isInstallMode = (value: string | undefined): value is InstallMode => INSTALL_MODES.some((mode) => mode === value);

/** A TCP port from text: a whole number in 1..65535, else null. */
export function parsePort(text: string | undefined): number | null {
  if (!text || !/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * The loopback port a local Relay listens on: `RELAY_PORT` > `PORT` > `RELAY_SERVER_PORT` (env-managed), else the port
 * saved in `host_access` (`stored`, read only when no variable is set), else 4170.
 */
export function portOf(env: Env, stored: () => number | null): number {
  for (const name of ['RELAY_PORT', 'PORT', 'RELAY_SERVER_PORT']) {
    const port = parsePort(env[name]);
    if (port !== null) return port;
  }
  return stored() ?? DEFAULT_PORT;
}

/** The machine facts install detection reads, injectable so each mode is provable without that machine. */
export interface Probe {
  readonly env: Env;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly scriptPath: string;
  exists(path: string): boolean;
  realpath(path: string): string;
}

export const realProbe = (scriptPath: string, env: Env = process.env): Probe => ({
  env,
  platform: process.platform,
  home: homedir(),
  scriptPath,
  exists: existsSync,
  realpath: (path) => realpathSync(path),
});

const sidecarConfigured = (env: Env): boolean => Boolean((env['RELAY_DOCKER_URL'] || env['RELAY_UPDATER_URL']) && (env['RELAY_DOCKER_TOKEN'] || env['RELAY_UPDATER_TOKEN']));

export function unitPath(home: string, unit: string = SERVICE_UNIT): string {
  return join(home, '.config', 'systemd', 'user', unit);
}

export function plistPath(home: string, label: string = LAUNCHD_LABEL): string {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
}

/** How this Relay was installed, first match wins: override, container, Homebrew, systemd user unit, launchd agent, else a plain run. */
export function detectInstallMode(probe: Probe): InstallMode {
  const { env, platform, home } = probe;
  const forced = env['RELAY_INSTALL_MODE'];
  if (isInstallMode(forced)) return forced;
  if (probe.exists('/.dockerenv') || sidecarConfigured(env)) return 'docker';
  const real = probe.exists(probe.scriptPath) ? probe.realpath(probe.scriptPath) : probe.scriptPath;
  if (HOMEBREW_PREFIXES.some((prefix) => real.startsWith(prefix))) return 'homebrew';
  if (platform === 'linux' && (env['INVOCATION_ID'] || probe.exists(unitPath(home)))) return 'native-systemd';
  if (platform === 'darwin' && (env['XPC_SERVICE_NAME'] === LAUNCHD_LABEL || probe.exists(plistPath(home)))) return 'native-launchd';
  return 'native-direct';
}

/** Whether a process with `pid` exists (signal 0 only probes; a pid owned by another user still counts as alive). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What one look at `/api/health` showed. */
export interface HealthSample {
  readonly ok: boolean;
  readonly version: string | null;
  readonly bootId: string | null;
}

/** One bounded look at a Relay's `/api/health`; null when nothing answers or the answer is not JSON. */
export async function fetchHealth(port: number, fetchFn: typeof fetch = fetch): Promise<HealthSample | null> {
  try {
    const answer = await fetchFn(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    const body = (await answer.json()) as { ok?: unknown; version?: unknown; bootId?: unknown } | null;
    return {
      ok: answer.status === 200 && body?.ok === true,
      version: typeof body?.version === 'string' ? body.version : null,
      bootId: typeof body?.bootId === 'string' ? body.bootId : null,
    };
  } catch {
    return null;
  }
}

/** True on CI, in SSH sessions and on Linux without a display: nothing there would show a browser window. */
export function headless(platform: NodeJS.Platform, env: Env): boolean {
  if (env['CI'] || env['SSH_CONNECTION'] || env['SSH_TTY']) return true;
  return platform === 'linux' && !env['DISPLAY'] && !env['WAYLAND_DISPLAY'];
}

/** Opens `url` in the default browser; never throws. Returns false without spawning on headless hosts. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform, launch: typeof spawn = spawn, env: Env = process.env): boolean {
  if (headless(platform, env)) return false;
  const opener = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : null;
  if (!opener) return false;
  try {
    const child = launch(opener, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
