import { DIFF_LIMITS, type SubsystemOwner } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { checkPath, listTree, readBlobs, type BlobEntry } from '../git/blobs';
import { offlineGit } from '../git/git';
import { matchSource } from './match';
import { isReservedPath, isTestOrFixturePath, ownsPath } from './paths';

export { ownsPath };
const maxBlob = 2 * 1024 * 1024;
const maxEntries = 250_000;
type Site = { path: string; pattern: string; line: number; column: number };
type NeedsContent = (path: string) => boolean;
type Visit = (path: string, bytes: Buffer) => void;

function checkCount(count: number) {
  if (count > maxEntries) throw new Error('Owner scan exceeds the repository entry budget');
}

function checkedSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBlob) throw new Error('Invalid or oversized owner scan file');
  return size;
}

async function pinned(repo: string, base: string, signal: AbortSignal, needsContent: NeedsContent, visit: Visit, paths?: string[]) {
  const entries = await listTree(repo, base, signal, maxEntries, paths ? { modePaths: paths } : { includeTrees: true });
  checkCount(entries.length);
  const modes = new Map<string, string>();
  const files: BlobEntry[] = [];
  for (const entry of entries) {
    modes.set(entry.path, entry.mode);
    if ('oid' in entry && needsContent(entry.path)) {
      checkedSize(entry.size);
      files.push(entry);
    }
  }
  await readBlobs(repo, files, signal, visit);
  return modes;
}

// Include ancestor modes for the guard evaluator without walking unrelated subtrees or reading blobs.
export function pinnedOwnerModes(repo: string, base: string, rows: readonly SubsystemOwner[], signal?: AbortSignal) {
  const paths = new Set(rows.flatMap(row => [...row.paths, ...row.pureRoots.map(root => root.path)])
    .map(path => path.replace(/\/$/, '')));
  const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return pinned(repo, base, stop, () => false, () => {}, [...paths]);
}

async function liveFile(root: string, path: string) {
  const file = join(root, path);
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
  if (!info || info.isDirectory() || info.isSymbolicLink()) return;
  if (!info.isFile() || await realpath(file) !== file) throw new Error('Unsafe workspace file');
  const size = checkedSize(info.size);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino || await realpath(file) !== file) {
      throw new Error('Workspace file changed during lookup');
    }
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('Workspace file changed during lookup');
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function workspace(repo: string, signal: AbortSignal, needsContent: NeedsContent, visit: Visit) {
  const root = await realpath(repo);
  const records = await offlineGit.records(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal, maxEntries + 1);
  checkCount(records.length);
  const paths = [...new Set(records)].filter(path => {
    checkPath(path);
    return needsContent(path);
  }).sort();
  for (let i = 0; i < paths.length; i += 8) {
    signal.throwIfAborted();
    const group = paths.slice(i, i + 8);
    const files = await Promise.all(group.map(path => liveFile(root, path)));
    files.forEach((bytes, index) => {
      if (bytes) visit(group[index]!, bytes);
    });
  }
}

/** Match once per file even when several jobs protect the same pattern. */
export async function scanOutside(repo: string, base: string | null, rows: readonly SubsystemOwner[],
  report: (row: SubsystemOwner, site: Site) => void, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  const hash = createHash('sha256').update(JSON.stringify([base, rows]));
  const rules = new Map<string, SubsystemOwner[]>();
  for (const row of rows) {
    for (const pattern of row.protectedPatterns) {
      const group = rules.get(pattern) ?? [];
      group.push(row);
      rules.set(pattern, group);
    }
  }
  const patterns = [...rules.keys()];
  const needsContent = (path: string) => !isReservedPath(path) && !isTestOrFixturePath(path) &&
    rows.some(row => row.protectedPatterns.length > 0 && !ownsPath(row, path));
  function visit(path: string, bytes: Buffer) {
    stop.throwIfAborted();
    hash.update(JSON.stringify([path, bytes.length])).update(bytes);
    if (bytes.includes(0)) return;
    for (const { pattern, line, column } of matchSource(path, bytes.toString('utf8'), patterns).occurrences) {
      for (const row of rules.get(pattern)!) {
        if (!ownsPath(row, path)) report(row, { path, pattern, line, column });
      }
    }
  }
  const modes = base === null ? new Map<string, string>() : await pinned(repo, base, stop, needsContent, visit);
  if (base === null) await workspace(repo, stop, needsContent, visit);
  stop.throwIfAborted();
  return { modes, snapshot: hash.digest('hex') };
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
