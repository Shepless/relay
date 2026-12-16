// The Preview Browser: one visible Chrome per project, with a profile of its own that outlives it (so the owner stays
// logged in to the app being previewed), attached over a loopback-only CDP socket so Relay can capture what the owner
// sees, WebGL and cross-origin iframes included. It lives in `relay-server`, so it survives the project engine's
// hibernation, and it is only ever offered where a desktop could show it.
import type { RpcOutput } from '@relay-v3/contract';
import { CdpClient, devToolsUrl, findChromiumBinary, isExecutableFile, signalProcessGroup } from '@relay-v3/storage/cdp';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readlink, rm } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { headless, pidAlive } from '../cli/runtime';
import { withoutHostSecrets } from '../providers/launch';
import { BrowserSession, type Capture } from './browser-session';
import { PreviewError } from './errors';
import { Lanes } from './local-process';

type BrowserStatus = NonNullable<RpcOutput<'preview.status'>['browser']>;
type BrowserAvailability = { readonly available: true; readonly binary: string } | { readonly available: false; readonly reason: string };

const STARTUP_TIMEOUT_MS = 30_000;
const GRACEFUL_CLOSE_MS = 3_000;
const KILL_WAIT_MS = 2_000;
const ORPHAN_TERM_WAIT_MS = 2_000;
const ORPHAN_POLL_MS = 50;
const MACOS_EMPTY_GRACE_MS = 250;
/** How long a look at the machine (a few `stat`s of the PATH) is reused: status is read on every preview refresh. */
const AVAILABILITY_TTL_MS = 30_000;
/** Chromium's single-instance marks inside a profile; the profile is Relay's own, so stale ones are safe to remove. */
const SINGLETON_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'] as const;

/** The machine facts the Preview Browser reads and the processes it starts, all injectable so each OS is provable anywhere. */
interface BrowserDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  hostname(): string;
  exists(path: string): boolean;
  isExecutable(path: string): boolean;
  pidAlive(pid: number): boolean;
  /** Signals the process group of `pid` (the browser is started as a group leader). */
  signal(pid: number, signal: NodeJS.Signals): boolean;
  spawn: typeof spawn;
  connect(url: string, signal: AbortSignal): Promise<CdpClient>;
}

interface PreviewBrowserOptions {
  /** A project's browser profile folder: kept across every close, so logins survive. */
  readonly profileDirOf: (projectId: string) => string;
  /** Told whenever a project's browser state changes, so open tabs re-read the preview status. */
  readonly onChange: (projectId: string) => void;
  readonly deps?: Partial<BrowserDeps>;
}

/** One project's launched browser. */
interface Running {
  readonly child: ChildProcess;
  readonly client: CdpClient;
  readonly session: BrowserSession;
  /** The macOS wait after the last tab closed, before the browser is closed too. */
  grace: NodeJS.Timeout | undefined;
}

const realDeps = (): BrowserDeps => ({
  env: process.env, platform: process.platform, home: homedir(), hostname, exists: existsSync, isExecutable: isExecutableFile, pidAlive,
  signal: (pid, signal) => signalProcessGroup(pid, signal), spawn, connect: (url, signal) => CdpClient.connect(url, signal),
});

/** Why no window can open here: CI and SSH have no desktop, and Linux needs an X or Wayland display (a container never has one). */
function noDisplayReason({ env, exists }: Pick<BrowserDeps, 'env' | 'exists'>): string {
  if (env['CI']) return 'Preview Browser is unavailable in CI (no desktop display)';
  if (env['SSH_CONNECTION'] || env['SSH_TTY']) return 'Preview Browser is unavailable over SSH (no desktop display)';
  return exists('/.dockerenv') ? 'Preview Browser is unavailable inside a container (no desktop display)' : 'No desktop display ($DISPLAY and $WAYLAND_DISPLAY are unset)';
}

/** Whether this host can show a Preview Browser, and the Chromium that would run it (never `chrome-headless-shell`: it has no window). */
export function browserAvailability(deps: Pick<BrowserDeps, 'env' | 'platform' | 'home' | 'exists' | 'isExecutable'>): BrowserAvailability {
  const { env, platform, home, isExecutable } = deps;
  if (platform !== 'darwin' && platform !== 'linux') return { available: false, reason: 'Preview Browser is supported on macOS and Linux desktops' };
  if (headless(platform, env)) return { available: false, reason: noDisplayReason(deps) };
  const found = findChromiumBinary({ env, platform, home, isExecutable, allowHeadlessShell: false, feature: 'Preview Browser' });
  return found.path === null ? { available: false, reason: found.reason } : { available: true, binary: found.path };
}

/** The server's environment for the browser: the desktop variables it needs, never Relay's own settings or any sidecar token. */
const browserEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(withoutHostSecrets(env)).filter(([key]) => !/^(RELAY|UPDATER)_/i.test(key)));

/** A lock's `<host>-<pid>` target as its parts; null when it is not that. */
function lockHolder(target: string): { host: string; pid: number } | null {
  const at = target.lastIndexOf('-');
  const pid = Number(target.slice(at + 1));
  return at > 0 && Number.isInteger(pid) && pid > 0 ? { host: target.slice(0, at), pid } : null;
}

/** Where `SingletonLock` points; null when there is none, an empty text when it is there but not a link. */
async function lockTarget(profileDir: string): Promise<string | null> {
  try {
    return await readlink(join(profileDir, 'SingletonLock'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
  }
}

const removeSingletons = (profileDir: string): Promise<unknown> => Promise.all(SINGLETON_FILES.map((name) => rm(join(profileDir, name), { force: true })));

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `child` has exited by the time it is asked or within `ms`. */
function exitedWithin(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (exited: boolean) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    timer.unref();
    child.once('exit', onExit);
  });
}

function webOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  } catch {
    // reported below with the rest
  }
  throw new PreviewError('invalid', 'The preview has no web address to open');
}

const shuttingDown = (): PreviewError => new PreviewError('invalid', 'Relay is shutting down');

export class PreviewBrowserManager {
  readonly #options: PreviewBrowserOptions;
  readonly #deps: BrowserDeps;
  /** One project's launch, close or focus at a time. */
  readonly #lanes = new Lanes();
  readonly #running = new Map<string, Running>();
  /** Projects whose browser is starting, each with the way to stop that start. */
  readonly #launching = new Map<string, AbortController>();
  #host: { at: number; availability: BrowserAvailability } | null = null;
  /** Set once the server is shutting down: a launch still queued then must never start a browser nothing would close. */
  #closed = false;

  constructor(options: PreviewBrowserOptions) {
    this.#options = options;
    this.#deps = { ...realDeps(), ...options.deps };
  }

  /** Whether the project's browser can be opened here (and why not), is closed, starting or open. */
  status(projectId: string): BrowserStatus {
    const host = this.#availability();
    if (!host.available) return { state: 'unavailable', reason: host.reason };
    if (this.#launching.has(projectId)) return { state: 'launching', reason: null };
    return { state: this.#running.has(projectId) ? 'open' : 'closed', reason: null };
  }

  /**
   * Opens the project's browser on `url`, or (when it is already open) brings its preview tab forward, opening one when
   * there is none: never a second browser, and never a reload that would lose the page's state.
   */
  async open(projectId: string, url: string): Promise<void> {
    const host = this.#availability();
    if (!host.available) throw new PreviewError('invalid', host.reason);
    webOrigin(url);
    if (this.#closed) throw shuttingDown();
    await this.#lanes.run(projectId, () => {
      if (this.#closed) throw shuttingDown();
      const running = this.#running.get(projectId);
      return running === undefined ? this.#launch(projectId, url, host.binary) : running.session.show(url);
    });
  }

  /** Closes the project's browser, keeping its profile; nothing to do when it is closed. A start under way is stopped. */
  close(projectId: string): Promise<void> {
    this.#launching.get(projectId)?.abort();
    return this.#lanes.run(projectId, () => this.#shutdown(projectId));
  }

  /** Closes every browser, for the server's shutdown; a launch still queued is drained (it fails) and no later `open` starts one. */
  async closeAll(): Promise<void> {
    this.#closed = true;
    const projects = new Set([...this.#running.keys(), ...this.#launching.keys(), ...this.#lanes.busy()]);
    for (const result of await Promise.allSettled([...projects].map((projectId) => this.close(projectId)))) {
      if (result.status === 'rejected') console.error('relay-server: a Preview Browser could not be closed:', result.reason);
    }
  }

  /** The screenshot and failures of the tab that sent `nonce`; null when the project's browser is not open. */
  captureForAnnotation(projectId: string, nonce: string): Promise<Capture | null> {
    return this.#running.get(projectId)?.session.captureForAnnotation(nonce) ?? Promise.resolve(null);
  }

  #availability(): BrowserAvailability {
    const now = Date.now();
    if (this.#host === null || now - this.#host.at >= AVAILABILITY_TTL_MS) this.#host = { at: now, availability: browserAvailability(this.#deps) };
    return this.#host.availability;
  }

  #changed(projectId: string): void {
    this.#options.onChange(projectId);
  }

  async #launch(projectId: string, url: string, binary: string): Promise<void> {
    const abort = new AbortController();
    this.#launching.set(projectId, abort);
    this.#changed(projectId);
    try {
      const running = await this.#attach(projectId, binary, url, abort.signal);
      this.#running.set(projectId, running);
      this.#watch(projectId, running);
    } finally {
      this.#launching.delete(projectId);
      this.#changed(projectId);
    }
  }

  /** Starts Chrome (recovering a browser a crashed Relay left on the profile), connects, and follows its tabs. */
  async #attach(projectId: string, binary: string, url: string, signal: AbortSignal): Promise<Running> {
    const profileDir = this.#options.profileDirOf(projectId);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const orphan = await this.#clearStaleLocks(profileDir);
    let launched = await this.#start(binary, profileDir, url, signal);
    // exit 0 with no address is Chromium handing the URL to a browser already on this profile: with a live holder on
    // this host that is a leftover of an earlier Relay, which is ended once and the start tried again
    if (!launched.ready.ok && launched.ready.exitCode === 0 && orphan !== null && orphan > 1) {
      await this.#evict(orphan, profileDir, signal);
      launched = await this.#start(binary, profileDir, url, signal);
    }
    const { child, ready } = launched;
    if (!ready.ok) {
      this.#kill(child);
      throw new PreviewError('failed', ready.reason);
    }
    let client: CdpClient | null = null;
    try {
      client = await this.#deps.connect(ready.wsUrl, signal);
      const session = new BrowserSession(client, { onNoPages: () => this.#noPages(projectId) });
      session.setAllowedOrigin(webOrigin(url));
      await session.start();
      return { child, client, session, grace: undefined };
    } catch (error) {
      client?.close();
      this.#kill(child);
      throw error;
    }
  }

  async #start(binary: string, profileDir: string, url: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const args = ['--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble', url];
    // the executable itself, never `open -a` (which would hand the URL to the owner's own Chrome)
    const child = this.#deps.spawn(binary, args, { detached: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'], env: browserEnv(this.#deps.env) });
    child.on('error', (error) => console.error('relay-server: the Preview Browser process failed:', error));
    try {
      return { child, ready: await devToolsUrl(child, signal, STARTUP_TIMEOUT_MS) };
    } catch (error) {
      this.#kill(child);
      throw error;
    }
  }

  /** Removes the profile's single-instance marks unless a live browser on this host holds them; that holder's pid is returned. */
  async #clearStaleLocks(profileDir: string): Promise<number | null> {
    const target = await lockTarget(profileDir);
    if (target === null) return null;
    const holder = lockHolder(target);
    // a live holder is left alone: its pid may be recycled, which only Chromium's own handshake can tell
    if (holder !== null && holder.host === this.#deps.hostname() && this.#deps.pidAlive(holder.pid)) return holder.pid;
    await removeSingletons(profileDir);
    return null;
  }

  /** Ends the leftover browser `pid` (politely, then by force) and clears the marks it held. */
  async #evict(pid: number, profileDir: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.#deps.signal(pid, 'SIGTERM');
    if (!(await this.#died(pid, ORPHAN_TERM_WAIT_MS))) {
      this.#deps.signal(pid, 'SIGKILL');
      await this.#died(pid, KILL_WAIT_MS);
    }
    await removeSingletons(profileDir);
  }

  async #died(pid: number, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (this.#deps.pidAlive(pid)) {
      if (Date.now() >= until) return false;
      await delay(ORPHAN_POLL_MS);
    }
    return true;
  }

  #kill(child: ChildProcess): void {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) this.#deps.signal(child.pid, 'SIGKILL');
  }

  /** The owner closing the window (the browser exiting or its socket closing) is the end of the project's browser. */
  #watch(projectId: string, running: Running): void {
    const gone = () => this.#gone(projectId, running);
    running.child.once('exit', gone);
    running.client.onClose(gone);
  }

  /** Forgets `running`, once, however it ended. */
  #gone(projectId: string, running: Running): void {
    if (this.#running.get(projectId) !== running) return;
    this.#running.delete(projectId);
    clearTimeout(running.grace);
    running.session.dispose();
    running.client.close();
    this.#changed(projectId);
  }

  /** macOS keeps an app running after its last window closes: the browser is closed too once no tab came back. */
  #noPages(projectId: string): void {
    const running = this.#running.get(projectId);
    if (running === undefined || this.#deps.platform !== 'darwin') return;
    clearTimeout(running.grace);
    running.grace = setTimeout(() => {
      if (running.session.pageCount === 0) this.close(projectId).catch((error: unknown) => console.error('relay-server: the Preview Browser could not be closed:', error));
    }, MACOS_EMPTY_GRACE_MS);
    running.grace.unref();
  }

  /** `Browser.close`, then (when the browser stays) its process group is killed; the profile is never touched. */
  async #shutdown(projectId: string): Promise<void> {
    const running = this.#running.get(projectId);
    if (running === undefined) return;
    // not awaited: the browser may drop the connection before it replies, so its exit is what is waited for
    running.client.send('Browser.close', {}, undefined, GRACEFUL_CLOSE_MS).catch(() => undefined);
    const exited = await exitedWithin(running.child, GRACEFUL_CLOSE_MS);
    running.client.close();
    if (!exited) {
      this.#kill(running.child);
      await exitedWithin(running.child, KILL_WAIT_MS);
    }
    this.#gone(projectId, running);
  }
}
