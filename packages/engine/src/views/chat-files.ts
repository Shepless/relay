// `chat.files`: the project's files as a chat shows them, read from the repository folder by path from its root. Never a
// full-tree crawl: version control, dependencies and build caches are skipped, a path that climbs out (by `..` or a link)
// is refused, and a search stops at its cap. `atBase` reads a chat's worktree, which this engine does not hold yet.
import type { RpcHandlerMap } from '@relay-v3/contract';
import { opendir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Folders no read or search goes into: the same ones the server's `/api/file` route skips. */
const SKIPPED = new Set(['.git', 'node_modules', '.cache', '.next', '.turbo', '.vite', '.parcel-cache', 'dist', 'build', 'coverage', '__pycache__', '.venv']);
const SEARCH_RESULTS = 200;
const SEARCH_VISITS = 20_000;
/** A file read whole into a chat at most; a larger one is the `/api/file` route's to stream. */
const READ_BYTES = 2 * 1024 * 1024;

type Answer = { path: string; content: string | null };

export function chatFileHandlers(repoDir: string): Pick<RpcHandlerMap, 'chat.files'> {
  return {
    'chat.files': async (input) => {
      const root = await realpath(repoDir);
      if (input.op === 'exists') {
        const found = await Promise.all([...new Set(input.paths)].map(async (path) => ((await resolveInside(root, path)) === null ? [] : [{ path, content: null }])));
        return { files: found.flat() };
      }
      if (input.op === 'read') return { files: [await read(root, input.path)] };
      if (input.op === 'search') {
        const { matches, truncated } = await search(root, input.query.toLowerCase());
        return { files: matches.map((path) => ({ path, content: null })), ...(truncated ? { truncated } : {}) };
      }
      throw new Error('This engine does not read a chat\'s worktree yet');
    },
  };
}

async function read(root: string, path: string): Promise<Answer> {
  const real = await resolveInside(root, path);
  if (real === null) throw new Error(`No file ${path} in the project`);
  const found = await stat(real);
  if (!found.isFile()) throw new Error(`${path} is not a file`);
  if (found.size > READ_BYTES) throw new Error(`${path} is too large to read here (${found.size} bytes)`);
  return { path, content: await readFile(real, 'utf8') };
}

/**
 * `path` (from the project root, `/`-separated) with every link resolved, or null when it is absolute or the root itself,
 * does not exist, climbs out of the root, or is in a skipped folder by the parts asked for or by where a link leads.
 */
async function resolveInside(root: string, path: string): Promise<string | null> {
  const parts = path.split('/').filter((part) => part !== '');
  if (path.startsWith('/') || parts.length === 0) return null;
  if (parts.some((part) => part === '..' || part === '.' || /[\\\0]/.test(part) || SKIPPED.has(part))) return null;
  let real: string;
  try {
    real = await realpath(join(root, ...parts));
  } catch {
    return null;
  }
  const inside = relative(root, real);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) return null;
  return inside.split(sep).some((part) => SKIPPED.has(part)) ? null : real;
}

/**
 * Paths from the root whose name contains `q`, breadth first; links and skipped folders are left out, as `read` refuses them.
 * `truncated` says a cap stopped the search.
 */
async function search(root: string, q: string): Promise<{ matches: string[]; truncated: boolean }> {
  const matches: string[] = [];
  const queue = [root];
  let visits = 0;
  for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
    for await (const entry of await opendir(folder)) {
      if (++visits > SEARCH_VISITS || matches.length >= SEARCH_RESULTS) return { matches, truncated: true };
      if (SKIPPED.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(folder, entry.name);
      if (entry.name.toLowerCase().includes(q)) matches.push(relative(root, path).split(sep).join('/'));
      if (entry.isDirectory()) queue.push(path);
    }
  }
  return { matches, truncated: false };
}
