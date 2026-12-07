// `GET /api/file/<projectId>/<path>`: a project's file, served by byte range, or a folder's entries or a name search.
// Never a full-tree crawl: version control, dependencies and build caches are skipped, and a search stops at its cap.
import { createReadStream } from 'node:fs';
import { opendir, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { HttpError, json, type RouteContext } from './router';

/** Folders no file read, listing or search goes into. */
const SKIPPED = new Set(['.git', 'node_modules', '.cache', '.next', '.turbo', '.vite', '.parcel-cache', 'dist', 'build', 'coverage', '__pycache__', '.venv']);
/** At most this many matches are answered, and at most this many entries looked at, however large the project. */
const SEARCH_RESULTS = 200;
const SEARCH_VISITS = 20_000;

/** The project's folder, by id; null when there is no such project. */
type ProjectRoot = (projectId: string) => string | null;

export function fileRoute(rootOf: ProjectRoot) {
  return async ({ req, res, rest, query }: RouteContext): Promise<void> => {
    const [projectId = '', ...parts] = rest.split('/');
    const root = rootOf(projectId);
    if (root === null) throw new HttpError(404, `No project ${projectId}`);
    const { realRoot, path } = await resolveInside(root, parts.filter((part) => part !== ''));
    const found = await stat(path);
    if (found.isDirectory()) {
      const q = query.get('q');
      return json(res, 200, q ? { matches: await search(realRoot, path, q.toLowerCase()) } : { entries: await list(path) });
    }
    if (!found.isFile()) throw new HttpError(404, 'Not a file');
    serveRange(res, path, found.size, req.headers.range);
  };
}

/**
 * `parts` under `root`, both with every link resolved, refusing any that climb out (`..`, an absolute part, a link that
 * leads outside) or go into a skipped folder, by the parts asked for or by where a link leads. A missing path is 404.
 */
async function resolveInside(root: string, parts: readonly string[]): Promise<{ realRoot: string; path: string }> {
  if (parts.some(climbs)) throw new HttpError(403, 'The path leaves the project');
  if (parts.some((part) => SKIPPED.has(part))) throw new HttpError(404, 'The path is not served');
  const realRoot = await realpath(root);
  let real: string;
  try {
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

/** One folder's entries, folders first; skipped folders are left out. */
async function list(path: string): Promise<{ name: string; isDir: boolean }[]> {
  const entries: { name: string; isDir: boolean }[] = [];
  for await (const entry of await opendir(path)) {
    if (!SKIPPED.has(entry.name)) entries.push({ name: entry.name, isDir: entry.isDirectory() });
  }
  return entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
}

/** Paths (from the project's real root) under `from` whose name contains `q`, breadth first, without following links or entering skipped folders. */
async function search(realRoot: string, from: string, q: string): Promise<string[]> {
  const matches: string[] = [];
  const queue = [from];
  let visits = 0;
  for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
    for await (const entry of await opendir(folder)) {
      if (++visits > SEARCH_VISITS || matches.length >= SEARCH_RESULTS) return matches;
      if (SKIPPED.has(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.name.toLowerCase().includes(q)) matches.push(relative(realRoot, path));
      if (entry.isDirectory()) queue.push(path);
    }
  }
  return matches;
}

/** The whole file, or the one `bytes=` range asked for (206); a range past the end is 416. */
function serveRange(res: RouteContext['res'], path: string, size: number, range: string | undefined): void {
  const headers = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' };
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
  if (size === 0) {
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
