// The web app's shell: the built files under the web folder, and `index.html` for any page the app routes itself, so
// the app, `/api/*` and `/ws` are served from one origin. `/api/*` and `/preview/*` paths no route has stay JSON 404s.
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { HttpError, type RouteHandlers } from './router';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

/** Vite names every file under `/assets/` by its content, so a browser may keep it for good. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** Everything else (the shell above all) is checked with the server on each load, so a new build is picked up. */
const REVALIDATE = 'no-cache';

/** Paths that belong to the server, never to the app: an unknown one is a JSON 404, not the shell. */
const SERVER_PATHS = /^\/(?:api|preview)(?:\/|$)/;

/** The built files the contract names (`/assets/*`, `/sw.js`, `/manifest.json`): each is the file, or 404. */
export function spaRoutes(webDir: string): RouteHandlers {
  const root = resolve(webDir);
  return {
    '/assets/*': async ({ req, res }) => sendFile(req, res, await builtFile(root, req), IMMUTABLE),
    '/sw.js': async ({ req, res }) => sendFile(req, res, await builtFile(root, req), REVALIDATE),
    '/manifest.json': async ({ req, res }) => sendFile(req, res, await builtFile(root, req), REVALIDATE),
  };
}

/** The router's fallback: any other built file, else the shell for a page the app routes itself. */
export function spaFallback(webDir: string) {
  const root = resolve(webDir);
  return (req: IncomingMessage, res: ServerResponse): Promise<void> => serveShell(root, req, res);
}

async function serveShell(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? '/', 'http://relay');
  if ((req.method !== 'GET' && req.method !== 'HEAD') || SERVER_PATHS.test(pathname)) throw new HttpError(404, 'Not found');
  const parts = pathParts(req);
  const asked = parts.length > 0 ? await fileAt(root, parts) : null;
  if (asked !== null) return sendFile(req, res, asked, REVALIDATE);
  const shell = await fileAt(root, ['index.html']);
  if (shell === null) throw new HttpError(404, 'The web app is not built');
  sendFile(req, res, shell, REVALIDATE);
}

/** The built file the request names; a missing one is 404, never the shell (a stale page must not run HTML as script). */
async function builtFile(root: string, req: IncomingMessage): Promise<Found> {
  const found = await fileAt(root, pathParts(req));
  if (found === null) throw new HttpError(404, 'Not found');
  return found;
}

/**
 * The request path's parts, decoded; 400 when one could lead anywhere but one step down (`..`, `.`, plain or encoded,
 * a slash or backslash hidden by encoding, a NUL) or cannot be decoded. Read from the raw `req.url`, because `new URL`
 * folds `..` and `%2e%2e` parts away before they could be seen.
 */
function pathParts(req: IncomingMessage): string[] {
  const path = (req.url ?? '/').split(/[?#]/, 1)[0] ?? '';
  if (!path.startsWith('/')) throw new HttpError(400, 'The path is not valid');
  const parts: string[] = [];
  for (const raw of path.split('/')) {
    if (raw === '') continue;
    let part: string;
    try {
      part = decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, 'The path is not valid');
    }
    if (part === '..' || part === '.' || /[/\\\0]/.test(part)) throw new HttpError(400, 'The path is not valid');
    parts.push(part);
  }
  return parts;
}

interface Found {
  readonly path: string;
  readonly size: number;
}

/**
 * The regular file at `parts` under `root`, links resolved, with its size; null when there is none or a link leads out of
 * `root` (the web folder may hold links, but only to its own files). Any other failure to look is thrown.
 */
async function fileAt(root: string, parts: readonly string[]): Promise<Found | null> {
  try {
    const realRoot = await realpath(root);
    const path = await realpath(join(realRoot, ...parts));
    const inside = relative(realRoot, path);
    if (inside === '..' || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) return null;
    const found = await stat(path);
    return found.isFile() ? { path, size: found.size } : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function sendFile(req: IncomingMessage, res: ServerResponse, file: Found, cacheControl: string): void {
  res.writeHead(200, {
    'content-type': TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
    'content-length': String(file.size),
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD' || file.size === 0) {
    res.end();
    return;
  }
  // a dropped connection or a failed read destroys both ends, so the file is closed either way
  pipeline(createReadStream(file.path), res, () => undefined);
}
