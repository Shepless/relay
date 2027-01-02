// `GET /api/file/<projectId>/<path>`: a project's file, served by byte range, or a folder's entries or a name search.
// `GET /api/file/<projectId>@uploads/<name>`: a file the owner attached in the project's chat, served the same way;
// `<projectId>@records/<path>` likewise serves the reports and designs agents keep in the project's records folder.
// `HEAD` answers the same headers (type, length, ranges, download name) without reading the file or the folder.
// Never a full-tree crawl: version control, dependencies and build caches are skipped, and a search stops at its cap and says so.
import { createReadStream } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { basename, extname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { HttpError, json, type RouteContext } from './router';

/** Folders no file read, listing or search goes into. */
const SKIPPED = new Set(['.git', 'node_modules', '.cache', '.next', '.turbo', '.vite', '.parcel-cache', 'dist', 'build', 'coverage', '__pycache__', '.venv']);
/** At most this many matches are answered, and at most this many entries looked at, however large the project. */
const SEARCH_RESULTS = 200;
const SEARCH_VISITS = 20_000;

/** A folder of the project's, by its id; null when there is no such project. */
type ProjectRoot = (projectId: string) => string | null;

/** The project's own folders a path may name by `<projectId>@<folder>` in place of the project's folder, by folder. */
type ProjectFolders = Readonly<Record<string, ProjectRoot>>;

/** Files under the project's folder (`rootOf`) or, by `<projectId>@<folder>`, under one of its `folders` (uploads, records). */
export function fileRoute(rootOf: ProjectRoot, folders: ProjectFolders) {
  return async ({ req, res, rest, query }: RouteContext): Promise<void> => {
    const [first = '', ...parts] = rest.split('/');
    const root = rootNamed(first, rootOf, folders);
    const { realRoot, path } = await resolveInside(root, parts.filter((part) => part !== ''));
    const found = await stat(path);
    if (found.isDirectory()) {
      if (req.method === 'HEAD') return void res.writeHead(200, { 'content-type': 'application/json' }).end();
      const q = query.get('q');
      return json(res, 200, q ? await search(realRoot, path, q.toLowerCase()) : { entries: await list(path) });
    }
    if (!found.isFile()) throw new HttpError(404, 'Not a file');
    const validators = {
      etag: `W/"${found.size.toString(16)}-${Math.floor(found.mtimeMs).toString(16)}"`,
      'last-modified': new Date(found.mtimeMs).toUTCString(),
      'cache-control': 'private, max-age=60',
    };
    if (matches(req.headers['if-none-match'], validators.etag)) {
      return void res.writeHead(304, { ...validators, ...SAFE_HEADERS }).end();
    }
    serveRange(res, path, found.size, req.headers.range, req.method === 'HEAD', {
      ...validators,
      'content-type': mimeOf(path),
      ...(query.get('download') === '1' ? { 'content-disposition': attachment(path) } : {}),
    });
  };
}

/** Whether an `If-None-Match` header names this tag (weakly, as a cache revalidates), or is `*`. */
const matches = (header: string | undefined, etag: string): boolean =>
  header !== undefined && header.split(',').some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''));

/** The folder a path's first part names: the project's own (`<projectId>`) or one of its `folders` (`<projectId>@<folder>`). */
function rootNamed(first: string, rootOf: ProjectRoot, folders: ProjectFolders): string {
  const at = first.indexOf('@');
  const projectId = at === -1 ? first : first.slice(0, at);
  const folder = first.slice(at + 1);
  const root = (at === -1 ? rootOf : Object.hasOwn(folders, folder) ? folders[folder] : undefined)?.(projectId) ?? null;
  if (root === null) throw new HttpError(404, `No project ${projectId}`);
  return root;
}

/**
 * `parts` under `root`, both with every link resolved, refusing any that climb out (`..`, an absolute part, a link that
 * leads outside) or go into a skipped folder, by the parts asked for or by where a link leads. A missing path is 404.
 */
async function resolveInside(root: string, parts: readonly string[]): Promise<{ realRoot: string; path: string }> {
  if (parts.some(climbs)) throw new HttpError(403, 'The path leaves the project');
  if (parts.some((part) => SKIPPED.has(part))) throw new HttpError(404, 'The path is not served');
  let realRoot: string;
  let real: string;
  try {
    // a project with nothing uploaded or kept yet has no such folder: its files are missing like any other
    realRoot = await realpath(root);
    real = await realpath(join(realRoot, ...parts));
  } catch {
    throw new HttpError(404, 'No such file');
  }
  const inside = relative(realRoot, real);
  if (inside === '..' || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) throw new HttpError(403, 'The path leaves the project');
  if (inside !== '' && inside.split(sep).some((part) => SKIPPED.has(part))) throw new HttpError(404, 'The path is not served');
  return { realRoot, path: real };
}

/** Whether one asked-for path part could lead anywhere but one step down. */
const climbs = (part: string): boolean => part === '..' || part === '.' || /[/\\\0]/.test(part);

type Entry = { name: string; isDir: boolean; mtimeMs: number; size: number };

/** One folder's entries, folders first, each with its byte size and when it last changed (so reports and designs can show newest first); skipped folders are left out. */
async function list(path: string): Promise<Entry[]> {
  const names: { name: string; isDir: boolean }[] = [];
  for await (const entry of await opendir(path)) {
    if (!SKIPPED.has(entry.name)) names.push({ name: entry.name, isDir: entry.isDirectory() });
  }
  // the link itself, as the entry is: a link to nowhere is still listed
  const entries = await Promise.all(names.map(async (entry) => {
    const { mtimeMs, size } = await lstat(join(path, entry.name));
    return { ...entry, mtimeMs, size };
  }));
  return entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
}

/**
 * Paths (from the project's real root) under `from` whose name contains `q`, breadth first, without following links or
 * entering skipped folders. `truncated` says a cap stopped the search, so an empty or short answer is not "no match".
 */
async function search(realRoot: string, from: string, q: string): Promise<{ matches: string[]; truncated: boolean }> {
  const matches: string[] = [];
  const queue = [from];
  let visits = 0;
  for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
    for await (const entry of await opendir(folder)) {
      if (++visits > SEARCH_VISITS || matches.length >= SEARCH_RESULTS) return { matches, truncated: true };
      if (SKIPPED.has(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.name.toLowerCase().includes(q)) matches.push(relative(realRoot, path));
      if (entry.isDirectory()) queue.push(path);
    }
  }
  return { matches, truncated: false };
}

const TEXT = 'text/plain; charset=utf-8';
/** What a file is, by its extension: shown inline by the browser for the kinds it can show; anything else is bytes. */
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  ...Object.fromEntries(['.txt', '.log', '.csv', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp',
    '.cs', '.php', '.sh', '.sql', '.yml', '.yaml', '.toml', '.ini', '.xml'].map((ext) => [ext, TEXT])),
};

const mimeOf = (path: string): string => MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';

/** Saves the file under its own name rather than showing it; a name outside plain ASCII goes as RFC 5987 UTF-8. */
function attachment(path: string): string {
  const name = basename(path);
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encoded}`;
}

/** Sent with every file answer, a 304 included: a project file never runs as the app (`sandbox`) nor is read as another type. */
const SAFE_HEADERS = { 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff' };

/**
 * The whole file, or the one `bytes=` range asked for (206); a range past the end is 416. A project file is never let
 * run as the app (`sandbox`: an HTML or SVG file gets an origin of its own) nor read as another type than it is sent as.
 */
function serveRange(res: RouteContext['res'], path: string, size: number, range: string | undefined, headOnly: boolean, kind: Record<string, string>): void {
  const headers = { 'accept-ranges': 'bytes', ...SAFE_HEADERS, ...kind };
  const asked = range === undefined ? null : parseRange(range, size);
  if (asked === 'invalid') {
    res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
    return;
  }
  const { start, end } = asked ?? { start: 0, end: size - 1 };
  res.writeHead(asked ? 206 : 200, {
    ...headers,
    'content-length': String(Math.max(0, end - start + 1)),
    ...(asked ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  });
  if (size === 0 || headOnly) {
    res.end();
    return;
  }
  // an aborted request (every media seek) or a failed read destroys both ends, so the file is closed either way;
  // the response is then gone, so there is no one left to tell
  pipeline(createReadStream(path, { start, end }), res, () => undefined);
}

/** One `bytes=a-b`, `bytes=a-` or `bytes=-n` range inside the file; anything else is 'invalid'. */
function parseRange(header: string, size: number): { start: number; end: number } | 'invalid' {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  const [first, last] = [match[1] as string, match[2] as string];
  const start = first === '' ? Math.max(0, size - Number(last)) : Number(first);
  const end = first === '' || last === '' ? size - 1 : Math.min(Number(last), size - 1);
  return start > end || start >= size ? 'invalid' : { start, end };
}
