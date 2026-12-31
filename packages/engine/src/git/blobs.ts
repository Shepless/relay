import { setImmediate } from 'node:timers/promises';
import { offlineGit } from './git';

const objectId = /^(?!0+$)[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
export const BATCH_BYTES = 8 * 1024 * 1024;
// Covers a SHA-256 header, decimal size and both newlines. Preserve the draft reservation.
export const FRAME_BYTES = 100;

export function checkPath(path: string) {
  if (path.includes('\0') || path.includes('\uFFFD') || path.includes('\\') || /^[a-z]:/i.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) {
    throw new Error('Unsafe repository path');
  }
}

export type BlobEntry = { path: string; mode: '100644' | '100755'; oid: string; size: number };
type TreeEntry = BlobEntry | { path: string; mode: BlobEntry['mode'] | '040000' | '120000' | '160000' };

function parseTreeRecord(record: string, modesOnly: boolean) {
  const tab = record.indexOf('\t');
  const [mode, type, oid, length, extra] = record.slice(0, tab).split(/ +/);
  if (tab < 0 || !oid || !objectId.test(oid) || extra !== undefined || modesOnly !== (length === undefined)) {
    throw new Error('Invalid tree entry');
  }
  const path = record.slice(tab + 1);
  checkPath(path);
  return { path, mode, type, oid, length };
}

function blobSize(length: string | undefined) {
  const size = Number(length);
  if (!Number.isSafeInteger(size) || size < 0 || String(size) !== length) throw new Error('Missing or invalid Git blob size');
  return size;
}

function parseEntry(record: string, modesOnly: boolean): TreeEntry {
  const { path, mode, type, oid, length } = parseTreeRecord(record, modesOnly);
  if ((mode === '040000' && type === 'tree') || (mode === '160000' && type === 'commit') ||
      (mode === '120000' && type === 'blob')) return { path, mode };
  if ((mode !== '100644' && mode !== '100755') || type !== 'blob') throw new Error('Invalid Git file mode');
  if (modesOnly) return { path, mode };
  return { path, mode, oid, size: blobSize(length) };
}

/** Persist the cursor with the accepted entries. A retry skips only acknowledged records at this pin. */
export async function* treePages(repo: string, pin: string, signal: AbortSignal, resume?: { pin: string; count: number }) {
  if (!objectId.test(pin) || (resume && (resume.pin !== pin || !Number.isSafeInteger(resume.count) || resume.count < 0))) {
    throw new Error('Invalid pinned tree cursor');
  }
  const skip = resume?.count ?? 0;
  let count = 0;
  for await (const records of offlineGit.tree(repo, pin, signal)) {
    const start = Math.max(0, skip - count);
    count += records.length;
    if (start >= records.length) continue;
    yield { entries: records.slice(start).map(row => parseEntry(row, false)), cursor: { pin, count } };
  }
  if (count < skip) throw new Error('Incomplete pinned tree before checkpoint');
}

// Tracks one file's frame, whose header and body can each span several chunks.
function blobFrame({ oid, size }: BlobEntry) {
  const expected = oid + ' blob ' + size + '\n';
  let header = '';
  let left = size + 1;
  return (chunk: Buffer) => {
    const start = Math.min(expected.length - header.length, chunk.length);
    header += chunk.toString('latin1', 0, start);
    if (!expected.startsWith(header)) throw new Error('Missing or invalid Git blob');
    const frame = chunk.subarray(start, start + left);
    left -= frame.length;
    if (!left && frame.at(-1) !== 10) throw new Error('Unexpected Git blob size');
    return { bytes: left ? frame : frame.subarray(0, -1), last: !left, rest: chunk.subarray(start + frame.length) };
  };
}

/** Streams bodies of any size from one Git process. Every file ends with exactly one `last` chunk. */
export async function* blobChunks(repo: string, files: readonly BlobEntry[], signal: AbortSignal) {
  if (files.some(file => !objectId.test(file.oid))) throw new Error('Expected a pinned blob');
  const pending = files.values();
  let file = pending.next().value;
  let read = file && blobFrame(file);
  for await (let rest of offlineGit.objects(repo, files.map(({ oid }) => oid + '\n').join(''), signal)) {
    while (rest.length) {
      if (!file || !read) throw new Error('Unexpected trailing Git data');
      const { bytes, last, rest: next } = read(rest);
      rest = next;
      if (bytes.length || last) yield { file, bytes, last };
      if (!last) continue;
      file = pending.next().value;
      read = file && blobFrame(file);
    }
  }
  if (file) throw new Error('Truncated Git blob');
}

/** A prefix with one extra entry lets the caller distinguish sampling from a complete scan. */
export async function listTree(repo: string, base: string, signal: AbortSignal, limit: number,
  options: { includeTrees?: boolean; modePaths?: string[] } = {}) {
  if (!objectId.test(base)) throw new Error('Expected a pinned commit');
  const target = base + '^{commit}';
  const paths = options.modePaths;
  paths?.forEach(checkPath);
  const records = await offlineGit.records(repo, paths
    ? ['--literal-pathspecs', 'ls-tree', '-tz', '--full-tree', target, '--', ...paths]
    : ['ls-tree', options.includeTrees ? '-rltz' : '-rlz', '--full-tree', target], signal, limit + 1);
  const entries: TreeEntry[] = [];
  for (const record of records) {
    if (entries.length && entries.length % 1024 === 0) await setImmediate();
    signal.throwIfAborted();
    entries.push(parseEntry(record, !!paths));
  }
  return entries;
}

function batchIds(files: readonly BlobEntry[], first: number) {
  let budget = BATCH_BYTES;
  const ids = [];
  for (let i = first; i < files.length; i++) {
    const { path, mode, oid, size } = files[i]!;
    checkPath(path);
    if (mode !== '100644' && mode !== '100755') throw new Error('Invalid Git file mode');
    if (!objectId.test(oid) || !Number.isSafeInteger(size) || size < 0 || size + FRAME_BYTES > BATCH_BYTES) {
      throw new Error('Invalid or oversized Git blob');
    }
    if (size + FRAME_BYTES > budget) break;
    ids.push(oid);
    budget -= size + FRAME_BYTES;
  }
  return ids;
}

export async function readBlobs(repo: string, files: readonly BlobEntry[], signal: AbortSignal,
  visit: (path: string, bytes: Buffer) => void) {
  let first = 0;
  while (first < files.length) {
    signal.throwIfAborted();
    const ids = batchIds(files, first);
    const bytes = await offlineGit.batch(repo, signal, ids.join('\n') + '\n', BATCH_BYTES);
    let offset = 0;
    let nextYield = 65536;
    const end = first + ids.length;
    for (; first < end; first++) {
      const file = files[first]!;
      signal.throwIfAborted();
      const header = file.oid + ' blob ' + file.size + '\n';
      const start = offset + header.length;
      if (bytes.toString('latin1', offset, start) !== header || bytes[start + file.size] !== 10) {
        throw new Error('Missing or truncated Git blob');
      }
      visit(file.path, bytes.subarray(start, start + file.size));
      offset = start + file.size + 1;
      if (offset >= nextYield) {
        await setImmediate();
        nextYield = offset + 65536;
      }
    }
    if (offset !== bytes.length) throw new Error('Unexpected trailing Git data');
  }
  signal.throwIfAborted();
}
