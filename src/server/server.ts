import { execFile, fork, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { parse as parseJsonc } from 'jsonc-parser';
import { addProject, forgetProjectData, listProjects, projectHome, projectId, rememberRemoved, removedProjects, removeProject, type ProjectEntry } from '../app/projectList';
import { ReadingsCache } from '../app/main/readingsCache';
import { resolveRelayFile } from '../app/main/relayFile';
import { type VirtualPortEnvelope, isVirtualPortEnvelope } from '../app/engine/parentTransport';
import { freeDiskBytes } from '../runtime/core/diskGuard';
import { runsAtOnce, SlotQueue } from '../runtime/core/testSlots';
import { warmToClose, type WarmChat } from '../app/warmChats';
import { THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { relayDir } from '../utils/RelayHome';
import { createCfAccessVerifier, createNoAuthVerifier, isLoopbackHost, type AccessVerifier } from './cfAccess';
import { matchPreviewPath, parseLoopbackTarget, proxyPreviewHttp, proxyPreviewUpgrade, type PreviewTarget } from './previewProxy';
import { browseProjectsDir, createJailedFolder, parseGitHubCloneTarget, readTailLines, resolveProjectsRoot } from './projectsFs';
import { createWebPushManager, type PushSubscriptionRecord } from './webPush';
import { upgradeWebSocket, type WsConnection } from './ws';

const execFileAsync = promisify(execFile);
const GLOBAL_ENGINE_ID = '__global__';
const SERVER_LOG_CAP = 500;

export interface RelayServerOptions {
  /** Bind host (default `127.0.0.1`). Non-loopback binds require Cloudflare Access auth unless `allowInsecureBind` is set. */
  host?: string;
  /** Bind port (default `4170`; `0` picks an ephemeral port for tests). */
  port?: number;
  /** Install root containing `dist/app/`, `dist/app-engine.js`, `resources/`, and `package.json`. */
  installRoot: string;
  /** Optional override for the forked engine script (defaults to `<installRoot>/dist/app-engine.js`). */
  engineEntry?: string;
  /** Optional custom verifier (defaults to Cloudflare Access if configured, else loopback no-auth). */
  auth?: AccessVerifier;
  /** Cloudflare Zero Trust team domain (e.g. `myteam.cloudflareaccess.com`). */
  cfTeamDomain?: string;
  /** Cloudflare Access AUD tag. */
  cfAudience?: string;
  /** Optional email allowlist. */
  cfAllowedEmails?: string[];
  /** Optional dedicated preview hostname on the same port (e.g. `preview.yourdomain.com`). */
  previewHost?: string;
  /** Explicit escape hatch for unauthenticated non-loopback binds (never recommended in prod). */
  allowInsecureBind?: boolean;
  /** Optional RELAY_HOME override passed to forked engines. */
  relayHome?: string;
  /** Optional root directory for the Add Project folder browser and GitHub clones (defaults to `~/Development`). */
  projectsRoot?: string;
  /** Optional URL of the co-located `relay-updater` sidecar (e.g. `http://127.0.0.1:4179`). */
  updaterUrl?: string;
  /** Optional shared secret sent as `X-Updater-Token` on `POST ${updaterUrl}/apply`. */
  updaterToken?: string;
  /** Optional VAPID `sub` contact URL/email for Web Push (e.g. `mailto:you@example.com` or `https://relay.example.com`). */
  vapidSubject?: string;
  /** Optional custom fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** When false, engines are not spawned (useful for pure HTTP/WS unit tests). */
  spawnEngines?: boolean;
  /** Optional logger. */
  log?: (level: 'info' | 'warn', message: string, facts?: Record<string, unknown>) => void;
}

interface ManagedEngine {
  key: string;
  entry: ProjectEntry | null;
  child: ChildProcess;
  up: boolean;
  startingPhase: string | null;
  needs: number | null;
  kinds: Record<string, number>;
  working: number;
  problem: string | null;
  crashes: number[];
  restartTimer?: ReturnType<typeof setTimeout>;
  ports: Map<string, (data: unknown) => void>;
}

interface ClientSession {
  id: string;
  ws: WsConnection;
  shown: string; // projectId or 'all'
  mainProjectId: string | null;
  mainPortId: string | null;
  extraPorts: Map<string, string>; // projectId -> portId
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
};

function readVersion(installRoot: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Content-hashed cache tag (`<version>-<8-char-sha256>`) so every rebuilt bundle busts `immutable` browser & SW caches automatically. */
function computeAssetTag(installRoot: string, version: string): string {
  try {
    const hash = createHash('sha256');
    let hashedAny = false;
    for (const rel of ['app.js', 'app.css']) {
      const p = path.join(installRoot, 'dist', 'app', rel);
      if (fs.existsSync(p)) {
        hash.update(rel);
        hash.update(fs.readFileSync(p));
        hashedAny = true;
      }
    }
    return hashedAny ? `${version}-${hash.digest('hex').slice(0, 8)}` : version;
  } catch {
    return version;
  }
}

function readStartingTheme(homeDir: string): Theme {
  try {
    const raw = parseJsonc(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8')) as { theme?: unknown; 'relay.theme'?: unknown } | undefined;
    const theme = raw?.theme ?? raw?.['relay.theme'];
    return typeof theme === 'string' && (THEMES as readonly string[]).includes(theme) ? (theme as Theme) : 'original';
  } catch {
    return 'original';
  }
}

/** Reads the project's declared dev product URL from `<relayHome>/projects/<id>/records/run.json`. */
function readProjectPreviewUrl(entryId: string, homeDir: string): string | null {
  try {
    const file = path.join(homeDir, 'projects', entryId, 'records', 'run.json');
    if (!fs.existsSync(file)) {
      return null;
    }
    const recipe = JSON.parse(fs.readFileSync(file, 'utf8')) as { url?: unknown };
    return typeof recipe.url === 'string' && recipe.url.trim() ? recipe.url.trim() : null;
  } catch {
    return null;
  }
}

const BOOT_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const FILE_SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline'";

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Deduplicates retried `session.send` mutations across flaky mobile reconnects, replaying the real response. */
class RecentRequestIds {
  private readonly entries = new Map<
    string,
    { portId: string; reqId?: number; resolved: boolean; response?: unknown; waiters: ((resp: unknown) => void)[] }
  >();
  private readonly inflightByEngineReq = new Map<string, string>();
  private readonly order: string[] = [];
  constructor(private readonly cap = 200) {}

  /** Checks if `clientReqId` was already seen; if so, replays its real response once available. */
  dedupe(clientReqId: string, reqId: number | undefined, reply: (msg: unknown) => void): boolean {
    const existing = this.entries.get(clientReqId);
    if (!existing) {
      return false;
    }
    if (typeof reqId === 'number') {
      if (existing.resolved) {
        reply({ type: 'response', id: reqId, response: existing.response });
      } else {
        existing.waiters.push((response) => reply({ type: 'response', id: reqId, response }));
      }
    }
    return true;
  }

  /** Tracks a newly forwarded `session.send` request so its response can be cached for retries. */
  track(clientReqId: string, portId: string, reqId: number | undefined): void {
    this.entries.set(clientReqId, { portId, reqId, resolved: false, waiters: [] });
    if (typeof reqId === 'number') {
      this.inflightByEngineReq.set(`${portId}:${reqId}`, clientReqId);
    }
    this.order.push(clientReqId);
    while (this.order.length > this.cap) {
      const oldest = this.order.shift();
      if (oldest) {
        const evicted = this.entries.get(oldest);
        this.entries.delete(oldest);
        if (evicted) {
          if (typeof evicted.reqId === 'number') {
            this.inflightByEngineReq.delete(`${evicted.portId}:${evicted.reqId}`);
          }
          if (!evicted.resolved) {
            const errResp = { ok: false, error: { code: 'evicted', issues: ['Request superseded before responding.'] } };
            for (const waiter of evicted.waiters.splice(0)) {
              waiter(errResp);
            }
          }
        }
      }
    }
  }

  /** Clears any unresolved in-flight entries bound to a closed/crashed virtual port so waiters never hang. */
  clearPort(portId: string): void {
    const errResp = { ok: false, error: { code: 'engine_disconnected', issues: ['Engine disconnected before responding.'] } };
    for (const [clientReqId, entry] of [...this.entries]) {
      if (entry.portId === portId && !entry.resolved) {
        this.entries.delete(clientReqId);
        if (typeof entry.reqId === 'number') {
          this.inflightByEngineReq.delete(`${portId}:${entry.reqId}`);
        }
        for (const waiter of entry.waiters.splice(0)) {
          waiter(errResp);
        }
      }
    }
  }

  /** Clears unresolved entries across multiple ports (e.g. when an engine exits). */
  clearPorts(portIds: Iterable<string>): void {
    for (const portId of portIds) {
      this.clearPort(portId);
    }
  }

  /** Records the real engine response for a tracked `session.send` and notifies any queued duplicates. */
  recordResponse(portId: string, data: unknown): void {
    if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== 'response') {
      return;
    }
    const id = (data as { id?: unknown }).id;
    if (typeof id !== 'number') {
      return;
    }
    const key = `${portId}:${id}`;
    const clientReqId = this.inflightByEngineReq.get(key);
    if (!clientReqId) {
      return;
    }
    this.inflightByEngineReq.delete(key);
    const entry = this.entries.get(clientReqId);
    if (!entry) {
      return;
    }
    entry.resolved = true;
    entry.response = (data as { response?: unknown }).response;
    for (const waiter of entry.waiters.splice(0)) {
      waiter(entry.response);
    }
  }
}

function renderBootPage(opts: { version: string; assetTag?: string; theme: Theme; projectId?: string; everyProject?: boolean; open?: string }): string {
  const tag = opts.assetTag ?? opts.version;
  const boot = escapeHtmlAttr(
    JSON.stringify({
      route: 'cockpit',
      popped: true,
      version: opts.version,
      assetTag: tag,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(opts.everyProject ? { everyProject: true } : {}),
      ...(opts.open ? { open: opts.open } : {}),
    }),
  );
  const v = encodeURIComponent(tag);
  return [
    '<!doctype html>',
    `<html lang="en" data-relay-theme="${escapeHtmlAttr(opts.theme)}" data-relay-web="1">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">',
    '<meta name="theme-color" content="#12131a">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    '<title>Relay</title>',
    '<link rel="manifest" href="/manifest.json" crossorigin="use-credentials">',
    '<link rel="icon" type="image/png" href="/resources/icon-192.png">',
    '<link rel="apple-touch-icon" href="/resources/icon-192.png">',
    '<link rel="stylesheet" href="/resources/codicons/codicon.css">',
    `<link rel="stylesheet" href="/app/app.css?v=${v}">`,
    '</head>',
    '<body>',
    `<div id="root" data-boot="${boot}"></div>`,
    `<script src="/app/app.js?v=${v}"></script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

function renderServiceWorker(version: string): string {
  const cacheName = `relay-shell-${version.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
  return `
const CACHE = '${cacheName}';
function isCacheableAsset(url, res) {
  if (!res || !res.ok || res.redirected) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) return false;
  if (url.pathname.endsWith('.js') || url.pathname.endsWith('.mjs')) return ct.includes('javascript');
  if (url.pathname.endsWith('.css')) return ct.includes('text/css');
  return true;
}
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(['/', '/resources/icon-192.png', '/resources/icon-512.png']).catch(() => undefined))
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Network-first for /app/* & /resources/* (verify Content-Type and !redirected so CF Access login HTML is never cached)
  if (url.pathname.startsWith('/app/') || url.pathname.startsWith('/resources/')) {
    event.respondWith(
      fetch(req).then((res) => {
        if (isCacheableAsset(url, res)) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => undefined));
        }
        return res;
      }).catch(() => caches.match(req).then((hit) => hit || new Response('Offline', { status: 503 })))
    );
    return;
  }
  // Network-first for SPA navigations with '/' cached fallback for offline launch
  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/all' || url.pathname.startsWith('/p/'))) {
    event.respondWith(
      fetch(req).then((res) => {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && !res.redirected && ct.includes('text/html')) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => undefined));
        }
        return res;
      }).catch(() => caches.match('/').then((hit) => hit || new Response('Offline', { status: 503 })))
    );
  }
});
self.addEventListener('push', (event) => {
  let data = { title: 'Relay', body: 'Something needs your attention.', url: '/' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Relay', {
      body: data.body || '',
      icon: '/resources/icon-192.png',
      tag: data.tag || 'relay-needs',
      data: { url: data.url || '/' },
    })
  );
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || '/';
  const target = typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      for (const client of list) {
        if ('focus' in client) {
          try {
            if ('navigate' in client) {
              const navigated = await client.navigate(target);
              if (navigated && 'focus' in navigated) {
                return navigated.focus();
              }
            }
            return client.focus();
          } catch {
            // Fall through to openWindow if navigating this client fails
          }
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
`.trim();
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total <= maxBytes) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (total > maxBytes) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function isInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface RelayServer {
  readonly server: http.Server;
  readonly port: number;
  readonly host: string;
  /** Returns current health snapshot (also served at `/api/health`). */
  health(): Record<string, unknown>;
  /** Registers and starts a project by folder path. */
  addProjectFolder(folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string };
  /** Shuts down all forked engines, WebSockets, and the HTTP server cleanly. */
  close(): Promise<void>;
}

/**
 * Starts headless `relay-server`: manages one forked Node engine per project, serves Relay's UI + PWA,
 * bridges WebSocket clients, verifies Cloudflare Access JWTs, and proxies live dev product previews on one port.
 */
export async function startRelayServer(options: RelayServerOptions): Promise<RelayServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4170;
  const installRoot = path.resolve(options.installRoot);
  const engineEntry = options.engineEntry ?? path.join(installRoot, 'dist', 'app-engine.js');
  const version = readVersion(installRoot);
  const assetTag = computeAssetTag(installRoot, version);
  const previewHost = options.previewHost?.trim().toLowerCase() || '';
  const spawnEngines = options.spawnEngines !== false;
  const serverLogRing: string[] = [];
  const rawLog = options.log ?? ((level, message, facts) => console[level === 'warn' ? 'warn' : 'log'](`[relay-server] ${message}`, facts ? JSON.stringify(facts) : ''));
  const log = (level: 'info' | 'warn', message: string, facts?: Record<string, unknown>) => {
    const line = `${new Date().toISOString()} [${level}] ${message}${facts ? ` ${JSON.stringify(facts)}` : ''}`;
    serverLogRing.push(line);
    if (serverLogRing.length > SERVER_LOG_CAP) {
      serverLogRing.splice(0, serverLogRing.length - SERVER_LOG_CAP);
    }
    rawLog(level, message, facts);
  };
  const projectsRoot = () => resolveProjectsRoot(options.projectsRoot);

  // Auth setup: refuse unauthenticated non-loopback binds unless explicitly overridden
  let auth: AccessVerifier;
  if (options.auth) {
    auth = options.auth;
  } else if (options.cfTeamDomain && options.cfAudience) {
    auth = createCfAccessVerifier({
      teamDomain: options.cfTeamDomain,
      audience: options.cfAudience,
      allowedEmails: options.cfAllowedEmails,
    });
  } else if (isLoopbackHost(host) || options.allowInsecureBind) {
    if (!isLoopbackHost(host)) {
      log('warn', 'starting without Cloudflare Access auth on non-loopback host (allowInsecureBind=true)', { host });
    }
    auth = createNoAuthVerifier();
  } else {
    throw new Error(`Refusing to bind ${host} without Cloudflare Access (set RELAY_CF_TEAM_DOMAIN & RELAY_CF_AUDIENCE, or bind 127.0.0.1).`);
  }

  const startedAt = Date.now();
  const homeDir = options.relayHome ?? relayDir();
  const withRelayHome = <T>(fn: () => T): T => {
    if (!options.relayHome || process.env.RELAY_HOME === options.relayHome) {
      return fn();
    }
    const prev = process.env.RELAY_HOME;
    process.env.RELAY_HOME = options.relayHome;
    try {
      return fn();
    } finally {
      if (prev === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prev;
      }
    }
  };
  let actualPort = requestedPort;
  let currentTheme: Theme = readStartingTheme(homeDir);
  let activePreviewProjectId: string | null = withRelayHome(() => listProjects())[0]?.id ?? null;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let updateInProgress = false;
  let nextPortSeq = 1;
  let nextClientSeq = 1;

  const readHomeSettings = (): Record<string, unknown> => {
    try {
      const parsed = parseJsonc(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  const writeHomeSetting = (key: string, value: unknown): void => {
    const file = path.join(homeDir, 'settings.json');
    const next = { ...readHomeSettings(), [key]: value };
    fs.mkdirSync(homeDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
      fs.renameSync(tmp, file);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  };

  const engines = new Map<string, ManagedEngine>();
  const clients = new Set<ClientSession>();
  const readings = new ReadingsCache();
  const recentSendIds = new RecentRequestIds(200);
  const testSlots = new SlotQueue(() => {
    try {
      const raw = readHomeSettings();
      return runsAtOnce(raw['tests.runsAtOnce']);
    } catch {
      return runsAtOnce(undefined);
    }
  });
  const warmByEngine = new Map<ManagedEngine, WarmChat[]>();
  const slotHolders = new Map<ManagedEngine, string>();
  let slotPlaceSeq = 1;
  let readerEngine: ManagedEngine | undefined;
  let lastSaid: { at: number; text: string } | undefined;

  const safeSendEngine = (engine: ManagedEngine | undefined, message: unknown): boolean => {
    if (!engine || !engine.child.connected || engine.child.killed) {
      return false;
    }
    try {
      engine.child.send(message as Record<string, unknown>);
      return true;
    } catch {
      return false;
    }
  };

  const projectsSnapshot = (shown: string) => {
    const listed = withRelayHome(() => listProjects());
    const rows = listed.map((entry) => {
      const eng = engines.get(entry.id);
      return {
        id: entry.id,
        name: entry.name,
        root: entry.root,
        up: eng?.up ?? false,
        startingPhase: eng && !eng.up ? eng.startingPhase : null,
        needs: eng?.needs ?? null,
        kinds: eng?.kinds ?? {},
        working: eng?.working ?? 0,
        problem: eng?.problem ?? null,
      };
    });
    return {
      shown,
      project: shown === 'all' ? null : shown,
      projects: rows,
      removed: withRelayHome(() => removedProjects()),
      ...(lastSaid && Date.now() - lastSaid.at < 30_000 ? { said: lastSaid } : {}),
    };
  };

  const broadcastProjects = () => {
    for (const client of clients) {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'projects', value: projectsSnapshot(client.shown) });
      }
    }
  };

  const pickReader = () => {
    if (readerEngine && engines.get(readerEngine.key) === readerEngine && readerEngine.up) {
      return;
    }
    readerEngine = [...engines.values()].find((one) => one.up && one.entry !== null) ?? [...engines.values()].find((one) => one.up);
    for (const one of engines.values()) {
      safeSendEngine(one, { type: 'reader', reader: one === readerEngine });
    }
  };

  const broadcastAttended = () => {
    const anyWorking = [...engines.values()].some((one) => one.working > 0);
    const attended = clients.size > 0 || anyWorking;
    for (const one of engines.values()) {
      safeSendEngine(one, { type: 'attended', attended });
    }
  };

  const trimWarm = () => {
    const keys = new Map([...warmByEngine].map(([engine], n) => [String(n), engine]));
    const close = warmToClose(new Map([...warmByEngine].map(([, chats], n) => [String(n), chats])));
    for (const [key, ids] of close) {
      const target = keys.get(key);
      if (target && ids.length) {
        safeSendEngine(target, { type: 'closeWarm', ids });
        warmByEngine.set(target, (warmByEngine.get(target) ?? []).filter((chat) => !ids.includes(chat.id)));
      }
    }
  };

  const openVirtualPort = (engine: ManagedEngine, onData: (data: unknown) => void): string | null => {
    const portId = `vp-${nextPortSeq++}`;
    engine.ports.set(portId, onData);
    if (!safeSendEngine(engine, { __vport: 'open', portId } satisfies VirtualPortEnvelope)) {
      engine.ports.delete(portId);
      return null;
    }
    return portId;
  };

  const closeVirtualPort = (engine: ManagedEngine | undefined, portId: string | null) => {
    if (!portId) {
      return;
    }
    recentSendIds.clearPort(portId);
    if (!engine) {
      return;
    }
    if (engine.ports.delete(portId)) {
      safeSendEngine(engine, { __vport: 'close', portId } satisfies VirtualPortEnvelope);
    }
  };

  const findFallbackEngineId = (): string | null => {
    const upProject = [...engines.values()].find((one) => one.up && one.entry !== null);
    if (upProject) {
      return upProject.key;
    }
    const anyProject = [...engines.values()].find((one) => one.entry !== null);
    if (anyProject) {
      return anyProject.key;
    }
    const globalEng = engines.get(GLOBAL_ENGINE_ID);
    return globalEng?.key ?? null;
  };

  const stopEngineChild = async (engine: ManagedEngine): Promise<void> => {
    if (engine.restartTimer) {
      clearTimeout(engine.restartTimer);
    }
    recentSendIds.clearPorts(engine.ports.keys());
    engine.ports.clear();
    if (readerEngine === engine) {
      readerEngine = undefined;
    }
    if (engine.child.pid !== undefined && engine.child.exitCode === null && engine.child.signalCode === null) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            engine.child.kill('SIGKILL');
          } catch {
            // already gone
          }
          finish();
        }, 7_000);
        engine.child.once('exit', finish);
        if (!safeSendEngine(engine, { type: 'quit' })) {
          finish();
        }
      });
    }
    warmByEngine.delete(engine);
    const place = slotHolders.get(engine);
    if (place) {
      testSlots.drop(place);
      slotHolders.delete(engine);
    }
  };

  const takeOutEngine = async (engine: ManagedEngine, deleteData: boolean, said?: string): Promise<void> => {
    if (!engine.entry || engines.get(engine.key) !== engine) {
      return;
    }
    const removedEntry = engine.entry;
    engines.delete(engine.key);
    if (activePreviewProjectId === removedEntry.id) {
      activePreviewProjectId = withRelayHome(() => listProjects()).find((p) => p.id !== removedEntry.id)?.id ?? null;
    }
    const fallbackId = findFallbackEngineId();
    for (const client of clients) {
      if (client.extraPorts.has(removedEntry.id)) {
        client.extraPorts.delete(removedEntry.id);
      }
      if (client.mainProjectId === removedEntry.id) {
        client.mainPortId = null;
        client.mainProjectId = null;
        if (client.shown === removedEntry.id) {
          client.shown = fallbackId && fallbackId !== GLOBAL_ENGINE_ID ? fallbackId : 'all';
        }
        if (fallbackId) {
          attachClientMain(client, fallbackId);
        }
      }
    }
    // Wait for the engine child to finish shutting down and close SQLite before deleting project data
    await stopEngineChild(engine);
    withRelayHome(() => {
      removeProject(removedEntry.id);
      if (deleteData) {
        forgetProjectData(removedEntry.id);
      } else {
        rememberRemoved(removedEntry);
      }
    });
    if (said) {
      lastSaid = { at: Date.now(), text: said };
    }
    // If that was the last project, spin up the lightweight global-only engine so Subscriptions stays live
    if (spawnEngines && withRelayHome(() => listProjects()).length === 0 && !closing) {
      startEngine(null);
      for (const client of clients) {
        if (!client.mainPortId) {
          attachClientMain(client, GLOBAL_ENGINE_ID);
          if (!client.ws.closed) {
            client.ws.sendJson({ ch: 'shell', type: 'resubscribe' });
          }
        }
      }
    }
    pickReader();
    broadcastProjects();
  };

  const handleEngineMessage = (engine: ManagedEngine, raw: unknown) => {
    if (isVirtualPortEnvelope(raw)) {
      if (raw.__vport === 'msg') {
        recentSendIds.recordResponse(raw.portId, raw.data);
        engine.ports.get(raw.portId)?.(raw.data);
      }
      return;
    }
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const msg = raw as Record<string, unknown>;
    const engineName = engine.entry?.name ?? 'global';
    if (msg.type === 'engine' && msg.state === 'starting' && typeof msg.phase === 'string') {
      engine.startingPhase = msg.phase;
      broadcastProjects();
    } else if (msg.type === 'engine' && msg.state === 'ready') {
      engine.up = true;
      engine.startingPhase = null;
      engine.problem = null;
      pickReader();
      broadcastProjects();
      broadcastAttended();
    } else if (msg.type === 'engine' && (msg.state === 'locked' || msg.state === 'failed')) {
      engine.up = false;
      engine.startingPhase = null;
      engine.problem =
        msg.state === 'locked'
          ? `Another Relay (process ${String(msg.heldBy ?? '?')}) has this project open. Quit that one first.`
          : `It stopped with: ${String(msg.message ?? 'an unknown error')}.`;
      broadcastProjects();
    } else if (msg.type === 'needs' && typeof msg.count === 'number') {
      engine.needs = msg.count;
      engine.kinds = msg.kinds && typeof msg.kinds === 'object' ? (msg.kinds as Record<string, number>) : {};
      engine.up = true;
      engine.startingPhase = null;
      engine.problem = null;
      broadcastProjects();
    } else if (msg.type === 'working' && typeof msg.count === 'number') {
      engine.working = msg.count;
      broadcastProjects();
      broadcastAttended();
    } else if (msg.type === 'reading' && msg.reading && typeof msg.reading === 'object') {
      const reading = msg.reading as Parameters<ReadingsCache['record']>[0];
      readings.record(reading);
      for (const other of engines.values()) {
        if (other !== engine) {
          safeSendEngine(other, { type: 'reading', reading });
        }
      }
    } else if (msg.type === 'warm' && Array.isArray(msg.chats)) {
      const valid = (msg.chats as { id?: unknown; lastActivity?: unknown }[]).filter(
        (chat) => typeof chat.id === 'string' && typeof chat.lastActivity === 'number',
      ) as WarmChat[];
      warmByEngine.set(engine, valid);
      trimWarm();
    } else if (msg.type === 'testSlot' && typeof msg.id === 'number') {
      const id = msg.id;
      const place = slotHolders.get(engine) ?? `engine-${slotPlaceSeq++}`;
      slotHolders.set(engine, place);
      const key = `${place}:${id}`;
      if (msg.op === 'take') {
        const label = typeof msg.label === 'string' ? msg.label : engineName;
        testSlots.take(
          key,
          label,
          engineName,
          () => safeSendEngine(engine, { type: 'testSlot', id, granted: true }),
          (behind) => safeSendEngine(engine, { type: 'testSlot', id, behind }),
          place,
        );
      } else if (msg.op === 'give') {
        testSlots.give(key);
      }
    } else if (msg.type === 'prefs' && typeof msg.theme === 'string' && (THEMES as readonly string[]).includes(msg.theme)) {
      currentTheme = msg.theme as Theme;
      for (const client of clients) {
        if (!client.ws.closed) {
          client.ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
        }
      }
    } else if (msg.type === 'openExternal' && typeof msg.url === 'string') {
      // Rewrite loopback dev product URLs to the preview proxy so Mac & Phone open them seamlessly
      const parsed = parseLoopbackTarget(msg.url);
      const url =
        parsed && engine.entry
          ? previewHost
            ? `https://${previewHost}${parsed.pathname}${parsed.search}`
            : `/preview/${encodeURIComponent(engine.entry.id)}${parsed.pathname}${parsed.search}`
          : msg.url;
      if (engine.entry) {
        activePreviewProjectId = engine.entry.id;
      }
      for (const client of clients) {
        if (!client.ws.closed && client.mainProjectId === engine.key) {
          client.ws.sendJson({ ch: 'shell', type: 'openUrl', url });
        }
      }
    } else if (msg.type === 'pickFiles' && typeof msg.id === 'number') {
      // Server mode has no native OS file picker dialog: respond with empty list cleanly
      safeSendEngine(engine, { type: 'mainAnswer', id: msg.id, value: [] });
    } else if (msg.type === 'removeProject') {
      const deleteData = msg.deleteData === true;
      const said = typeof msg.said === 'string' ? msg.said : undefined;
      void takeOutEngine(engine, deleteData, said);
    } else if (msg.type === 'browser' && typeof msg.path === 'string' && path.isAbsolute(msg.path)) {
      const fileUrl = `/api/file${msg.path.startsWith('/') ? '' : '/'}${msg.path.split('/').map(encodeURIComponent).join('/')}`;
      for (const client of clients) {
        if (!client.ws.closed && client.mainProjectId === engine.key) {
          client.ws.sendJson({ ch: 'shell', type: 'openUrl', url: fileUrl });
        }
      }
    } else if (msg.type === 'notify' && typeof msg.title === 'string') {
      const title = msg.title;
      const body = typeof msg.body === 'string' ? msg.body : '';
      const key = typeof msg.key === 'string' ? msg.key : undefined;
      let notifyUrl = engine.entry ? `/p/${encodeURIComponent(engine.entry.id)}` : '/';
      const open = msg.open && typeof msg.open === 'object' ? (msg.open as { kind?: unknown; sessionId?: unknown; specPath?: unknown }) : undefined;
      if (engine.entry && open?.kind === 'chat' && typeof open.sessionId === 'string' && open.sessionId) {
        notifyUrl += `?open=${encodeURIComponent(`chat/${open.sessionId}`)}`;
      } else if (engine.entry && open?.kind === 'slice' && typeof open.specPath === 'string' && open.specPath) {
        notifyUrl += `?open=${encodeURIComponent(`slice/overview/${open.specPath}`)}`;
      }
      void webPush.sendAll({
        title,
        body,
        tag: key ? `relay:${engine.key}:${key}` : `relay:${engine.key}`,
        url: notifyUrl,
      });
    }
  };

  const startEngine = (entry: ProjectEntry | null, adding = false): ManagedEngine => {
    const engineKey = entry ? entry.id : GLOBAL_ENGINE_ID;
    const engineLabel = entry ? entry.name : 'global';
    const existing = engines.get(engineKey);
    if (existing && existing.child.connected && !existing.child.killed) {
      return existing;
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      RELAY_APP_VERSION: version,
      RELAY_APP_RESOURCES: installRoot,
      RELAY_SERVER_MODE: '1',
      ...(options.relayHome ? { RELAY_HOME: options.relayHome } : {}),
    };
    if (entry) {
      env.RELAY_APP_PROJECT = entry.root;
      delete env.RELAY_APP_GLOBAL_ONLY;
    } else {
      delete env.RELAY_APP_PROJECT;
      env.RELAY_APP_GLOBAL_ONLY = '1';
    }
    if (adding && entry) {
      env.RELAY_APP_ADDING = '1';
    } else {
      delete env.RELAY_APP_ADDING;
    }
    const child = fork(engineEntry, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const engine: ManagedEngine = {
      key: engineKey,
      entry,
      child,
      up: false,
      startingPhase: entry ? 'Starting project engine…' : 'Starting global AI tools…',
      needs: existing?.needs ?? null,
      kinds: existing?.kinds ?? {},
      working: 0,
      problem: null,
      crashes: existing?.crashes ?? [],
      ports: new Map(),
    };
    engines.set(engineKey, engine);

    child.on('message', (data) => handleEngineMessage(engine, data));
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        log('info', `engine[${engineLabel}] stdout: ${text.slice(0, 300)}`);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        log('warn', `engine[${engineLabel}] stderr: ${text.slice(0, 300)}`);
      }
    });
    child.on('exit', (code, signal) => {
      warmByEngine.delete(engine);
      const place = slotHolders.get(engine);
      if (place) {
        testSlots.drop(place);
        slotHolders.delete(engine);
      }
      recentSendIds.clearPorts(engine.ports.keys());
      engine.ports.clear();
      engine.up = false;
      engine.startingPhase = null;
      engine.working = 0;
      if (readerEngine === engine) {
        readerEngine = undefined;
        pickReader();
      }
      if (closing || engines.get(engineKey) !== engine) {
        return;
      }
      const now = Date.now();
      engine.crashes = engine.crashes.filter((at) => now - at < 60_000);
      engine.crashes.push(now);
      if (engine.crashes.length > 3) {
        engine.problem = `The engine stopped repeatedly (exit ${code ?? signal ?? 'unknown'}).`;
        log('warn', 'engine crash-looped', { project: engineLabel, code, signal });
        broadcastProjects();
        return;
      }
      log('warn', 'engine exited; restarting in 500ms', { project: engineLabel, code, signal });
      engine.restartTimer = setTimeout(() => {
        if (!closing && engines.get(engineKey) === engine) {
          const restarted = startEngine(entry);
          // Re-attach any clients watching this engine and ask them to re-subscribe active views
          for (const client of clients) {
            let reattached = false;
            if (client.mainProjectId === engineKey) {
              client.mainPortId = openVirtualPort(restarted, (data) => {
                if (!client.ws.closed) {
                  client.ws.sendJson({ ch: 'main', data });
                }
              });
              reattached = true;
            }
            if (entry && client.extraPorts.has(entry.id)) {
              const pid = openVirtualPort(restarted, (data) => {
                if (!client.ws.closed) {
                  client.ws.sendJson({ ch: 'port', projectId: entry.id, data });
                }
              });
              if (pid) {
                client.extraPorts.set(entry.id, pid);
                reattached = true;
              }
            }
            if (reattached && !client.ws.closed) {
              client.ws.sendJson({ ch: 'shell', type: 'resubscribe', ...(entry ? { projectId: entry.id } : {}) });
            }
          }
          broadcastProjects();
        }
      }, 500);
    });

    // Replay cached readings to the newly started engine (reader is picked once engine reports `ready`)
    for (const reading of readings.replay()) {
      safeSendEngine(engine, { type: 'reading', reading });
    }
    safeSendEngine(engine, { type: 'shown', shown: clients.size > 0 });
    broadcastAttended();
    return engine;
  };

  if (spawnEngines) {
    const initialListed = withRelayHome(() => listProjects());
    if (initialListed.length > 0) {
      for (const entry of initialListed) {
        startEngine(entry);
      }
    } else {
      startEngine(null);
    }
  }

  const attachClientMain = (client: ClientSession, projectIdTarget: string | null) => {
    if (client.mainProjectId && client.mainPortId) {
      closeVirtualPort(engines.get(client.mainProjectId), client.mainPortId);
    }
    client.mainProjectId = projectIdTarget;
    client.mainPortId = null;
    if (!projectIdTarget) {
      return;
    }
    const engine = engines.get(projectIdTarget);
    if (!engine) {
      return;
    }
    if (projectIdTarget !== GLOBAL_ENGINE_ID) {
      const listed = withRelayHome(() => listProjects());
      if (!activePreviewProjectId || !listed.some((p) => p.id === activePreviewProjectId)) {
        activePreviewProjectId = projectIdTarget;
      }
    }
    client.mainPortId = openVirtualPort(engine, (data) => {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'main', data });
      }
    });
  };

  /** Direct server-side fallback for `ch: 'main'` when 0 projects are registered (Day-1 onboarding & Settings). */
  const handleNoEngineMain = (ws: WsConnection, data: unknown) => {
    if (!data || typeof data !== 'object') {
      return;
    }
    const msgType = (data as { type?: unknown }).type;
    if (msgType === 'watch') {
      const view = (data as { view?: unknown }).view;
      if (view === 'subs' && !ws.closed) {
        ws.sendJson({ ch: 'main', data: { type: 'view', view: 'subs', version: 1, value: [] } });
      }
      return;
    }
    if (msgType !== 'request') {
      return;
    }
    const req = data as { id?: unknown; name?: unknown; params?: Record<string, unknown> };
    if (typeof req.id !== 'number' || typeof req.name !== 'string') {
      return;
    }
    const send = (response: unknown) => {
      if (!ws.closed) {
        ws.sendJson({ ch: 'main', data: { type: 'response', id: req.id, response } });
      }
    };
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    if (req.name === 'host.theme.get') {
      send({ ok: true, value: { theme: currentTheme } });
      return;
    }
    if (req.name === 'host.theme.set') {
      const chosen = params.theme;
      if (typeof chosen === 'string' && (THEMES as readonly string[]).includes(chosen)) {
        currentTheme = chosen as Theme;
        try {
          writeHomeSetting('theme', currentTheme);
        } catch {
          // ignore write error
        }
        for (const client of clients) {
          if (!client.ws.closed) {
            client.ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
          }
        }
      }
      send({ ok: true, value: {} });
      return;
    }
    if (req.name === 'host.app.get') {
      const raw = readHomeSettings();
      send({ ok: true, value: { startAtLogin: raw.startAtLogin !== false, notify: raw.notify !== false } });
      return;
    }
    if (req.name === 'host.app.set') {
      for (const key of ['startAtLogin', 'notify'] as const) {
        if (typeof params[key] === 'boolean') {
          try {
            writeHomeSetting(key, params[key]);
          } catch {
            // ignore write error
          }
        }
      }
      send({ ok: true, value: { problem: null } });
      return;
    }
    if (req.name === 'host.window.get') {
      send({ ok: true, value: { show: null, showFile: null } });
      return;
    }
    if (req.name === 'host.window.full') {
      send({ ok: true, value: { problem: null } });
      return;
    }
    if (req.name === 'host.subs.get') {
      send({ ok: true, value: [] });
      return;
    }
    if (req.name === 'host.subs.add') {
      send({ ok: true, value: { problem: 'Add a project on Home first (e.g. ~/Development/relay), then add your AI subscriptions.' } });
      return;
    }
    send({ ok: false, error: { code: 'not_found', issues: ['Add a project on Home first (e.g. ~/Development/relay).'] } });
  };

  const forwardWithDedupe = (engine: ManagedEngine | undefined, portId: string | null, data: unknown, replyOnDuplicate: (response: unknown) => void) => {
    if (!engine || !portId) {
      return;
    }
    // Deduplicate retried `session.send` requests carrying the same `clientRequestId`
    let trackedClientReqId: string | null = null;
    let trackedReqId: number | undefined;
    if (data && typeof data === 'object' && (data as { type?: unknown }).type === 'request' && (data as { name?: unknown }).name === 'session.send') {
      const req = data as { id?: number; params?: { clientRequestId?: unknown } };
      const clientReqId = typeof req.params?.clientRequestId === 'string' ? req.params.clientRequestId.trim() : '';
      if (clientReqId) {
        if (recentSendIds.dedupe(clientReqId, req.id, replyOnDuplicate)) {
          return;
        }
        trackedClientReqId = clientReqId;
        trackedReqId = req.id;
        recentSendIds.track(clientReqId, portId, req.id);
      }
    }
    const sent = safeSendEngine(engine, { __vport: 'msg', portId, data } satisfies VirtualPortEnvelope);
    if (!sent && trackedClientReqId) {
      recentSendIds.clearPort(portId);
      if (typeof trackedReqId === 'number') {
        replyOnDuplicate({ type: 'response', id: trackedReqId, response: { ok: false, error: { code: 'engine_disconnected', issues: ['Engine is not connected.'] } } });
      }
    }
  };

  const resolvePreviewTarget = (explicitProjectId?: string): PreviewTarget | null => {
    const listed = withRelayHome(() => listProjects());
    const id = explicitProjectId ?? activePreviewProjectId ?? listed[0]?.id;
    const entry = listed.find((one) => one.id === id) ?? listed[0];
    if (!entry) {
      return null;
    }
    const url = readProjectPreviewUrl(entry.id, homeDir);
    if (!url) {
      return null;
    }
    return { projectId: entry.id, projectName: entry.name, url };
  };

  const health = () => {
    const listed = withRelayHome(() => listProjects());
    const enginesUp = [...engines.values()].filter((e) => e.up).length;
    const enginesReady =
      !spawnEngines ||
      listed.length === 0 ||
      listed.every((entry) => {
        const eng = engines.get(entry.id);
        return Boolean(eng && eng.up && eng.problem === null);
      });
    return {
      ok: enginesReady,
      version,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      projects: listed.length,
      enginesUp,
      clients: clients.size,
      freeDiskBytes: freeDiskBytes(homeDir),
      memory: {
        rss: process.memoryUsage().rss,
        freeSystem: os.freemem(),
        totalSystem: os.totalmem(),
      },
      loadAvg: os.loadavg(),
    };
  };

  const doFetch = options.fetchImpl ?? fetch;
  const updaterBase = options.updaterUrl?.trim().replace(/\/+$/, '') || '';
  const updaterToken = options.updaterToken?.trim() || '';
  let updaterPort = 0;
  if (updaterBase) {
    try {
      const parsedUpdater = new URL(updaterBase);
      updaterPort = Number(parsedUpdater.port) || (parsedUpdater.protocol === 'https:' ? 443 : 80);
    } catch {
      updaterPort = 0;
    }
  }
  const vapidSubject =
    options.vapidSubject?.trim() ||
    (options.cfAllowedEmails?.[0] ? `mailto:${options.cfAllowedEmails[0]}` : undefined) ||
    (options.cfTeamDomain ? `https://${options.cfTeamDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}` : undefined) ||
    'https://relay.example.com';
  const webPush = createWebPushManager(homeDir, { subject: vapidSubject, fetchImpl: doFetch });

  const serverStatus = async () => {
    let updater: Record<string, unknown> | null = null;
    if (updaterBase) {
      try {
        const res = await doFetch(`${updaterBase}/status`, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          updater = (await res.json()) as Record<string, unknown>;
        }
      } catch {
        updater = { ok: false, updateAvailable: false, error: 'Updater sidecar unreachable' };
      }
    }
    return {
      ...health(),
      assetTag,
      hostname: os.hostname(),
      updater,
      updateAvailable: Boolean(updater?.updateAvailable),
      latestTag: typeof updater?.latestTag === 'string' ? updater.latestTag : null,
      updateInProgress: updateInProgress || Boolean(updater?.busy),
    };
  };

  const triggerUpdaterApply = async (): Promise<{ ok: boolean; status: number; message: string; rolledBack?: boolean }> => {
    if (!updaterBase) {
      return { ok: false, status: 400, message: 'Relay updater sidecar is not configured (RELAY_UPDATER_URL unset).' };
    }
    try {
      const headers: Record<string, string> = {};
      if (updaterToken) {
        headers['X-Updater-Token'] = updaterToken;
      }
      const res = await doFetch(`${updaterBase}/apply`, { method: 'POST', headers, signal: AbortSignal.timeout(180_000) });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; rolledBack?: boolean };
      return {
        ok: Boolean(body.ok ?? res.ok),
        status: res.status,
        message: body.message || (res.ok ? 'Update applied.' : 'Update failed.'),
        ...(typeof body.rolledBack === 'boolean' ? { rolledBack: body.rolledBack } : {}),
      };
    } catch (err) {
      return { ok: false, status: 502, message: err instanceof Error ? err.message : String(err) };
    }
  };

  const serveStaticFile = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    filePath: string,
    opts?: { cacheControl?: string; extraHeaders?: Record<string, string> },
  ) => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const size = stat.size;
    const baseHeaders: Record<string, string> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
      'Cache-Control': opts?.cacheControl ?? (ext === '.html' || ext === '.htm' ? 'no-store' : 'private, max-age=300'),
      ...(opts?.extraHeaders ?? {}),
    };

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
    if (rangeHeader && (req.method === 'GET' || req.method === 'HEAD')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (!match || (match[1] === '' && match[2] === '') || size === 0) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      let start: number;
      let end: number;
      if (match[1] === '') {
        const suffix = Number(match[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || end >= size) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(end - start + 1),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Read error');
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': String(size),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Read error');
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  };

  type PreviewRoute =
    | { kind: 'proxy'; target: PreviewTarget | null; forwardPath: string }
    | { kind: 'redirect'; location: string; projectId: string }
    | { kind: 'forbidden'; reason: string };

  const resolvePreviewRoute = (req: http.IncomingMessage): PreviewRoute | null => {
    const rawHost = String(req.headers.host ?? '')
      .split(':')[0]
      .toLowerCase();
    const rawUrl = req.url ?? '/';
    if (previewHost && rawHost === previewHost) {
      return { kind: 'proxy', target: resolvePreviewTarget(), forwardPath: rawUrl };
    }
    const matched = matchPreviewPath(rawUrl);
    if (matched) {
      if (previewHost) {
        return {
          kind: 'redirect',
          projectId: matched.projectId,
          location: `https://${previewHost}${matched.strippedPath}`,
        };
      }
      if (!isLoopbackHost(host)) {
        return {
          kind: 'forbidden',
          reason: 'Path-based /preview/ is disabled without RELAY_PREVIEW_HOST to preserve origin isolation.',
        };
      }
      return { kind: 'proxy', target: resolvePreviewTarget(matched.projectId), forwardPath: matched.strippedPath };
    }
    return null;
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      // Local loopback systemd/updater health check endpoint
      const remoteAddr = req.socket.remoteAddress ?? '';
      const fromLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      if (url.pathname === '/api/health' && fromLoopback) {
        const snapshot = health();
        res.writeHead(snapshot.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(snapshot));
        return;
      }

      // Every other route (including preview proxy & static assets) requires Cloudflare Access verification
      const checked = await auth.verifyRequest(req);
      if (!checked.ok) {
        res.writeHead(checked.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: checked.reason }));
        return;
      }

      // Preview proxy (host-header or `/preview/<projectId>/` redirect/isolation)
      const preview = resolvePreviewRoute(req);
      if (preview) {
        if (preview.kind === 'redirect') {
          if (withRelayHome(() => listProjects()).some((p) => p.id === preview.projectId)) {
            activePreviewProjectId = preview.projectId;
          }
          res.writeHead(302, { Location: preview.location, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        if (preview.kind === 'forbidden') {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(preview.reason);
          return;
        }
        proxyPreviewHttp(req, res, preview.target, preview.forwardPath);
        return;
      }

      if (url.pathname === '/api/health') {
        const snapshot = health();
        res.writeHead(snapshot.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(snapshot));
        return;
      }

      if (url.pathname === '/api/server/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(await serverStatus()));
        return;
      }

      if (url.pathname === '/api/logs' && req.method === 'GET') {
        const source = url.searchParams.get('source') === 'project' ? 'project' : 'server';
        const requestedLines = Number(url.searchParams.get('lines') ?? '200');
        const limit = Number.isFinite(requestedLines) ? Math.max(10, Math.min(500, Math.floor(requestedLines))) : 200;
        if (source === 'server') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: true, source: 'server', lines: serverLogRing.slice(-limit) }));
          return;
        }
        const pid = (url.searchParams.get('projectId') ?? '').trim();
        const listed = withRelayHome(() => listProjects());
        const target = pid ? listed.find((p) => p.id === pid) : listed[0];
        const logFile = target
          ? path.join(withRelayHome(() => projectHome(target.id)), 'relay.log')
          : path.join(homeDir, 'global', 'relay.log');
        const lines = readTailLines(logFile, limit);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, source: 'project', projectId: target?.id ?? null, projectName: target?.name ?? 'global', lines }));
        return;
      }

      if (url.pathname === '/api/projects/browse' && req.method === 'GET') {
        const rel = url.searchParams.get('path') ?? '';
        const addedRoots = new Set(withRelayHome(() => listProjects()).map((p) => p.root));
        const browsed = browseProjectsDir(projectsRoot(), rel, addedRoots);
        if (!browsed.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: browsed.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...browsed.result }));
        return;
      }

      if (url.pathname === '/api/projects/mkdir' && req.method === 'POST') {
        if (req.headers['x-relay-action'] !== '1') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'Missing X-Relay-Action header.' }));
          return;
        }
        const body = await readJsonBody(req);
        const parentRel = typeof body?.parentRel === 'string' ? body.parentRel : '';
        const name = typeof body?.name === 'string' ? body.name : '';
        const created = createJailedFolder(projectsRoot(), parentRel, name);
        if (!created.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: created.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, fullPath: created.fullPath, relPath: created.relPath }));
        return;
      }

      if (url.pathname === '/api/projects/clone' && req.method === 'POST') {
        if (req.headers['x-relay-action'] !== '1') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'Missing X-Relay-Action header.' }));
          return;
        }
        const body = await readJsonBody(req);
        const repoInput = typeof body?.url === 'string' ? body.url : '';
        const folderName = typeof body?.folderName === 'string' ? body.folderName : '';
        const parsedTarget = parseGitHubCloneTarget(repoInput, folderName);
        if (!parsedTarget.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: parsedTarget.error }));
          return;
        }
        const rootDir = projectsRoot();
        const targetDir = path.join(rootDir, parsedTarget.folderName);
        if (fs.existsSync(targetDir)) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: `Folder "${parsedTarget.folderName}" already exists in Development. Pick another name or add it from Browse.` }));
          return;
        }
        log('info', 'cloning GitHub repository', { url: parsedTarget.cloneUrl, target: targetDir });
        try {
          await execFileAsync('git', ['clone', '--', parsedTarget.cloneUrl, targetDir], {
            timeout: 180_000,
            maxBuffer: 8 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          });
        } catch (err) {
          try {
            fs.rmSync(targetDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup error
          }
          const stderr = typeof (err as { stderr?: unknown })?.stderr === 'string' ? (err as { stderr: string }).stderr.trim() : '';
          const msg = stderr || (err instanceof Error ? err.message : 'git clone failed.');
          log('warn', 'git clone failed', { url: parsedTarget.cloneUrl, message: msg.slice(0, 300) });
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: msg.slice(0, 400) }));
          return;
        }
        const added = addProjectFolder(targetDir);
        if (!added.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: added.problem }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, project: added.entry, url: `/p/${encodeURIComponent(added.entry.id)}` }));
        return;
      }

      if (url.pathname === '/api/server/update' && req.method === 'POST') {
        if (req.headers['x-relay-action'] !== '1') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: 'Missing X-Relay-Action header.' }));
          return;
        }
        if (updateInProgress) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: 'An update is already in progress.' }));
          return;
        }
        updateInProgress = true;
        try {
          const result = await triggerUpdaterApply();
          res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(result));
        } finally {
          updateInProgress = false;
        }
        return;
      }

      if (url.pathname === '/sw.js' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Service-Worker-Allowed': '/',
        });
        res.end(renderServiceWorker(assetTag));
        return;
      }

      // Loopback HTML mock-up proxy (`/api/page/<port>/<48-hex-token>/...` for `host.viewer.inRelay` iframes)
      if (url.pathname.startsWith('/api/page/')) {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET' });
          res.end('Method not allowed');
          return;
        }
        const pageMatch = /^\/api\/page\/(\d{4,5})\/([0-9a-f]{48}\/.*)$/.exec(url.pathname);
        if (!pageMatch) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const portNum = Number(pageMatch[1]);
        if (portNum < 1024 || portNum > 65535 || portNum === actualPort || (updaterPort > 0 && portNum === updaterPort)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        proxyPreviewHttp(req, res, { projectId: 'page', projectName: 'Preview', url: `http://127.0.0.1:${portNum}` }, `/${pageMatch[2]}${url.search}`);
        return;
      }

      if (url.pathname === '/api/push/key' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, publicKey: webPush.publicKey }));
        return;
      }

      if ((url.pathname === '/api/push/subscribe' || url.pathname === '/api/push/unsubscribe') && req.method === 'POST') {
        if (req.headers['x-relay-action'] !== '1') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: 'Missing X-Relay-Action header.' }));
          return;
        }
        const body = await readJsonBody(req);
        if (!body) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, message: 'Invalid JSON body.' }));
          return;
        }
        if (url.pathname === '/api/push/subscribe') {
          const result = webPush.subscribe(body as unknown as PushSubscriptionRecord);
          res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } else {
          const removed = typeof body.endpoint === 'string' ? webPush.unsubscribe(body.endpoint) : false;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, removed }));
        }
        return;
      }

      if (url.pathname === '/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'private, max-age=300' });
        res.end(
          JSON.stringify({
            name: 'Relay',
            short_name: 'Relay',
            start_url: '/',
            display: 'standalone',
            background_color: '#12131a',
            theme_color: '#12131a',
            icons: [
              { src: '/resources/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
              { src: '/resources/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            ],
          }),
        );
        return;
      }

      if (url.pathname.startsWith('/api/file/')) {
        const fakeUrl = `relay-file://local${url.pathname.slice('/api/file'.length)}`;
        const resolved = resolveRelayFile(fakeUrl, {
          appRoot: installRoot,
          relayHome: homeDir,
          projects: withRelayHome(() => listProjects()),
        });
        if (!resolved.ok) {
          res.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(resolved.status === 404 ? 'Not found' : 'Forbidden');
          return;
        }
        const ext = path.extname(resolved.file).toLowerCase();
        const extraHeaders: Record<string, string> = {
          'Content-Security-Policy': FILE_SANDBOX_CSP,
        };
        if (ext === '.html' || ext === '.htm' || ext === '.xhtml') {
          extraHeaders['Content-Disposition'] = 'attachment';
        }
        serveStaticFile(req, res, resolved.file, {
          cacheControl: ext === '.html' || ext === '.htm' || ext === '.svg' ? 'no-store' : 'private, max-age=60',
          extraHeaders,
        });
        return;
      }

      if (url.pathname.startsWith('/app/')) {
        const appDir = path.join(installRoot, 'dist', 'app');
        let relPath: string;
        try {
          relPath = decodeURIComponent(url.pathname.slice('/app/'.length));
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad request');
          return;
        }
        const target = path.resolve(appDir, relPath);
        if (!isInside(appDir, target)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const versioned = url.searchParams.get('v') === assetTag;
        serveStaticFile(req, res, target, {
          cacheControl: versioned ? 'private, max-age=31536000, immutable' : 'no-cache',
        });
        return;
      }

      if (url.pathname.startsWith('/resources/')) {
        const resDir = path.join(installRoot, 'resources');
        let relPath: string;
        try {
          relPath = decodeURIComponent(url.pathname.slice('/resources/'.length));
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad request');
          return;
        }
        const target = path.resolve(resDir, relPath);
        if (!isInside(resDir, target)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        serveStaticFile(req, res, target);
        return;
      }

      // Main SPA entry (`/` or `/p/<projectId>` or `/all`)
      if (url.pathname === '/' || url.pathname === '/all' || url.pathname.startsWith('/p/')) {
        const listed = withRelayHome(() => listProjects());
        const everyProject = url.pathname === '/all' || listed.length === 0;
        let requestedId: string | undefined;
        try {
          requestedId = url.pathname.startsWith('/p/') ? decodeURIComponent(url.pathname.slice(3).split('/')[0] ?? '') : undefined;
        } catch {
          requestedId = undefined;
        }
        const projectIdChosen = everyProject ? undefined : listed.find((p) => p.id === requestedId)?.id ?? listed[0]?.id;
        const openSection = url.searchParams.get('open') || undefined;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': BOOT_PAGE_CSP,
        });
        res.end(renderBootPage({ version, assetTag, theme: currentTheme, projectId: projectIdChosen, everyProject, open: openSection }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    })().catch((error: unknown) => {
      log('warn', 'http handler error', { message: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal server error');
    });
  });

  httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    void (async () => {
      const checked = await auth.verifyRequest(req);
      if (!checked.ok) {
        if (!socket.destroyed && socket.writable) {
          socket.write(`HTTP/1.1 ${checked.status} Unauthorized\r\nConnection: close\r\n\r\n`);
        }
        socket.destroy();
        return;
      }

      const preview = resolvePreviewRoute(req);
      if (preview) {
        if (preview.kind !== 'proxy') {
          if (!socket.destroyed && socket.writable) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          }
          socket.destroy();
          return;
        }
        proxyPreviewUpgrade(req, socket, head, preview.target, preview.forwardPath);
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname !== '/ws') {
        if (!socket.destroyed && socket.writable) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        }
        socket.destroy();
        return;
      }

      // CSWSH guard: if browser sends an Origin header, it must match our Host
      const originHeader = req.headers.origin;
      if (typeof originHeader === 'string' && originHeader.trim()) {
        let originHost = '';
        try {
          originHost = new URL(originHeader).host.toLowerCase();
        } catch {
          originHost = '';
        }
        const expectedHost = String(req.headers.host ?? '').toLowerCase();
        if (!originHost || originHost !== expectedHost) {
          if (!socket.destroyed && socket.writable) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          }
          socket.destroy();
          return;
        }
      }

      const ws = upgradeWebSocket(req, socket, head);
      if (!ws) {
        return;
      }

      const listed = withRelayHome(() => listProjects());
      const queryProject = url.searchParams.get('project');
      const initialShown = queryProject === 'all' ? 'all' : listed.find((p) => p.id === queryProject)?.id ?? listed[0]?.id ?? 'all';
      const client: ClientSession = {
        id: `c-${nextClientSeq++}`,
        ws,
        shown: initialShown,
        mainProjectId: null,
        mainPortId: null,
        extraPorts: new Map(),
      };
      clients.add(client);
      const initialMainTarget = initialShown !== 'all' ? initialShown : findFallbackEngineId();
      if (initialMainTarget) {
        attachClientMain(client, initialMainTarget);
      }
      ws.sendJson({ ch: 'shell', type: 'hello', version, assetTag });
      ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
      ws.sendJson({ ch: 'projects', value: projectsSnapshot(client.shown) });
      for (const eng of engines.values()) {
        safeSendEngine(eng, { type: 'shown', shown: true });
      }
      broadcastAttended();

      ws.onMessage((text) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        const ch = parsed.ch;
        if (ch === 'ping') {
          ws.sendJson({ ch: 'pong', at: Date.now() });
        } else if (ch === 'main') {
          let eng = client.mainProjectId ? engines.get(client.mainProjectId) : undefined;
          if (!eng || !client.mainPortId) {
            const fallback = findFallbackEngineId();
            if (fallback) {
              attachClientMain(client, fallback);
              eng = client.mainProjectId ? engines.get(client.mainProjectId) : undefined;
            }
          }
          if (!eng || !client.mainPortId) {
            handleNoEngineMain(ws, parsed.data);
            return;
          }
          forwardWithDedupe(eng, client.mainPortId, parsed.data, (resp) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'main', data: resp });
            }
          });
        } else if (ch === 'port:open' && typeof parsed.projectId === 'string') {
          const eng = engines.get(parsed.projectId);
          if (eng && !client.extraPorts.has(parsed.projectId)) {
            const pid = openVirtualPort(eng, (data) => {
              if (!ws.closed) {
                ws.sendJson({ ch: 'port', projectId: parsed.projectId, data });
              }
            });
            if (pid) {
              client.extraPorts.set(parsed.projectId, pid);
            }
          }
        } else if (ch === 'port:msg' && typeof parsed.projectId === 'string') {
          const eng = engines.get(parsed.projectId);
          const pid = client.extraPorts.get(parsed.projectId) ?? null;
          forwardWithDedupe(eng, pid, parsed.data, (resp) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'port', projectId: parsed.projectId, data: resp });
            }
          });
        } else if (ch === 'port:close' && typeof parsed.projectId === 'string') {
          const pid = client.extraPorts.get(parsed.projectId) ?? null;
          client.extraPorts.delete(parsed.projectId);
          closeVirtualPort(engines.get(parsed.projectId), pid);
        } else if (ch === 'projects:switch' && typeof parsed.to === 'string') {
          const to = parsed.to;
          client.shown = to;
          attachClientMain(client, to === 'all' ? findFallbackEngineId() : to);
          ws.sendJson({ ch: 'projects', value: projectsSnapshot(client.shown) });
        } else if (ch === 'projects:add' && typeof parsed.folder === 'string') {
          const added = addProjectFolder(parsed.folder);
          if (added.ok) {
            client.shown = added.entry.id;
            attachClientMain(client, added.entry.id);
            broadcastProjects();
            ws.sendJson({ ch: 'shell', type: 'navigate', url: `/p/${encodeURIComponent(added.entry.id)}` });
          } else {
            ws.sendJson({ ch: 'shell', type: 'say', text: added.problem });
          }
        } else if (ch === 'projects:addAgain' && typeof parsed.root === 'string') {
          const added = addProjectFolder(parsed.root);
          if (added.ok) {
            client.shown = added.entry.id;
            attachClientMain(client, added.entry.id);
            broadcastProjects();
            ws.sendJson({ ch: 'shell', type: 'navigate', url: `/p/${encodeURIComponent(added.entry.id)}` });
          }
        }
      });

      ws.onClose(() => {
        clients.delete(client);
        attachClientMain(client, null);
        for (const [pid, vpid] of client.extraPorts) {
          closeVirtualPort(engines.get(pid), vpid);
        }
        client.extraPorts.clear();
        if (clients.size === 0) {
          for (const eng of engines.values()) {
            safeSendEngine(eng, { type: 'shown', shown: false });
          }
        }
        broadcastAttended();
      });
    })().catch(() => {
      socket.destroy();
    });
  });

  const addProjectFolder = (folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string } => {
    const raw = folder.trim();
    const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    const clean = expanded && path.isAbsolute(expanded) ? path.resolve(expanded) : expanded;
    if (!clean || !path.isAbsolute(clean) || !fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) {
      return { ok: false, problem: `That folder does not exist: ${raw || '(empty)'}` };
    }
    const existingId = projectId(clean);
    const known = withRelayHome(() => listProjects()).find((one) => one.id === existingId);
    const fresh = !known && !fs.existsSync(withRelayHome(() => projectHome(existingId)));
    const entry = withRelayHome(() => addProject(clean));
    if (spawnEngines) {
      startEngine(entry, fresh);
      for (const client of clients) {
        if (!client.mainPortId || client.mainProjectId === GLOBAL_ENGINE_ID) {
          attachClientMain(client, entry.id);
        }
      }
      const globalEng = engines.get(GLOBAL_ENGINE_ID);
      if (globalEng) {
        engines.delete(GLOBAL_ENGINE_ID);
        void stopEngineChild(globalEng);
      }
    }
    if (!activePreviewProjectId) {
      activePreviewProjectId = existingId;
    }
    broadcastProjects();
    return { ok: true, entry };
  };

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  log('info', 'listening', { host, port: actualPort, projects: withRelayHome(() => listProjects()).length });

  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closing = true;
    closePromise = (async () => {
      for (const client of [...clients]) {
        client.ws.close(1001, 'Server shutting down');
      }
      clients.clear();

      const live = [...engines.values()].filter((one) => {
        if (one.restartTimer) {
          clearTimeout(one.restartTimer);
        }
        return one.child.pid !== undefined && one.child.exitCode === null && one.child.signalCode === null;
      });
      if (live.length) {
        await new Promise<void>((resolve) => {
          let left = live.length;
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            for (const one of live) {
              if (one.child.exitCode === null) {
                try {
                  one.child.kill('SIGKILL');
                } catch {
                  // (already gone)
                }
              }
            }
            resolve();
          }, 7_000);
          for (const one of live) {
            let settled = false;
            const step = () => {
              if (settled) {
                return;
              }
              settled = true;
              if (--left <= 0) {
                done();
              }
            };
            one.child.once('exit', step);
            if (!safeSendEngine(one, { type: 'quit' })) {
              step();
            }
          }
        });
      }
      engines.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    })();
    return closePromise;
  };

  return { server: httpServer, port: actualPort, host, health, addProjectFolder, close };
}
