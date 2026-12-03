import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { parse as parseJsonc } from 'jsonc-parser';
import { resolveRelayFile } from '../app/main/relayFile';
import type { ProjectEntry } from '../app/projectList';
import { THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { proxyPreviewHttp } from './previewProxy';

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

export const BOOT_PAGE_CSP = [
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

export const FILE_SANDBOX_CSP =
  "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline'";

export function readVersion(installRoot: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Content-hashed cache tag (`<version>-<8-char-sha256>`) so rebuilt bundles bust browser & SW caches automatically. */
export function computeAssetTag(installRoot: string, version: string): string {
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

export function readStartingTheme(homeDir: string): Theme {
  try {
    const raw = parseJsonc(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8')) as
      | { theme?: unknown; 'relay.theme'?: unknown }
      | undefined;
    const theme = raw?.theme ?? raw?.['relay.theme'];
    return typeof theme === 'string' && (THEMES as readonly string[]).includes(theme) ? (theme as Theme) : 'original';
  } catch {
    return 'original';
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function writeJson(res: http.ServerResponse, status: number, body: unknown, cacheControl = 'no-store'): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl });
  res.end(JSON.stringify(body));
}

export function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown> | null> {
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
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

export function renderBootPage(opts: {
  version: string;
  assetTag?: string;
  theme: Theme;
  projectId?: string;
  everyProject?: boolean;
  open?: string;
}): string {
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

export function renderServiceWorker(version: string): string {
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
  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/all' || url.pathname.startsWith('/all/') || url.pathname.startsWith('/p/') || url.pathname === '/agents' || url.pathname.startsWith('/agents/') || url.pathname === '/subscriptions' || url.pathname.startsWith('/subscriptions/') || url.pathname === '/settings' || url.pathname.startsWith('/settings/'))) {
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

const COMPRESSIBLE_EXT = new Set(['.js', '.mjs', '.css', '.svg', '.json']);
const gzipAssetCache = new Map<string, { mtimeMs: number; size: number; gz: Buffer }>();

function getCachedGzip(filePath: string, stat: fs.Stats): Buffer | null {
  if (stat.size < 1024 || stat.size > 4 * 1024 * 1024) {
    return null;
  }
  const hit = gzipAssetCache.get(filePath);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.gz;
  }
  try {
    const gz = zlib.gzipSync(fs.readFileSync(filePath), { level: 6 });
    if (gzipAssetCache.size >= 32) {
      const oldest = gzipAssetCache.keys().next().value;
      if (oldest) {
        gzipAssetCache.delete(oldest);
      }
    }
    gzipAssetCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, gz });
    return gz;
  } catch {
    return null;
  }
}

export function serveStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  opts?: { cacheControl?: string; extraHeaders?: Record<string, string> },
): void {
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
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
    return;
  }

  const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
  if (acceptsGzip && COMPRESSIBLE_EXT.has(ext)) {
    const gz = getCachedGzip(filePath, stat);
    if (gz && gz.length < size) {
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Encoding': 'gzip',
        Vary: 'Accept-Encoding',
        'Content-Length': String(gz.length),
      });
      res.end(req.method === 'HEAD' ? undefined : gz);
      return;
    }
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': String(size) });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
    }
    res.end();
  });
  stream.pipe(res);
}

export interface StaticAssetsContext {
  installRoot: string;
  homeDir: string;
  version: string;
  assetTag: string;
  getTheme(): Theme;
  getActualPort(): number;
  updaterPort: number;
  listProjects(): ProjectEntry[];
}

/** Whether a request pathname belongs to the client-side React Router SPA shell. */
export function isSpaRoute(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname === '/all' ||
    pathname.startsWith('/all/') ||
    pathname.startsWith('/p/') ||
    pathname === '/agents' ||
    pathname.startsWith('/agents/') ||
    pathname === '/subscriptions' ||
    pathname.startsWith('/subscriptions/') ||
    pathname === '/settings' ||
    pathname.startsWith('/settings/')
  );
}

/** Handles PWA/static/file/page/SPA routes; returns `true` when the request was handled. */
export function handleStaticAssetRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: StaticAssetsContext,
): boolean {
  if (url.pathname === '/sw.js' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/',
    });
    res.end(renderServiceWorker(ctx.assetTag));
    return true;
  }

  // Loopback HTML mock-up proxy (`/api/page/<port>/<48-hex-token>/...` for `host.viewer.inRelay` iframes)
  if (url.pathname.startsWith('/api/page/')) {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET' });
      res.end('Method not allowed');
      return true;
    }
    const pageMatch = /^\/api\/page\/(\d{4,5})\/([0-9a-f]{48}\/.*)$/.exec(url.pathname);
    if (!pageMatch) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }
    const portNum = Number(pageMatch[1]);
    if (portNum < 1024 || portNum > 65535 || portNum === ctx.getActualPort() || (ctx.updaterPort > 0 && portNum === ctx.updaterPort)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }
    proxyPreviewHttp(req, res, { projectId: 'page', projectName: 'Preview', url: `http://127.0.0.1:${portNum}` }, `/${pageMatch[2]}${url.search}`);
    return true;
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
    return true;
  }

  if (url.pathname.startsWith('/api/file/')) {
    const fakeUrl = `relay-file://local${url.pathname.slice('/api/file'.length)}`;
    const resolved = resolveRelayFile(fakeUrl, {
      appRoot: ctx.installRoot,
      relayHome: ctx.homeDir,
      projects: ctx.listProjects(),
    });
    if (!resolved.ok) {
      res.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(resolved.status === 404 ? 'Not found' : 'Forbidden');
      return true;
    }
    const ext = path.extname(resolved.file).toLowerCase();
    const extraHeaders: Record<string, string> = { 'Content-Security-Policy': FILE_SANDBOX_CSP };
    if (ext === '.html' || ext === '.htm' || ext === '.xhtml') {
      extraHeaders['Content-Disposition'] = 'attachment';
    }
    serveStaticFile(req, res, resolved.file, {
      cacheControl: ext === '.html' || ext === '.htm' || ext === '.svg' ? 'no-store' : 'private, max-age=60',
      extraHeaders,
    });
    return true;
  }

  if (url.pathname.startsWith('/app/')) {
    const appDir = path.join(ctx.installRoot, 'dist', 'app');
    let relPath: string;
    try {
      relPath = decodeURIComponent(url.pathname.slice('/app/'.length));
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return true;
    }
    const target = path.resolve(appDir, relPath);
    if (!isInside(appDir, target)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }
    const versioned = url.searchParams.get('v') === ctx.assetTag || /\.chunk\.js$/.test(url.pathname);
    serveStaticFile(req, res, target, {
      cacheControl: versioned ? 'private, max-age=31536000, immutable' : 'no-cache',
    });
    return true;
  }

  if (url.pathname.startsWith('/resources/')) {
    const resDir = path.join(ctx.installRoot, 'resources');
    let relPath: string;
    try {
      relPath = decodeURIComponent(url.pathname.slice('/resources/'.length));
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return true;
    }
    const target = path.resolve(resDir, relPath);
    if (!isInside(resDir, target)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return true;
    }
    serveStaticFile(req, res, target);
    return true;
  }

  if (url.pathname === '/terminal' || url.pathname.startsWith('/terminal/')) {
    // Raw-host terminal is routed directly by Cloudflare Tunnel to homeserver (bypassing relay-dev VM).
    // If relay-server receives /terminal/*, the tunnel route is not configured yet — never serve SPA recursively.
    const msg = 'Host terminal is not routed to homeserver in Cloudflare Tunnel yet.';
    if (url.pathname === '/terminal/health') {
      writeJson(res, 503, { ok: false, configured: false, error: msg });
    } else {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(msg);
    }
    return true;
  }

  if (isSpaRoute(url.pathname)) {
    const listed = ctx.listProjects();
    const isAllRoute = url.pathname === '/all' || url.pathname.startsWith('/all/');
    const everyProject = isAllRoute || listed.length === 0;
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
    res.end(renderBootPage({ version: ctx.version, assetTag: ctx.assetTag, theme: ctx.getTheme(), projectId: projectIdChosen, everyProject, open: openSection }));
    return true;
  }

  return false;
}
