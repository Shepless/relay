import { DIFF_LIMITS } from '@relay-v3/contract';
import { setImmediate } from 'node:timers/promises';
import { TextDecoder } from 'node:util';
import { runGitBytes } from './git';

const MAX_FIELD_BYTES = 4096;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_OPTIONS = ['--no-replace-objects', '--no-optional-locks'];

type Entry = { mode: string; oid: string };
type Side = Entry & { bytes: Buffer | null };
type Change = { path: string; status: string; before: Side | null; after: Side | null };
type GuardInput = { complete: true; changes: Change[] } | { complete: false; reason: string };

function checkPath(path: string): void {
  if (/^[a-z]:/i.test(path) || path.includes('\\') || path.includes('\0') ||
      path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) {
    throw new Error('Unsafe repository path or link target');
  }
}

function entry(mode: string, oid: string): Entry | null {
  if (!OBJECT_ID.test(oid)) throw new Error('Invalid Git object ID');
  if (mode === '000000' && /^0+$/.test(oid)) return null;
  if (!['100644', '100755', '120000', '160000'].includes(mode) || /^0+$/.test(oid)) throw new Error('Invalid Git entry');
  return { mode, oid };
}

async function parseDiff(raw: Buffer, stop: AbortSignal) {
  const changes = [];
  const ids = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let offset = 0;
  function field(): string {
    const end = raw.indexOf(0, offset);
    if (end < 0 || end - offset > MAX_FIELD_BYTES) throw new Error('Truncated or oversized Git diff field');
    const value = decoder.decode(raw.subarray(offset, end));
    offset = end + 1;
    return value;
  }
  while (offset < raw.length) {
    if (changes.length && changes.length % 128 === 0) await setImmediate();
    stop.throwIfAborted();
    if (changes.length >= DIFF_LIMITS.maxPaths) throw new Error('Too many changed paths');
    const header = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([ADMT])$/.exec(field());
    if (!header) throw new Error('Invalid raw Git status');
    const path = field();
    checkPath(path);
    const before = entry(header[1]!, header[3]!);
    const after = entry(header[2]!, header[4]!);
    const status = header[5]!;
    if ((before === null) !== (status === 'A') || (after === null) !== (status === 'D')) throw new Error('Inconsistent Git status');
    changes.push({ path, status, before, after });
    for (const side of [before, after]) {
      // A gitlink names a commit in another repository, never a local file.
      if (side && side.mode !== '160000') ids.add(side.oid);
    }
  }
  return { changes, ids };
}

function parseBatch(batch: Buffer, ids: Set<string>): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let offset = 0;
  for (const oid of ids) {
    const end = batch.indexOf(10, offset);
    if (end < 0 || end - offset > 100) throw new Error('Missing Git object header');
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(batch.toString('latin1', offset, end));
    if (!header || header[1] !== oid) throw new Error('Unexpected or missing Git object');
    const size = Number(header[2]);
    if (size > MAX_BLOB_BYTES) throw new Error(`A changed file exceeds the check limit of ${MAX_BLOB_BYTES} bytes`);
    offset = end + 1 + size;
    if (batch[offset] !== 10) throw new Error('Truncated Git object');
    blobs.set(oid, batch.subarray(end + 1, offset));
    offset++;
  }
  if (offset !== batch.length) throw new Error('Unexpected trailing Git data');
  return blobs;
}

/** A tree entry proves its parent directories are real. Check each additional component
 * before simplifying "..", since an intervening link could change its meaning. */
function* linkComponents(path: string, bytes: Buffer | null, decoder: TextDecoder): Generator<string> {
  if (!bytes?.length || bytes.length > MAX_FIELD_BYTES) throw new Error('Unsafe symbolic link size');
  const target = decoder.decode(bytes);
  if (target.startsWith('/')) throw new Error('Unsafe absolute link target');
  const parts = path.split('/');
  parts.pop();
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.pop()) throw new Error('Unsafe link traversal');
      continue;
    }
    checkPath(part);
    parts.push(part);
    yield parts.join('/');
  }
}

async function checkLinks(cwd: string, tree: string, changes: Change[], stop: AbortSignal): Promise<void> {
  const regular = new Set(changes.filter(c => c.after?.mode.startsWith('100')).map(c => c.path));
  const paths = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let argumentBytes = 0;
  let links = 0;
  for (const { path, after } of changes) {
    if (after?.mode !== '120000') continue;
    if (++links % 128 === 0) await setImmediate();
    stop.throwIfAborted();
    for (const component of linkComponents(path, after.bytes, decoder)) {
      if (regular.has(component) || paths.has(component)) continue;
      argumentBytes += Buffer.byteLength(component) + 1;
      if (argumentBytes > 96 * 1024 || paths.size >= DIFF_LIMITS.maxPaths) throw new Error('Too many link components');
      paths.add(component);
    }
  }
  await checkTreeComponents(cwd, tree, paths, stop);
}

async function checkTreeComponents(cwd: string, tree: string, paths: Set<string>, stop: AbortSignal): Promise<void> {
  if (!paths.size) return;

  // Inspect the pinned tree only. Indirect links and submodule contents are unverified.
  const raw = await runGitBytes(cwd, [...GIT_OPTIONS, '--literal-pathspecs', 'ls-tree', '--full-tree', '-z',
    tree, '--', ...paths], stop, MAX_BATCH_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (let offset = 0; offset < raw.length;) {
    const end = raw.indexOf(0, offset);
    const tab = raw.indexOf(9, offset);
    if (end < 0 || tab < offset || tab >= end) throw new Error('Invalid Git tree entry');
    const mode = raw.toString('latin1', offset, offset + 6);
    if ((mode === '120000' || mode === '160000') && paths.has(decoder.decode(raw.subarray(tab + 1, end)))) {
      throw new Error('Unsafe indirect link target');
    }
    offset = end + 1;
  }
}

/** Compare immutable trees. Disabling rename detection keeps both paths visible to migration and ownership checks. */
export async function readGuardInput(cwd: string, from: string, to: string, signal: AbortSignal): Promise<GuardInput> {
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
  const stop = AbortSignal.any([signal, deadline]);
  try {
    if (!OBJECT_ID.test(from) || !OBJECT_ID.test(to)) throw new Error('Expected pinned Git object IDs');
    const raw = await runGitBytes(cwd, [...GIT_OPTIONS, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames',
      '--no-textconv', '--no-relative', '--ignore-submodules=none', from, to, '--'], stop, DIFF_LIMITS.maxTotalBytes);
    const { changes, ids } = await parseDiff(raw, stop);
    const blobs = ids.size ? parseBatch(await runGitBytes(cwd, [...GIT_OPTIONS, 'cat-file', '--batch'], stop,
      MAX_BATCH_BYTES, [...ids].join('\n') + '\n'), ids) : new Map<string, Buffer>();

    // Bound downstream work even when thousands of paths share one blob.
    let remaining = MAX_BATCH_BYTES;
    function materialize(side: Entry | null): Side | null {
      if (!side) return null;
      if (side.mode === '160000') return { ...side, bytes: null };
      const bytes = blobs.get(side.oid);
      if (!bytes) throw new Error('Missing Git blob');
      remaining -= bytes.length;
      if (remaining < 0) throw new Error('Changed files exceed the check budget');
      return { ...side, bytes };
    }
    const result: Change[] = [];
    for (const change of changes) {
      if (result.length && result.length % 128 === 0) await setImmediate();
      stop.throwIfAborted();
      result.push({ ...change, before: materialize(change.before), after: materialize(change.after) });
    }
    await checkLinks(cwd, to, result, stop);
    stop.throwIfAborted();
    return { complete: true, changes: result };
  } catch (error) {
    signal.throwIfAborted();
    return { complete: false, reason: deadline.aborted ? 'Git check timed out' : String(error) };
  }
}
