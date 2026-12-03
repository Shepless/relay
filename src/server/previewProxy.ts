import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as path from 'node:path';
import * as tls from 'node:tls';
import type { Duplex } from 'node:stream';

/** Reads a project's declared dev product URL from `<homeDir>/projects/<id>/records/run.json`. */
export function readProjectPreviewUrl(entryId: string, homeDir: string): string | null {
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

/**
 * Single-port Live Product Preview reverse proxy for `relay-server`.
 * Routes HTTP and WebSocket traffic for `Host: <previewHost>` or `/preview/<projectId>/...`
 * strictly to loopback dev product URLs (`127.0.0.1` / `localhost` / `::1`) inside the VM.
 */

export interface PreviewTarget {
  projectId: string;
  projectName: string;
  url: string;
}

/** Validates that a target URL is strictly loopback `http:` or `https:` (prevents SSRF). */
export function parseLoopbackTarget(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Extracts a `/preview/<projectId>/...` prefix if present, returning `{ projectId, strippedPath }`. */
export function matchPreviewPath(rawUrl: string): { projectId: string; strippedPath: string } | null {
  const match = /^\/preview\/([A-Za-z0-9._-]+)(\/.*)?$/.exec(rawUrl);
  if (!match) {
    return null;
  }
  return { projectId: match[1], strippedPath: match[2] || '/' };
}

function offlineHtml(projectName: string, reason: string): string {
  const safe = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(projectName)} — Not running</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#12131a;color:#e8eaf0;font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;padding:24px}.card{max-width:440px;padding:24px;border-radius:12px;background:#1a1c26;border:1px solid #2b2f40}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#a7aec0}</style></head><body><div class="card"><h1>${safe(projectName)} isn't running</h1><p>${safe(reason)}</p></div></body></html>`;
}

/** Removes Cloudflare Access session cookies (`CF_Authorization`, `CF_AppSession`) so previewed dev apps never receive them. */
export function stripSensitiveCookies(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const kept = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) {
        return false;
      }
      const name = part.split('=')[0]?.trim().toLowerCase() ?? '';
      return name !== 'cf_authorization' && name !== 'cf_appsession';
    });
  return kept.length ? kept.join('; ') : undefined;
}

/** Proxies an HTTP request to a validated loopback product URL. */
export function proxyPreviewHttp(req: http.IncomingMessage, res: http.ServerResponse, target: PreviewTarget | null, forwardPath: string): void {
  if (!target) {
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(offlineHtml('Product preview', 'Start the product from Relay’s Run screen, then refresh this page.'));
    return;
  }
  const upstream = parseLoopbackTarget(target.url);
  if (!upstream) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Preview proxy only allows loopback product URLs.');
    return;
  }

  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  headers.host = upstream.host;
  delete headers['cf-access-jwt-assertion'];
  delete headers['cf-access-client-id'];
  delete headers['cf-access-client-secret'];
  const cleanCookie = stripSensitiveCookies(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined);
  if (cleanCookie) {
    headers.cookie = cleanCookie;
  } else {
    delete headers.cookie;
  }

  const port = Number(upstream.port) || (upstream.protocol === 'https:' ? 443 : 80);
  const client = upstream.protocol === 'https:' ? https : http;
  const proxyReq = client.request(
    {
      hostname: upstream.hostname === 'localhost' ? '127.0.0.1' : upstream.hostname.replace(/^\[|\]$/g, ''),
      port,
      method: req.method,
      path: forwardPath,
      headers,
      ...(upstream.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
    },
    (proxyRes) => {
      const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      // Never forward upstream Set-Cookie headers onto Relay or preview origins
      delete outHeaders['set-cookie'];
      res.writeHead(proxyRes.statusCode ?? 502, outHeaders);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(offlineHtml(target.projectName, 'Could not reach the running product. Check Relay’s Run screen to make sure it is started.'));
    } else {
      res.end();
    }
  });
  req.pipe(proxyReq);
}

/** Tunnels a WebSocket upgrade request to a validated loopback product URL (e.g. Vite HMR / app sockets). */
export function proxyPreviewUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, target: PreviewTarget | null, forwardPath: string): void {
  const upstream = target ? parseLoopbackTarget(target.url) : null;
  if (!upstream) {
    if (!socket.destroyed && socket.writable) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    }
    socket.destroy();
    return;
  }
  const port = Number(upstream.port) || (upstream.protocol === 'https:' ? 443 : 80);
  const host = upstream.hostname === 'localhost' ? '127.0.0.1' : upstream.hostname.replace(/^\[|\]$/g, '');
  const onConnect = () => {
    const lines = [`${req.method ?? 'GET'} ${forwardPath} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'cf-access-jwt-assertion' || lower === 'cf-access-client-id' || lower === 'cf-access-client-secret') {
        continue;
      }
      if (lower === 'cookie') {
        const cleanCookie = stripSensitiveCookies(v);
        if (cleanCookie) {
          lines.push(`${k}: ${cleanCookie}`);
        }
        continue;
      }
      lines.push(`${k}: ${v}`);
    }
    lines.push(`Host: ${upstream.host}`, '', '');
    upstreamSocket.write(lines.join('\r\n'));
    if (head.length) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  };
  const upstreamSocket: Duplex =
    upstream.protocol === 'https:'
      ? tls.connect({ port, host, rejectUnauthorized: false, servername: upstream.hostname }, onConnect)
      : net.connect(port, host, onConnect);
  upstreamSocket.on('error', () => {
    if (!socket.destroyed && socket.writable) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    }
    socket.destroy();
  });
  socket.on('error', () => upstreamSocket.destroy());
}
