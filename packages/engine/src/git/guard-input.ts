import { extname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { TextDecoder } from 'node:util';
import { WHOLE_FILE_BYTES } from './blobs';
import { progressDeadline } from './deadline';
import { gitBlobHasNul, offlineGit, runGitBytes } from './git';

const MAX_FIELD_BYTES = 4096;
const MAX_LISTING_BYTES = 8 * 1024 * 1024;
/** File contents held at once. Both sides of any one change always fit. */
const CHUNK_BYTES = 2 * WHOLE_FILE_BYTES;
/** Path arguments handed to one `ls-tree`. */
const MAX_ARGUMENT_BYTES = 64 * 1024;
/** Files still held to the text rules when too large to hold whole. Wider than the languages the architecture map reads. */
const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro',
  '.py', '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx',
  '.cs', '.swift', '.dart', '.rb', '.php', '.ex', '.exs', '.lua', '.sh', '.bash',
]);
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_OPTIONS = ['--no-replace-objects', '--no-optional-locks'];

type Entry = { mode: string; oid: string };
/** A file too large to hold whole: `read` yields it in chunks, or null when it is binary. */
type Large = { source: boolean; read: () => Promise<AsyncIterable<Buffer> | null> };
export type GuardSide = Entry & { bytes: Buffer | null; large?: Large };
type Side = GuardSide;
export type GuardChange = { path: string; status: string; before: Side | null; after: Side | null };
type RawChange = { path: string; status: string; before: Entry | null; after: Entry | null };

function checkPath(path: string): void {
  if (/^[a-z]:/i.test(path) || path.includes('\\') || path.includes('\0') || path.includes('\uFFFD') ||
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

/** Turn the paged records (a status header, then its path) into pages of changes. */
async function* changePages(pages: AsyncIterable<string[]>) {
  let header: string | undefined;
  for await (const records of pages) {
    const changes: RawChange[] = [];
    for (const record of records) {
      if (record.length > MAX_FIELD_BYTES || Buffer.byteLength(record) > MAX_FIELD_BYTES) throw new Error('Oversized Git diff field');
      if (header === undefined) {
        header = record;
        continue;
      }
      changes.push(parseChange(header, record));
      header = undefined;
    }
    if (changes.length) yield changes;
  }
  if (header !== undefined) throw new Error('Truncated Git diff');
}

function parseChange(header: string, path: string): RawChange {
  const fields = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([ADMT])$/.exec(header);
  if (!fields) throw new Error('Invalid raw Git status');
  checkPath(path);
  const before = entry(fields[1]!, fields[3]!);
  const after = entry(fields[2]!, fields[4]!);
  const status = fields[5]!;
  if ((before === null) !== (status === 'A') || (after === null) !== (status === 'D')) throw new Error('Inconsistent Git status');
  return { path, status, before, after };
}

async function readSizes(cwd: string, ids: Set<string>, stop: AbortSignal): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (!ids.size) return sizes;
  const raw = await runGitBytes(cwd, [...GIT_OPTIONS, 'cat-file', '--batch-check'], stop, MAX_LISTING_BYTES,
    [...ids].join('\n') + '\n');
  const lines = raw.toString('latin1').split('\n');
  if (lines.pop() !== '' || lines.length !== ids.size) throw new Error('Incomplete Git object listing');
  let index = 0;
  for (const oid of ids) {
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(lines[index++]!);
    if (!header || header[1] !== oid) throw new Error('Unexpected or missing Git object');
    sizes.set(oid, Number(header[2]));
  }
  return sizes;
}

function parseBatch(batch: Buffer, ids: Iterable<string>): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let offset = 0;
  for (const oid of ids) {
    const end = batch.indexOf(10, offset);
    if (end < 0 || end - offset > 100) throw new Error('Missing Git object header');
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(batch.toString('latin1', offset, end));
    if (!header || header[1] !== oid) throw new Error('Unexpected or missing Git object');
    offset = end + 1 + Number(header[2]);
    if (batch[offset] !== 10) throw new Error('Truncated Git object');
    blobs.set(oid, batch.subarray(end + 1, offset));
    offset++;
  }
  if (offset !== batch.length) throw new Error('Unexpected trailing Git data');
  return blobs;
}

const byteLimit = (mode: string) => mode === '120000' ? MAX_FIELD_BYTES : WHOLE_FILE_BYTES;

type Reader = (oid: string) => Large['read'];

/** Yield the changes with their contents, holding at most CHUNK_BYTES of blobs at a time. */
async function* loadChanges(cwd: string, changes: RawChange[], sizes: Map<string, number>, reader: Reader,
  stop: AbortSignal) {
  // A gitlink names a commit in another repository, and an oversized blob is never held whole.
  const loadable = (side: Entry) => side.mode !== '160000' && sizes.get(side.oid)! <= byteLimit(side.mode);
  for (let start = 0, end = 0; start < changes.length; start = end) {
    const ids = new Set<string>();
    let bytes = 0;
    for (; end < changes.length; end++) {
      const { before, after } = changes[end]!;
      const added = new Set([before, after].filter(side => side !== null).filter(loadable).map(side => side.oid).filter(oid => !ids.has(oid)));
      const size = [...added].reduce((sum, oid) => sum + sizes.get(oid)!, 0);
      if (end > start && bytes + size > CHUNK_BYTES) break;
      bytes += size;
      for (const oid of added) ids.add(oid);
    }
    // Each object adds a short header line and a newline to Git's output.
    const blobs = ids.size ? parseBatch(await runGitBytes(cwd, [...GIT_OPTIONS, 'cat-file', '--batch'], stop,
      bytes + ids.size * 128, [...ids].join('\n') + '\n'), ids) : new Map<string, Buffer>();
    function materialize(path: string, side: Entry | null): Side | null {
      if (!side) return null;
      if (side.mode === '160000') return { ...side, bytes: null };
      if (!loadable(side)) {
        // Lowercased so that renaming to .TS is no way around the text rules.
        const source = SOURCE_EXTENSIONS.has(extname(path.toLowerCase()));
        return { ...side, bytes: null, large: { source, read: reader(side.oid) } };
      }
      const content = blobs.get(side.oid);
      if (!content) throw new Error('Missing Git blob');
      return { ...side, bytes: content };
    }
    for (const { path, status, before, after } of changes.slice(start, end)) {
      if (after?.mode === '120000' && !loadable(after)) throw new Error('Unsafe symbolic link size');
      yield { path, status, before: materialize(path, before), after: materialize(path, after) };
    }
  }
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

async function checkLinks(cwd: string, tree: string, targets: Map<string, Buffer>, stop: AbortSignal,
  progress: () => void): Promise<void> {
  const paths = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let argumentBytes = 0;
  let links = 0;
  async function flush() {
    await checkTreeComponents(cwd, tree, paths, stop);
    paths.clear();
    argumentBytes = 0;
    progress();
  }
  for (const [path, target] of targets) {
    if (++links % 128 === 0) await setImmediate();
    stop.throwIfAborted();
    for (const component of linkComponents(path, target, decoder)) {
      if (paths.has(component)) continue;
      argumentBytes += Buffer.byteLength(component) + 1;
      paths.add(component);
      if (argumentBytes >= MAX_ARGUMENT_BYTES) await flush();
    }
  }
  await flush();
}

async function checkTreeComponents(cwd: string, tree: string, paths: Set<string>, stop: AbortSignal): Promise<void> {
  if (!paths.size) return;

  // Inspect the pinned tree only. Indirect links and submodule contents are unverified.
  const raw = await runGitBytes(cwd, [...GIT_OPTIONS, '--literal-pathspecs', 'ls-tree', '--full-tree', '-z',
    tree, '--', ...paths], stop, MAX_LISTING_BYTES);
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

/**
 * Compare immutable trees, passing each change to `visit` with its contents. Disabling rename detection keeps both
 * paths visible to migration and ownership checks. Only a complete result vouches for what was visited: links are
 * checked last. Errors thrown by `visit` propagate. There is no limit on how much changed, only on standing still.
 */
export async function visitGuardChanges(cwd: string, from: string, to: string, signal: AbortSignal,
  visit: (change: GuardChange) => void | Promise<void>): Promise<{ complete: true } | { complete: false; reason: string }> {
  signal.throwIfAborted();
  const deadline = progressDeadline(signal);
  const stop = deadline.signal;
  const reader: Reader = oid => async () => {
    if (await gitBlobHasNul(cwd, oid, stop)) return null;
    return deadline.track(offlineGit.blob(cwd, oid, stop));
  };
  let visitFailure: { error: unknown } | undefined;
  try {
    if (!OBJECT_ID.test(from) || !OBJECT_ID.test(to)) throw new Error('Expected pinned Git object IDs');
    const targets = new Map<string, Buffer>();
    for await (const changes of changePages(offlineGit.changes(cwd, from, to, stop))) {
      deadline.progress();
      stop.throwIfAborted();
      // A gitlink names a commit in another repository, never a local file.
      const ids = new Set(changes.flatMap(c => [c.before, c.after])
        .filter(side => side !== null && side.mode !== '160000').map(side => side!.oid));
      const sizes = await readSizes(cwd, ids, stop);
      for await (const change of loadChanges(cwd, changes, sizes, reader, stop)) {
        stop.throwIfAborted();
        // Copied so a link target never keeps its whole chunk in memory.
        if (change.after?.mode === '120000') targets.set(change.path, Buffer.from(change.after.bytes!));
        try {
          await visit(change);
        } catch (error) {
          visitFailure = { error };
          throw error;
        }
        deadline.progress();
      }
    }
    await checkLinks(cwd, to, targets, stop, deadline.progress);
    stop.throwIfAborted();
    return { complete: true };
  } catch (error) {
    signal.throwIfAborted();
    if (visitFailure) throw visitFailure.error;
    return { complete: false, reason: deadline.expired.aborted ? 'Git check timed out' : String(error) };
  } finally {
    deadline.done();
  }
}
