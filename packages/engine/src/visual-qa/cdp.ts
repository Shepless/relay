// Headless Chromium over the Chrome DevTools Protocol, spoken through Node 22's built-in WebSocket: Chromium is an
// external binary (like ffmpeg), found on the host and started per run in its own process group with a throwaway
// profile, both always removed on close, error, timeout or abort. No npm dependency.
import { CdpClient, cdpField as field, devToolsUrl, findChromiumBinary, signalProcessGroup, type CdpParams, type ChromiumLookup } from '@relay-v3/storage/cdp';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserDriver, BrowserOpenOptions, BrowserPage, NetworkErrorEntry, PageErrorEntry, PageSource, Viewport } from './types';

/** Errors kept per page and characters per error, so a noisy page stays bounded. */
const MAX_ERRORS = 50;
const MAX_ERROR_CHARS = 500;
/** Requests tracked at once while they await their response. */
const MAX_REQUESTS = 500;
/** Retina captures, so 1px hairlines and touch-density details stay legible. */
const DEVICE_SCALE_FACTOR = 2;
/** Chromium refuses screenshots taller than this in physical pixels. */
const MAX_CAPTURE_HEIGHT = 16_384;

/** One tab of a launched Chromium; `close()` tears the browser and its profile down. */
export class CdpPage implements BrowserPage {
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
    await this.#send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: DEVICE_SCALE_FACTOR, mobile });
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
      // clip is in CSS pixels while Chromium's limit is in physical pixels (deviceScaleFactor * cssHeight)
      const height = Math.min(Number(field(size, 'height')), Math.floor(MAX_CAPTURE_HEIGHT / DEVICE_SCALE_FACTOR));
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
  '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-sync',
  '--disable-component-update', '--disable-default-apps', '--mute-audio', '--hide-scrollbars', '--force-color-profile=srgb',
  // network fence: every request (and WebRTC UDP) dead-ends at a closed local port, so neither static HTML nor a preview
  // can reach the LAN or the internet
  '--proxy-server=http://127.0.0.1:9', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/**
 * For containers and Linux hosts only, which cannot be relied on to have the user namespaces Chromium's sandbox needs, a
 * GPU or a large /dev/shm, so WebGL is drawn in software (SwiftShader). A native Mac keeps its sandbox and its GPU, so
 * 3D drawing is reported as the machine does it.
 */
const LINUX_FLAGS = ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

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
export function chromiumFlags(profile: string, { allowHost }: BrowserOpenOptions = {}, platform: NodeJS.Platform = process.platform): string[] {
  let bypass = '<-loopback>';
  if (allowHost !== undefined) {
    const port = LOOPBACK_HOST_PORT.exec(allowHost)?.[1];
    if (!LOOPBACK_HOST_PORT.test(allowHost) || (port !== undefined && (Number(port) < 1 || Number(port) > 65_535))) {
      throw new Error(`Refusing to bypass the network fence for "${allowHost}": not a loopback host[:port]`);
    }
    bypass += `;${allowHost}`;
  }
  return [...BASE_FLAGS, ...(platform === 'darwin' ? [] : LINUX_FLAGS), `--proxy-bypass-list=${bypass}`, `--user-data-dir=${profile}`];
}

/** How long Chromium gets to exit once killed. */
const EXIT_WAIT_MS = 3_000;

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
    const ready = await devToolsUrl(child, signal);
    if (!ready.ok) throw new Error(ready.reason);
    client = await CdpClient.connect(ready.wsUrl, signal);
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
export function cdpBrowserDriver(lookup: () => ChromiumLookup = () => findChromiumBinary()): BrowserDriver {
  return {
    open(signal, options = {}) {
      const { path, reason } = lookup();
      return path === null ? Promise.resolve({ unavailable: reason }) : launchChromium(path, signal, options);
    },
  };
}
