import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Cached shell environment stays fresh for 24 hours (and is refreshed asynchronously in the background on launch). */
export const SHELL_ENV_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MARKER = '__RELAY_ENV__\n';
const SKIP_KEYS = /^(_|SHLVL|PWD|OLDPWD|ELECTRON_RUN_AS_NODE)$/;

interface ShellEnvCacheFile {
  shell: string;
  updatedAt: number;
  env: Record<string, string>;
}

/** Parses `printf "\n__RELAY_ENV__\n"; env -0` output from an interactive login shell. */
export function parseShellEnvOutput(out: string): Record<string, string> | undefined {
  const marker = out.lastIndexOf(MARKER);
  if (marker < 0) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const line of out.slice(marker + MARKER.length).split('\0')) {
    const at = line.indexOf('=');
    if (at > 0 && !SKIP_KEYS.test(line.slice(0, at))) {
      env[line.slice(0, at)] = line.slice(at + 1);
    }
  }
  return env;
}

/** Reads a fresh cached shell environment for `shell`, or `undefined` when absent, stale, or for another shell. */
export function readCachedShellEnv(cachePath: string, shell: string, now = Date.now()): Record<string, string> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<ShellEnvCacheFile>;
    if (parsed.shell !== shell || typeof parsed.updatedAt !== 'number') {
      return undefined;
    }
    const age = now - parsed.updatedAt;
    if (age >= SHELL_ENV_MAX_AGE_MS || age < -60_000) {
      return undefined;
    }
    if (!parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) {
      return undefined;
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.env)) {
      if (typeof value === 'string' && !SKIP_KEYS.test(key)) {
        env[key] = value;
      }
    }
    return env;
  } catch {
    return undefined;
  }
}

/** Writes the captured shell environment atomically with owner-only permissions (`0o600`). */
export function writeCachedShellEnv(cachePath: string, shell: string, env: Record<string, string>, now = Date.now()): void {
  const dir = path.dirname(cachePath);
  const tmp = `${cachePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const payload: ShellEnvCacheFile = { shell, updatedAt: now, env };
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, cachePath);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // (temp file never written or already removed)
    }
  }
}

/** Captures the login shell environment asynchronously without blocking the Electron main loop. */
export function captureShellEnvAsync(shell: string, timeoutMs = 5000): Promise<Record<string, string> | undefined> {
  return new Promise((resolve) => {
    execFile(
      shell,
      ['-i', '-l', '-c', 'printf "\\n__RELAY_ENV__\\n"; env -0'],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => {
        if (error || typeof out !== 'string') {
          return resolve(undefined);
        }
        resolve(parseShellEnvOutput(out));
      },
    );
  });
}

/** Fallback PATH when the login shell cannot be captured in time. */
export function fallbackShellEnv(basePath = process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'): Record<string, string> {
  return { PATH: `/opt/homebrew/bin:/usr/local/bin:${basePath}` };
}

/** The two Electron facts `readShellEnv` needs, passed in so this file stays free of Electron. */
export interface ShellEnvHost {
  isPackaged: boolean;
  relayHome(): string;
}

export let shellEnv: Record<string, string> = {};
export async function readShellEnv(host: ShellEnvHost): Promise<void> {
  if (!host.isPackaged) {
    return;
  }
  const userShell = process.env.SHELL || '/bin/zsh';
  const cachePath = path.join(host.relayHome(), 'shell-env.json');
  const refresh = () =>
    captureShellEnvAsync(userShell, 5000).then((fresh) => {
      if (fresh) {
        shellEnv = fresh;
        writeCachedShellEnv(cachePath, userShell, fresh);
      }
      return fresh;
    });
  const cached = readCachedShellEnv(cachePath, userShell);
  if (cached) {
    shellEnv = cached;
    void refresh();
    return;
  }
  const captured = await refresh();
  if (!captured) {
    shellEnv = fallbackShellEnv();
  }
}
