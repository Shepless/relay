// Thin wrapper over the native Landlock helper `relay-sandbox` (native/relay-sandbox.c, M42/01): finds it at fixed
// paths only (never PATH), encodes its NUL-delimited config, and runs its `probe`, `exec` and `kill` subcommands.
import { execFile, spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * Where the helper may be, in order: the image's root-owned copy, then `dist/` beside the bundled engine
 * (dist/relay-engine.mjs), then the repo's `dist/` when running from source.
 */
const SANDBOX_PATHS: readonly string[] = ['/usr/local/bin/relay-sandbox', join(HERE, 'relay-sandbox'), join(HERE, '../../../../dist/relay-sandbox')];
const CONFIG_MAGIC = 'relay-sandbox/1';
/** The helper reads its config from this fd of its own. */
const CONFIG_FD = 3;

/** The helper's path: the first of `candidates` that is an executable file, or null. */
export function locateSandbox(candidates: readonly string[] = SANDBOX_PATHS): string | null {
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // not here: try the next one
    }
  }
  return null;
}

export interface SandboxConfig {
  /** Read and execute beneath each path (or of each file). */
  readonly readOnly: readonly string[];
  /** Full access beneath each path (or read, write and truncate of each file). */
  readonly readWrite: readonly string[];
  /** When set, TCP bind is refused and connect allowed only to these ports (requires Landlock ABI 4+; exits 125 below it). */
  readonly tcpConnect?: readonly number[];
}

/** The helper's config: `relay-sandbox/1\0` then `key\0value\0` pairs. Throws on a path it would refuse anyway. */
export function encodeSandboxConfig(config: SandboxConfig): Buffer {
  const tokens = [CONFIG_MAGIC];
  const addPaths = (key: 'ro' | 'rw', paths: readonly string[]) => {
    for (const path of paths) {
      if (!isAbsolute(path) || path.includes('\0')) throw new Error(`sandbox path must be absolute, without NUL: ${JSON.stringify(path)}`);
      tokens.push(key, path);
    }
  };
  addPaths('ro', config.readOnly);
  addPaths('rw', config.readWrite);
  if (config.tcpConnect) {
    tokens.push('tcp_restrict', '1');
    for (const port of config.tcpConnect) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad sandbox TCP port ${port}`);
      tokens.push('tcp', String(port));
    }
  }
  return Buffer.from(tokens.map((token) => `${token}\0`).join(''), 'utf8');
}

export interface SandboxProbe {
  /** Landlock ABI version, 0 when the kernel has none. */
  readonly abi: number;
  /** True when the probe child's write was refused by the kernel after landlock_restrict_self. */
  readonly enforced: boolean;
  readonly dumpable: number;
  readonly noNewPrivs: number;
}

/**
 * Runs `relay-sandbox probe`; a missing Landlock reports `abi: 0, enforced: false` rather than throwing. Enforcement is
 * believed only from a probe that exited cleanly and printed `enforced=1`: a failing exit never counts as enforced.
 */
export function probeSandbox(binary: string): Promise<SandboxProbe> {
  return new Promise((resolve, reject) => {
    execFile(binary, ['probe'], { timeout: 10_000 }, (error, stdout) => {
      const fields = Object.fromEntries([...stdout.matchAll(/(\w+)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
      if (fields.abi === undefined) return reject(error ?? new Error(`relay-sandbox probe printed nothing usable: ${stdout}`));
      resolve({ abi: fields.abi, enforced: error === null && fields.enforced === 1, dumpable: fields.dumpable ?? 1, noNewPrivs: fields.no_new_privs ?? 0 });
    });
  });
}

/**
 * Spawns `command` under the helper with `config`; the config goes down a pipe on the helper's fd 3 and is closed.
 * The child's own stdio follow `options.stdio` (default: all piped). Exit 125 means the sandbox could not be set up.
 */
export function spawnSandboxed(binary: string, config: SandboxConfig, command: readonly string[], options: SpawnOptions = {}): ChildProcess {
  if (command.length === 0) throw new Error('spawnSandboxed needs a command');
  const payload = encodeSandboxConfig(config);
  const base: StdioOptions = Array.isArray(options.stdio) ? options.stdio : [options.stdio ?? 'pipe', options.stdio ?? 'pipe', options.stdio ?? 'pipe'];
  const stdio: StdioOptions = [base[0] ?? 'pipe', base[1] ?? 'pipe', base[2] ?? 'pipe', 'pipe'];
  const child: ChildProcess = spawn(binary, ['exec', '--config-fd', String(CONFIG_FD), '--', ...command], { ...options, stdio });
  const pipe = child.stdio[CONFIG_FD];
  if (pipe && 'end' in pipe) {
    pipe.on('error', () => undefined); // the helper exiting early surfaces as its exit code, not an EPIPE
    pipe.end(payload);
  }
  return child;
}

export interface ProcessIdentity {
  readonly pid: number;
  readonly pgid: number;
  /** Field 22 of /proc/<pid>/stat: clock ticks since boot, unique per pid incarnation. */
  readonly starttime: string;
}

/** The process group and start time of `pid` from /proc, or null once it is gone. */
export function processIdentity(pid: number): ProcessIdentity | null {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    // fields[0] is field 3 (state): pgrp is field 5, starttime field 22
    return { pid, pgid: Number(fields[2]), starttime: fields[19] ?? '' };
  } catch {
    return null;
  }
}

export type SandboxKill = 'signalled' | 'mismatch' | 'gone';

/** Signals `identity`'s process group through `relay-sandbox kill`, which refuses when pid, pgid or start time differ. */
export function killSandboxed(binary: string, identity: ProcessIdentity, signal: NodeJS.Signals = 'SIGTERM'): Promise<SandboxKill> {
  const number = osConstants.signals[signal];
  return new Promise((resolve, reject) => {
    execFile(binary, ['kill', String(identity.pid), String(identity.pgid), identity.starttime, String(number)], { timeout: 10_000 }, (error, _stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      if (code === 0) resolve('signalled');
      else if (code === 3) resolve('mismatch');
      else if (code === 4) resolve('gone');
      else reject(new Error(`relay-sandbox kill failed (${code}): ${stderr.trim()}`));
    });
  });
}
