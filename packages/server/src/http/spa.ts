// The web app's shell: the built files under the web folder, and `index.html` for any page the app routes itself, so
// the app, `/api/*` and `/ws` are served from one origin. `/api/*` and `/preview/*` paths no route has stay JSON 404s.
import type { ReadStream } from 'node:fs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from 'node:zlib';
import { monogramIcon } from './monogram-icon';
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

/** Asset types worth compressing; images and fonts are compressed already. */
const COMPRESSIBLE = new Set(['.js', '.mjs', '.css', '.json', '.map', '.svg', '.txt', '.html', '.webmanifest']);
/** Smaller files gain nothing from compression. */
const MIN_COMPRESS_BYTES = 1024;
/** Assets up to this size are compressed once at full strength and kept; larger ones are compressed as they stream. */
const MAX_CACHED_BYTES = 2 * 1024 * 1024;
/** How many compressed assets are kept; the oldest goes first. */
const CACHED_ASSETS = 64;

/** Paths that belong to the server, never to the app: an unknown one is a JSON 404, not the shell. */
const SERVER_PATHS = /^\/(?:api|preview)(?:\/|$)/;

/** The built files the contract names (`/assets/*`, `/sw.js`, `/manifest.json`): each is the file, or 404. */
export function spaRoutes(webDir: string): RouteHandlers {
  const root = realRootOf(webDir);
  const compressed = new CompressedAssets();
  return {
    '/assets/*': async ({ req, res }) => sendAsset(req, res, await builtFile(root, req), compressed),
    // the worker may control the whole origin although it is a single file at the root
    '/sw.js': async ({ req, res }) => sendFile(req, res, await builtFile(root, req), REVALIDATE, { 'service-worker-allowed': '/' }),
    '/manifest.json': async ({ req, res }) =>
      sendFile(req, res, await builtFile(root, req), REVALIDATE, { 'content-type': 'application/manifest+json' }),
  };
}

/** The router's fallback: any other built file, else the shell for a page the app routes itself. */
export function spaFallback(webDir: string) {
  const root = realRootOf(webDir);
  return (req: IncomingMessage, res: ServerResponse): Promise<void> => serveShell(root, req, res);
}

/** The web folder with its links resolved: null when it does not exist, so every file is a 404. */
type RealRoot = () => Promise<string | null>;

/**
 * Resolves the web folder once it is found, and keeps it; a missing folder or a failed look is not kept, so the next
 * request looks again (a web app built after startup is served without a restart).
 */
function realRootOf(webDir: string): RealRoot {
  let found: Promise<string | null> | undefined;
  return () => {
    if (found) return found;
    const looking = realpath(resolve(webDir)).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    found = looking;
    looking.then(
      (root) => {
        if (root === null && found === looking) found = undefined;
      },
      () => {
        if (found === looking) found = undefined;
      },
    );
    return looking;
  };
}

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

async function serveShell(root: RealRoot, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? '/', 'http://relay');
  if ((req.method !== 'GET' && req.method !== 'HEAD') || SERVER_PATHS.test(pathname)) throw new HttpError(404, 'Not found');
  if (pathname.startsWith('/icons/monogram/')) return sendMonogram(req, res);
  const parts = pathParts(req);
  const asked = parts.length > 0 ? await fileAt(root, parts) : null;
  if (asked !== null) return sendFile(req, res, asked, REVALIDATE);
  const shell = await fileAt(root, ['index.html']);
  if (shell === null) throw new HttpError(404, 'The web app is not built');
  return sendFile(req, res, shell, REVALIDATE);
}

/** A drawn icon, never a file: read from the raw `req.url`, so only the exact path names one. */
function sendMonogram(req: IncomingMessage, res: ServerResponse): void {
  const png = monogramIcon((req.url ?? '').split('?', 1)[0] ?? '');
  if (png === null) throw new HttpError(404, 'Not found');
  res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length), 'cache-control': IMMUTABLE, 'x-content-type-options': 'nosniff' });
  res.end(req.method === 'HEAD' ? undefined : png);
}

/** The built file the request names; a missing one is 404, never the shell (a stale page must not run HTML as script). */
async function builtFile(root: RealRoot, req: IncomingMessage): Promise<Found> {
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
  readonly mtimeMs: number;
}

/**
 * The regular file at `parts` under `root`, links resolved, with its size; null when there is none or a link leads out of
 * `root` (the web folder may hold links, but only to its own files). Any other failure to look is thrown.
 */
async function fileAt(root: RealRoot, parts: readonly string[]): Promise<Found | null> {
  const realRoot = await root();
  if (realRoot === null) return null;
  try {
    const path = await realpath(join(realRoot, ...parts));
    const inside = relative(realRoot, path);
    if (inside === '..' || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) return null;
    const found = await stat(path);
    return found.isFile() ? { path, size: found.size, mtimeMs: found.mtimeMs } : null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Opens the file before headers are sent so EACCES/ENOENT yields a clean JSON 500 instead of resetting an open response. */
async function openReadStream(path: string): Promise<ReadStream> {
  const handle = await open(path, 'r');
  try {
    return handle.createReadStream({ autoClose: true });
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * A file checked with the server on each load (the shell above all), tagged by its size and modification time so an
 * unchanged one is answered `304` with no body.
 */
async function sendFile(req: IncomingMessage, res: ServerResponse, file: Found, cacheControl: string, extra: Readonly<Record<string, string>> = {}): Promise<void> {
  const etag = `W/"${file.size.toString(16)}-${Math.trunc(file.mtimeMs).toString(16)}"`;
  const headers = { 'cache-control': cacheControl, etag, 'x-content-type-options': 'nosniff', ...extra };
  if (req.headers['if-none-match']?.split(',').some((tag) => tag.trim() === etag)) {
    res.writeHead(304, headers).end();
    return;
  }
  const responseHeaders = { 'content-type': typeOf(file), ...headers, 'content-length': String(file.size) };
  if (req.method === 'HEAD' || file.size === 0) {
    res.writeHead(200, responseHeaders).end();
    return;
  }
  const stream = await openReadStream(file.path);
  res.writeHead(200, responseHeaders);
  // a dropped connection or a failed read destroys both ends, so the file is closed either way
  pipeline(stream, res, () => undefined);
}

const typeOf = (file: Found): string => TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream';

type Encoding = 'br' | 'gzip';

/** A hashed asset, compressed when the browser takes it and its type gains from it; kept for good by the browser. */
async function sendAsset(req: IncomingMessage, res: ServerResponse, file: Found, compressed: CompressedAssets): Promise<void> {
  const compressible = COMPRESSIBLE.has(extname(file.path).toLowerCase()) && file.size >= MIN_COMPRESS_BYTES;
  const encoding = compressible ? encodingFor(req.headers['accept-encoding']) : null;
  if (encoding === null) {
    if (compressible) res.setHeader('vary', 'Accept-Encoding');
    return sendFile(req, res, file, IMMUTABLE);
  }
  const headers = {
    'content-type': typeOf(file),
    'content-encoding': encoding,
    vary: 'Accept-Encoding',
    'cache-control': IMMUTABLE,
    'x-content-type-options': 'nosniff',
  };
  if (file.size > MAX_CACHED_BYTES) {
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end();
      return;
    }
    const stream = await openReadStream(file.path);
    res.writeHead(200, headers);
    const compress = encoding === 'br' ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : createGzip();
    pipeline(stream, compress, res, () => undefined);
    return;
  }
  const body = await compressed.get(file, encoding);
  res.writeHead(200, { ...headers, 'content-length': String(body.length) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** The encoding the browser takes, brotli first; null when it takes neither (`q=0` refuses one). */
function encodingFor(accept: string | undefined): Encoding | null {
  const taken = new Set<string>();
  for (const item of (accept ?? '').split(',')) {
    const [name = '', ...params] = item.split(';').map((part) => part.trim().toLowerCase());
    if (!params.some((param) => /^q=0(?:\.0*)?$/.test(param))) taken.add(name);
  }
  if (taken.has('br')) return 'br';
  return taken.has('gzip') ? 'gzip' : null;
}

const brotli = promisify(brotliCompress);
/** A moderate quality: nearly the size of the slowest (11) for JS and CSS, at a small fraction of the time. */
const BROTLI_CACHED = { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } };
const gzipped = promisify(gzip);

/** Small assets compressed once (off the event loop), at most `CACHED_ASSETS`; a changed file is compressed afresh. */
class CompressedAssets {
  private readonly byKey = new Map<string, Promise<Buffer>>();

  get(file: Found, encoding: Encoding): Promise<Buffer> {
    const key = `${encoding}:${file.size}:${file.mtimeMs}:${file.path}`;
    let body = this.byKey.get(key);
    if (!body) {
      body = readFile(file.path).then((raw) => (encoding === 'br' ? brotli(raw, BROTLI_CACHED) : gzipped(raw, { level: 9 })));
      this.byKey.set(key, body);
      body.catch(() => this.byKey.delete(key)); // a failed read is tried again by the next request, not kept
      if (this.byKey.size > CACHED_ASSETS) this.byKey.delete(this.byKey.keys().next().value as string);
    }
    return body;
  }
}
