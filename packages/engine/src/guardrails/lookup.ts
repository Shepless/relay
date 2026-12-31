import { DIFF_LIMITS, type SubsystemOwner } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { gitRecords, runGitBytes } from '../git/git';
import { matchSource } from './match';
import { isReservedPath, isTestOrFixturePath } from './paths';

const git = ['--no-replace-objects', '--no-optional-locks'];
const maxBlob = 2 * 1024 * 1024;
const batchBytes = 8 * 1024 * 1024;
const maxEntries = 250_000;
type Site = { path: string; pattern: string; line: number; column: number };
type NeedsContent = (path: string) => boolean;
type Visit = (path: string, bytes: Buffer) => void;

async function listing(repo: string, args: string[], signal: AbortSignal) {
  const { records } = await gitRecords(repo, [...git, ...args], signal, maxEntries + 1);
  if (records.length > maxEntries) throw new Error('Owner scan exceeds the repository entry budget');
  return records;
}

function checkPath(path: string) {
  if (path.includes('\0') || path.includes('\uFFFD') || path.includes('\\') || /^[a-z]:/i.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) {
    throw new Error('Unsafe owner scan path');
  }
}

function checkedSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBlob) throw new Error('Invalid or oversized owner scan file');
  return size;
}

async function pinned(repo: string, base: string, signal: AbortSignal, needsContent: NeedsContent, visit: Visit, paths?: string[]) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base)) throw new Error('Expected a pinned commit');
  const target = base + '^{commit}';
  const records = await listing(repo, paths
    ? ['--literal-pathspecs', 'ls-tree', '-tz', '--full-tree', target, '--', ...paths]
    : ['ls-tree', '-rltz', '--full-tree', target], signal);
  const modes = new Map<string, string>();
  const batch: { path: string; oid: string; size: number }[] = [];
  let budget = batchBytes;
  async function flush() {
    if (!batch.length) return;
    const input = batch.map(file => file.oid + '\n').join('');
    const bytes = await runGitBytes(repo, [...git, 'cat-file', '--batch'], signal, batchBytes, input);
    let offset = 0;
    let nextYield = 65536;
    for (const { path, oid, size } of batch) {
      const header = oid + ' blob ' + size + '\n';
      const start = offset + header.length;
      if (bytes.toString('latin1', offset, start) !== header || bytes[start + size] !== 10) {
        throw new Error('Incomplete owner scan');
      }
      visit(path, bytes.subarray(start, start + size));
      offset = start + size + 1;
      if (offset >= nextYield) {
        await setImmediate();
        nextYield = offset + 65536;
      }
      signal.throwIfAborted();
    }
    batch.length = 0;
    budget = batchBytes;
  }
  for (const record of records) {
    const tab = record.indexOf('\t');
    const path = record.slice(tab + 1);
    const [mode, , oid, length] = record.slice(0, tab).split(/ +/);
    if (!mode || tab < 0) throw new Error('Invalid tree entry');
    checkPath(path);
    modes.set(path, mode);
    if ((mode !== '100644' && mode !== '100755') || !needsContent(path)) continue;
    if (!oid) throw new Error('Missing Git object ID');
    const size = checkedSize(Number(length));
    if (size + 100 > budget) await flush();
    batch.push({ path, oid, size });
    budget -= size + 100;
  }
  await flush();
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
  const records = await listing(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal);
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

export function ownsPath(owner: SubsystemOwner, path: string) {
  return owner.paths.some(root => root.endsWith('/') ? path.startsWith(root) : path === root);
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
