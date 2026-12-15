// Headless Chromium over the Chrome DevTools Protocol, spoken through Node 22's built-in WebSocket: Chromium is an
// external binary (like ffmpeg), found on the host and started per run in its own process group with a throwaway
// profile, both always removed on close, error, timeout or abort. No npm dependency.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { isExecutableFile, signalProcessGroup } from '../acp/spawn';
import type { BrowserDriver, BrowserOpenOptions, BrowserPage, NetworkErrorEntry, PageErrorEntry, PageSource, Viewport } from './types';

/** Program names a Chromium is installed under, in preference order. */
const CHROMIUM_NAMES = ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome', 'chrome-headless-shell'];

export interface ChromiumLookup {
  readonly path: string | null;
  /** Where the binary came from, or why there is none. */
  readonly reason: string;
}

/** macOS application bundles that ship a Chromium, as `<name>.app/Contents/MacOS/<name>`, in preference order. */
const MACOS_APP_NAMES = ['Google Chrome', 'Google Chrome Canary', 'Chromium', 'Brave Browser', 'Microsoft Edge', 'Arc'];

/** Every macOS bundle executable to try: the system-wide /Applications first, then the user's own ~/Applications. */
function macosAppBinaries(home: string): string[] {
  return ['/Applications', join(home, 'Applications')].flatMap((folder) =>
    MACOS_APP_NAMES.map((name) => join(folder, `${name}.app`, 'Contents', 'MacOS', name)));
}

/** An explicitly configured binary: blank turns Visual QA off; otherwise it must be an executable file. */
function configuredBinary(value: string, name: string, isExecutable: (path: string) => boolean): ChromiumLookup {
  if (value === '') return { path: null, reason: `Visual QA is turned off: ${name} is blank` };
  return isExecutable(value)
    ? { path: value, reason: `from ${name}` }
    : { path: null, reason: `${name} (${value}) is not an executable file` };
}

/** The first known Chromium program name found in a PATH folder (or /usr/bin), or undefined. */
function pathBinary(pathVar: string, isExecutable: (path: string) => boolean): string | undefined {
  const folders = [...new Set([...pathVar.split(delimiter), '/usr/bin'])].filter((folder) => folder !== '');
  for (const name of CHROMIUM_NAMES) {
    for (const folder of folders) {
      const candidate = join(folder, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * The Chromium to run: `RELAY_CHROMIUM_PATH` (blank disables), else `CHROME_PATH`, else a known name on PATH or in /usr/bin,
 * else (macOS only) a standard browser `.app` bundle. `platform`, `home` and `isExecutable` are injectable so every host OS
 * can be tested on any machine.
 */
export function findChromiumBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  isExecutable: (path: string) => boolean = isExecutableFile,
): ChromiumLookup {
  const pinned = env.RELAY_CHROMIUM_PATH;
  if (pinned !== undefined) return configuredBinary(pinned.trim(), 'RELAY_CHROMIUM_PATH', isExecutable);
  const chrome = env.CHROME_PATH?.trim();
  if (chrome) return configuredBinary(chrome, 'CHROME_PATH', isExecutable);
  const onPath = pathBinary(env.PATH ?? '', isExecutable);
  if (onPath) return { path: onPath, reason: 'found on PATH' };
  if (platform === 'darwin') {
    const app = macosAppBinaries(home).find(isExecutable);
    if (app) return { path: app, reason: 'found in Applications' };
  }
  return { path: null, reason: 'No Chrome or Chromium is installed: install one or set RELAY_CHROMIUM_PATH' };
}

/** Reads `keys` down through nested CDP objects; undefined when any step is missing. */
function field(value: unknown, ...keys: string[]): unknown {
  let node = value;
  for (const key of keys) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

type CdpParams = Record<string, unknown>;
type CdpListener = (params: CdpParams, sessionId: string | undefined) => void;
interface Pending { readonly method: string; resolve(result: CdpParams): void; reject(error: Error): void }

/** A minimal CDP client: numbered commands, flattened-session events, and every waiter failed once the socket closes. */
export class CdpClient {
  readonly #socket: WebSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Map<string, Set<CdpListener>>();
  readonly #closeHooks = new Set<(error: Error) => void>();
  #nextId = 1;
  #closed: Error | null = null;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener('message', (event) => this.#receive(event.data));
    socket.addEventListener('close', () => this.#fail(new Error('The browser connection closed')));
    socket.addEventListener('error', () => this.#fail(new Error('The browser connection failed')));
  }

  /** Opens `url`; aborting `signal` closes the client and fails everything in flight. */
  static async connect(url: string, signal: AbortSignal, open = (to: string) => new WebSocket(to)): Promise<CdpClient> {
    signal.throwIfAborted();
    const socket = open(url);
    const client = new CdpClient(socket);
    const onAbort = () => client.close();
    signal.addEventListener('abort', onAbort, { once: true });
    socket.addEventListener('close', () => signal.removeEventListener('abort', onAbort));
    await new Promise<void>((resolve, reject) => {
      client.#closeHooks.add(reject);
      socket.addEventListener('open', () => {
        client.#closeHooks.delete(reject);
        resolve();
      }, { once: true });
    });
    return client;
  }

  send(method: string, params: CdpParams = {}, sessionId?: string): Promise<CdpParams> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      this.#socket.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }));
    });
  }

  /** Calls `listener` for each `method` event; returns the unsubscribe. */
  on(method: string, listener: CdpListener): () => void {
    const set = this.#listeners.get(method) ?? new Set();
    set.add(listener);
    this.#listeners.set(method, set);
    return () => set.delete(listener);
  }

  /** The next `method` event on `sessionId`; rejects if the client closes first. */
  waitFor(method: string, sessionId: string | undefined): Promise<CdpParams> {
    if (this.#closed) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => {
      const done = () => { off(); this.#closeHooks.delete(reject); };
      const off = this.on(method, (params, from) => {
        if (from !== sessionId) return;
        done();
        resolve(params);
      });
      this.#closeHooks.add(reject);
    });
  }

  close(): void {
    this.#fail(new Error('The browser connection was closed'));
    this.#socket.close();
  }

  #receive(data: unknown): void {
    let message: unknown;
    try {
      message = JSON.parse(String(data));
    } catch {
      return; // CDP only sends JSON; anything else is not ours to act on
    }
    const id = field(message, 'id');
    if (typeof id === 'number') return this.#settle(id, message);
    const method = field(message, 'method');
    if (typeof method !== 'string') return;
    const sessionId = field(message, 'sessionId');
    const params = (field(message, 'params') ?? {}) as CdpParams;
    for (const listener of [...(this.#listeners.get(method) ?? [])]) listener(params, typeof sessionId === 'string' ? sessionId : undefined);
  }

  #settle(id: number, message: unknown): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    const error = field(message, 'error', 'message');
    if (typeof error === 'string') pending.reject(new Error(`${pending.method}: ${error}`));
    else pending.resolve((field(message, 'result') ?? {}) as CdpParams);
  }

  #fail(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const hook of this.#closeHooks) hook(error);
    this.#closeHooks.clear();
    this.#listeners.clear();
  }
}

/** Errors kept per page and characters per error, so a noisy page stays bounded. */
const MAX_ERRORS = 50;
const MAX_ERROR_CHARS = 500;
/** Requests tracked at once while they await their response. */
const MAX_REQUESTS = 500;
/** Chromium refuses screenshots taller than this. */
const MAX_CAPTURE_HEIGHT = 16_384;

/** One tab of a launched Chromium; `close()` tears the browser and its profile down. */
class CdpPage implements BrowserPage {
  readonly #client: CdpClient;
  readonly #sessionId: string;
  readonly #errors: PageErrorEntry[] = [];
  readonly #networkErrors: NetworkErrorEntry[] = [];
  /** Method and URL of each request in flight, which a response event does not repeat. */
  readonly #requests = new Map<string, { method: string; url: string }>();
  readonly #teardown: () => Promise<void>;
  #closing: Promise<void> | null = null;

  constructor(client: CdpClient, sessionId: string, teardown: () => Promise<void>) {
    this.#client = client;
    this.#sessionId = sessionId;
    this.#teardown = teardown;
    this.#watchNetwork(sessionId);
    client.on('Runtime.exceptionThrown', (params, from) => {
      if (from !== sessionId) return;
      const details = field(params, 'exceptionDetails');
      this.#record('page_error', field(details, 'exception', 'description') ?? field(details, 'text'));
    });
    client.on('Runtime.consoleAPICalled', (params, from) => {
      if (from !== sessionId || field(params, 'type') !== 'error') return;
      const args = field(params, 'args');
      const text = Array.isArray(args) ? args.map((arg) => String(field(arg, 'value') ?? field(arg, 'description') ?? '')).join(' ') : '';
      this.#record('console_error', text);
    });
  }

  #watchNetwork(sessionId: string): void {
    this.#client.on('Network.requestWillBeSent', (params, from) => {
      const id = field(params, 'requestId');
      const method = field(params, 'request', 'method');
      const url = field(params, 'request', 'url');
      // bounded: a page that never finishes its requests cannot grow the map past the error cap's worth
      if (from === sessionId && typeof id === 'string' && this.#requests.size < MAX_REQUESTS) {
        this.#requests.set(id, { method: String(method), url: String(url).slice(0, MAX_ERROR_CHARS) });
      }
    });
    this.#client.on('Network.responseReceived', (params, from) => {
      const id = field(params, 'requestId');
      if (from !== sessionId || typeof id !== 'string') return;
      const status = Number(field(params, 'response', 'status'));
      const request = this.#requests.get(id);
      this.#requests.delete(id);
      if (status >= 400 && this.#networkErrors.length < MAX_ERRORS) {
        this.#networkErrors.push({ status, method: request?.method ?? 'GET', url: request?.url ?? String(field(params, 'response', 'url')).slice(0, MAX_ERROR_CHARS) });
      }
    });
  }

  async enable(): Promise<void> {
    // settled screenshots: pages that honour reduced motion skip their entrance animations
    await Promise.all([
      this.#send('Page.enable'), this.#send('Runtime.enable'), this.#send('Network.enable'),
      this.#send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }),
    ]);
  }

  async setViewport({ width, height, mobile }: Viewport): Promise<void> {
    await this.#send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  }

  async load(source: PageSource): Promise<void> {
    if (source.kind === 'html') {
      const frameId = field(await this.#send('Page.getFrameTree'), 'frameTree', 'frame', 'id');
      await this.#send('Page.setDocumentContent', { frameId, html: source.html });
      return;
    }
    // Promise.all handles both: a failed navigate never leaves the load waiter's later rejection unhandled
    await Promise.all([
      this.#client.waitFor('Page.loadEventFired', this.#sessionId),
      this.#send('Page.navigate', { url: source.url }).then((result) => {
        const errorText = field(result, 'errorText');
        if (typeof errorText === 'string' && errorText !== '') throw new Error(`Could not open ${source.url}: ${errorText}`);
      }),
    ]);
  }

  async evaluate(expression: string): Promise<unknown> {
    const result = await this.#send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    const details = field(result, 'exceptionDetails');
    if (details !== undefined) {
      throw new Error(String(field(details, 'exception', 'description') ?? field(details, 'text') ?? 'evaluation failed'));
    }
    return field(result, 'result', 'value');
  }

  async screenshot(fullPage: boolean): Promise<Buffer> {
    const params: CdpParams = { format: 'png' };
    if (fullPage) {
      const size = field(await this.#send('Page.getLayoutMetrics'), 'cssContentSize');
      const width = Number(field(size, 'width'));
      const height = Math.min(Number(field(size, 'height')), MAX_CAPTURE_HEIGHT);
      Object.assign(params, { captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
    }
    const data = field(await this.#send('Page.captureScreenshot', params), 'data');
    if (typeof data !== 'string') throw new Error('Chromium returned no screenshot');
    return Buffer.from(data, 'base64');
  }

  drainErrors(): readonly PageErrorEntry[] {
    return this.#errors.splice(0);
  }

  drainNetworkErrors(): readonly NetworkErrorEntry[] {
    this.#requests.clear();
    return this.#networkErrors.splice(0);
  }

  close(): Promise<void> {
    this.#closing ??= this.#teardown();
    return this.#closing;
  }

  #send(method: string, params?: CdpParams): Promise<CdpParams> {
    return this.#client.send(method, params, this.#sessionId);
  }

  #record(kind: PageErrorEntry['kind'], detail: unknown): void {
    if (this.#errors.length < MAX_ERRORS) this.#errors.push({ kind, detail: String(detail ?? '').slice(0, MAX_ERROR_CHARS) });
  }
}

const BASE_FLAGS = [
  '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
  '--disable-dev-shm-usage', '--disable-extensions', '--disable-background-networking', '--disable-sync',
  '--disable-component-update', '--disable-default-apps', '--mute-audio', '--hide-scrollbars', '--force-color-profile=srgb',
  // unprivileged containers lack the user namespaces Chromium's sandbox needs; pages are limited to project HTML and loopback
  '--no-sandbox',
  // network fence: every request (and WebRTC UDP) dead-ends at a closed local port, so neither static HTML nor a preview
  // can reach the LAN or the internet
  '--proxy-server=http://127.0.0.1:9', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/** A loopback host (`localhost`, an IPv4 `127.x.x.x`, or `[::1]`) with an optional port. */
const LOOPBACK_HOST_PORT = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::(\d{1,5}))?$/i;

/** The `host:port` a loopback `url` is served from, with the scheme's default port made explicit so the bypass is exact. */
export function allowHostOf(url: URL): string {
  return `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

/**
 * The Chromium flags for one run. `<-loopback>` removes Chromium's implicit proxy bypass for loopback, so a static HTML
 * page cannot reach services on the host (SSRF); a preview run bypasses only its own exact validated `allowHost`.
 */
export function chromiumFlags(profile: string, { allowHost }: BrowserOpenOptions = {}): string[] {
  let bypass = '<-loopback>';
  if (allowHost !== undefined) {
    const port = LOOPBACK_HOST_PORT.exec(allowHost)?.[1];
    if (!LOOPBACK_HOST_PORT.test(allowHost) || (port !== undefined && (Number(port) < 1 || Number(port) > 65_535))) {
      throw new Error(`Refusing to bypass the network fence for "${allowHost}": not a loopback host[:port]`);
    }
    bypass += `;${allowHost}`;
  }
  return [...BASE_FLAGS, `--proxy-bypass-list=${bypass}`, `--user-data-dir=${profile}`];
}

/** How long Chromium gets to print its DevTools address, and to exit once killed. */
const STARTUP_MS = 45_000;
const EXIT_WAIT_MS = 3_000;
/** stderr kept for the startup error message. */
const STDERR_TAIL = 4_096;

/** The DevTools WebSocket address Chromium prints on stderr once it is listening. */
function devToolsUrl(child: ChildProcess, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let tail = '';
    const timer = setTimeout(() => {
      const stderr = tail.trim().slice(-500);
      finish(new Error(stderr ? `Chromium did not start in time: ${stderr}` : 'Chromium did not start in time'));
    }, STARTUP_MS);
    const onAbort = () => finish(signal.reason instanceof Error ? signal.reason : new Error('Visual QA was aborted'));
    const onData = (chunk: Buffer) => {
      tail = (tail + chunk.toString('utf8')).slice(-STDERR_TAIL);
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(tail);
      if (match?.[1]) finish(match[1]);
    };
    const onExit = () => finish(new Error(`Chromium exited before it was ready: ${tail.trim().slice(-500)}`));
    function finish(outcome: string | Error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      child.stderr?.off('data', onData).resume(); // keep draining so a chatty Chromium never blocks on a full pipe
      child.off('exit', onExit).off('error', onExit);
      if (typeof outcome === 'string') resolve(outcome);
      else reject(outcome);
    }
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', onData);
    child.once('exit', onExit).once('error', onExit);
  });
}

/** Kills Chromium's whole process group, waits (bounded) for it to exit, then deletes its profile. */
async function stopChromium(child: ChildProcess, profile: string, client: CdpClient | null): Promise<void> {
  client?.close();
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    signalProcessGroup(child.pid, 'SIGKILL', true);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_WAIT_MS).unref())]);
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}

async function launchChromium(binary: string, signal: AbortSignal, options: BrowserOpenOptions): Promise<BrowserPage> {
  const profile = await mkdtemp(join(tmpdir(), 'relay-visual-qa-'));
  let flags: string[];
  try {
    flags = chromiumFlags(profile, options);
  } catch (error) {
    await rm(profile, { recursive: true, force: true });
    throw error;
  }
  const child = spawn(binary, [...flags, 'about:blank'], {
    detached: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.once('error', () => undefined); // a failed spawn is reported through devToolsUrl
  let client: CdpClient | null = null;
  const teardown = () => stopChromium(child, profile, client);
  try {
    client = await CdpClient.connect(await devToolsUrl(child, signal), signal);
    const targetId = field(await client.send('Target.createTarget', { url: 'about:blank' }), 'targetId');
    const sessionId = field(await client.send('Target.attachToTarget', { targetId, flatten: true }), 'sessionId');
    if (typeof sessionId !== 'string') throw new Error('Chromium gave no page session');
    const page = new CdpPage(client, sessionId, teardown);
    await page.enable();
    return page;
  } catch (error) {
    await teardown();
    throw error;
  }
}

/** The production driver: a fresh headless Chromium per run, or why none can start. */
export function cdpBrowserDriver(lookup: () => ChromiumLookup = findChromiumBinary): BrowserDriver {
  return {
    open(signal, options = {}) {
      const { path, reason } = lookup();
      return path === null ? Promise.resolve({ unavailable: reason }) : launchChromium(path, signal, options);
    },
  };
}
