import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { resolveRelayFile } from '../app/main/relayFile';
import type { ProjectEntry } from '../app/projectList';
import type { Theme } from '../shared/contracts/webviewProtocol';
import { BOOT_PAGE_CSP, isSpaRoute, renderBootPage, renderServiceWorker } from './bootPage';
import { proxyPreviewHttp } from './previewProxy';
import { isInside, serveStaticFile } from './staticFiles';

export { BOOT_PAGE_CSP, isSpaRoute, readStartingTheme, renderBootPage, renderServiceWorker } from './bootPage';
export { serveStaticFile } from './staticFiles';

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
