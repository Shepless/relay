// What Relay does inside a running Preview Browser, over CDP: it follows every tab (and the cross-origin iframes in them),
// keeps each tab's console and network failures, learns which tab sent an annotation from a binding call, and takes that
// one tab's screenshot.
//
// Hard rule for everything here: the owner may have DevTools Device Mode open on these tabs. A capture with `clip` or
// `captureBeyondViewport`, or any `Emulation.*` command, knocks the page out of emulation for good, and a
// `requestAnimationFrame` wait hangs a page paused at a breakpoint. So the only capture is a plain
// `Page.captureScreenshot`, and nothing here evaluates script in a page.
import type { RpcInput } from '@relay-v3/contract';
import { cdpField, type CdpClient, type CdpParams } from '@relay-v3/storage/cdp';

/** The function the Dev Bridge pill calls with a nonce at Send; its presence in a page tells the pill a Preview Browser is attached. */
const BINDING_NAME = '__relayCdpAnnotate';
const NONCE_PATTERN = /^[a-f0-9]{16,64}$/;
const MAX_PENDING_NONCES = 32;
const NONCE_TTL_MS = 15_000;
const NONCE_WAIT_MS = 500;
const CDP_CMD_TIMEOUT_MS = 5_000;
const CAPTURE_TIMEOUT_MS = 5_000;
/** The most the engine keeps of a client screenshot (`MAX_CLIENT_SHOT_BYTES`). */
const MAX_CAPTURE_BYTES = 2_500_000;
const MAX_CDP_ERRORS = 20;
const MAX_ERROR_CHARS = 500;
const MAX_INFLIGHT_REQUESTS = 200;
const MAX_IFRAME_DEPTH = 4;
const JPEG_QUALITY = 85;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true } as const;

/** What the sending tab showed when the owner pressed Send: its screenshot (null when none could be taken) and the failures CDP saw. */
export interface Capture {
  readonly screenshotDataUrl: string | null;
  readonly consoleErrors: string[];
  readonly networkErrors: string[];
}

interface Request {
  readonly method: string;
  readonly url: string;
}

/** One tab: its CDP session, where it is, and what went wrong in it (and in its iframes) since it last loaded. */
interface PageState {
  readonly sessionId: string;
  readonly targetId: string;
  url: string;
  readonly consoleErrors: string[];
  readonly networkErrors: string[];
  readonly inflight: Map<string, Request>;
}

interface Routed {
  readonly page: PageState;
  /** `[iframe] ` for a line from a child frame, so the owner can tell it from the page's own. */
  readonly prefix: string;
}

interface BrowserSessionOptions {
  /** Told when the last tab closes (page targets drop from one or more to none). */
  readonly onNoPages: () => void;
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** A real tab: a `page` target that is not a DevTools window, so an open DevTools never keeps the browser alive. */
const isTab = (info: unknown): boolean => cdpField(info, 'type') === 'page' && !String(cdpField(info, 'url') ?? '').startsWith('devtools://');

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '');

function consoleText(params: CdpParams): string {
  const args: unknown[] = Array.isArray(params['args']) ? params['args'] : [];
  return args.map((arg) => text(cdpField(arg, 'value') ?? cdpField(arg, 'description'))).filter((part) => part !== '').join(' ');
}

/** Appends `line` (cut to `MAX_ERROR_CHARS`) unless it is already there; the oldest line makes room at `MAX_CDP_ERRORS`. */
function record(ring: string[], line: string): void {
  const clipped = line.length > MAX_ERROR_CHARS ? `${line.slice(0, MAX_ERROR_CHARS)}…` : line;
  if (ring.includes(clipped)) return;
  ring.push(clipped);
  if (ring.length > MAX_CDP_ERRORS) ring.shift();
}

/** A PNG's pixel size from its `IHDR` chunk (big-endian uint32 at bytes 16 and 20); null when it is not a PNG with a size. */
function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_MAGIC) || png.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

const dataUrl = (type: 'png' | 'jpeg', bytes: Buffer): string => `data:image/${type};base64,${bytes.toString('base64')}`;

/** The bridge's own errors first, then the CDP ones it did not already have (compared trimmed), at most `cap`. */
function mergeAnnotationErrors(bridge: readonly string[], cdp: readonly string[], cap = MAX_CDP_ERRORS): string[] {
  const seen = new Set(bridge.map((line) => line.trim()));
  const merged = [...bridge];
  for (const line of cdp) {
    if (!seen.has(line.trim())) {
      seen.add(line.trim());
      merged.push(line);
    }
  }
  return merged.slice(0, cap);
}

/** A web annotation with the Preview Browser's errors merged in and its screenshot added, unless the page already sent one. */
export function annotationWithCapture(input: RpcInput<'preview.annotate'>, capture: Capture): RpcInput<'preview.annotate'> {
  if (input.kind !== 'web') return input;
  return {
    ...input,
    consoleErrors: mergeAnnotationErrors(input.consoleErrors ?? [], capture.consoleErrors),
    networkErrors: mergeAnnotationErrors(input.networkErrors ?? [], capture.networkErrors),
    ...(input.screenshotDataUrl === undefined && capture.screenshotDataUrl !== null ? { screenshotDataUrl: capture.screenshotDataUrl } : {}),
  };
}

export class BrowserSession {
  readonly #client: CdpClient;
  readonly #onNoPages: () => void;
  readonly #pages = new Map<string, PageState>();
  /** Each iframe session with the tab session it belongs to and how deep it is. */
  readonly #frames = new Map<string, { root: string; depth: number }>();
  readonly #tabs = new Set<string>();
  readonly #nonces = new Map<string, { sessionId: string; at: number }>();
  /** Captures whose POST came before the binding call: resolved by the call, or by `NONCE_WAIT_MS`. */
  readonly #waiting = new Map<string, (sessionId?: string) => void>();
  readonly #unsubscribe: Array<() => void> = [];
  #allowedOrigin: string | null = null;

  constructor(client: CdpClient, options: BrowserSessionOptions) {
    this.#client = client;
    this.#onNoPages = options.onNoPages;
  }

  /** How many real tabs are open. */
  get pageCount(): number {
    return this.#tabs.size;
  }

  /** Follows every existing and new tab. */
  async start(): Promise<void> {
    this.#listen();
    await this.#client.send('Target.setDiscoverTargets', { discover: true }, undefined, CDP_CMD_TIMEOUT_MS);
    await this.#client.send('Target.setAutoAttach', { ...AUTO_ATTACH, filter: [{ type: 'page' }] }, undefined, CDP_CMD_TIMEOUT_MS);
    const infos = cdpField(await this.#client.send('Target.getTargets', {}, undefined, CDP_CMD_TIMEOUT_MS), 'targetInfos');
    for (const info of Array.isArray(infos) ? infos : []) this.#noteTab(info);
  }

  /** Only a tab on `origin` may name itself the sender of an annotation. */
  setAllowedOrigin(origin: string): void {
    this.#allowedOrigin = origin;
  }

  /** Brings the preview's tab at `url`'s origin to the front without reloading it, or opens one when there is none. */
  async show(url: string): Promise<void> {
    this.#allowedOrigin = new URL(url).origin;
    const page = [...this.#pages.values()].find((candidate) => originOf(candidate.url) === this.#allowedOrigin);
    if (page) await this.#client.send('Target.activateTarget', { targetId: page.targetId }, undefined, CDP_CMD_TIMEOUT_MS);
    else await this.#client.send('Target.createTarget', { url }, undefined, CDP_CMD_TIMEOUT_MS);
  }

  /**
   * The screenshot of the tab that called the binding with `nonce`, and what went wrong in it. Any miss (an unknown or
   * expired nonce, a hidden or paused tab) gives nothing, so the owner's pins and notes still reach Lead.
   */
  async captureForAnnotation(nonce: string): Promise<Capture> {
    const nothing: Capture = { screenshotDataUrl: null, consoleErrors: [], networkErrors: [] };
    if (!NONCE_PATTERN.test(nonce)) return nothing;
    const sessionId = await this.#senderOf(nonce);
    const page = sessionId === undefined ? undefined : this.#pages.get(sessionId);
    const screenshotDataUrl = page === undefined ? null : await this.#screenshot(page.sessionId);
    if (page === undefined || screenshotDataUrl === null) return nothing;
    return { screenshotDataUrl, consoleErrors: [...page.consoleErrors], networkErrors: [...page.networkErrors] };
  }

  /** Stops listening and lets go of everything held for the browser. */
  dispose(): void {
    for (const off of this.#unsubscribe.splice(0)) off();
    for (const resolve of [...this.#waiting.values()]) resolve();
    for (const held of [this.#pages, this.#frames, this.#tabs, this.#nonces]) held.clear();
  }

  #on(method: string, handler: (params: CdpParams, sessionId: string | undefined) => void): void {
    this.#unsubscribe.push(this.#client.on(method, handler));
  }

  #listen(): void {
    this.#on('Target.targetCreated', (params) => this.#noteTab(params['targetInfo']));
    this.#on('Target.targetInfoChanged', (params) => this.#changed(params['targetInfo']));
    this.#on('Target.targetDestroyed', (params) => this.#destroyed(text(params['targetId'])));
    this.#on('Target.attachedToTarget', (params, parent) => this.#attached(parent, params));
    this.#on('Target.detachedFromTarget', (params) => this.#detached(text(params['sessionId'])));
    this.#on('Runtime.bindingCalled', (params, sessionId) => this.#bound(params, sessionId));
    this.#on('Runtime.executionContextsCleared', (_params, sessionId) => this.#cleared(sessionId));
    this.#listenDiagnostics();
  }

  #listenDiagnostics(): void {
    const routed = (handle: (page: PageState, prefix: string, params: CdpParams, sessionId: string) => void) => (params: CdpParams, sessionId: string | undefined) => {
      const route = this.#route(sessionId);
      if (route !== undefined && sessionId !== undefined) handle(route.page, route.prefix, params, sessionId);
    };
    this.#on('Runtime.consoleAPICalled', routed((page, prefix, params) => {
      if (params['type'] === 'error') record(page.consoleErrors, `${prefix}console: ${consoleText(params)}`);
    }));
    this.#on('Runtime.exceptionThrown', routed((page, prefix, params) => {
      const details = params['exceptionDetails'];
      record(page.consoleErrors, `${prefix}uncaught: ${text(cdpField(details, 'exception', 'description') ?? cdpField(details, 'text'))}`);
    }));
    this.#on('Network.requestWillBeSent', routed((page, _prefix, params, sessionId) => {
      if (page.inflight.size >= MAX_INFLIGHT_REQUESTS) return;
      page.inflight.set(`${sessionId}:${text(params['requestId'])}`, { method: text(cdpField(params, 'request', 'method')), url: text(cdpField(params, 'request', 'url')) });
    }));
    this.#on('Network.loadingFinished', routed((page, _prefix, params, sessionId) => void page.inflight.delete(`${sessionId}:${text(params['requestId'])}`)));
    this.#on('Network.responseReceived', routed((page, prefix, params, sessionId) => this.#responded(page, prefix, params, sessionId)));
    this.#on('Network.loadingFailed', routed((page, prefix, params, sessionId) => this.#failed(page, prefix, params, sessionId)));
    this.#on('Log.entryAdded', routed((page, prefix, params) => {
      const entry = params['entry'];
      // a network failure is already reported by `Network.*`; the log line would only repeat it
      if (cdpField(entry, 'level') === 'error' && cdpField(entry, 'source') !== 'network') record(page.consoleErrors, `${prefix}${text(cdpField(entry, 'source'))}: ${text(cdpField(entry, 'text'))}`);
    }));
  }

  #responded(page: PageState, prefix: string, params: CdpParams, sessionId: string): void {
    const key = `${sessionId}:${text(params['requestId'])}`;
    const request = page.inflight.get(key);
    page.inflight.delete(key);
    const status = Number(cdpField(params, 'response', 'status'));
    if (status >= 400) record(page.networkErrors, `${prefix}${request?.method ?? 'GET'} ${text(cdpField(params, 'response', 'url')) || request?.url || ''} -> ${status}`);
  }

  #failed(page: PageState, prefix: string, params: CdpParams, sessionId: string): void {
    const key = `${sessionId}:${text(params['requestId'])}`;
    const request = page.inflight.get(key);
    page.inflight.delete(key);
    // a request the page itself cancelled (a navigation away, an aborted fetch) is not a failure
    if (params['canceled'] === true) return;
    record(page.networkErrors, `${prefix}${request?.method ?? 'GET'} ${request?.url ?? 'request'} -> ${text(params['errorText']) || 'failed'}`);
  }

  #route(sessionId: string | undefined): Routed | undefined {
    if (sessionId === undefined) return undefined;
    const page = this.#pages.get(sessionId);
    if (page !== undefined) return { page, prefix: '' };
    const root = this.#frames.get(sessionId)?.root;
    const owner = root === undefined ? undefined : this.#pages.get(root);
    return owner === undefined ? undefined : { page: owner, prefix: '[iframe] ' };
  }

  /** A full reload of a tab starts its diagnostics afresh. */
  #cleared(sessionId: string | undefined): void {
    const page = sessionId === undefined ? undefined : this.#pages.get(sessionId);
    if (page === undefined) return;
    page.consoleErrors.length = 0;
    page.networkErrors.length = 0;
    page.inflight.clear();
  }

  #noteTab(info: unknown): void {
    const targetId = text(cdpField(info, 'targetId'));
    if (targetId !== '' && isTab(info)) this.#tabs.add(targetId);
  }

  #changed(info: unknown): void {
    const targetId = text(cdpField(info, 'targetId'));
    for (const page of this.#pages.values()) if (page.targetId === targetId) page.url = text(cdpField(info, 'url'));
    this.#noteTab(info);
  }

  #destroyed(targetId: string): void {
    if (this.#tabs.delete(targetId) && this.#tabs.size === 0) this.#onNoPages();
  }

  #attached(parent: string | undefined, params: CdpParams): void {
    const sessionId = text(params['sessionId']);
    const info = params['targetInfo'];
    if (sessionId === '') return;
    if (parent === undefined) {
      if (isTab(info)) this.#attachPage(sessionId, info);
      return;
    }
    if (cdpField(info, 'type') === 'iframe') this.#attachFrame(parent, sessionId);
  }

  #attachPage(sessionId: string, info: unknown): void {
    this.#pages.set(sessionId, {
      sessionId, targetId: text(cdpField(info, 'targetId')), url: text(cdpField(info, 'url')),
      consoleErrors: [], networkErrors: [], inflight: new Map(),
    });
    this.#enable(sessionId, true, true);
  }

  #attachFrame(parent: string, sessionId: string): void {
    const root = this.#pages.has(parent) ? parent : this.#frames.get(parent)?.root;
    const depth = (this.#pages.has(parent) ? 0 : (this.#frames.get(parent)?.depth ?? Infinity)) + 1;
    if (root === undefined || depth > MAX_IFRAME_DEPTH) return;
    this.#frames.set(sessionId, { root, depth });
    this.#enable(sessionId, false, depth < MAX_IFRAME_DEPTH);
  }

  /** Turns on what a session reports. A tab that closed meanwhile has nothing left to watch, so a refused command is not an error. */
  #enable(sessionId: string, binding: boolean, nested: boolean): void {
    const send = (method: string, params: CdpParams = {}) => this.#client.send(method, params, sessionId, CDP_CMD_TIMEOUT_MS);
    const calls = [send('Runtime.enable'), send('Network.enable'), send('Log.enable')];
    // only the top page gets the binding: an iframe calling it would name itself the sender
    if (binding) calls.push(send('Runtime.addBinding', { name: BINDING_NAME }));
    if (nested) calls.push(send('Target.setAutoAttach', { ...AUTO_ATTACH }));
    void Promise.allSettled(calls);
  }

  #detached(sessionId: string): void {
    this.#pages.delete(sessionId);
    this.#frames.delete(sessionId);
  }

  #bound(params: CdpParams, sessionId: string | undefined): void {
    const nonce = params['payload'];
    if (params['name'] !== BINDING_NAME || typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) return;
    const page = sessionId === undefined ? undefined : this.#pages.get(sessionId);
    if (page === undefined || this.#allowedOrigin === null || originOf(page.url) !== this.#allowedOrigin) return;
    const waiter = this.#waiting.get(nonce);
    if (waiter === undefined) this.#remember(nonce, page.sessionId);
    else waiter(page.sessionId);
  }

  /** Keeps the nonce for the POST that is about to follow it: expired ones go first, and the oldest make room at `MAX_PENDING_NONCES`. */
  #remember(nonce: string, sessionId: string): void {
    const now = Date.now();
    for (const [held, entry] of this.#nonces) if (now - entry.at > NONCE_TTL_MS) this.#nonces.delete(held);
    for (const oldest of this.#nonces.keys()) {
      if (this.#nonces.size < MAX_PENDING_NONCES) break;
      this.#nonces.delete(oldest);
    }
    this.#nonces.set(nonce, { sessionId, at: now });
  }

  /** The session that called the binding with `nonce`, now or within `NONCE_WAIT_MS` (the POST can beat the binding event). Each nonce serves one capture. */
  #senderOf(nonce: string): Promise<string | undefined> {
    const held = this.#nonces.get(nonce);
    this.#nonces.delete(nonce);
    if (held !== undefined) return Promise.resolve(Date.now() - held.at <= NONCE_TTL_MS ? held.sessionId : undefined);
    if (this.#waiting.has(nonce)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const done = (sessionId?: string) => {
        clearTimeout(timer);
        this.#waiting.delete(nonce);
        resolve(sessionId);
      };
      const timer = setTimeout(done, NONCE_WAIT_MS);
      timer.unref();
      this.#waiting.set(nonce, done);
    });
  }

  async #shoot(sessionId: string, params: CdpParams): Promise<Buffer> {
    const data = cdpField(await this.#client.send('Page.captureScreenshot', params, sessionId, CAPTURE_TIMEOUT_MS), 'data');
    if (typeof data !== 'string') throw new Error('The browser returned no image');
    return Buffer.from(data, 'base64');
  }

  /** A plain PNG of the tab as shown; one over the engine's limit (a Retina WebGL page) is retaken once as a plain JPEG. Null when nothing sound came back. */
  async #screenshot(sessionId: string): Promise<string | null> {
    try {
      const png = await this.#shoot(sessionId, { format: 'png' });
      if (pngSize(png) === null) return null;
      if (png.length <= MAX_CAPTURE_BYTES) return dataUrl('png', png);
      const jpeg = await this.#shoot(sessionId, { format: 'jpeg', quality: JPEG_QUALITY });
      return jpeg.subarray(0, 3).equals(JPEG_MAGIC) && jpeg.length <= MAX_CAPTURE_BYTES ? dataUrl('jpeg', jpeg) : null;
    } catch {
      // a hidden tab or one paused at a breakpoint never answers: the annotation goes on without a screenshot
      return null;
    }
  }
}
