// Finding and starting a Chromium: binary discovery on Linux and macOS, the DevTools address it prints on stderr, and
// process-group signalling. Node built-ins only (no SQLite), shared by the engine's Visual QA and the server's Preview Browser.
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';

/** Program names a Chromium is installed under, in preference order. */
const CHROMIUM_NAMES = ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome', 'chrome-headless-shell'];
/** The headless-only build: fine for Visual QA, but it cannot show a window. */
const HEADLESS_SHELL = 'chrome-headless-shell';

/** macOS application bundles that ship a Chromium, as `<name>.app/Contents/MacOS/<name>`, in preference order. */
const MACOS_APP_NAMES = ['Google Chrome', 'Google Chrome Canary', 'Chromium', 'Brave Browser', 'Microsoft Edge', 'Arc'];

export interface ChromiumLookup {
  readonly path: string | null;
  /** Where the binary came from, or why there is none. */
  readonly reason: string;
}

export interface ChromiumLookupOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly isExecutable?: (path: string) => boolean;
  /** False for a window the owner will see: `chrome-headless-shell` is then skipped on PATH and refused when configured. */
  readonly allowHeadlessShell?: boolean;
  /** Named in the "turned off" message when the browser path is blank. */
  readonly feature?: string;
}

/** Whether `file` is an executable regular file. */
export function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Every macOS bundle executable to try: the system-wide /Applications first, then the user's own ~/Applications. */
function macosAppBinaries(home: string): string[] {
  return ['/Applications', join(home, 'Applications')].flatMap((folder) =>
    MACOS_APP_NAMES.map((name) => join(folder, `${name}.app`, 'Contents', 'MacOS', name)));
}

/** An explicitly configured binary: blank turns the feature off; otherwise it must be an allowed executable file. */
function configuredBinary(value: string, options: Required<ChromiumLookupOptions>): ChromiumLookup {
  if (value === '') return { path: null, reason: `${options.feature} is turned off on this computer` };
  if (!options.allowHeadlessShell && basename(value) === HEADLESS_SHELL) {
    return { path: null, reason: `The browser Relay was pointed at (${value}) is chrome-headless-shell, which cannot open a window` };
  }
  return options.isExecutable(value)
    ? { path: value, reason: 'chosen in this computer’s setup' }
    : { path: null, reason: `The browser Relay was pointed at (${value}) can’t be run` };
}

/** The first known Chromium program name found in a PATH folder (or /usr/bin), or undefined. */
function pathBinary(pathVar: string, options: Required<ChromiumLookupOptions>): string | undefined {
  const folders = [...new Set([...pathVar.split(delimiter), '/usr/bin'])].filter((folder) => folder !== '');
  const names = options.allowHeadlessShell ? CHROMIUM_NAMES : CHROMIUM_NAMES.filter((name) => name !== HEADLESS_SHELL);
  for (const name of names) {
    for (const folder of folders) {
      const candidate = join(folder, name);
      if (options.isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * The Chromium to run: `RELAY_CHROMIUM_PATH` (blank disables), else `CHROME_PATH`, else a known name on PATH or in /usr/bin,
 * else (macOS only) a standard browser `.app` bundle. Every host input is injectable so each OS can be tested anywhere.
 */
export function findChromiumBinary(options: ChromiumLookupOptions = {}): ChromiumLookup {
  const resolved: Required<ChromiumLookupOptions> = {
    env: process.env, platform: process.platform, home: homedir(), isExecutable: isExecutableFile,
    allowHeadlessShell: true, feature: 'Visual QA', ...options,
  };
  const { env, platform, home, isExecutable } = resolved;
  const pinned = env.RELAY_CHROMIUM_PATH;
  if (pinned !== undefined) return configuredBinary(pinned.trim(), resolved);
  const chrome = env.CHROME_PATH?.trim();
  if (chrome) return configuredBinary(chrome, resolved);
  const onPath = pathBinary(env.PATH ?? '', resolved);
  if (onPath) return { path: onPath, reason: 'found on PATH' };
  if (platform === 'darwin') {
    const app = macosAppBinaries(home).find(isExecutable);
    if (app) return { path: app, reason: 'found in Applications' };
  }
  return { path: null, reason: 'No Chrome or Chromium is installed on this computer: install one, then check again' };
}

/** How long Chromium gets to print its DevTools address by default. */
const DEFAULT_STARTUP_MS = 45_000;
/** stderr kept for the failure reason. */
const STDERR_TAIL = 4_096;
const REASON_TAIL = 500;

export type DevToolsReady =
  | { readonly ok: true; readonly wsUrl: string }
  | { readonly ok: false; readonly exitCode: number | null; readonly reason: string };

/**
 * The DevTools WebSocket address Chromium prints on stderr once it is listening. A browser that exits or times out
 * first is a result, not a throw, so a caller can tell exit 0 (handed off to an already running browser) from exit 21
 * (profile lock conflict) from exit 1 (no display); only an aborted `signal` rejects.
 */
export function devToolsUrl(child: ChildProcess, signal: AbortSignal, startupMs = DEFAULT_STARTUP_MS): Promise<DevToolsReady> {
  return new Promise((resolve, reject) => {
    let tail = '';
    const failed = (exitCode: number | null, what: string): DevToolsReady => {
      const stderr = tail.trim().slice(-REASON_TAIL);
      return { ok: false, exitCode, reason: stderr ? `${what}: ${stderr}` : what };
    };
    const timer = setTimeout(() => finish(failed(null, 'Chromium did not start in time')), startupMs);
    timer.unref();
    const onAbort = () => finish(signal.reason instanceof Error ? signal.reason : new Error('The browser start was aborted'));
    const onData = (chunk: Buffer) => {
      tail = (tail + chunk.toString('utf8')).slice(-STDERR_TAIL);
      // the trailing newline proves the address is complete, not a chunk boundary in the middle of it
      const match = /DevTools listening on (ws:\/\/\S+)\s/.exec(tail);
      if (match?.[1]) finish({ ok: true, wsUrl: match[1] });
    };
    const onExit = (code: number | null) => finish(failed(code, `Chromium exited before it was ready (code ${code ?? 'none'})`));
    const onError = (error: Error) => finish(failed(null, `Chromium could not start (${error.message})`));
    function finish(outcome: DevToolsReady | Error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      child.stderr?.off('data', onData).resume(); // keep draining so a chatty Chromium never blocks on a full pipe
      child.off('exit', onExit).off('error', onError);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    }
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', onData);
    child.once('exit', onExit).once('error', onError);
  });
}

/** Signals process group `-pid` (falling back to single `pid` on ESRCH unless `fallbackToPid` is false); false when gone or inaccessible. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0, fallbackToPid = true): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (!fallbackToPid || (error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
