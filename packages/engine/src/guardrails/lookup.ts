import type { SubsystemOwner } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPath, parseEntry, readBlobs, WHOLE_FILE_BYTES, type BlobEntry } from '../git/blobs';
import { progressDeadline } from '../git/deadline';
import { gitBlobHasNul, offlineGit } from '../git/git';
import { matchPieces } from './pieces';
import { outsideOwners, rulesFor } from './rules';

const CHUNK_BYTES = 512 * 1024;
type Site = { path: string; pattern: string; line: number; column: number };
type NeedsContent = (path: string) => boolean;

/** Every declared owner path and pure root, with their parent folders. */
function declaredPaths(rows: readonly SubsystemOwner[]) {
  const declared = [...new Set(rows.flatMap(row => [...row.paths, ...row.pureRoots.map(root => root.path)])
    .map(path => path.replace(/\/$/, '')))];
  const wanted = new Set(declared);
  for (const path of wanted) {
    const slash = path.lastIndexOf('/');
    if (slash >= 0) wanted.add(path.slice(0, slash));
  }
  return { declared, wanted };
}

// Include ancestor modes for the guard evaluator without walking unrelated subtrees or reading blobs.
export async function pinnedOwnerModes(repo: string, base: string, rows: readonly SubsystemOwner[], signal?: AbortSignal) {
  const { declared, wanted } = declaredPaths(rows);
  const modes = new Map<string, string>();
  if (!declared.length) return modes;
  declared.forEach(checkPath);
  const deadline = progressDeadline(signal);
  try {
    for await (const records of offlineGit.tree(repo, base, deadline.signal, declared)) {
      deadline.progress();
      // Overlapping pathspecs can also list siblings. Only keep declared paths and their parents.
      for (const record of records) {
        const { path, mode } = parseEntry(record, true);
        if (wanted.has(path)) modes.set(path, mode);
      }
    }
    return modes;
  } finally {
    deadline.done();
  }
}

/** A working copy file in chunks, refusing links, escapes and files that change while being read. */
async function* liveChunks(root: string, path: string) {
  const file = join(root, path);
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
  if (!info || info.isDirectory() || info.isSymbolicLink()) return;
  if (!info.isFile() || await realpath(file) !== file) throw new Error('Unsafe workspace file');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino || await realpath(file) !== file) {
      throw new Error('Workspace file changed during lookup');
    }
    let total = 0;
    while (total <= info.size) {
      const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, info.size + 1 - total));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length);
      if (!bytesRead) break;
      total += bytesRead;
      yield bytes.subarray(0, bytesRead);
    }
    if (total !== info.size) throw new Error('Workspace file changed during lookup');
  } finally {
    await handle.close();
  }
}

async function hasNul(chunks: AsyncIterable<Buffer>) {
  for await (const chunk of chunks) {
    if (chunk.includes(0)) return true;
  }
  return false;
}

/** Match once per file even when several jobs protect the same pattern. */
export async function scanOutside(repo: string, base: string | null, rows: readonly SubsystemOwner[],
  report: (row: SubsystemOwner, site: Site) => void, signal?: AbortSignal) {
  const deadline = progressDeadline(signal);
  const stop = deadline.signal;
  const hash = createHash('sha256').update(JSON.stringify([base, rows]));
  const needsContent: NeedsContent = path => !outsideOwners(path, rows).next().done;

  /** Read one text file, whole or in pieces, into the snapshot and the report. Binary files are never passed here. */
  async function scan(path: string, chunks: AsyncIterable<Buffer> | Buffer[]) {
    const { outside } = rulesFor(path, rows);
    const content = createHash('sha256');
    async function* hashed() {
      for await (const chunk of chunks) {
        stop.throwIfAborted();
        deadline.progress();
        content.update(chunk);
        yield chunk;
      }
    }
    await matchPieces(path, hashed(), [...outside.keys()], ({ occurrences }) => {
      deadline.progress();
      for (const { pattern, line, column } of occurrences) {
        for (const row of outside.get(pattern)!) report(row, { path, pattern, line, column });
      }
    });
    hash.update(JSON.stringify([path, content.digest('hex')]));
  }

  async function pinned(commit: string) {
    const { wanted } = declaredPaths(rows);
    const modes = new Map<string, string>();
    for await (const records of offlineGit.tree(repo, commit, stop)) {
      deadline.progress();
      stop.throwIfAborted();
      const small: BlobEntry[] = [];
      const large: BlobEntry[] = [];
      for (const record of records) {
        const entry = parseEntry(record, false);
        if (wanted.has(entry.path)) modes.set(entry.path, entry.mode);
        if ('oid' in entry && needsContent(entry.path)) (entry.size > WHOLE_FILE_BYTES ? large : small).push(entry);
      }
      await readBlobs(repo, small, stop, async (path, bytes) => {
        if (!bytes.includes(0)) await scan(path, [bytes]);
      });
      for (const { path, oid } of large) {
        if (!await gitBlobHasNul(repo, oid, stop)) await scan(path, offlineGit.blob(repo, oid, stop));
      }
    }
    return modes;
  }

  async function workspace() {
    const root = await realpath(repo);
    const paths = new Set<string>();
    for await (const records of offlineGit.files(root, stop)) {
      deadline.progress();
      for (const path of records) {
        checkPath(path);
        if (needsContent(path)) paths.add(path);
      }
    }
    for (const path of [...paths].sort()) {
      stop.throwIfAborted();
      if (!await hasNul(deadline.track(liveChunks(root, path)))) await scan(path, liveChunks(root, path));
    }
  }

  try {
    stop.throwIfAborted();
    const modes = base === null ? new Map<string, string>() : await pinned(base);
    if (base === null) await workspace();
    stop.throwIfAborted();
    return { modes, snapshot: hash.digest('hex') };
  } finally {
    deadline.done();
  }
}

export function sitePage<T>(cursor?: string, limit = 50) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid owner page size');
  if (cursor !== undefined && !/^[a-f0-9]{64}:[1-9]\d{0,14}$/.test(cursor)) throw new Error('Invalid owner cursor');
  const offset = cursor ? Number(cursor.slice(65)) : 0;
  const sites: T[] = [];
  let total = 0;
  function add(site: T) {
    if (total++ >= offset && sites.length < limit) sites.push(site);
  }
  function finish(rev: number, digest: string) {
    const snapshot = createHash('sha256').update(JSON.stringify([rev, digest])).digest('hex');
    if (cursor && (cursor !== snapshot + ':' + offset || offset >= total)) throw new Error('Stale owner cursor');
    const next = offset + sites.length;
    return { sites, total, snapshot, nextCursor: next < total ? snapshot + ':' + next : null };
  }
  return { add, finish };
}

/** The caller binds the authenticated workspace (or immutable dispatch commit) and saved list. */
export async function lookupOwner(repo: string, list: { rev: number; rows: readonly SubsystemOwner[] }, id: string,
  { cursor, limit, base = null, signal }: { cursor?: string; limit?: number; base?: string | null; signal?: AbortSignal } = {}) {
  const owner = list.rows.find(row => row.id === id);
  if (!owner) throw new Error('Unknown subsystem owner');
  const page = sitePage<Site>(cursor, limit);
  const scan = await scanOutside(repo, base, [owner], (_, site) => page.add(site), signal);
  return { paths: owner.paths, ...page.finish(list.rev, scan.snapshot) };
}
